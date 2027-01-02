//! Async newline-delimited JSON-RPC 2.0 stdio MCP server.

use crate::bridge::{read_line_limited, MAX_MCP_LINE_BYTES};
use crate::protocol::{
    negotiate_protocol_version, JsonRpcResponse, JSONRPC_INTERNAL_ERROR, JSONRPC_INVALID_PARAMS,
    JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND, JSONRPC_PARSE_ERROR,
};
use crate::registry::{McpError, ToolRegistry};
use ollie_core::AgentExecutionMode;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Arc;
use tokio::io::{AsyncBufRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::watch;
use tracing::debug;

/// Pure-Rust MCP JSON-RPC 2.0 server over newline-delimited stdio streams.
pub struct StdioMcpServer {
    server_name: String,
    server_version: String,
    registry: Arc<ToolRegistry>,
    execution_mode: AgentExecutionMode,
}

impl StdioMcpServer {
    /// Creates a new [`StdioMcpServer`] serving the given [`ToolRegistry`] under `execution_mode`.
    pub fn new(
        server_name: impl Into<String>,
        server_version: impl Into<String>,
        registry: impl Into<Arc<ToolRegistry>>,
        execution_mode: AgentExecutionMode,
    ) -> Self {
        Self {
            server_name: server_name.into(),
            server_version: server_version.into(),
            registry: registry.into(),
            execution_mode,
        }
    }

    /// Runs the MCP server loop over process `stdin` and `stdout` until EOF.
    pub async fn serve_stdio(&self) -> Result<(), McpError> {
        let stdin = BufReader::new(tokio::io::stdin());
        let stdout = tokio::io::stdout();
        self.serve_io(stdin, stdout).await
    }

    /// Runs the MCP server loop over arbitrary async buffered reader/writer streams.
    ///
    /// Designed for zero-subprocess in-memory integration testing with `tokio::io::duplex`.
    pub async fn serve_io<R, W>(&self, reader: R, writer: W) -> Result<(), McpError>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let (_stop_tx, stop_rx) = watch::channel(());
        self.serve_io_until(reader, writer, stop_rx).await
    }

    /// Runs the MCP server loop over `reader` / `writer` until EOF or `stop` signals shutdown.
    ///
    /// Enforces [`MAX_MCP_LINE_BYTES`] per JSON-RPC frame, responds promptly to `ping` even
    /// while a `tools/call` is executing, and cancels in-flight or queued `tools/call` requests
    /// upon receiving `notifications/cancelled`.
    pub(crate) async fn serve_io_until<R, W>(
        &self,
        mut reader: R,
        mut writer: W,
        mut stop: watch::Receiver<()>,
    ) -> Result<(), McpError>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let mut active_call: Option<(Value, tokio::task::JoinHandle<JsonRpcResponse>)> = None;
        let mut pending_lines: VecDeque<String> = VecDeque::new();
        let mut reader_eof = false;

        loop {
            while active_call.is_none() {
                let Some(next_line) = pending_lines.pop_front() else {
                    break;
                };
                if let Some((id, params)) = parse_tools_call_request(&next_line) {
                    let registry = Arc::clone(&self.registry);
                    let mode = self.execution_mode;
                    let req_id = id.clone();
                    let handle = tokio::spawn(async move {
                        execute_tools_call(&registry, mode, req_id, params.as_ref()).await
                    });
                    active_call = Some((id, handle));
                    break;
                }
                if let Some(response) = self.handle_line(&next_line).await {
                    write_jsonrpc_response(&mut writer, &response).await?;
                }
            }

            if reader_eof && active_call.is_none() && pending_lines.is_empty() {
                break;
            }

            enum LoopEvent {
                Stop,
                CallFinished(Result<JsonRpcResponse, tokio::task::JoinError>),
                ReadLine(std::io::Result<Option<String>>),
            }

            let event = if let Some((_, ref mut handle)) = active_call {
                if reader_eof {
                    tokio::select! {
                        biased;
                        _ = stop.changed() => LoopEvent::Stop,
                        res = handle => LoopEvent::CallFinished(res),
                    }
                } else {
                    tokio::select! {
                        biased;
                        _ = stop.changed() => LoopEvent::Stop,
                        res = handle => LoopEvent::CallFinished(res),
                        line = read_line_limited(&mut reader, MAX_MCP_LINE_BYTES) => LoopEvent::ReadLine(line),
                    }
                }
            } else {
                tokio::select! {
                    biased;
                    _ = stop.changed() => LoopEvent::Stop,
                    line = read_line_limited(&mut reader, MAX_MCP_LINE_BYTES) => LoopEvent::ReadLine(line),
                }
            };

            match event {
                LoopEvent::Stop => {
                    if let Some((_, handle)) = active_call.take() {
                        handle.abort();
                    }
                    break;
                }
                LoopEvent::CallFinished(res) => {
                    active_call = None;
                    if let Ok(response) = res {
                        write_jsonrpc_response(&mut writer, &response).await?;
                    }
                }
                LoopEvent::ReadLine(Ok(None)) => {
                    reader_eof = true;
                }
                LoopEvent::ReadLine(Err(err)) => {
                    if let Some((_, handle)) = active_call.take() {
                        handle.abort();
                    }
                    return Err(McpError::Io(err));
                }
                LoopEvent::ReadLine(Ok(Some(raw))) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }

                    // Handle fast-path control messages immediately even while a tool is running.
                    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
                        if let Some(method) = obj.get("method").and_then(Value::as_str) {
                            match method {
                                "notifications/cancelled" => {
                                    if let Some(cancel_id) =
                                        obj.get("params").and_then(|p| p.get("requestId"))
                                    {
                                        if active_call
                                            .as_ref()
                                            .is_some_and(|(id, _)| id == cancel_id)
                                        {
                                            if let Some((_, handle)) = active_call.take() {
                                                handle.abort();
                                            }
                                        }
                                        pending_lines.retain(|queued| {
                                            parse_tools_call_request(queued)
                                                .map(|(id, _)| &id != cancel_id)
                                                .unwrap_or(true)
                                        });
                                    }
                                    continue;
                                }
                                "ping" => {
                                    if let Some(id) = obj.get("id").cloned() {
                                        let pong = JsonRpcResponse::success(id, json!({}));
                                        write_jsonrpc_response(&mut writer, &pong).await?;
                                    }
                                    continue;
                                }
                                "notifications/initialized" | "initialized" => {
                                    continue;
                                }
                                _ => {}
                            }
                        }
                    }

                    if active_call.is_some() {
                        pending_lines.push_back(trimmed.to_string());
                    } else if let Some((id, params)) = parse_tools_call_request(trimmed) {
                        let registry = Arc::clone(&self.registry);
                        let mode = self.execution_mode;
                        let req_id = id.clone();
                        let handle = tokio::spawn(async move {
                            execute_tools_call(&registry, mode, req_id, params.as_ref()).await
                        });
                        active_call = Some((id, handle));
                    } else if let Some(response) = self.handle_line(trimmed).await {
                        write_jsonrpc_response(&mut writer, &response).await?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Processes a single JSON-RPC line and returns an optional response envelope.
    ///
    /// Returns `None` for notifications (such as `notifications/initialized`).
    pub async fn handle_line(&self, raw_line: &str) -> Option<JsonRpcResponse> {
        let parsed: Value = match serde_json::from_str(raw_line) {
            Ok(val) => val,
            Err(err) => {
                return Some(JsonRpcResponse::error(
                    Value::Null,
                    JSONRPC_PARSE_ERROR,
                    format!("Parse error: {err}"),
                ));
            }
        };

        let Some(obj) = parsed.as_object() else {
            return Some(JsonRpcResponse::error(
                Value::Null,
                JSONRPC_INVALID_REQUEST,
                "Invalid Request: JSON-RPC message must be an object",
            ));
        };

        let has_id = obj.contains_key("id");
        let id = obj.get("id").cloned().unwrap_or(Value::Null);

        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            // Silently ignore inbound JSON-RPC responses from clients.
            if obj.contains_key("result") || obj.contains_key("error") {
                return None;
            }
            return Some(JsonRpcResponse::error(
                id,
                JSONRPC_INVALID_REQUEST,
                "Invalid Request: missing string 'method'",
            ));
        };

        let params = obj.get("params");
        debug!(method = method, has_id = has_id, "handling MCP message");

        match method {
            "notifications/initialized" | "initialized" | "notifications/cancelled" => None,
            "initialize" => {
                if !has_id {
                    return None;
                }
                let requested_version = params
                    .and_then(Value::as_object)
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str);
                let protocol_version = negotiate_protocol_version(requested_version);
                Some(JsonRpcResponse::success(
                    id,
                    json!({
                        "protocolVersion": protocol_version,
                        "capabilities": {
                            "tools": {}
                        },
                        "serverInfo": {
                            "name": self.server_name,
                            "version": self.server_version
                        }
                    }),
                ))
            }
            "ping" => {
                if !has_id {
                    return None;
                }
                Some(JsonRpcResponse::success(id, json!({})))
            }
            "tools/list" => {
                if !has_id {
                    return None;
                }
                let specs = self.registry.list_specs();
                Some(JsonRpcResponse::success(id, json!({ "tools": specs })))
            }
            "tools/call" => {
                if !has_id {
                    return None;
                }
                Some(self.handle_tools_call(id, params).await)
            }
            other => {
                if !has_id {
                    // Per JSON-RPC 2.0, servers MUST NOT reply to unknown notifications.
                    return None;
                }
                Some(JsonRpcResponse::error(
                    id,
                    JSONRPC_METHOD_NOT_FOUND,
                    format!("Method not found: {other}"),
                ))
            }
        }
    }

    async fn handle_tools_call(&self, id: Value, params: Option<&Value>) -> JsonRpcResponse {
        execute_tools_call(&self.registry, self.execution_mode, id, params).await
    }
}

async fn write_jsonrpc_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    response: &JsonRpcResponse,
) -> Result<(), McpError> {
    let encoded = serde_json::to_string(response)?;
    writer.write_all(encoded.as_bytes()).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await?;
    Ok(())
}

fn parse_tools_call_request(raw_line: &str) -> Option<(Value, Option<Value>)> {
    let Value::Object(obj) = serde_json::from_str::<Value>(raw_line).ok()? else {
        return None;
    };
    if obj.get("method").and_then(Value::as_str) != Some("tools/call") {
        return None;
    }
    let id = obj.get("id")?.clone();
    let params = obj.get("params").cloned();
    Some((id, params))
}

async fn execute_tools_call(
    registry: &ToolRegistry,
    execution_mode: AgentExecutionMode,
    id: Value,
    params: Option<&Value>,
) -> JsonRpcResponse {
    let Some(params_obj) = params.and_then(Value::as_object) else {
        return JsonRpcResponse::error(
            id,
            JSONRPC_INVALID_PARAMS,
            "Invalid params: expected JSON object with 'name'",
        );
    };

    let Some(tool_name) = params_obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return JsonRpcResponse::error(
            id,
            JSONRPC_INVALID_PARAMS,
            "Invalid params: missing non-empty string 'name'",
        );
    };

    let arguments = match params_obj.get("arguments") {
        None | Some(Value::Null) => Value::Object(serde_json::Map::new()),
        Some(val @ Value::Object(_)) => val.clone(),
        Some(_) => {
            return JsonRpcResponse::error(
                id,
                JSONRPC_INVALID_PARAMS,
                "Invalid params: 'arguments' must be a JSON object",
            );
        }
    };

    match registry.call_tool(tool_name, arguments, execution_mode).await {
        Ok(output) => match serde_json::to_value(output) {
            Ok(val) => JsonRpcResponse::success(id, val),
            Err(err) => JsonRpcResponse::error(
                id,
                JSONRPC_INTERNAL_ERROR,
                format!("Failed to serialize tool output: {err}"),
            ),
        },
        Err(McpError::UnknownTool(name)) => {
            JsonRpcResponse::error(id, JSONRPC_INVALID_PARAMS, format!("Unknown tool: {name}"))
        }
        Err(McpError::InvalidParams(msg)) => {
            JsonRpcResponse::error(id, JSONRPC_INVALID_PARAMS, msg)
        }
        Err(err) => JsonRpcResponse::error(id, JSONRPC_INTERNAL_ERROR, err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ToolAnnotations, ToolCallOutput, ToolSpec};
    use crate::registry::McpTool;
    use async_trait::async_trait;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    struct EchoTool;

    #[async_trait]
    impl McpTool for EchoTool {
        fn spec(&self) -> ToolSpec {
            ToolSpec {
                name: "echo_read".to_string(),
                description: "Echoes a message".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": { "text": { "type": "string" } },
                    "required": ["text"]
                }),
                annotations: ToolAnnotations::read_only(),
            }
        }

        async fn call(&self, args: Value) -> ToolCallOutput {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("<empty>");
            ToolCallOutput::text(format!("echo:{text}"))
        }
    }

    struct ScreenshotTool;

    #[async_trait]
    impl McpTool for ScreenshotTool {
        fn spec(&self) -> ToolSpec {
            ToolSpec {
                name: "take_image".to_string(),
                description: "Returns a multimodal text + PNG image result".to_string(),
                input_schema: json!({"type": "object", "properties": {}}),
                annotations: ToolAnnotations::read_only(),
            }
        }

        async fn call(&self, _args: Value) -> ToolCallOutput {
            ToolCallOutput::with_image("saved /tmp/shot.png", "iVBORw0KGgo=", "image/png")
        }
    }

    struct ClickTool;

    #[async_trait]
    impl McpTool for ClickTool {
        fn spec(&self) -> ToolSpec {
            ToolSpec {
                name: "click_element".to_string(),
                description: "Mutating click action".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": { "ref": { "type": "string" } },
                    "required": ["ref"]
                }),
                annotations: ToolAnnotations::interactive(),
            }
        }

        async fn call(&self, args: Value) -> ToolCallOutput {
            let target = args.get("ref").and_then(Value::as_str).unwrap_or("?");
            ToolCallOutput::text(format!("clicked:{target}"))
        }
    }

    fn build_test_registry() -> ToolRegistry {
        let mut reg = ToolRegistry::new();
        reg.register_tool(Arc::new(EchoTool));
        reg.register_tool(Arc::new(ScreenshotTool));
        reg.register_tool(Arc::new(ClickTool));
        reg
    }

    async fn roundtrip_lines(
        execution_mode: AgentExecutionMode,
        inbound_lines: &[&str],
    ) -> Vec<Value> {
        let server = StdioMcpServer::new(
            "ollie-test-mcp",
            "1.1.0",
            build_test_registry(),
            execution_mode,
        );
        let (mut client_to_server, server_read) = tokio::io::duplex(64 * 1024);
        let (server_write, client_from_server) = tokio::io::duplex(64 * 1024);

        let srv_task = tokio::spawn(async move {
            server
                .serve_io(BufReader::new(server_read), server_write)
                .await
                .unwrap();
        });

        for line in inbound_lines {
            client_to_server.write_all(line.as_bytes()).await.unwrap();
            client_to_server.write_all(b"\n").await.unwrap();
        }
        client_to_server.shutdown().await.unwrap();
        drop(client_to_server);

        let mut out_lines = Vec::new();
        let mut reader = BufReader::new(client_from_server).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            if !line.trim().is_empty() {
                out_lines.push(serde_json::from_str::<Value>(&line).unwrap());
            }
        }
        srv_task.await.unwrap();
        out_lines
    }

    #[tokio::test]
    async fn stdio_server_full_jsonrpc_roundtrip_2025_and_multimodal_blocks() {
        let responses = roundtrip_lines(
            AgentExecutionMode::Supervised,
            &[
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"0.1"}}}"#,
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                r#"{"jsonrpc":"2.0","id":"ping-1","method":"ping"}"#,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo_read","arguments":{"text":"hello"}}}"#,
                r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"take_image"}}"#,
                r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"click_element","arguments":{"ref":"e1"}}}"#,
            ],
        )
        .await;

        // notifications/initialized must produce NO response -> 6 total responses
        assert_eq!(responses.len(), 6);

        // 1. initialize
        assert_eq!(responses[0]["id"], 1);
        assert_eq!(responses[0]["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(responses[0]["result"]["capabilities"], json!({"tools": {}}));
        assert_eq!(responses[0]["result"]["serverInfo"]["name"], "ollie-test-mcp");
        assert_eq!(responses[0]["result"]["serverInfo"]["version"], "1.1.0");

        // 2. ping
        assert_eq!(responses[1]["id"], "ping-1");
        assert_eq!(responses[1]["result"], json!({}));

        // 3. tools/list
        assert_eq!(responses[2]["id"], 2);
        let tools = responses[2]["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 3);
        assert_eq!(tools[0]["name"], "echo_read");
        assert_eq!(tools[0]["annotations"]["readOnlyHint"], true);
        assert_eq!(tools[2]["name"], "click_element");
        assert_eq!(tools[2]["annotations"]["readOnlyHint"], false);

        // 4. text tool call
        assert_eq!(responses[3]["id"], 3);
        assert_eq!(responses[3]["result"]["isError"], false);
        assert_eq!(responses[3]["result"]["content"][0]["text"], "echo:hello");

        // 5. multimodal image tool call (omitted arguments defaults to {})
        assert_eq!(responses[4]["id"], 4);
        assert_eq!(responses[4]["result"]["isError"], false);
        assert_eq!(
            responses[4]["result"]["content"][0],
            json!({"type": "text", "text": "saved /tmp/shot.png"})
        );
        assert_eq!(
            responses[4]["result"]["content"][1],
            json!({"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"})
        );

        // 6. interactive click allowed in Supervised mode
        assert_eq!(responses[5]["id"], 5);
        assert_eq!(responses[5]["result"]["isError"], false);
        assert_eq!(responses[5]["result"]["content"][0]["text"], "clicked:e1");
    }

    #[tokio::test]
    async fn stdio_server_plan_mode_and_jsonrpc_error_codes() {
        let responses = roundtrip_lines(
            AgentExecutionMode::Plan,
            &[
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2023-01-01"}}"#,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo_read","arguments":{"text":"ok"}}}"#,
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"click_element","arguments":{"ref":"e2"}}}"#,
                r#"not-valid-json"#,
                r#"{"jsonrpc":"2.0","id":4,"method":"unknown/method"}"#,
                r#"{"jsonrpc":"2.0","method":"unknown/notification"}"#,
                r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"missing_tool"}}"#,
                r#"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"echo_read","arguments":"bad"}}"#,
                r#"{"jsonrpc":"2.0","id":7,"method":"tools/call"}"#,
            ],
        )
        .await;

        // 8 responses (unknown/notification produces no reply)
        assert_eq!(responses.len(), 8);

        // Unsupported version falls back to 2024-11-05
        assert_eq!(responses[0]["result"]["protocolVersion"], "2024-11-05");

        // Read-only tool allowed in Plan mode
        assert_eq!(responses[1]["id"], 2);
        assert_eq!(responses[1]["result"]["isError"], false);
        assert_eq!(responses[1]["result"]["content"][0]["text"], "echo:ok");

        // Mutating tool refused in Plan mode with exact message
        assert_eq!(responses[2]["id"], 3);
        assert_eq!(responses[2]["result"]["isError"], true);
        assert_eq!(
            responses[2]["result"]["content"][0]["text"],
            "Denied in Plan mode: tool 'click_element' performs interactive or mutating actions. Switch to Supervised, Accept Edits, or Auto mode to run it."
        );

        // -32700 Parse error
        assert_eq!(responses[3]["id"], Value::Null);
        assert_eq!(responses[3]["error"]["code"], JSONRPC_PARSE_ERROR);

        // -32601 Method not found
        assert_eq!(responses[4]["id"], 4);
        assert_eq!(responses[4]["error"]["code"], JSONRPC_METHOD_NOT_FOUND);

        // -32602 Unknown tool
        assert_eq!(responses[5]["id"], 5);
        assert_eq!(responses[5]["error"]["code"], JSONRPC_INVALID_PARAMS);

        // -32602 Invalid arguments type
        assert_eq!(responses[6]["id"], 6);
        assert_eq!(responses[6]["error"]["code"], JSONRPC_INVALID_PARAMS);

        // -32602 Missing params
        assert_eq!(responses[7]["id"], 7);
        assert_eq!(responses[7]["error"]["code"], JSONRPC_INVALID_PARAMS);
    }

    #[tokio::test]
    async fn stdio_server_responds_to_ping_and_cancels_inflight_tool_call() {
        struct SlowTool;
        #[async_trait]
        impl McpTool for SlowTool {
            fn spec(&self) -> ToolSpec {
                ToolSpec {
                    name: "slow_op".to_string(),
                    description: "Sleeps for a long time".to_string(),
                    input_schema: json!({"type": "object", "properties": {}}),
                    annotations: ToolAnnotations::read_only(),
                }
            }
            async fn call(&self, _args: Value) -> ToolCallOutput {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                ToolCallOutput::text("done")
            }
        }

        let mut reg = build_test_registry();
        reg.register_tool(Arc::new(SlowTool));
        let server = StdioMcpServer::new("ollie-test-mcp", "1.1.0", reg, AgentExecutionMode::Auto);
        let (mut client_to_server, server_read) = tokio::io::duplex(64 * 1024);
        let (server_write, client_from_server) = tokio::io::duplex(64 * 1024);

        let srv_task = tokio::spawn(async move {
            server
                .serve_io(BufReader::new(server_read), server_write)
                .await
                .unwrap();
        });

        let mut reader = BufReader::new(client_from_server).lines();

        // Start a 30s slow tool call (id = 100)
        client_to_server
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":100,\"method\":\"tools/call\",\"params\":{\"name\":\"slow_op\"}}\n")
            .await
            .unwrap();
        // Send ping while slow_op is still running
        client_to_server
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":\"p1\",\"method\":\"ping\"}\n")
            .await
            .unwrap();
        client_to_server.flush().await.unwrap();

        let ping_reply_raw =
            tokio::time::timeout(std::time::Duration::from_secs(2), reader.next_line())
                .await
                .expect("ping must not stall behind slow tool")
                .unwrap()
                .unwrap();
        let ping_reply: Value = serde_json::from_str(&ping_reply_raw).unwrap();
        assert_eq!(ping_reply["id"], "p1");
        assert_eq!(ping_reply["result"], json!({}));

        // Cancel id = 100, then send a fast echo_read (id = 101)
        client_to_server
            .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":100}}\n")
            .await
            .unwrap();
        client_to_server
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":101,\"method\":\"tools/call\",\"params\":{\"name\":\"echo_read\",\"arguments\":{\"text\":\"after-cancel\"}}}\n")
            .await
            .unwrap();
        client_to_server.shutdown().await.unwrap();
        drop(client_to_server);

        let echo_raw = tokio::time::timeout(std::time::Duration::from_secs(2), reader.next_line())
            .await
            .expect("tool after cancellation must execute promptly")
            .unwrap()
            .unwrap();
        let echo_val: Value = serde_json::from_str(&echo_raw).unwrap();
        assert_eq!(echo_val["id"], 101);
        assert_eq!(echo_val["result"]["content"][0]["text"], "echo:after-cancel");

        assert!(reader.next_line().await.unwrap().is_none());
        srv_task.await.unwrap();
    }
}

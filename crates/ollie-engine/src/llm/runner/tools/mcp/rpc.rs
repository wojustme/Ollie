//! Newline-delimited JSON-RPC. No server-initiated model calls, filesystem
//! roots, or user prompts. Transport errors never include server-controlled data.
use super::{Result, LIMIT, PROTOCOL, UNAVAILABLE};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
};

const MAX_FRAME: usize = 1024 * 1024;
const MAX_TOTAL: usize = 4 * MAX_FRAME;
const MAX_MESSAGES: usize = 256;
const IO: &str = "MCP transport closed unexpectedly.";
const RPC_ERROR: &str = "MCP server rejected the request. Details withheld.";

pub(super) struct Client {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    id: u32,
    bytes: usize,
    messages: usize,
}

impl Client {
    pub(super) async fn initialize(child: &mut Child) -> Result<Self> {
        let mut client = Self {
            input: child.stdin.take().ok_or(UNAVAILABLE)?,
            output: BufReader::new(child.stdout.take().ok_or(UNAVAILABLE)?),
            id: 0,
            bytes: 0,
            messages: 0,
        };
        let hello = client
            .request(
                "initialize",
                json!({
                    "protocolVersion":ollie_mcp::MCP_PROTOCOL_VERSION_2025_06_18,
                    "capabilities":{},
                    "clientInfo":{"name":"ollie","version":env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        let version = hello["protocolVersion"].as_str().ok_or(PROTOCOL)?;
        if !ollie_mcp::SUPPORTED_PROTOCOL_VERSIONS.contains(&version)
            || !hello["capabilities"]["tools"].is_object()
        {
            return Err(PROTOCOL);
        }
        client
            .send(json!({"jsonrpc":"2.0", "method":"notifications/initialized"}))
            .await?;
        Ok(client)
    }

    async fn send(&mut self, frame: Value) -> Result<()> {
        let mut line = frame.to_string();
        line.push('\n');
        self.input
            .write_all(line.as_bytes())
            .await
            .map_err(|_| IO)?;
        self.input.flush().await.map_err(|_| IO)
    }

    async fn read(&mut self) -> Result<Value> {
        if self.messages >= MAX_MESSAGES || self.bytes >= MAX_TOTAL {
            return Err(LIMIT);
        }
        self.messages += 1;
        let budget = MAX_FRAME.min(MAX_TOTAL - self.bytes);
        let mut line = Vec::new();
        // A malicious or broken server may never write a newline.
        let count = (&mut self.output)
            .take(budget as u64 + 1)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| IO)?;
        if count > budget {
            return Err(LIMIT);
        }
        if line.last() != Some(&b'\n') {
            return Err(IO);
        }
        self.bytes += count;
        let frame: Value = serde_json::from_slice(&line).map_err(|_| PROTOCOL)?;
        if frame["jsonrpc"] != "2.0" {
            return Err(PROTOCOL);
        }
        Ok(frame)
    }

    pub(super) async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.id += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params}))
            .await?;
        loop {
            let mut frame = self.read().await?;
            if let Some(request) = frame.get("method") {
                let method = request.as_str().ok_or(PROTOCOL)?;
                if frame.get("result").is_some() || frame.get("error").is_some() {
                    return Err(PROTOCOL);
                }
                let Some(id) = frame.get("id") else {
                    continue; // Notification. Never echo raw logs into the model.
                };
                if !id.is_i64() && !id.as_str().is_some_and(|s| s.len() <= 256) {
                    return Err(PROTOCOL);
                }
                let reply = if method == "ping" {
                    json!({"jsonrpc":"2.0","id":id,"result":{}})
                } else {
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})
                };
                self.send(reply).await?;
                continue;
            }
            if frame["id"] != self.id {
                return Err(PROTOCOL);
            }
            if frame.get("error").is_some() {
                return Err(RPC_ERROR);
            }
            if !frame["result"].is_object() {
                return Err(PROTOCOL);
            }
            return Ok(frame["result"].take());
        }
    }
}

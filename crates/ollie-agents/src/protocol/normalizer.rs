//! Unified line-level protocol event normalizer for Codex App-Server, ACP v1,
//! Claude Code `stream-json`, DSH Headless `--json`, and plain-text fallback output.

mod codex_tools;

use ollie_core::{PlanItem, PlanItemStatus, QuestionOption, TokenUsage, ToolCallStatus};
use serde_json::Value;
use uuid::Uuid;

use super::{
    extract_text_content, extract_usage_from_value, is_rate_limit_message, summarize_tool_input,
    truncate_text, ApprovalOptionHint, ApprovalOptionKind,
};

/// Normalized intermediate protocol event extracted from a single CLI output line.
#[derive(Debug, Clone)]
pub enum ParsedProtocolEvent {
    SessionReady {
        session_ref: String,
    },
    TextDelta {
        text: String,
        is_message_snapshot: bool,
    },
    ReasoningDelta {
        text: String,
        is_message_snapshot: bool,
    },
    ToolStarted {
        call_id: String,
        parent_call_id: Option<String>,
        tool_name: String,
        summary: String,
    },
    ToolOutputDelta {
        call_id: String,
        text: String,
        stream: String,
    },
    ToolCompleted {
        call_id: String,
        tool_name: String,
        summary: Option<String>,
        output_preview: String,
        status: ToolCallStatus,
        files_read: Vec<String>,
        files_modified: Vec<String>,
        command_run: Option<String>,
    },
    PlanUpdated {
        plan_items: Vec<PlanItem>,
    },
    Usage {
        usage: TokenUsage,
    },
    PermissionRequest {
        request_id: String,
        rpc_id: Option<Value>,
        frame_type: String,
        tool_name: String,
        summary: String,
        detail: Value,
        options: Vec<ApprovalOptionHint>,
    },
    QuestionRequest {
        request_id: String,
        rpc_id: Option<Value>,
        frame_type: String,
        prompt: String,
        options: Vec<QuestionOption>,
        allow_multiple: bool,
        allow_free_text: bool,
        detail: Value,
    },
    FinalAnswer {
        text: String,
        session_ref: Option<String>,
        usage: Option<TokenUsage>,
    },
    RateLimited {
        message: String,
        reset_at: Option<String>,
    },
    Error {
        message: String,
    },
}

/// Parses a single stdout line (JSON-RPC, NDJSON, or plain-text fallback) into zero or more events.
pub fn parse_protocol_line(line: &str) -> Vec<ParsedProtocolEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(map)) => parse_json_object(&map),
        _ => vec![ParsedProtocolEvent::TextDelta {
            text: format!("{line}\n"),
            is_message_snapshot: false,
        }],
    }
}

/// Parses a JSON protocol object (already deserialized) into zero or more normalized events.
pub fn parse_json_object(obj: &serde_json::Map<String, Value>) -> Vec<ParsedProtocolEvent> {
    if let Some(method) = obj.get("method").and_then(Value::as_str) {
        return parse_jsonrpc_frame(method, obj);
    }

    let frame_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    parse_typed_frame(frame_type, obj)
}

fn parse_jsonrpc_frame(
    method: &str,
    obj: &serde_json::Map<String, Value>,
) -> Vec<ParsedProtocolEvent> {
    let empty = serde_json::Map::new();
    let params = obj
        .get("params")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let rpc_id = obj.get("id").cloned();

    match method {
        "session/ready" | "thread/started" => {
            let ref_id = str_field(params, "sessionId")
                .or_else(|| str_field(params, "threadId"))
                .or_else(|| {
                    params
                        .get("thread")
                        .and_then(Value::as_object)
                        .and_then(|t| str_field(t, "id"))
                })
                .or_else(|| str_field(params, "id"));
            ref_id
                .map(|s| vec![ParsedProtocolEvent::SessionReady { session_ref: s }])
                .unwrap_or_default()
        }
        "session/update" => parse_acp_session_update(params),
        "item/commandExecution/outputDelta" | "tool/outputDelta" => {
            let call_id = str_field(params, "itemId")
                .or_else(|| str_field(params, "callId"))
                .or_else(|| str_field(params, "id"))
                .unwrap_or_default();
            let text = str_field(params, "delta")
                .or_else(|| str_field(params, "text"))
                .unwrap_or_default();
            let stream = match params.get("stream").and_then(Value::as_str) {
                Some("stderr") => "stderr".to_string(),
                _ => "stdout".to_string(),
            };
            if !call_id.is_empty() && !text.is_empty() {
                vec![ParsedProtocolEvent::ToolOutputDelta {
                    call_id,
                    text,
                    stream,
                }]
            } else {
                Vec::new()
            }
        }
        "turn/plan/updated" | "plan/updated" => {
            let raw = params
                .get("plan")
                .or_else(|| params.get("steps"))
                .or_else(|| params.get("entries"));
            let items = raw.map(normalize_plan_items).unwrap_or_default();
            if items.is_empty() {
                Vec::new()
            } else {
                vec![ParsedProtocolEvent::PlanUpdated { plan_items: items }]
            }
        }
        "item/tool/requestUserInput" | "session/request_user_input" => {
            let req_id = rpc_id
                .as_ref()
                .map(value_to_id_string)
                .or_else(|| str_field(params, "requestId"))
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            if let Some((prompt, options, allow_multiple, allow_free_text)) =
                extract_question_payload(params)
            {
                vec![ParsedProtocolEvent::QuestionRequest {
                    request_id: req_id,
                    rpc_id,
                    frame_type: "jsonrpc".to_string(),
                    prompt,
                    options,
                    allow_multiple,
                    allow_free_text,
                    detail: Value::Object(params.clone()),
                }]
            } else {
                Vec::new()
            }
        }
        "item/agentMessage/delta" | "text/delta" => {
            let delta = str_field(params, "delta")
                .or_else(|| str_field(params, "text"))
                .unwrap_or_default();
            if delta.is_empty() {
                Vec::new()
            } else {
                vec![ParsedProtocolEvent::TextDelta {
                    text: delta,
                    is_message_snapshot: false,
                }]
            }
        }
        "item/reasoning/textDelta"
        | "item/reasoning/delta"
        | "item/reasoning/summaryTextDelta"
        | "thinking/delta" => {
            let delta = str_field(params, "delta")
                .or_else(|| str_field(params, "text"))
                .unwrap_or_default();
            if delta.is_empty() {
                Vec::new()
            } else {
                vec![ParsedProtocolEvent::ReasoningDelta {
                    text: delta,
                    is_message_snapshot: false,
                }]
            }
        }
        "item/started" | "tool/started" => {
            let item = params.get("item").and_then(Value::as_object);
            if let Some(it) = item {
                let it_type = it.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(it_type, "userMessage" | "agentMessage" | "reasoning") {
                    return Vec::new();
                }
            }
            let call_id = str_field(params, "callId")
                .or_else(|| item.and_then(|it| str_field(it, "id")))
                .or_else(|| str_field(params, "id"))
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let tool_name = extract_codex_tool_name(params, item);
            let summary = extract_codex_tool_summary(params, item);
            let parent_call_id = extract_parent_call_id(params)
                .or_else(|| item.and_then(extract_parent_call_id));
            vec![ParsedProtocolEvent::ToolStarted {
                call_id,
                parent_call_id,
                tool_name,
                summary,
            }]
        }
        "item/completed" | "tool/completed" => parse_codex_item_completed(params),
        "item/commandExecution/requestApproval"
        | "item/fileChange/requestApproval"
        | "session/request_permission"
        | "permission/request" => {
            let tool_call = params.get("toolCall").and_then(Value::as_object);
            let options = extract_approval_options(params);
            let req_id = rpc_id
                .as_ref()
                .map(value_to_id_string)
                .or_else(|| str_field(params, "requestId"))
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let tool_name = str_field(params, "toolName")
                .or_else(|| tool_call.and_then(|tc| str_field(tc, "kind")))
                .or_else(|| str_field(params, "kind"))
                .unwrap_or_else(|| method.to_string());
            let summary = str_field(params, "command")
                .or_else(|| tool_call.and_then(|tc| str_field(tc, "title")))
                .or_else(|| str_field(params, "reason"))
                .or_else(|| str_field(params, "targetSummary"))
                .or_else(|| str_field(params, "description"))
                .unwrap_or_else(|| "Tool execution".to_string());
            vec![ParsedProtocolEvent::PermissionRequest {
                request_id: req_id,
                rpc_id,
                frame_type: "jsonrpc".to_string(),
                tool_name,
                summary: truncate_text(&summary, 200),
                detail: Value::Object(params.clone()),
                options,
            }]
        }
        "turn/completed" | "session/completed" => {
            let turn_obj = params.get("turn").and_then(Value::as_object);
            let turn_err = turn_obj
                .and_then(|t| t.get("error"))
                .and_then(Value::as_object);
            let failed_status = turn_obj
                .and_then(|t| t.get("status"))
                .and_then(Value::as_str)
                == Some("failed");
            if failed_status || turn_err.is_some() {
                let msg = turn_err
                    .and_then(|e| str_field(e, "message"))
                    .unwrap_or_else(|| "Turn failed".to_string());
                if is_rate_limit_message(&msg) {
                    return vec![ParsedProtocolEvent::RateLimited {
                        message: msg,
                        reset_at: None,
                    }];
                }
                return vec![ParsedProtocolEvent::Error { message: msg }];
            }
            if let Some(text) = str_field(params, "text") {
                return vec![ParsedProtocolEvent::FinalAnswer {
                    text,
                    session_ref: None,
                    usage: None,
                }];
            }
            Vec::new()
        }
        "error" if params.get("willRetry").and_then(Value::as_bool) == Some(true) => Vec::new(),
        "error" => {
            let err_obj = params.get("error").and_then(Value::as_object);
            let msg = err_obj
                .and_then(|e| str_field(e, "message"))
                .or_else(|| str_field(params, "message"))
                .unwrap_or_else(|| "Agent protocol error".to_string());
            if is_rate_limit_message(&msg) {
                vec![ParsedProtocolEvent::RateLimited {
                    message: msg,
                    reset_at: str_field(params, "reset_at"),
                }]
            } else {
                vec![ParsedProtocolEvent::Error { message: msg }]
            }
        }
        "thread/tokenUsage/updated" => {
            let total = params
                .get("tokenUsage")
                .and_then(Value::as_object)
                .and_then(|tu| tu.get("last").or_else(|| tu.get("total")))
                .or_else(|| params.get("usage"));
            total
                .and_then(extract_usage_from_value)
                .map(|usage| vec![ParsedProtocolEvent::Usage { usage }])
                .unwrap_or_default()
        }
        _ => Vec::new(),
    }
}

fn parse_acp_session_update(params: &serde_json::Map<String, Value>) -> Vec<ParsedProtocolEvent> {
    if let Some(update) = params.get("update").and_then(Value::as_object) {
        if let Some(su) = update.get("sessionUpdate").and_then(Value::as_str) {
            return match su {
                "agent_message_chunk" => {
                    let text = update
                        .get("content")
                        .and_then(Value::as_object)
                        .and_then(|c| str_field(c, "text"))
                        .unwrap_or_default();
                    if text.is_empty() {
                        Vec::new()
                    } else {
                        vec![ParsedProtocolEvent::TextDelta {
                            text,
                            is_message_snapshot: false,
                        }]
                    }
                }
                "agent_thought_chunk" | "thought_chunk" => {
                    let text = update
                        .get("content")
                        .and_then(Value::as_object)
                        .and_then(|c| str_field(c, "text"))
                        .unwrap_or_default();
                    if text.is_empty() {
                        Vec::new()
                    } else {
                        vec![ParsedProtocolEvent::ReasoningDelta {
                            text,
                            is_message_snapshot: false,
                        }]
                    }
                }
                "tool_call" => {
                    if let Some(terminal_status) = update
                        .get("status")
                        .and_then(Value::as_str)
                        .and_then(parse_acp_terminal_tool_status)
                    {
                        vec![build_acp_tool_completed(update, terminal_status)]
                    } else {
                        let tool_name = str_field(update, "kind")
                            .or_else(|| str_field(update, "title"))
                            .unwrap_or_else(|| "tool".to_string());
                        let call_id = str_field(update, "toolCallId")
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        let summary = extract_acp_tool_summary(update);
                        let parent_call_id = extract_parent_call_id(update)
                            .or_else(|| extract_parent_call_id(params));
                        vec![ParsedProtocolEvent::ToolStarted {
                            call_id,
                            parent_call_id,
                            tool_name,
                            summary,
                        }]
                    }
                }
                "tool_call_update" => {
                    let status_str = update.get("status").and_then(Value::as_str).unwrap_or("");
                    if let Some(terminal_status) = parse_acp_terminal_tool_status(status_str) {
                        vec![build_acp_tool_completed(update, terminal_status)]
                    } else {
                        match status_str.trim().to_ascii_lowercase().as_str() {
                            "in_progress" | "in-progress" | "running" | "pending" => {
                                let text = update
                                    .get("content")
                                    .or_else(|| update.get("delta"))
                                    .or_else(|| update.get("output"))
                                    .map(extract_text_content)
                                    .unwrap_or_default();
                                if text.trim().is_empty() {
                                    Vec::new()
                                } else {
                                    vec![ParsedProtocolEvent::ToolOutputDelta {
                                        call_id: str_field(update, "toolCallId")
                                            .unwrap_or_default(),
                                        text,
                                        stream: "stdout".to_string(),
                                    }]
                                }
                            }
                            _ => Vec::new(),
                        }
                    }
                }
                "plan" => {
                    let raw = update
                        .get("entries")
                        .or_else(|| update.get("steps"))
                        .or_else(|| update.get("plan"));
                    let items = raw.map(normalize_plan_items).unwrap_or_default();
                    if items.is_empty() {
                        Vec::new()
                    } else {
                        vec![ParsedProtocolEvent::PlanUpdated { plan_items: items }]
                    }
                }
                "usage_update" => {
                    let meta_usage = update
                        .get("_meta")
                        .and_then(Value::as_object)
                        .and_then(|m| m.get("antigravity"))
                        .and_then(Value::as_object)
                        .and_then(|a| a.get("turnUsage"));
                    let raw_usage = meta_usage
                        .or_else(|| update.get("usage"))
                        .or_else(|| params.get("usage"));
                    raw_usage
                        .and_then(extract_usage_from_value)
                        .map(|usage| vec![ParsedProtocolEvent::Usage { usage }])
                        .unwrap_or_default()
                }
                _ => Vec::new(),
            };
        }
    }

    let delta = str_field(params, "delta")
        .or_else(|| str_field(params, "text"))
        .unwrap_or_default();
    if delta.is_empty() {
        Vec::new()
    } else {
        vec![ParsedProtocolEvent::TextDelta {
            text: delta,
            is_message_snapshot: false,
        }]
    }
}

fn parse_codex_item_completed(params: &serde_json::Map<String, Value>) -> Vec<ParsedProtocolEvent> {
    let item = params.get("item").and_then(Value::as_object);
    if let Some(it) = item {
        let it_type = it.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(it_type, "userMessage" | "reasoning") {
            return Vec::new();
        }
        if it_type == "agentMessage" {
            let direct = str_field(it, "text").unwrap_or_else(|| {
                it.get("content")
                    .map(extract_text_content)
                    .unwrap_or_default()
            });
            return if direct.is_empty() {
                Vec::new()
            } else {
                vec![ParsedProtocolEvent::FinalAnswer {
                    text: direct,
                    session_ref: None,
                    usage: None,
                }]
            };
        }
    }

    let call_id = str_field(params, "callId")
        .or_else(|| item.and_then(|it| str_field(it, "id")))
        .or_else(|| str_field(params, "id"))
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let tool_name = extract_codex_tool_name(params, item);
    let summary = extract_codex_tool_summary(params, item);
    let output_preview = extract_codex_tool_output(params, item);

    let command_run = params
        .get("commandRun")
        .and_then(Value::as_object)
        .and_then(|c| str_field(c, "command"))
        .or_else(|| {
            item.and_then(|it| {
                it.get("command").and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Array(arr) => {
                        let parts: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
                        if parts.is_empty() {
                            None
                        } else {
                            Some(parts.join(" "))
                        }
                    }
                    _ => None,
                })
            })
        });

    let exit_code = params
        .get("commandRun")
        .and_then(Value::as_object)
        .and_then(|c| c.get("exitCode"))
        .and_then(Value::as_i64)
        .or_else(|| {
            item.and_then(|it| it.get("exitCode"))
                .and_then(Value::as_i64)
        });

    let files_read = params
        .get("filesRead")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut files_modified: Vec<String> = params
        .get("filesChanged")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    if files_modified.is_empty() {
        if let Some(changes) = item
            .and_then(|it| it.get("changes"))
            .and_then(Value::as_array)
        {
            files_modified = changes
                .iter()
                .filter_map(|c| c.get("path").and_then(Value::as_str))
                .map(ToString::to_string)
                .collect();
        }
    }

    let item_status = item
        .and_then(|it| it.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let param_status = params.get("status").and_then(Value::as_str).unwrap_or("");
    let is_failed = matches!(item_status, "failed" | "declined")
        || matches!(param_status, "failed" | "error")
        || item
            .and_then(|it| it.get("error"))
            .is_some_and(|e| !e.is_null())
        || params.get("isError").and_then(Value::as_bool) == Some(true)
        || exit_code.is_some_and(|c| c != 0);

    let status = if item_status == "declined" {
        ToolCallStatus::Denied
    } else if is_failed {
        ToolCallStatus::Failed
    } else {
        ToolCallStatus::Completed
    };

    vec![ParsedProtocolEvent::ToolCompleted {
        call_id,
        tool_name,
        summary: if summary.is_empty() {
            None
        } else {
            Some(summary)
        },
        output_preview: truncate_text(&output_preview, 1024),
        status,
        files_read,
        files_modified,
        command_run,
    }]
}

fn parse_typed_frame(
    frame_type: &str,
    obj: &serde_json::Map<String, Value>,
) -> Vec<ParsedProtocolEvent> {
    match frame_type {
        // Claude `--include-partial-messages` SSE wrapper
        "stream_event" => {
            if let Some(inner) = obj.get("event").and_then(Value::as_object) {
                let outer_parent = extract_parent_call_id(obj);
                let mut evs = parse_json_object(inner);
                if let Some(parent) = outer_parent {
                    for ev in &mut evs {
                        if let ParsedProtocolEvent::ToolStarted { parent_call_id, .. } = ev {
                            if parent_call_id.is_none() {
                                *parent_call_id = Some(parent.clone());
                            }
                        }
                    }
                }
                return evs;
            }
            Vec::new()
        }
        "system" => str_field(obj, "session_id")
            .map(|session_ref| vec![ParsedProtocolEvent::SessionReady { session_ref }])
            .unwrap_or_default(),
        "session" => str_field(obj, "sessionId")
            .or_else(|| str_field(obj, "session_id"))
            .map(|session_ref| vec![ParsedProtocolEvent::SessionReady { session_ref }])
            .unwrap_or_default(),
        "content_block_start" => {
            if let Some(block) = obj.get("content_block").and_then(Value::as_object) {
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    let tool_name = str_field(block, "name").unwrap_or_else(|| "tool".to_string());
                    let summary = block
                        .get("input")
                        .map(|inp| summarize_tool_input(&tool_name, inp))
                        .unwrap_or_default();
                    return vec![ParsedProtocolEvent::ToolStarted {
                        call_id: str_field(block, "id")
                            .unwrap_or_else(|| Uuid::new_v4().to_string()),
                        parent_call_id: extract_parent_call_id(block)
                            .or_else(|| extract_parent_call_id(obj)),
                        tool_name,
                        summary,
                    }];
                }
            }
            Vec::new()
        }
        "content_block_delta" => {
            if let Some(delta) = obj.get("delta").and_then(Value::as_object) {
                let dtype = delta.get("type").and_then(Value::as_str).unwrap_or("");
                if dtype == "text_delta" {
                    if let Some(text) = str_field(delta, "text") {
                        return vec![ParsedProtocolEvent::TextDelta {
                            text,
                            is_message_snapshot: false,
                        }];
                    }
                } else if dtype == "thinking_delta" {
                    if let Some(text) = str_field(delta, "thinking") {
                        return vec![ParsedProtocolEvent::ReasoningDelta {
                            text,
                            is_message_snapshot: false,
                        }];
                    }
                }
            }
            Vec::new()
        }
        "message_delta" => obj
            .get("usage")
            .and_then(extract_usage_from_value)
            .map(|usage| vec![ParsedProtocolEvent::Usage { usage }])
            .unwrap_or_default(),
        "assistant" => {
            let msg = obj.get("message").and_then(Value::as_object).unwrap_or(obj);
            let mut events = Vec::new();
            if let Some(content) = msg.get("content").and_then(Value::as_array) {
                for block in content {
                    let Some(b) = block.as_object() else {
                        continue;
                    };
                    match b.get("type").and_then(Value::as_str).unwrap_or("") {
                        "thinking" => {
                            if let Some(t) = str_field(b, "thinking") {
                                if !t.is_empty() {
                                    events.push(ParsedProtocolEvent::ReasoningDelta {
                                        text: t,
                                        is_message_snapshot: true,
                                    });
                                }
                            }
                        }
                        "text" => {
                            if let Some(t) = str_field(b, "text") {
                                if !t.is_empty() {
                                    events.push(ParsedProtocolEvent::TextDelta {
                                        text: t,
                                        is_message_snapshot: true,
                                    });
                                }
                            }
                        }
                        "tool_use" => {
                            let tool_name =
                                str_field(b, "name").unwrap_or_else(|| "tool".to_string());
                            let summary = b
                                .get("input")
                                .map(|inp| summarize_tool_input(&tool_name, inp))
                                .unwrap_or_default();
                            events.push(ParsedProtocolEvent::ToolStarted {
                                call_id: str_field(b, "id")
                                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
                                parent_call_id: extract_parent_call_id(b)
                                    .or_else(|| extract_parent_call_id(obj)),
                                tool_name: tool_name.clone(),
                                summary,
                            });
                            if matches!(
                                tool_name.as_str(),
                                "TodoWrite" | "update_plan" | ollie_core::TOOL_UPDATE_PLAN
                            ) {
                                if let Some(inp) = b.get("input").and_then(Value::as_object) {
                                    let raw = inp
                                        .get("todos")
                                        .or_else(|| inp.get("plan"))
                                        .or_else(|| inp.get("steps"));
                                    if let Some(items) = raw.map(normalize_plan_items) {
                                        if !items.is_empty() {
                                            events.push(ParsedProtocolEvent::PlanUpdated {
                                                plan_items: items,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            if let Some(usage) = msg
                .get("usage")
                .or_else(|| obj.get("usage"))
                .and_then(extract_usage_from_value)
            {
                events.push(ParsedProtocolEvent::Usage { usage });
            }
            events
        }
        "user" => {
            let msg = obj.get("message").and_then(Value::as_object).unwrap_or(obj);
            let mut events = Vec::new();
            if let Some(content) = msg.get("content").and_then(Value::as_array) {
                for block in content {
                    let Some(b) = block.as_object() else {
                        continue;
                    };
                    if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let is_err = b.get("is_error").and_then(Value::as_bool).unwrap_or(false)
                            || b.get("isError").and_then(Value::as_bool).unwrap_or(false);
                        let preview = b
                            .get("content")
                            .or_else(|| b.get("output"))
                            .or_else(|| b.get("result"))
                            .map(extract_text_content)
                            .unwrap_or_default();
                        events.push(ParsedProtocolEvent::ToolCompleted {
                            call_id: str_field(b, "tool_use_id")
                                .or_else(|| str_field(b, "callId"))
                                .or_else(|| str_field(b, "id"))
                                .unwrap_or_else(|| Uuid::new_v4().to_string()),
                            tool_name: str_field(b, "name")
                                .or_else(|| str_field(b, "tool_name"))
                                .unwrap_or_default(),
                            summary: None,
                            output_preview: truncate_text(&preview, 1024),
                            status: if is_err {
                                ToolCallStatus::Failed
                            } else {
                                ToolCallStatus::Completed
                            },
                            files_read: Vec::new(),
                            files_modified: Vec::new(),
                            command_run: None,
                        });
                    }
                }
            }
            events
        }
        "tool_use" | "tool_call" => {
            let tool_name = str_field(obj, "name")
                .or_else(|| str_field(obj, "tool"))
                .or_else(|| str_field(obj, "tool_name"))
                .unwrap_or_else(|| "tool".to_string());
            let summary = str_field(obj, "summary").unwrap_or_else(|| {
                obj.get("input")
                    .or_else(|| obj.get("arguments"))
                    .map(|inp| summarize_tool_input(&tool_name, inp))
                    .unwrap_or_default()
            });
            vec![ParsedProtocolEvent::ToolStarted {
                call_id: str_field(obj, "id")
                    .or_else(|| str_field(obj, "callId"))
                    .or_else(|| str_field(obj, "call_id"))
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
                parent_call_id: extract_parent_call_id(obj),
                tool_name,
                summary: truncate_text(&summary, 160),
            }]
        }
        "tool_result" => {
            let is_err = obj
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || obj.get("isError").and_then(Value::as_bool).unwrap_or(false)
                || matches!(
                    obj.get("status").and_then(Value::as_str),
                    Some("error" | "failed")
                )
                || obj.get("error").is_some_and(|e| !e.is_null());
            let preview = obj
                .get("error")
                .filter(|e| !e.is_null())
                .or_else(|| obj.get("content"))
                .or_else(|| obj.get("result"))
                .or_else(|| obj.get("output"))
                .map(extract_text_content)
                .unwrap_or_default();
            vec![ParsedProtocolEvent::ToolCompleted {
                call_id: str_field(obj, "tool_use_id")
                    .or_else(|| str_field(obj, "callId"))
                    .or_else(|| str_field(obj, "call_id"))
                    .or_else(|| str_field(obj, "id"))
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
                tool_name: str_field(obj, "name")
                    .or_else(|| str_field(obj, "tool"))
                    .or_else(|| str_field(obj, "tool_name"))
                    .or_else(|| str_field(obj, "toolName"))
                    .unwrap_or_default(),
                summary: str_field(obj, "summary").map(|s| truncate_text(&s, 160)),
                output_preview: truncate_text(&preview, 1024),
                status: if is_err {
                    ToolCallStatus::Failed
                } else {
                    ToolCallStatus::Completed
                },
                files_read: Vec::new(),
                files_modified: Vec::new(),
                command_run: None,
            }]
        }
        // DSH Headless `--json` frames
        "thinking" => str_field(obj, "text")
            .filter(|t| !t.is_empty())
            .map(|text| {
                vec![ParsedProtocolEvent::ReasoningDelta {
                    text,
                    is_message_snapshot: false,
                }]
            })
            .unwrap_or_default(),
        "text" => str_field(obj, "text")
            .filter(|t| !t.is_empty())
            .map(|text| {
                vec![ParsedProtocolEvent::TextDelta {
                    text,
                    is_message_snapshot: false,
                }]
            })
            .unwrap_or_default(),
        "status" => obj
            .get("usage")
            .and_then(extract_usage_from_value)
            .map(|usage| vec![ParsedProtocolEvent::Usage { usage }])
            .unwrap_or_default(),
        "final" => vec![ParsedProtocolEvent::FinalAnswer {
            text: str_field(obj, "text").unwrap_or_default(),
            session_ref: str_field(obj, "sessionId").or_else(|| str_field(obj, "session_id")),
            usage: obj.get("usage").and_then(extract_usage_from_value),
        }],
        "control_request" | "permission_request" => {
            let req = obj.get("request").and_then(Value::as_object).unwrap_or(obj);
            let tool_name = str_field(req, "tool_name")
                .or_else(|| str_field(req, "toolName"))
                .or_else(|| str_field(req, "tool"))
                .or_else(|| str_field(obj, "tool_name"))
                .or_else(|| str_field(obj, "toolName"))
                .or_else(|| str_field(obj, "tool"))
                .unwrap_or_else(|| "tool".to_string());
            let req_id = str_field(obj, "request_id")
                .or_else(|| str_field(obj, "requestId"))
                .or_else(|| str_field(req, "request_id"))
                .or_else(|| str_field(req, "requestId"))
                .or_else(|| str_field(obj, "id"))
                .or_else(|| str_field(req, "id"))
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let tool_input = req
                .get("input")
                .or_else(|| req.get("arguments"))
                .or_else(|| obj.get("input"))
                .or_else(|| obj.get("arguments"));

            // Claude Code `AskUserQuestion` control frame
            if tool_name == "AskUserQuestion"
                || req.get("subtype").and_then(Value::as_str) == Some("ask_user_question")
            {
                if let Some(inp_obj) = tool_input.and_then(Value::as_object) {
                    if let Some((prompt, options, allow_multiple, allow_free_text)) =
                        extract_question_payload(inp_obj)
                    {
                        return vec![ParsedProtocolEvent::QuestionRequest {
                            request_id: req_id,
                            rpc_id: None,
                            frame_type: frame_type.to_string(),
                            prompt,
                            options,
                            allow_multiple,
                            allow_free_text,
                            detail: Value::Object(req.clone()),
                        }];
                    }
                }
            }

            let summary = str_field(req, "summary")
                .or_else(|| str_field(req, "command"))
                .or_else(|| tool_input.map(|inp| summarize_tool_input(&tool_name, inp)))
                .unwrap_or_else(|| tool_name.clone());

            vec![ParsedProtocolEvent::PermissionRequest {
                request_id: req_id,
                rpc_id: None,
                frame_type: frame_type.to_string(),
                tool_name,
                summary: truncate_text(&summary, 200),
                detail: Value::Object(req.clone()),
                options: Vec::new(),
            }]
        }
        "result" => {
            let is_error = obj
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let result_text = str_field(obj, "result").unwrap_or_default();
            if is_error && is_rate_limit_message(&result_text) {
                return vec![ParsedProtocolEvent::RateLimited {
                    message: result_text,
                    reset_at: str_field(obj, "reset_at"),
                }];
            }
            if is_error {
                return vec![ParsedProtocolEvent::Error {
                    message: if result_text.is_empty() {
                        "Agent returned error result".to_string()
                    } else {
                        result_text
                    },
                }];
            }
            let usage = obj.get("usage").and_then(extract_usage_from_value);
            let session_ref = str_field(obj, "session_id");
            vec![ParsedProtocolEvent::FinalAnswer {
                text: result_text,
                session_ref,
                usage,
            }]
        }
        "error" => {
            let msg = obj
                .get("error")
                .and_then(Value::as_object)
                .and_then(|e| str_field(e, "message"))
                .or_else(|| str_field(obj, "message"))
                .unwrap_or_else(|| "Unknown agent error".to_string());
            if is_rate_limit_message(&msg) {
                vec![ParsedProtocolEvent::RateLimited {
                    message: msg,
                    reset_at: str_field(obj, "reset_at"),
                }]
            } else {
                vec![ParsedProtocolEvent::Error { message: msg }]
            }
        }
        _ => Vec::new(),
    }
}

fn str_field(map: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(Value::as_str)
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

fn extract_parent_call_id(map: &serde_json::Map<String, Value>) -> Option<String> {
    str_field(map, "parent_tool_use_id")
        .or_else(|| str_field(map, "parentToolCallId"))
        .or_else(|| str_field(map, "parent_tool_call_id"))
        .or_else(|| str_field(map, "parentCallId"))
        .or_else(|| str_field(map, "parent_call_id"))
        .or_else(|| {
            map.get("_meta").and_then(Value::as_object).and_then(|meta| {
                str_field(meta, "parentToolCallId")
                    .or_else(|| str_field(meta, "parent_tool_call_id"))
                    .or_else(|| str_field(meta, "parentCallId"))
                    .or_else(|| {
                        meta.get("dsh")
                            .and_then(Value::as_object)
                            .and_then(|dsh| {
                                str_field(dsh, "parentToolCallId")
                                    .or_else(|| str_field(dsh, "parent_tool_call_id"))
                            })
                    })
            })
        })
}

fn value_to_id_string(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn normalize_plan_items(raw: &Value) -> Vec<PlanItem> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let Some(rec) = item.as_object() else {
            continue;
        };
        let title = str_field(rec, "content")
            .or_else(|| str_field(rec, "step"))
            .or_else(|| str_field(rec, "title"))
            .or_else(|| str_field(rec, "text"))
            .or_else(|| str_field(rec, "description"))
            .unwrap_or_default();
        if title.trim().is_empty() {
            continue;
        }
        let id = str_field(rec, "id").unwrap_or_else(|| format!("step_{}", idx + 1));
        let raw_status = rec
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let status = match raw_status.as_str() {
            "completed" | "done" | "finished" => PlanItemStatus::Completed,
            "in_progress" | "in-progress" | "running" | "active" => PlanItemStatus::InProgress,
            _ => PlanItemStatus::Pending,
        };
        out.push(PlanItem {
            id,
            title: title.trim().to_string(),
            status,
        });
    }
    out
}

fn extract_approval_options(params: &serde_json::Map<String, Value>) -> Vec<ApprovalOptionHint> {
    let Some(raw_opts) = params.get("options").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in raw_opts {
        let Some(o) = raw.as_object() else {
            continue;
        };
        let Some(option_id) = str_field(o, "optionId").or_else(|| str_field(o, "id")) else {
            continue;
        };
        let label = str_field(o, "name")
            .or_else(|| str_field(o, "label"))
            .or_else(|| str_field(o, "title"))
            .unwrap_or_else(|| option_id.clone());
        let raw_kind = o
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let kind = match raw_kind.as_str() {
            "allow_once" | "allow" => ApprovalOptionKind::AllowOnce,
            "allow_always" => ApprovalOptionKind::AllowAlways,
            "reject_once" | "reject" | "deny" => ApprovalOptionKind::Deny,
            "reject_always" => ApprovalOptionKind::RejectAlways,
            _ => ApprovalOptionKind::Other,
        };
        out.push(ApprovalOptionHint {
            option_id,
            label,
            kind,
        });
    }
    out
}

pub(super) fn extract_question_payload(
    params: &serde_json::Map<String, Value>,
) -> Option<(String, Vec<QuestionOption>, bool, bool)> {
    if let Some(arr) = params.get("questions").and_then(Value::as_array) {
        let mut prompts = Vec::new();
        let mut options = Vec::new();
        let mut allow_multiple = false;
        for (idx, item) in arr.iter().enumerate() {
            let Some(rec) = item.as_object() else {
                continue;
            };
            let q = str_field(rec, "question")
                .or_else(|| str_field(rec, "prompt"))
                .or_else(|| str_field(rec, "text"))
                .unwrap_or_default();
            if q.trim().is_empty() {
                continue;
            }
            prompts.push(q.trim().to_string());
            if rec
                .get("multiSelect")
                .or_else(|| rec.get("multi_select"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                allow_multiple = true;
            }
            if idx == 0 {
                if let Some(raw_opts) = rec.get("options").and_then(Value::as_array) {
                    for (opt_idx, raw_opt) in raw_opts.iter().enumerate() {
                        if let Some(s) = raw_opt.as_str() {
                            options.push(QuestionOption {
                                id: format!("opt_{}", opt_idx + 1),
                                label: s.to_string(),
                                description: None,
                            });
                        } else if let Some(o) = raw_opt.as_object() {
                            let label = str_field(o, "label")
                                .or_else(|| str_field(o, "value"))
                                .or_else(|| str_field(o, "name"))
                                .unwrap_or_default();
                            if !label.is_empty() {
                                options.push(QuestionOption {
                                    id: str_field(o, "id")
                                        .unwrap_or_else(|| format!("opt_{}", opt_idx + 1)),
                                    label,
                                    description: str_field(o, "description"),
                                });
                            }
                        }
                    }
                }
            }
        }
        if !prompts.is_empty() {
            return Some((prompts.join("\n"), options, allow_multiple, true));
        }
    }

    let prompt = str_field(params, "question")
        .or_else(|| str_field(params, "prompt"))
        .or_else(|| str_field(params, "message"))?;
    Some((prompt, Vec::new(), false, true))
}

fn extract_codex_tool_name(
    params: &serde_json::Map<String, Value>,
    item: Option<&serde_json::Map<String, Value>>,
) -> String {
    if let Some(name) = str_field(params, "toolName") {
        return name;
    }
    if let Some(it) = item {
        if it.get("type").and_then(Value::as_str) == Some("mcpToolCall") {
            let server = str_field(it, "server").unwrap_or_default();
            let tool = str_field(it, "tool").unwrap_or_default();
            if !server.is_empty() && !tool.is_empty() {
                return format!("{server}.{tool}");
            }
            if !tool.is_empty() {
                return tool;
            }
        }
        if let Some(name) = str_field(it, "toolName") {
            return name;
        }
        if let Some(t) = str_field(it, "type") {
            return t;
        }
    }
    str_field(params, "name").unwrap_or_else(|| "tool".to_string())
}

fn extract_codex_tool_summary(
    params: &serde_json::Map<String, Value>,
    item: Option<&serde_json::Map<String, Value>>,
) -> String {
    if let Some(s) = str_field(params, "summary").or_else(|| str_field(params, "command")) {
        return truncate_text(&s, 160);
    }
    if let Some(it) = item {
        if let Some(summary) = codex_tools::summary(it) {
            return summary;
        }
        if let Some(cmd) = it.get("command") {
            if let Some(s) = cmd.as_str() {
                return truncate_text(s, 160);
            }
            if let Some(arr) = cmd.as_array() {
                let parts: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
                if !parts.is_empty() {
                    return truncate_text(&parts.join(" "), 160);
                }
            }
        }
        if let Some(q) = str_field(it, "query") {
            return truncate_text(&q, 160);
        }
        if let Some(changes) = it.get("changes").and_then(Value::as_array) {
            let paths: Vec<&str> = changes
                .iter()
                .filter_map(|c| c.get("path").and_then(Value::as_str))
                .take(4)
                .collect();
            if !paths.is_empty() {
                return truncate_text(&paths.join(", "), 160);
            }
        }
        if let Some(args) = it.get("arguments") {
            let s = summarize_tool_input(&extract_codex_tool_name(params, item), args);
            if !s.is_empty() {
                return s;
            }
        }
        if let Some(title) = str_field(it, "title") {
            return truncate_text(&title, 160);
        }
    }
    if let Some(inp) = params.get("input") {
        return summarize_tool_input(&extract_codex_tool_name(params, item), inp);
    }
    String::new()
}

fn extract_codex_tool_output(
    params: &serde_json::Map<String, Value>,
    item: Option<&serde_json::Map<String, Value>>,
) -> String {
    let first_text = |obj: &serde_json::Map<String, Value>, keys: &[&str]| {
        keys.iter()
            .filter_map(|key| obj.get(*key))
            .map(extract_text_content)
            .find(|text| !text.trim().is_empty())
    };
    if let Some(text) = first_text(params, &["outputPreview", "output", "result", "error"]) {
        return text;
    }
    if let Some(it) = item {
        if let Some(text) = first_text(it, &["error", "aggregatedOutput", "output", "result"])
            .or_else(|| codex_tools::output(it))
        {
            return text;
        }
        if it.contains_key("stdout") || it.contains_key("stderr") {
            return extract_text_content(&Value::Object(it.clone()));
        }
        if let Some(changes) = it.get("changes").and_then(Value::as_array) {
            let lines: Vec<String> = changes
                .iter()
                .filter_map(|c| {
                    let obj = c.as_object()?;
                    let path = str_field(obj, "path").unwrap_or_default();
                    let diff = str_field(obj, "diff").unwrap_or_default();
                    if !diff.is_empty() {
                        Some(format!("{path}\n{diff}"))
                    } else if !path.is_empty() {
                        Some(path)
                    } else {
                        None
                    }
                })
                .collect();
            if !lines.is_empty() {
                return lines.join("\n");
            }
        }
    }
    String::new()
}

fn extract_acp_tool_summary(update: &serde_json::Map<String, Value>) -> String {
    if let Some(title) = str_field(update, "title") {
        return truncate_text(&title, 160);
    }
    if let Some(inp) = update.get("rawInput").or_else(|| update.get("input")) {
        let kind = update.get("kind").and_then(Value::as_str).unwrap_or("tool");
        let s = summarize_tool_input(kind, inp);
        if !s.is_empty() {
            return s;
        }
    }
    let locs = extract_acp_locations(update);
    if !locs.is_empty() {
        return truncate_text(
            &locs.into_iter().take(3).collect::<Vec<_>>().join(", "),
            160,
        );
    }
    String::new()
}

fn extract_acp_tool_output(update: &serde_json::Map<String, Value>) -> String {
    if let Some(err) = update.get("error").filter(|v| !v.is_null()) {
        return extract_text_content(err);
    }
    if let Some(content) = update.get("content") {
        let text = extract_text_content(content);
        if !text.trim().is_empty() {
            return text;
        }
    }
    for key in ["rawOutput", "output", "result"] {
        if let Some(val) = update.get(key).filter(|v| !v.is_null()) {
            return extract_text_content(val);
        }
    }
    String::new()
}

fn extract_acp_locations(update: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(locs) = update.get("locations").and_then(Value::as_array) {
        for loc in locs {
            if let Some(p) = loc
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !paths.iter().any(|existing| existing == p) {
                    paths.push(p.to_string());
                }
            }
        }
    }
    if let Some(content) = update.get("content").and_then(Value::as_array) {
        for block in content {
            if block.get("type").and_then(Value::as_str) == Some("diff") {
                if let Some(p) = block
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if !paths.iter().any(|existing| existing == p) {
                        paths.push(p.to_string());
                    }
                }
            }
        }
    }
    paths
}

fn parse_acp_terminal_tool_status(status: &str) -> Option<ToolCallStatus> {
    match status.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "succeeded" | "success" | "ok" => Some(ToolCallStatus::Completed),
        "failed" | "error" | "errored" | "cancelled" | "canceled" => Some(ToolCallStatus::Failed),
        "denied" | "rejected" => Some(ToolCallStatus::Denied),
        _ => None,
    }
}

fn build_acp_tool_completed(
    update: &serde_json::Map<String, Value>,
    status: ToolCallStatus,
) -> ParsedProtocolEvent {
    let tool_name = str_field(update, "kind")
        .or_else(|| str_field(update, "title"))
        .unwrap_or_else(|| "tool".to_string());
    let summary = extract_acp_tool_summary(update);
    let output_preview = extract_acp_tool_output(update);
    let locations = extract_acp_locations(update);
    let lower_kind = tool_name.to_ascii_lowercase();
    let files_read = if lower_kind == "read" {
        locations.clone()
    } else {
        Vec::new()
    };
    let files_modified = if matches!(lower_kind.as_str(), "edit" | "write" | "delete" | "patch") {
        locations
    } else {
        Vec::new()
    };
    ParsedProtocolEvent::ToolCompleted {
        call_id: str_field(update, "toolCallId").unwrap_or_else(|| Uuid::new_v4().to_string()),
        tool_name,
        summary: if summary.is_empty() {
            None
        } else {
            Some(summary)
        },
        output_preview: truncate_text(&output_preview, 1024),
        status,
        files_read,
        files_modified,
        command_run: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn acp_tool_call_with_terminal_status_emits_tool_completed() {
        let payload = json!({
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_fast_read",
                    "kind": "read",
                    "title": "File computer_batch.json",
                    "status": "completed",
                    "rawOutput": "ok"
                }
            }
        });
        let events = parse_json_object(payload.as_object().unwrap());
        assert_eq!(events.len(), 1);
        match &events[0] {
            ParsedProtocolEvent::ToolCompleted {
                call_id,
                tool_name,
                status,
                output_preview,
                ..
            } => {
                assert_eq!(call_id, "call_fast_read");
                assert_eq!(tool_name, "read");
                assert_eq!(*status, ToolCallStatus::Completed);
                assert_eq!(output_preview, "ok");
            }
            other => panic!("expected ToolCompleted, got {other:?}"),
        }
    }

    #[test]
    fn acp_tool_call_update_normalizes_done_and_denied_statuses() {
        let done_payload = json!({
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_1",
                    "kind": "read",
                    "status": "DONE"
                }
            }
        });
        let done_events = parse_json_object(done_payload.as_object().unwrap());
        assert!(matches!(
            done_events.as_slice(),
            [ParsedProtocolEvent::ToolCompleted {
                status: ToolCallStatus::Completed,
                ..
            }]
        ));

        let denied_payload = json!({
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_2",
                    "kind": "execute",
                    "status": "denied"
                }
            }
        });
        let denied_events = parse_json_object(denied_payload.as_object().unwrap());
        assert!(matches!(
            denied_events.as_slice(),
            [ParsedProtocolEvent::ToolCompleted {
                status: ToolCallStatus::Denied,
                ..
            }]
        ));
    }

    #[test]
    fn normalizer_extracts_parent_call_ids_from_claude_and_acp_subtools() {
        let claude_sub = json!({
            "type": "assistant",
            "parent_tool_use_id": "task_parent_1",
            "message": {
                "content": [
                    {
                        "type": "tool_use",
                        "id": "sub_read_1",
                        "name": "Read",
                        "input": { "file_path": "src/App.tsx" }
                    }
                ]
            }
        });
        let claude_events = parse_json_object(claude_sub.as_object().unwrap());
        assert!(matches!(
            claude_events.as_slice(),
            [ParsedProtocolEvent::ToolStarted {
                call_id,
                parent_call_id: Some(parent),
                ..
            }] if call_id == "sub_read_1" && parent == "task_parent_1"
        ));

        let acp_sub = json!({
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "cua_child_1",
                    "kind": "cua",
                    "title": "cua getCapabilities",
                    "_meta": {
                        "dsh": {
                            "parentToolCallId": "cua_parent_1"
                        }
                    }
                }
            }
        });
        let acp_events = parse_json_object(acp_sub.as_object().unwrap());
        assert!(matches!(
            acp_events.as_slice(),
            [ParsedProtocolEvent::ToolStarted {
                call_id,
                parent_call_id: Some(parent),
                ..
            }] if call_id == "cua_child_1" && parent == "cua_parent_1"
        ));
    }
}

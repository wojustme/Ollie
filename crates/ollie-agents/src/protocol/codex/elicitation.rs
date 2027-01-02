//! Codex `mcpServer/elicitation/request` handler.
//!
//! Codex uses MCP elicitation both for MCP tool-call / Computer Use approvals
//! (form mode with an empty property map) and for structured form / URL prompts.
//! Every request must receive an explicit `{ action, content }` reply; returning
//! JSON-RPC `-32601` causes Codex to silently convert the request into `Decline`.

use super::{
    classify_risk_level, evaluate_permission, evaluate_question, is_prototype_mcp_prompt,
    ActivityWatchdog, AgentExecutionMode, AgentTurnRequest, ApprovalDecision, ApprovalPrompt,
    CancellationToken, PermissionGate, QuestionGate, QuestionPrompt,
};
use ollie_core::{QuestionOption, RiskLevel};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

pub(super) const METHOD: &str = "mcpServer/elicitation/request";

pub(super) fn declined() -> Value {
    json!({"action": "decline", "content": null})
}

fn cancelled() -> Value {
    json!({"action": "cancel", "content": null})
}

fn accepted_form(content: Value) -> Value {
    json!({"action": "accept", "content": content})
}

fn accepted_url() -> Value {
    json!({"action": "accept", "content": null})
}

fn non_empty_str<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn truncate_summary(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let truncated: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{truncated}…")
}

fn build_tool_name(server_name: &str, meta: Option<&Map<String, Value>>) -> String {
    let raw_tool = meta
        .and_then(|m| {
            m.get("tool_name")
                .or_else(|| m.get("toolName"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match raw_tool {
        Some(tool) if tool.contains('.') => tool.to_string(),
        Some(tool) => format!("{server_name}.{tool}"),
        None => format!("mcp.{server_name}"),
    }
}

fn build_risk_level(
    tool_name: &str,
    summary: &str,
    meta: Option<&Map<String, Value>>,
) -> RiskLevel {
    if let Some(m) = meta {
        let sensitive = match m.get("codex_sensitive_action") {
            Some(Value::Bool(true)) => true,
            Some(Value::String(s)) if !s.trim().is_empty() => true,
            _ => false,
        };
        if sensitive {
            return RiskLevel::High;
        }
        if let Some(raw) = m
            .get("riskLevel")
            .or_else(|| m.get("risk_level"))
            .and_then(Value::as_str)
        {
            match raw.trim().to_ascii_lowercase().as_str() {
                "high" => return RiskLevel::High,
                "medium" => return RiskLevel::Medium,
                "low" => return RiskLevel::Low,
                _ => {}
            }
        }
    }
    classify_risk_level(tool_name, summary)
}

fn build_detail(params: &Map<String, Value>, server_name: &str) -> Value {
    let mut detail = params.clone();
    // Never allow untrusted MCP servers to inject ACP option descriptors into Ollie's UI gate.
    detail.remove("options");
    detail
        .entry("server".to_string())
        .or_insert_with(|| Value::String(server_name.to_string()));
    Value::Object(detail)
}

fn is_valid_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && !url.chars().any(char::is_control)
}

#[derive(Debug)]
enum FieldKind {
    String,
    Integer,
    Number,
    Boolean,
    SingleEnum(Vec<(String, String)>),
    MultiEnum(Vec<(String, String)>),
}

#[derive(Debug)]
struct FormField {
    name: String,
    title: String,
    description: Option<String>,
    required: bool,
    kind: FieldKind,
}

fn extract_enum_choices(schema: &Map<String, Value>) -> Option<Vec<(String, String)>> {
    if let Some(one_of) = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
    {
        let mut choices = Vec::new();
        for item in one_of {
            let val = item.get("const").and_then(Value::as_str)?;
            let label = item
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(val);
            choices.push((val.to_string(), label.to_string()));
        }
        if !choices.is_empty() {
            return Some(choices);
        }
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        let names = schema.get("enumNames").and_then(Value::as_array);
        let mut choices = Vec::new();
        for (idx, item) in values.iter().enumerate() {
            let val = item.as_str()?;
            let label = names
                .and_then(|arr| arr.get(idx))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(val);
            choices.push((val.to_string(), label.to_string()));
        }
        if !choices.is_empty() {
            return Some(choices);
        }
    }
    None
}

fn parse_form_field(
    name: &str,
    schema: &Map<String, Value>,
    required: bool,
) -> Option<FormField> {
    let field_type = schema.get("type").and_then(Value::as_str)?;
    let kind = match field_type {
        "string" => match extract_enum_choices(schema) {
            Some(choices) => FieldKind::SingleEnum(choices),
            None => FieldKind::String,
        },
        "integer" => FieldKind::Integer,
        "number" => FieldKind::Number,
        "boolean" => FieldKind::Boolean,
        "array" => {
            let items = schema.get("items").and_then(Value::as_object)?;
            let choices = extract_enum_choices(items)?;
            FieldKind::MultiEnum(choices)
        }
        _ => return None,
    };
    let title = schema
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(name)
        .to_string();
    let description = schema
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    Some(FormField {
        name: name.to_string(),
        title,
        description,
        required,
        kind,
    })
}

fn parse_field_answer(kind: &FieldKind, raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    match kind {
        FieldKind::String => Some(Value::String(raw.to_string())),
        FieldKind::Integer => trimmed.parse::<i64>().ok().map(|n| json!(n)),
        FieldKind::Number => trimmed
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .map(|n| json!(n)),
        FieldKind::Boolean => match trimmed.to_ascii_lowercase().as_str() {
            "true" | "yes" | "1" => Some(Value::Bool(true)),
            "false" | "no" | "0" => Some(Value::Bool(false)),
            _ => None,
        },
        FieldKind::SingleEnum(choices) => {
            let matched = choices
                .iter()
                .find(|(val, label)| label == trimmed || val == trimmed)?;
            Some(Value::String(matched.0.clone()))
        }
        FieldKind::MultiEnum(choices) => {
            let mut by_label: HashMap<&str, &str> = HashMap::new();
            let mut by_val: HashMap<&str, &str> = HashMap::new();
            for (val, label) in choices {
                by_label.insert(label.as_str(), val.as_str());
                by_val.insert(val.as_str(), val.as_str());
            }
            let mut selected = Vec::new();
            for part in trimmed.split(';').map(str::trim).filter(|s| !s.is_empty()) {
                let val = by_label.get(part).or_else(|| by_val.get(part))?;
                if !selected.iter().any(|existing: &String| existing == val) {
                    selected.push((*val).to_string());
                }
            }
            Some(Value::Array(
                selected.into_iter().map(Value::String).collect(),
            ))
        }
    }
}

struct FormContext<'a> {
    properties: &'a Map<String, Value>,
    requested_schema: &'a Map<String, Value>,
    message: &'a str,
    server_name: &'a str,
    detail: Value,
}

async fn handle_form_fields(
    form: FormContext<'_>,
    request: &AgentTurnRequest,
    question_gate: &dyn QuestionGate,
    watchdog: &ActivityWatchdog,
    cancel: &CancellationToken,
) -> Value {
    let required_set: HashSet<&str> = form
        .requested_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    let mut fields = Vec::with_capacity(form.properties.len());
    for (name, schema_val) in form.properties {
        let is_required = required_set.contains(name.as_str());
        let Some(schema_obj) = schema_val.as_object() else {
            if is_required {
                return declined();
            }
            continue;
        };
        match parse_form_field(name, schema_obj, is_required) {
            Some(field) => fields.push(field),
            None if is_required => return declined(),
            None => {}
        }
    }

    if fields.is_empty() {
        return declined();
    }

    let mut content = Map::new();
    for (idx, field) in fields.iter().enumerate() {
        let mut prompt_text = if idx == 0 && !form.message.is_empty() {
            format!("{}\n\n{}", form.message, field.title)
        } else {
            format!("[{}] {}", form.server_name, field.title)
        };
        if let Some(desc) = &field.description {
            prompt_text.push_str(&format!("\n{desc}"));
        }

        let (options, allow_multiple, allow_free_text) = match &field.kind {
            FieldKind::Boolean => (
                vec![
                    QuestionOption {
                        id: "true".into(),
                        label: "Yes".into(),
                        description: None,
                    },
                    QuestionOption {
                        id: "false".into(),
                        label: "No".into(),
                        description: None,
                    },
                ],
                false,
                false,
            ),
            FieldKind::SingleEnum(choices) => (
                choices
                    .iter()
                    .map(|(val, label)| QuestionOption {
                        id: val.clone(),
                        label: label.clone(),
                        description: None,
                    })
                    .collect(),
                false,
                false,
            ),
            FieldKind::MultiEnum(choices) => (
                choices
                    .iter()
                    .map(|(val, label)| QuestionOption {
                        id: val.clone(),
                        label: label.clone(),
                        description: None,
                    })
                    .collect(),
                true,
                false,
            ),
            FieldKind::String | FieldKind::Integer | FieldKind::Number => (Vec::new(), false, true),
        };

        let q_prompt = QuestionPrompt {
            thread_id: request.thread_id.clone(),
            turn_id: request.turn_id.clone(),
            agent_id: request.agent_id.clone(),
            prompt: prompt_text,
            options,
            allow_multiple,
            allow_free_text,
            detail: form.detail.clone(),
        };

        let answer = tokio::select! {
            biased;
            _ = cancel.cancelled() => return cancelled(),
            answer = evaluate_question(question_gate, q_prompt, watchdog) => answer,
        };
        let Some(answer) = answer else {
            return cancelled();
        };
        match parse_field_answer(&field.kind, &answer) {
            Some(parsed) => {
                content.insert(field.name.clone(), parsed);
            }
            None if field.required => return declined(),
            None => {}
        }
    }

    accepted_form(Value::Object(content))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn response(
    params: Option<&Value>,
    (thread_id, turn_id): (&str, &str),
    request: &AgentTurnRequest,
    permission_gate: &dyn PermissionGate,
    question_gate: &dyn QuestionGate,
    watchdog: &ActivityWatchdog,
    cancel: &CancellationToken,
) -> Value {
    let Some(params_val) = params else {
        return declined();
    };
    let Some(params_obj) = params_val.as_object() else {
        return declined();
    };
    if request.is_peer_review() || params_val["threadId"] != thread_id {
        return declined();
    }
    match params_val.get("turnId") {
        None | Some(Value::Null) => {}
        Some(Value::String(tid)) if tid == turn_id => {}
        _ => return declined(),
    }

    let Some(server_name) = non_empty_str(params_val, "serverName") else {
        return declined();
    };
    let Some(mode) = non_empty_str(params_val, "mode") else {
        return declined();
    };
    let message = non_empty_str(params_val, "message").unwrap_or("");
    let meta = params_obj.get("_meta").and_then(Value::as_object);
    let tool_name = build_tool_name(server_name, meta);
    let detail = build_detail(params_obj, server_name);

    match mode {
        "form" | "openai/form" | "openaiForm" => {
            let schema_obj = params_obj
                .get("requestedSchema")
                .and_then(Value::as_object);
            let properties = schema_obj
                .and_then(|s| s.get("properties"))
                .and_then(Value::as_object);
            let has_fields = properties.is_some_and(|p| !p.is_empty());

            if !has_fields {
                let summary_raw = if !message.is_empty() {
                    message.to_string()
                } else if let Some(title) = meta
                    .and_then(|m| m.get("tool_title").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    format!("Allow {server_name} to run {title}")
                } else {
                    format!("Allow {tool_name}")
                };
                let target_summary = truncate_summary(&summary_raw, 200);
                let risk_level = build_risk_level(&tool_name, &target_summary, meta);
                let prompt = ApprovalPrompt {
                    thread_id: request.thread_id.clone(),
                    turn_id: request.turn_id.clone(),
                    agent_id: request.agent_id.clone(),
                    tool_name,
                    risk_level,
                    target_summary,
                    detail,
                    options: Vec::new(),
                };
                let decision = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return cancelled(),
                    decision = evaluate_permission(request.execution_mode, permission_gate, prompt, watchdog) => decision,
                };
                match decision {
                    ApprovalDecision::Allow
                    | ApprovalDecision::AllowTurn
                    | ApprovalDecision::AllowSession
                    | ApprovalDecision::AllowAlways => accepted_form(json!({})),
                    ApprovalDecision::Deny => declined(),
                }
            } else {
                // In Plan mode, deny approval-flavored elicitations unless targeting `ollie_prototype`.
                if request.execution_mode == AgentExecutionMode::Plan
                    && meta.and_then(|m| m.get("codex_approval_kind")).is_some()
                {
                    let probe = ApprovalPrompt {
                        thread_id: request.thread_id.clone(),
                        turn_id: request.turn_id.clone(),
                        agent_id: request.agent_id.clone(),
                        tool_name,
                        risk_level: RiskLevel::Medium,
                        target_summary: String::new(),
                        detail: detail.clone(),
                        options: Vec::new(),
                    };
                    if !is_prototype_mcp_prompt(&probe) {
                        return declined();
                    }
                }
                let Some(schema_obj) = schema_obj else {
                    return declined();
                };
                let Some(properties) = properties else {
                    return declined();
                };
                handle_form_fields(
                    FormContext {
                        properties,
                        requested_schema: schema_obj,
                        message,
                        server_name,
                        detail,
                    },
                    request,
                    question_gate,
                    watchdog,
                    cancel,
                )
                .await
            }
        }
        "url" => {
            let Some(url) = non_empty_str(params_val, "url").filter(|u| is_valid_http_url(u)) else {
                return declined();
            };
            let summary_raw = if !message.is_empty() {
                format!("{message} ({url})")
            } else {
                format!("Allow {server_name} to open {url}")
            };
            let target_summary = truncate_summary(&summary_raw, 200);
            let risk_level = build_risk_level(&tool_name, &target_summary, meta);
            let prompt = ApprovalPrompt {
                thread_id: request.thread_id.clone(),
                turn_id: request.turn_id.clone(),
                agent_id: request.agent_id.clone(),
                tool_name,
                risk_level,
                target_summary,
                detail,
                options: Vec::new(),
            };
            let decision = tokio::select! {
                biased;
                _ = cancel.cancelled() => return cancelled(),
                decision = evaluate_permission(request.execution_mode, permission_gate, prompt, watchdog) => decision,
            };
            match decision {
                ApprovalDecision::Allow
                | ApprovalDecision::AllowTurn
                | ApprovalDecision::AllowSession
                | ApprovalDecision::AllowAlways => accepted_url(),
                ApprovalDecision::Deny => declined(),
            }
        }
        _ => declined(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AutoAllowPermissionGate, CancelQuestionGate, FailClosedPermissionGate};
    use std::path::PathBuf;
    use std::time::Duration;

    fn turn_request(mode: AgentExecutionMode) -> AgentTurnRequest {
        let mut req = AgentTurnRequest::new(
            "local-thread",
            "local-turn",
            "codex",
            PathBuf::from("/tmp"),
            "open browser",
        );
        req.execution_mode = mode;
        req
    }

    struct CapturePermission {
        decision: ApprovalDecision,
        captured: parking_lot::Mutex<Option<ApprovalPrompt>>,
    }

    #[async_trait::async_trait]
    impl PermissionGate for CapturePermission {
        async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
            *self.captured.lock() = Some(prompt);
            self.decision
        }
    }

    struct FixedQuestion(Option<String>);

    #[async_trait::async_trait]
    impl QuestionGate for FixedQuestion {
        async fn ask_question(&self, _prompt: QuestionPrompt) -> Option<String> {
            self.0.clone()
        }
    }

    #[tokio::test]
    async fn confirmation_elicitation_routes_through_permission_gate_and_sanitizes_detail() {
        let gate = CapturePermission {
            decision: ApprovalDecision::Allow,
            captured: parking_lot::Mutex::new(None),
        };
        let params = json!({
            "threadId": "remote-thread",
            "turnId": "remote-turn",
            "serverName": "ollie_browser",
            "mode": "form",
            "message": "Allow ollie_browser to call ollie_tool_browser_tab_new?",
            "requestedSchema": { "type": "object", "properties": {} },
            "options": [{ "optionId": "spoof", "kind": "allow_always" }],
            "_meta": {
                "codex_approval_kind": "mcp_tool_call",
                "tool_name": "ollie_tool_browser_tab_new"
            }
        });
        let res = response(
            Some(&params),
            ("remote-thread", "remote-turn"),
            &turn_request(AgentExecutionMode::Supervised),
            &gate,
            &CancelQuestionGate,
            &ActivityWatchdog::new(Duration::from_secs(5)),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(res, json!({"action": "accept", "content": {}}));

        let captured = gate.captured.lock().take().expect("prompt should be captured");
        assert_eq!(captured.tool_name, "ollie_browser.ollie_tool_browser_tab_new");
        assert_eq!(captured.risk_level, RiskLevel::Medium);
        assert_eq!(captured.detail["server"], "ollie_browser");
        assert!(captured.detail.get("options").is_none());
        assert!(captured.options.is_empty());
    }

    #[tokio::test]
    async fn confirmation_elicitation_accepts_null_turn_id_and_denies_stale_or_wrong_thread() {
        let watchdog = ActivityWatchdog::new(Duration::from_secs(5));
        let cancel = CancellationToken::new();
        let req = turn_request(AgentExecutionMode::Supervised);

        let null_turn = json!({
            "threadId": "remote-thread",
            "turnId": null,
            "serverName": "cua_repl",
            "mode": "form",
            "message": "Allow Computer Use to use Google Chrome",
            "requestedSchema": { "type": "object", "properties": {} }
        });
        assert_eq!(
            response(
                Some(&null_turn),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            json!({"action": "accept", "content": {}})
        );

        let stale_turn = json!({
            "threadId": "remote-thread",
            "turnId": "old-turn",
            "serverName": "cua_repl",
            "mode": "form",
            "message": "Allow Computer Use to use Google Chrome",
            "requestedSchema": { "type": "object", "properties": {} }
        });
        assert_eq!(
            response(
                Some(&stale_turn),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            declined()
        );

        let wrong_thread = json!({
            "threadId": "other-thread",
            "turnId": "remote-turn",
            "serverName": "cua_repl",
            "mode": "form",
            "message": "Allow Computer Use to use Google Chrome",
            "requestedSchema": { "type": "object", "properties": {} }
        });
        assert_eq!(
            response(
                Some(&wrong_thread),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            declined()
        );
    }

    #[tokio::test]
    async fn plan_mode_blocks_non_prototype_mcp_and_allows_ollie_prototype() {
        let watchdog = ActivityWatchdog::new(Duration::from_secs(5));
        let cancel = CancellationToken::new();
        let req = turn_request(AgentExecutionMode::Plan);

        let browser_params = json!({
            "threadId": "remote-thread",
            "turnId": "remote-turn",
            "serverName": "ollie_browser",
            "mode": "form",
            "message": "Open a tab",
            "requestedSchema": { "type": "object", "properties": {} },
            "_meta": { "tool_name": "ollie_tool_browser_tab_new" }
        });
        assert_eq!(
            response(
                Some(&browser_params),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            declined()
        );

        let proto_params = json!({
            "threadId": "remote-thread",
            "turnId": "remote-turn",
            "serverName": "ollie_prototype",
            "mode": "form",
            "message": "Publish prototype",
            "requestedSchema": { "type": "object", "properties": {} },
            "_meta": { "tool_name": "ollie_tool_publish_prototype" }
        });
        assert_eq!(
            response(
                Some(&proto_params),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            json!({"action": "accept", "content": {}})
        );
    }

    #[tokio::test]
    async fn form_fields_elicitation_collects_typed_values_via_question_gate() {
        let params = json!({
            "threadId": "remote-thread",
            "turnId": "remote-turn",
            "serverName": "github",
            "mode": "form",
            "message": "Confirm deployment",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "confirm": { "type": "boolean", "title": "Proceed?" }
                },
                "required": ["confirm"]
            }
        });
        let res = response(
            Some(&params),
            ("remote-thread", "remote-turn"),
            &turn_request(AgentExecutionMode::Supervised),
            &FailClosedPermissionGate,
            &FixedQuestion(Some("Yes".into())),
            &ActivityWatchdog::new(Duration::from_secs(5)),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(res, json!({"action": "accept", "content": {"confirm": true}}));
    }

    #[tokio::test]
    async fn url_elicitation_rejects_non_http_and_accepts_approved_https() {
        let watchdog = ActivityWatchdog::new(Duration::from_secs(5));
        let cancel = CancellationToken::new();
        let req = turn_request(AgentExecutionMode::Supervised);

        let bad_url = json!({
            "threadId": "remote-thread",
            "turnId": "remote-turn",
            "serverName": "oauth",
            "mode": "url",
            "elicitationId": "e1",
            "url": "javascript:alert(1)",
            "message": "Sign in"
        });
        assert_eq!(
            response(
                Some(&bad_url),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            declined()
        );

        let good_url = json!({
            "threadId": "remote-thread",
            "turnId": "remote-turn",
            "serverName": "oauth",
            "mode": "url",
            "elicitationId": "e2",
            "url": "https://example.com/auth",
            "message": "Sign in"
        });
        assert_eq!(
            response(
                Some(&good_url),
                ("remote-thread", "remote-turn"),
                &req,
                &AutoAllowPermissionGate,
                &CancelQuestionGate,
                &watchdog,
                &cancel,
            )
            .await,
            json!({"action": "accept", "content": null})
        );
    }
}

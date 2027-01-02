//! Async JSON-RPC 2.0 ACP v1 runner with dialect mapping (`antigravity`, `dsh`, `generic`),
//! passive `configOptions` model discovery, Fail-Closed permissions, warm session reuse,
//! `session/cancel`, and live steering.

mod dsh_approvals;
mod permissions;

use super::attachments::{prepare_prompt, AcpPromptCapabilities, InputFormat};
use super::rpc::{Failure, Frame, Rpc};
use super::{transport, SteerRequest};
use ollie_core::{AgentExecutionMode, AgentModelDescriptor, ApprovalDecision};
use parking_lot::Mutex;
use permissions::LaunchPolicy;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::BufReader;
use tokio::process::Child;
use tokio::sync::mpsc;

use crate::manifest::AgentManifest;
use crate::process::{spawn_agent_process, terminate_child};
use crate::protocol::normalizer::{parse_json_object, ParsedProtocolEvent};
use crate::protocol::{
    classify_risk_level, compute_env_hash, compute_mcp_signature, emit_event, evaluate_permission,
    evaluate_question, extract_usage_from_value, is_rate_limit_message, read_lossy_line_limited,
    read_lossy_line_limited_inner, ActivityWatchdog, AgentError, AgentEventCallback,
    AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest, ApprovalOptionHint, ApprovalOptionKind,
    ApprovalPrompt, CancellationToken, PermissionGate, QuestionGate, QuestionPrompt,
    ResolvedMcpServer, TurnAccumulator, TurnOutcomeStatus, DEFAULT_WARM_POOL_TTL,
    MAX_CLI_LINE_BYTES, MAX_CLI_STDERR_LINE_BYTES, OLLIE_CLIENT_VERSION,
};

/// Declarative ACP dialect configuration for translating unified modes & config option IDs.
#[derive(Debug, Clone, Copy)]
pub struct AcpDialect {
    pub id: &'static str,
    pub plan_candidates: &'static [&'static str],
    pub supervised_candidates: &'static [&'static str],
    pub accept_edits_candidates: &'static [&'static str],
    pub auto_candidates: &'static [&'static str],
    pub thought_config_id: &'static str,
    pub model_config_id: &'static str,
    pub mode_config_id: &'static str,
}

impl AcpDialect {
    pub fn candidates_for(&self, mode: AgentExecutionMode) -> &'static [&'static str] {
        match mode {
            AgentExecutionMode::Plan => self.plan_candidates,
            AgentExecutionMode::Supervised => self.supervised_candidates,
            AgentExecutionMode::AcceptEdits => self.accept_edits_candidates,
            AgentExecutionMode::Auto => self.auto_candidates,
        }
    }
}

pub const ACP_DIALECT_ANTIGRAVITY: AcpDialect = AcpDialect {
    id: "antigravity",
    plan_candidates: &["plan", "planning"],
    supervised_candidates: &["default", "ask"],
    accept_edits_candidates: &["accept-edits", "acceptEdits"],
    // Native auto may approve edits outside the workspace. Keep the terminal
    // sandbox and let the host see any remaining permission requests.
    auto_candidates: &["accept-edits", "acceptEdits"],
    thought_config_id: "thought_level",
    model_config_id: "model",
    mode_config_id: "mode",
};

pub const ACP_DIALECT_DSH: AcpDialect = AcpDialect {
    id: "dsh",
    plan_candidates: &["plan", "read-only"],
    supervised_candidates: &["default", "read-only"],
    accept_edits_candidates: &["workspace-write", "accept-edits"],
    auto_candidates: &["workspace-write", "accept-edits"],
    thought_config_id: "thought_level",
    model_config_id: "model",
    mode_config_id: "mode",
};

pub const ACP_DIALECT_GENERIC: AcpDialect = AcpDialect {
    id: "generic",
    plan_candidates: &["plan", "planning", "read-only", "read_only"],
    supervised_candidates: &["default", "ask", "supervised", "normal"],
    accept_edits_candidates: &[
        "accept-edits",
        "acceptEdits",
        "accept_edits",
        "workspace-write",
    ],
    auto_candidates: &[
        "workspace-write",
        "accept-edits",
        "acceptEdits",
        "accept_edits",
        "auto",
    ],
    thought_config_id: "thought_level",
    model_config_id: "model",
    mode_config_id: "mode",
};

/// Resolves an ACP dialect by ID, falling back to `generic`.
pub fn get_acp_dialect(dialect_id: Option<&str>) -> &'static AcpDialect {
    match dialect_id.unwrap_or("generic") {
        "antigravity" => &ACP_DIALECT_ANTIGRAVITY,
        "dsh" => &ACP_DIALECT_DSH,
        _ => &ACP_DIALECT_GENERIC,
    }
}

/// Resolution result for translating Ollie's 4-tier execution mode to an ACP server's native mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpModeResolution {
    pub mode: AgentExecutionMode,
    pub native_mode: Option<String>,
    pub requires_prompt_plan_fallback: bool,
}

/// Maps a unified [`AgentExecutionMode`] to a native ACP mode using dialect candidates and
/// optionally the server's advertised mode list from `session/new` / `session/load`.
pub fn map_execution_mode_to_acp(
    dialect_id: Option<&str>,
    requested_mode: AgentExecutionMode,
    advertised_modes: Option<&[String]>,
) -> AcpModeResolution {
    let dialect = get_acp_dialect(dialect_id);
    let candidates = dialect.candidates_for(requested_mode);

    if let Some(advertised) = advertised_modes.filter(|m| !m.is_empty()) {
        let lower_map: HashMap<String, String> = advertised
            .iter()
            .map(|m| (m.to_ascii_lowercase(), m.clone()))
            .collect();
        // A missing editing mode may fall back to an advertised supervised
        // mode. Never substitute a writable mode for Plan or disable approvals.
        let fallback = match requested_mode {
            AgentExecutionMode::AcceptEdits | AgentExecutionMode::Auto => {
                dialect.supervised_candidates
            }
            _ => &[],
        };
        for cand in candidates.iter().chain(fallback) {
            if let Some(exact) = lower_map.get(&cand.to_ascii_lowercase()) {
                return AcpModeResolution {
                    mode: requested_mode,
                    native_mode: Some(exact.clone()),
                    requires_prompt_plan_fallback: false,
                };
            }
        }
        return AcpModeResolution {
            mode: requested_mode,
            native_mode: None,
            requires_prompt_plan_fallback: requested_mode == AgentExecutionMode::Plan,
        };
    }

    AcpModeResolution {
        mode: requested_mode,
        native_mode: candidates.first().map(|s| (*s).to_string()),
        requires_prompt_plan_fallback: false,
    }
}

/// Passively discovered catalog extracted from ACP `session/new` or `session/load`.
#[derive(Debug, Clone, Default)]
pub struct AcpDiscoveredCatalog {
    pub models: Vec<AgentModelDescriptor>,
    pub modes: Vec<String>,
    pub thought_levels: Vec<String>,
}

/// Extracts models, modes, and thought levels from an ACP session response `result` object.
pub fn extract_acp_config_catalog(raw_result: &Value) -> AcpDiscoveredCatalog {
    let mut catalog = AcpDiscoveredCatalog::default();
    let Some(obj) = raw_result.as_object() else {
        return catalog;
    };
    let mut seen_models: HashSet<String> = HashSet::new();
    let mut current_thought_level: Option<String> = None;

    if let Some(config_opts) = obj.get("configOptions").and_then(Value::as_array) {
        for raw_opt in config_opts {
            let Some(opt) = raw_opt.as_object() else {
                continue;
            };
            let config_id = opt
                .get("id")
                .or_else(|| opt.get("configId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let current_val = opt.get("currentValue").and_then(Value::as_str);
            let Some(options) = opt.get("options").and_then(Value::as_array) else {
                continue;
            };

            if config_id == "model" || config_id == "models" {
                for item in options {
                    if let Some(s) = item.as_str() {
                        let mut m = serde_json::Map::new();
                        m.insert("id".to_string(), Value::String(s.to_string()));
                        push_acp_model(
                            &mut catalog.models,
                            &mut seen_models,
                            &m,
                            current_val == Some(s),
                        );
                    } else if let Some(rec) = item.as_object() {
                        let id = rec
                            .get("value")
                            .or_else(|| rec.get("id"))
                            .and_then(Value::as_str);
                        push_acp_model(
                            &mut catalog.models,
                            &mut seen_models,
                            rec,
                            current_val.is_some() && id == current_val,
                        );
                    }
                }
            } else if config_id == "mode" || config_id == "modes" {
                for item in options {
                    let val = extract_option_value(item);
                    if !val.is_empty() && !catalog.modes.contains(&val) {
                        catalog.modes.push(val);
                    }
                }
            } else if config_id == "thought_level" || config_id == "reasoning_effort" {
                if let Some(cur) = current_val.map(str::trim).filter(|s| !s.is_empty()) {
                    current_thought_level = Some(cur.to_string());
                }
                for item in options {
                    let val = extract_option_value(item);
                    if !val.is_empty() && !catalog.thought_levels.contains(&val) {
                        catalog.thought_levels.push(val);
                    }
                }
            }
        }
    }

    // Compatible top-level `models` field:
    // - When `configOptions` already yielded canonical base models (e.g. `agy acp` returns base
    //   models in `configOptions` and flattened `<modelId>-<effort>` variants in
    //   `models.availableModels`), do NOT append duplicates; instead enrich per-model
    //   `supported_efforts` & `default_effort` from `models.availableModels`.
    // - When `configOptions` had no models, fall back to parsing top-level `models`.
    if !catalog.models.is_empty() {
        if let Some(Value::Object(m_obj)) = obj.get("models") {
            let cur_model_id = m_obj.get("currentModelId").and_then(Value::as_str);
            if let Some(arr) = m_obj.get("availableModels").and_then(Value::as_array) {
                enrich_acp_model_efforts_from_available_models(
                    &mut catalog.models,
                    arr,
                    cur_model_id,
                    current_thought_level.as_deref(),
                    &catalog.thought_levels,
                );
            }
        }
    } else {
        match obj.get("models") {
            Some(Value::Array(arr)) => {
                for item in arr {
                    if let Some(rec) = item.as_object() {
                        push_acp_model(&mut catalog.models, &mut seen_models, rec, false);
                    }
                }
            }
            Some(Value::Object(m_obj)) => {
                let cur = m_obj.get("currentModelId").and_then(Value::as_str);
                if let Some(arr) = m_obj.get("availableModels").and_then(Value::as_array) {
                    for item in arr {
                        if let Some(rec) = item.as_object() {
                            let id = rec
                                .get("modelId")
                                .or_else(|| rec.get("id"))
                                .and_then(Value::as_str);
                            push_acp_model(
                                &mut catalog.models,
                                &mut seen_models,
                                rec,
                                cur.is_some() && id == cur,
                            );
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Compatible top-level `modes` field
    let mode_items = match obj.get("modes") {
        Some(Value::Array(arr)) => Some(arr),
        Some(Value::Object(m_obj)) => m_obj.get("availableModes").and_then(Value::as_array),
        _ => None,
    };
    if let Some(items) = mode_items {
        for item in items {
            let val = extract_option_value(item);
            if !val.is_empty() && !catalog.modes.contains(&val) {
                catalog.modes.push(val);
            }
        }
    }

    if !catalog.models.is_empty() && !catalog.models.iter().any(|m| m.is_default) {
        catalog.models[0].is_default = true;
    }

    catalog
}

fn push_acp_model(
    models: &mut Vec<AgentModelDescriptor>,
    seen_models: &mut HashSet<String>,
    entry: &serde_json::Map<String, Value>,
    is_default_hint: bool,
) {
    let id = entry
        .get("value")
        .or_else(|| entry.get("id"))
        .or_else(|| entry.get("modelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if id.is_empty() || !seen_models.insert(id.to_string()) {
        return;
    }
    let display_name = entry
        .get("name")
        .or_else(|| entry.get("label"))
        .or_else(|| entry.get("displayName"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id)
        .to_string();
    let context_window = entry
        .get("contextWindow")
        .or_else(|| entry.get("context_window"))
        .and_then(Value::as_u64);
    let is_default =
        is_default_hint || entry.get("isDefault").and_then(Value::as_bool) == Some(true);
    models.push(AgentModelDescriptor {
        id: id.to_string(),
        display_name,
        context_window,
        is_default,
        supported_efforts: None,
        default_effort: None,
        supported_speeds: None,
    });
}

fn extract_option_value(item: &Value) -> String {
    if let Some(s) = item.as_str() {
        return s.trim().to_string();
    }
    if let Some(obj) = item.as_object() {
        return obj
            .get("value")
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
    }
    String::new()
}

const CANONICAL_EFFORT_ORDER: &[&str] = &[
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
];

fn enrich_acp_model_efforts_from_available_models(
    base_models: &mut [AgentModelDescriptor],
    available_models: &[Value],
    current_model_id: Option<&str>,
    current_thought_level: Option<&str>,
    advertised_thought_levels: &[String],
) {
    let available_ids: Vec<&str> = available_models
        .iter()
        .filter_map(|v| {
            v.as_object().and_then(|o| {
                o.get("modelId")
                    .or_else(|| o.get("id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
        })
        .collect();
    if available_ids.is_empty() {
        return;
    }

    let is_known_effort = |suffix: &str| -> bool {
        let lower = suffix.to_ascii_lowercase();
        CANONICAL_EFFORT_ORDER.contains(&lower.as_str())
            || advertised_thought_levels
                .iter()
                .any(|lv| lv.eq_ignore_ascii_case(&lower))
    };

    for model in base_models.iter_mut() {
        let prefix = format!("{}-", model.id);
        let mut exact_match = false;
        let mut raw_efforts: Vec<String> = Vec::new();
        for aid in &available_ids {
            if *aid == model.id {
                exact_match = true;
            } else if let Some(rest) = aid.strip_prefix(&prefix) {
                if !rest.is_empty() && !rest.contains('-') && is_known_effort(rest) {
                    let norm = rest.to_ascii_lowercase();
                    if !raw_efforts.contains(&norm) {
                        raw_efforts.push(norm);
                    }
                }
            }
        }

        if !raw_efforts.is_empty() {
            let first_listed = raw_efforts[0].clone();
            let mut ordered: Vec<String> = Vec::with_capacity(raw_efforts.len());
            for &canon in CANONICAL_EFFORT_ORDER {
                if raw_efforts.iter().any(|e| e == canon) {
                    ordered.push(canon.to_string());
                }
            }
            for e in &raw_efforts {
                if !ordered.contains(e) {
                    ordered.push(e.clone());
                }
            }

            let cur_effort_for_model = current_model_id
                .and_then(|cid| cid.strip_prefix(&prefix))
                .map(str::to_ascii_lowercase)
                .filter(|ef| ordered.contains(ef));

            let default_effort = cur_effort_for_model
                .or_else(|| {
                    current_thought_level
                        .map(str::to_ascii_lowercase)
                        .filter(|ef| ordered.contains(ef))
                })
                .or(Some(first_listed));

            model.supported_efforts = Some(ordered);
            model.default_effort = default_effort;
        } else if exact_match {
            model.supported_efforts = Some(Vec::new());
            model.default_effort = None;
        }
    }
}

struct SessionCapabilities {
    fork: bool,
    close: bool,
    resume: bool,
    load: bool,
}

impl SessionCapabilities {
    fn from_init(init: &Value) -> Self {
        let caps = init
            .pointer("/result/agentCapabilities")
            .or_else(|| init.pointer("/result/agent_capabilities"));
        let session = caps.and_then(|c| {
            c.get("sessionCapabilities")
                .or_else(|| c.get("session_capabilities"))
        });
        let supported = |value: Option<&Value>| {
            value.is_some_and(|v| v.is_object() || v.as_bool() == Some(true))
        };
        let supports = |key: &str| supported(session.and_then(|s| s.get(key)));
        let load = supports("load")
            || supported(caps.and_then(|c| c.get("loadSession").or_else(|| c.get("load_session"))))
            || caps.is_none();
        Self {
            fork: supports("fork"),
            close: supports("close"),
            resume: supports("resume"),
            load,
        }
    }

    async fn restore(&self, rpc: &Rpc, params: Value) -> Result<Value, AgentError> {
        let timeout = Duration::from_secs(20);
        if self.resume {
            // A few ACP implementations advertise both methods but only implement load.
            // A timeout, auth failure or missing session never triggers a second RPC.
            match rpc.call("session/resume", params.clone(), timeout).await {
                Err(Failure::Remote {
                    code: Some(-32601), ..
                }) if self.load => {}
                result => return result.map_err(Failure::resume_error),
            }
        }
        if self.load {
            return rpc
                .call("session/load", params, timeout)
                .await
                .map_err(Failure::resume_error);
        }
        Err(AgentError::ResumeUnavailable(
            "ACP agent does not support session recovery".into(),
        ))
    }
}

/// Formats resolved MCP servers for ACP v1 `session/*` (`mcpServers` array).
///
/// Resolves each server's `command` to an absolute path via [`crate::process::resolve_executable`]
/// (required by ACP servers such as `dsh --profile acp`), falling back to `server.command` when
/// it is already absolute or cannot be resolved in `env`.
pub fn build_acp_mcp_servers_json(
    servers: &[ResolvedMcpServer],
    env: &BTreeMap<String, String>,
) -> Vec<Value> {
    let mut out = Vec::new();
    for srv in servers {
        let id = srv.id.trim();
        if id.is_empty() {
            continue;
        }
        if let Some(url) = srv.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            let headers: Vec<Value> = srv
                .env
                .iter()
                .map(|(k, v)| json!({ "name": k, "value": v }))
                .collect();
            out.push(json!({
                "type": "http",
                "name": id,
                "url": url,
                "headers": headers,
            }));
            continue;
        }
        let command = srv.command.trim();
        if command.is_empty() {
            continue;
        }
        let abs_cmd = crate::process::resolve_executable(command, env, None)
            .map(|p| {
                if p.is_absolute() {
                    p
                } else {
                    std::fs::canonicalize(&p).unwrap_or(p)
                }
            })
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| command.to_string());
        let env_entries: Vec<Value> = srv
            .env
            .iter()
            .map(|(k, v)| json!({ "name": k, "value": v }))
            .collect();
        out.push(json!({
            "name": id,
            "command": abs_cmd,
            "args": srv.args,
            "env": env_entries,
        }));
    }
    out
}

/// A fork belongs to the child workspace. Use a separate process so the parent's
/// warm session and active configuration stay intact. Only keep resumable IDs.
pub(crate) async fn fork_acp_session(
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    parent: &str,
) -> Result<Option<String>, AgentError> {
    let env = request.sanitized_env(manifest);
    let proc = WarmAcpProcess::spawn(
        manifest,
        &request.workspace_root,
        &env,
        &LaunchPolicy::Default,
    )?;
    let result = async {
        let timeout = Duration::from_secs(20);
        let init = proc.initialize(timeout).await?;
        let caps = SessionCapabilities::from_init(&init);
        if !caps.fork || !(caps.resume || caps.load) {
            return Ok(None);
        }
        let mcp_servers = build_acp_mcp_servers_json(request.effective_mcp_servers(), &env);
        let response = proc
            .rpc
            .call(
                "session/fork",
                json!({
                    "sessionId": parent,
                    "cwd": request.workspace_root.to_string_lossy(),
                    "mcpServers": mcp_servers,
                }),
                timeout,
            )
            .await
            .map_err(Failure::resume_error)?;
        let child = super::rpc::fork_id(parent, response.pointer("/result/sessionId"))?;
        if caps.close {
            proc.close_session(&child).await;
        }
        Ok(Some(child))
    }
    .await;
    proc.dispose().await;
    result
}

/// Probes the live model catalog from an ACP v1 CLI agent via `initialize` + `session/new`,
/// then cleanly closes the temporary session and terminates the probe process.
pub async fn probe_acp_models(
    manifest: &AgentManifest,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<AcpDiscoveredCatalog, AgentError> {
    let proc = WarmAcpProcess::spawn(manifest, cwd, env, &LaunchPolicy::Default)?;
    let step_timeout = timeout.min(Duration::from_secs(12));

    let res = async {
        let init_resp = proc.initialize(step_timeout).await?;
        let supports_close = SessionCapabilities::from_init(&init_resp).close;

        let session_resp = proc
            .rpc
            .call(
                "session/new",
                json!({
                    "cwd": cwd.to_string_lossy(),
                    "mcpServers": [],
                }),
                step_timeout,
            )
            .await?;

        let catalog = session_resp
            .get("result")
            .map(extract_acp_config_catalog)
            .unwrap_or_default();

        if supports_close {
            if let Some(sid) = session_resp
                .pointer("/result/sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                proc.close_session(sid).await;
            }
        }

        Ok(catalog)
    }
    .await;

    proc.dispose().await;
    res
}

/// Encodes a Fail-Closed ACP `session/request_permission` JSON-RPC response payload.
pub fn format_acp_permission_response(
    options: &[ApprovalOptionHint],
    decision: ApprovalDecision,
) -> Value {
    let chosen = match decision {
        ApprovalDecision::AllowAlways => options
            .iter()
            .find(|o| o.kind == ApprovalOptionKind::AllowAlways)
            .or_else(|| {
                options
                    .iter()
                    .find(|o| o.kind == ApprovalOptionKind::AllowOnce)
            }),
        ApprovalDecision::Allow | ApprovalDecision::AllowTurn | ApprovalDecision::AllowSession => {
            options
                .iter()
                .find(|o| o.kind == ApprovalOptionKind::AllowOnce)
        }
        ApprovalDecision::Deny => options.iter().find(|o| o.kind == ApprovalOptionKind::Deny),
    };

    if let Some(opt) = chosen {
        json!({
            "outcome": {
                "outcome": "selected",
                "optionId": opt.option_id,
            }
        })
    } else {
        json!({
            "outcome": {
                "outcome": "cancelled"
            }
        })
    }
}

fn config_ids(options: &[Value]) -> Vec<String> {
    options
        .iter()
        .filter_map(|opt| {
            opt.get("id")
                .or_else(|| opt.get("configId"))?
                .as_str()
                .map(str::to_owned)
        })
        .collect()
}

// currentValue is the session's own baseline on new/load/resume. The model
// catalog may synthesize defaults from display order, which is not sufficient
// evidence to issue a configuration RPC.
fn current_choice(options: &[Value], id: &str) -> Option<String> {
    let option = options.iter().find(|opt| {
        opt.get("id")
            .or_else(|| opt.get("configId"))
            .and_then(Value::as_str)
            == Some(id)
    })?;
    let value = option.get("currentValue")?.as_str()?.trim();
    if value.is_empty()
        || option
            .get("options")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.iter().any(|v| extract_option_value(v) == value))
    {
        return None;
    }
    Some(value.to_owned())
}

// An omitted preference only needs a write after Ollie applied an override.
// Without an advertised baseline the session remains under CLI control.
fn next_choice(
    requested: Option<&str>,
    applied: Option<&str>,
    baseline: Option<&str>,
) -> Option<String> {
    requested
        .filter(|v| !v.is_empty() && *v != "default")
        .or(applied.and(baseline))
        .filter(|v| Some(*v) != applied.or(baseline))
        .map(str::to_owned)
}

struct WarmAcpState {
    launch_signature: String,
    prompt_caps: AcpPromptCapabilities,
    supports_close: bool,
    options: Vec<String>,
    acp_session_id: Option<String>,
    advertised_modes: Vec<String>,
    baseline_model: Option<String>,
    baseline_effort: Option<String>,
    applied_model: Option<String>,
    applied_effort: Option<String>,
    applied_mode: Option<String>,

    active_turn_tx: Option<mpsc::Sender<Frame>>,
    last_used: Instant,
    busy: bool,
    closed: bool,
}

struct WarmAcpProcess {
    spawn_cwd: PathBuf,
    rpc: Arc<Rpc>,
    stderr_buf: Arc<Mutex<String>>,
    state: Arc<Mutex<WarmAcpState>>,
    child: tokio::sync::Mutex<Child>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    // The CLI may consult its settings again when resuming a session.
    _settings_dir: Option<tempfile::TempDir>,
}

// A server request always needs a response, including outside a prompt (e.g.
// during session/resume). Never reply to notifications or grant file access.
fn reject_server_request(rpc: &Rpc, frame: &Frame) -> Result<(), Failure> {
    if let Some(id) = frame.get("id").filter(|id| !id.is_null()) {
        rpc.send(&json!({"jsonrpc":"2.0","id":id,
            "error":{"code":-32601,"message":"Unsupported ACP client request"}}))?;
    }
    Ok(())
}

impl WarmAcpProcess {
    fn spawn(
        manifest: &AgentManifest,
        cwd: &Path,
        env: &BTreeMap<String, String>,
        policy: &LaunchPolicy,
    ) -> Result<Arc<Self>, AgentError> {
        let binary = manifest
            .binary()
            .ok_or_else(|| AgentError::Protocol("empty ACP command".to_string()))?;
        let mut args = manifest.command[1..].to_vec();
        if manifest.dialect_id.as_deref() == Some("antigravity") {
            args.push("--sandbox".into());
            // Keep probes, forks and turns on the same account storage.
            if !manifest.custom {
                args.push(format!(
                    "--gemini-dir={}",
                    permissions::gemini_dir(env)?.display()
                ));
            }
        }
        let settings_dir = policy.configure(&mut args)?;
        let mut child = spawn_agent_process(binary, &args, cwd, env)?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AgentError::Protocol("missing ACP child stdin".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AgentError::Protocol("missing ACP child stdout".to_string()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AgentError::Protocol("missing ACP child stderr".to_string()))?;

        let (stdin_tx, writer_handle) = transport::spawn_writer(stdin, true);
        let rpc = Arc::new(Rpc::new(stdin_tx));
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let state = Arc::new(Mutex::new(WarmAcpState {
            launch_signature: String::new(),
            prompt_caps: AcpPromptCapabilities::default(),
            supports_close: false,
            options: Vec::new(),
            acp_session_id: None,
            advertised_modes: Vec::new(),
            baseline_model: None,
            baseline_effort: None,
            applied_model: None,
            applied_effort: None,
            applied_mode: None,

            active_turn_tx: None,
            last_used: Instant::now(),
            busy: false,
            closed: false,
        }));

        // Stderr drainer task
        let stderr_clone = stderr_buf.clone();
        let stderr_handle = tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut line_buf = Vec::new();
            while let Ok(Some(line)) = read_lossy_line_limited_inner(
                &mut reader,
                &mut line_buf,
                MAX_CLI_STDERR_LINE_BYTES,
                true,
            )
            .await
            {
                let mut buf = stderr_clone.lock();
                if !buf.is_empty() {
                    buf.push('\n');
                }
                buf.push_str(&line);
                if buf.len() > 8192 {
                    let mut split = buf.len() - 8192;
                    while split < buf.len() && !buf.is_char_boundary(split) {
                        split += 1;
                    }
                    buf.drain(..split);
                }
            }
        });

        // Stdout reader & RPC demultiplexer task
        let reader_rpc = rpc.clone();
        let state_clone = state.clone();
        let stderr_for_exit = stderr_buf.clone();
        let binary_name = binary.to_string();
        let reader_handle = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line_buf = Vec::new();
            while let Ok(Some(line)) =
                read_lossy_line_limited(&mut reader, &mut line_buf, MAX_CLI_LINE_BYTES).await
            {
                let Ok(Value::Object(frame)) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(obj) = reader_rpc.dispatch(frame) else {
                    continue;
                };
                let turn_tx = state_clone.lock().active_turn_tx.clone();
                let unrouted = if let Some(tx) = turn_tx {
                    match tx.send(obj).await {
                        Ok(()) => continue,
                        Err(err) => err.0,
                    }
                } else {
                    obj
                };
                if let Err(err) = reject_server_request(&reader_rpc, &unrouted) {
                    reader_rpc.fail_all(&err.message());
                    break;
                }
            }

            // Process stdout closed: mark closed and fail pending RPC calls.
            let err_msg = {
                let stderr = stderr_for_exit.lock().trim().to_string();
                if stderr.is_empty() {
                    format!("{binary_name} acp exited unexpectedly")
                } else {
                    stderr
                }
            };
            {
                let mut st = state_clone.lock();
                st.closed = true;
                st.active_turn_tx = None;
            }
            reader_rpc.fail_all(&err_msg);
        });

        Ok(Arc::new(Self {
            spawn_cwd: cwd.to_owned(),
            rpc,
            stderr_buf,
            state,
            child: tokio::sync::Mutex::new(child),
            tasks: Mutex::new(vec![writer_handle, stderr_handle, reader_handle]),
            _settings_dir: settings_dir,
        }))
    }

    async fn initialize(&self, timeout: Duration) -> Result<Value, AgentError> {
        let init = self
            .rpc
            .call(
                "initialize",
                json!({
                    "protocolVersion": 1, "clientCapabilities": {},
                    "clientInfo": {"name":"ollie", "version": OLLIE_CLIENT_VERSION}
                }),
                timeout,
            )
            .await?;
        if init
            .pointer("/result/protocolVersion")
            .and_then(Value::as_u64)
            .is_some_and(|version| version != 1)
        {
            return Err(AgentError::Protocol("ACP v1 required".into()));
        }
        Ok(init)
    }

    async fn close_session(&self, id: &str) {
        let _ = self
            .rpc
            .call(
                "session/close",
                json!({ "sessionId": id }),
                Duration::from_millis(500),
            )
            .await;
    }

    async fn configure(
        &self,
        session: &str,
        config_id: &str,
        value: &str,
        legacy: Option<(&'static str, &'static str)>,
    ) -> Result<Value, AgentError> {
        let advertised = self.state.lock().options.iter().any(|opt| opt == config_id);
        let try_legacy = |(method, key): (&'static str, &'static str)| async move {
            self.rpc
                .call(
                    method,
                    json!({"sessionId":session,(key):value}),
                    Duration::from_secs(10),
                )
                .await
        };
        let reply = match legacy {
            Some(legacy) if !advertised => try_legacy(legacy).await?,
            _ => {
                let response = self
                    .rpc
                    .call(
                        "session/set_config_option",
                        json!({"sessionId":session,"configId":config_id,"value":value}),
                        Duration::from_secs(10),
                    )
                    .await;
                match (response, legacy) {
                    (
                        Err(Failure::Remote {
                            code: Some(-32601), ..
                        }),
                        Some(legacy),
                    ) => try_legacy(legacy).await?,
                    (response, _) => response?,
                }
            }
        };
        if reply.pointer("/result/ok").and_then(Value::as_bool) == Some(false)
            || reply.get("result").and_then(Value::as_bool) == Some(false)
        {
            return Err(AgentError::Protocol(format!(
                "ACP rejected {config_id}={value}"
            )));
        }
        if let Some(options) = reply
            .pointer("/result/configOptions")
            .and_then(Value::as_array)
        {
            if let Some(current) = options
                .iter()
                .find(|opt| {
                    opt.get("id")
                        .or_else(|| opt.get("configId"))
                        .and_then(Value::as_str)
                        == Some(config_id)
                })
                .and_then(|opt| opt.get("currentValue"))
                .and_then(Value::as_str)
            {
                if current != value {
                    return Err(AgentError::Protocol(format!(
                        "ACP rejected {config_id}={value} (active: {current})"
                    )));
                }
            }
            self.state.lock().options = config_ids(options);
        }
        Ok(reply)
    }

    async fn dispose(&self) {
        {
            let mut st = self.state.lock();
            st.closed = true;
            st.active_turn_tx = None;
        }
        self.rpc.fail_all("CLI process disposed");
        let handles: Vec<_> = self.tasks.lock().drain(..).collect();
        for h in handles {
            h.abort();
        }
        let mut child = self.child.lock().await;
        terminate_child(&mut child).await;
    }
}

/// Per-session warm ACP process pool with automatic idle TTL cleanup.
pub struct AcpWarmPool {
    procs: Mutex<HashMap<String, Arc<WarmAcpProcess>>>,
    idle_ttl: Duration,
}

impl Default for AcpWarmPool {
    fn default() -> Self {
        Self::new(DEFAULT_WARM_POOL_TTL)
    }
}

impl AcpWarmPool {
    pub fn new(idle_ttl: Duration) -> Self {
        Self {
            procs: Mutex::new(HashMap::new()),
            idle_ttl,
        }
    }

    fn acquire(
        &self,
        key: &str,
        launch_signature: String,
        native_id: Option<&str>,
        spawn: impl FnOnce() -> Result<Arc<WarmAcpProcess>, AgentError>,
    ) -> Result<(Arc<WarmAcpProcess>, Option<Arc<WarmAcpProcess>>), AgentError> {
        let mut guard = self.procs.lock();
        if let Some(existing) = guard.get(key) {
            let st = existing.state.lock();
            if st.busy || Arc::strong_count(existing) > 1 {
                return Err(AgentError::Protocol(
                    "ACP session already has an active lease".into(),
                ));
            }
            // A replay, fork or revert clears the requested ID. Never attach it to the
            // old process even if thread, agent and environment have not changed.
            if !st.closed
                && st.launch_signature == launch_signature
                && native_id.is_some()
                && st.acp_session_id.as_deref() == native_id
            {
                return Ok((existing.clone(), None));
            }
        }
        let fresh = spawn()?;
        fresh.state.lock().launch_signature = launch_signature;
        let old = guard.insert(key.to_string(), fresh.clone());
        Ok((fresh, old))
    }

    fn remove_if_same(&self, key: &str, target: &Arc<WarmAcpProcess>) {
        let mut guard = self.procs.lock();
        if let Some(cur) = guard.get(key) {
            if Arc::ptr_eq(cur, target) {
                guard.remove(key);
            }
        }
    }

    /// Reaps warm processes that have remained idle past `idle_ttl`.
    pub async fn sweep_idle(&self) {
        self.sweep_idle_for(self.idle_ttl).await;
    }

    pub fn idle_since_times(&self) -> Vec<Instant> {
        self.procs
            .lock()
            .values()
            .filter_map(|proc| {
                let st = proc.state.lock();
                (!st.closed && !st.busy && Arc::strong_count(proc) == 1).then_some(st.last_used)
            })
            .collect()
    }

    pub async fn sweep_idle_for(&self, ttl: Duration) {
        let expired: Vec<Arc<WarmAcpProcess>> = {
            let mut guard = self.procs.lock();
            let mut stale_keys = Vec::new();
            for (k, proc) in guard.iter() {
                let st = proc.state.lock();
                if st.closed
                    || (!st.busy && Arc::strong_count(proc) == 1 && st.last_used.elapsed() >= ttl)
                {
                    stale_keys.push(k.clone());
                }
            }
            stale_keys
                .into_iter()
                .filter_map(|k| guard.remove(&k))
                .collect()
        };
        for proc in expired {
            proc.dispose().await;
        }
    }

    pub(crate) async fn release_workspace(&self, path: &Path) {
        let idle = super::take_unleased(&self.procs, |proc| {
            proc.spawn_cwd == path && !proc.state.lock().busy
        });
        for proc in idle {
            proc.dispose().await;
        }
    }

    /// Gracefully terminates every warm ACP child process in the pool.
    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<WarmAcpProcess>> = {
            let mut guard = self.procs.lock();
            guard.drain().map(|(_, p)| p).collect()
        };
        for proc in all {
            proc.dispose().await;
        }
    }
}

/// Executes a single turn against an ACP v1 CLI agent (`agy acp`, `dsh --profile acp`,
/// or custom ACP agents).
#[allow(clippy::too_many_arguments)]
pub async fn run_acp_turn(
    pool: &Arc<AcpWarmPool>,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: Arc<dyn PermissionGate>,
    question_gate: Arc<dyn QuestionGate>,
    cancel_token: CancellationToken,
    steer_rx: mpsc::Receiver<SteerRequest>,
) -> Result<AgentTurnOutcome, AgentError> {
    let mut env = request.sanitized_env(manifest);
    let policy = LaunchPolicy::for_turn(manifest, request.execution_mode, &mut env)?;
    let env_hash = compute_env_hash(
        &env,
        request.account.as_ref().map(|a| a.account_id.as_str()),
    );
    let mcp_sig = compute_mcp_signature(request.effective_mcp_servers());
    // A restored session may only have one writer. Retire its previous
    // process on policy changes, including when switching back to an old mode.
    let pool_key = format!("{}::{}", request.thread_id, manifest.id);
    let launch_signature = format!(
        "{}::{}::{}::{:?}::{:?}",
        env_hash,
        mcp_sig,
        policy.signature(),
        manifest.command,
        request.workspace_root
    );
    let native_id = request
        .native_session_id
        .as_deref()
        .filter(|s| !s.trim().is_empty());
    let (proc, old_proc) = pool.acquire(&pool_key, launch_signature, native_id, || {
        WarmAcpProcess::spawn(manifest, &request.workspace_root, &env, &policy)
    })?;
    if let Some(old) = old_proc {
        if let Some(id) = native_id.filter(|id| {
            let st = old.state.lock();
            st.supports_close && st.acp_session_id.as_deref() == Some(*id)
        }) {
            old.close_session(id).await;
        }
        old.dispose().await;
    }

    {
        let mut st = proc.state.lock();
        st.busy = true;
    }

    let watchdog = ActivityWatchdog::new(request.idle_timeout);
    let mut acc = TurnAccumulator::default();
    let result: Result<AgentTurnOutcome, AgentError> = async {
        if cancel_token.is_cancelled() {
            return Err(AgentError::Cancelled);
        }
        let acp_session_id = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(AgentError::Cancelled),
            result = prepare_session(&proc, native_id, manifest, request, &env, event_tx) => result?,
        };
        if cancel_token.is_cancelled() {
            return Err(AgentError::Cancelled);
        }
        acc.native_session_id = Some(acp_session_id.clone());
        emit_event(
            event_tx,
            AgentRuntimeEvent::SessionReady {
                native_session_id: acp_session_id.clone(),
            },
        )
        .await;

        let requested_model = request
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty() && *m != "default")
            .map(str::to_string);
        let requested_effort = request
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty() && *e != "default")
            .map(str::to_string);
        let requested_speed = request
            .inference_speed
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "default")
            .map(str::to_string);
        let (resolved_model, resolved_effort) = {
            let st = proc.state.lock();
            (
                requested_model
                    .or_else(|| st.applied_model.clone())
                    .or_else(|| st.baseline_model.clone()),
                requested_effort
                    .or_else(|| st.applied_effort.clone())
                    .or_else(|| st.baseline_effort.clone()),
            )
        };
        acc.record_metadata(resolved_model, resolved_effort, requested_speed);
        if acc.resolved_model_id.is_some()
            || acc.resolved_reasoning_effort.is_some()
            || acc.resolved_inference_speed.is_some()
        {
            emit_event(
                event_tx,
                AgentRuntimeEvent::MetadataResolved {
                    model_id: acc.resolved_model_id.clone(),
                    reasoning_effort: acc.resolved_reasoning_effort.clone(),
                    inference_speed: acc.resolved_inference_speed.clone(),
                },
            )
            .await;
        }

        run_prompt(
            &proc,
            &acp_session_id,
            manifest,
            request,
            event_tx,
            permission_gate,
            question_gate,
            cancel_token,
            steer_rx,
            &watchdog,
            acc,
        )
        .await
    }
    .await;

    watchdog.stop();
    if request.is_peer_review() {
        let session = {
            let mut st = proc.state.lock();
            st.active_turn_tx = None;
            st.acp_session_id.take().filter(|_| st.supports_close)
        };
        if let Some(id) = session {
            proc.close_session(&id).await;
        }
    }
    if result.is_err() {
        pool.remove_if_same(&pool_key, &proc);
        proc.dispose().await;
    }
    {
        let mut st = proc.state.lock();
        st.active_turn_tx = None;
        st.busy = false;
        st.last_used = Instant::now();
    }

    result
}

async fn prepare_session(
    proc: &WarmAcpProcess,
    native_id: Option<&str>,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    env: &BTreeMap<String, String>,
    event_tx: &AgentEventCallback,
) -> Result<String, AgentError> {
    let dialect = get_acp_dialect(manifest.dialect_id.as_deref());
    let effort_key = |ids: &[String]| {
        if ids.iter().any(|s| s == "reasoning_effort") {
            "reasoning_effort"
        } else {
            dialect.thought_config_id
        }
    };
    let existing_sid = proc.state.lock().acp_session_id.clone();
    let acp_session_id = if let Some(id) = existing_sid {
        id
    } else {
        let init = proc.initialize(Duration::from_secs(20)).await?;
        let caps = SessionCapabilities::from_init(&init);
        let mcp_servers = build_acp_mcp_servers_json(request.effective_mcp_servers(), env);
        let mut params = json!({
            "cwd": request.workspace_root.to_string_lossy(),
            "mcpServers": mcp_servers,
        });
        let response = if let Some(id) = native_id {
            params["sessionId"] = json!(id);
            caps.restore(&proc.rpc, params).await?
        } else {
            proc.rpc
                .call("session/new", params, Duration::from_secs(25))
                .await?
        };
        let info = response
            .get("result")
            .ok_or_else(|| AgentError::Protocol("Invalid ACP session response".into()))?;
        let sid = info
            .get("sessionId")
            .and_then(Value::as_str)
            .or(native_id)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AgentError::Protocol("Missing ACP sessionId".into()))?
            .to_owned();
        if native_id.is_some_and(|id| id != sid) {
            return Err(AgentError::Protocol(
                "ACP resumed an unexpected session".into(),
            ));
        }
        let catalog = extract_acp_config_catalog(info);
        {
            let mut st = proc.state.lock();
            st.acp_session_id = Some(sid.clone());
            st.prompt_caps = AcpPromptCapabilities::from_initialize(&init);
            st.supports_close = caps.close;
            st.advertised_modes = catalog.modes;
            if let Some(opts) = info.get("configOptions").and_then(Value::as_array) {
                st.options = config_ids(opts);
                st.baseline_model = current_choice(opts, dialect.model_config_id);
                st.baseline_effort = current_choice(opts, effort_key(&st.options));
            }
            // Legacy ACP uses session/set_model and a separate model list.
            if !st.options.iter().any(|id| id == dialect.model_config_id) {
                st.baseline_model = info
                    .pointer("/models/currentModelId")
                    .and_then(Value::as_str)
                    .filter(|id| catalog.models.iter().any(|m| m.id == *id))
                    .map(str::to_owned);
            }
        }
        if !catalog.models.is_empty() {
            emit_event(
                event_tx,
                AgentRuntimeEvent::ModelsDiscovered {
                    agent_id: manifest.id.clone(),
                    models: catalog.models,
                },
            )
            .await;
        }
        sid
    };

    // 3. Configuration is committed to the cache only after a positive CLI response.
    let model = {
        let st = proc.state.lock();
        next_choice(
            request.model_id.as_deref(),
            st.applied_model.as_deref(),
            st.baseline_model.as_deref(),
        )
    };
    if let Some(model) = model {
        let reply = proc
            .configure(
                &acp_session_id,
                dialect.model_config_id,
                &model,
                Some(("session/set_model", "modelId")),
            )
            .await?;
        let mut st = proc.state.lock();
        // The newly selected model may have different effort levels or none.
        // Never restore a previous model's effort on this one.
        st.baseline_effort = reply
            .pointer("/result/configOptions")
            .and_then(Value::as_array)
            .and_then(|opts| current_choice(opts, effort_key(&st.options)));
        st.applied_model = Some(model);
        st.applied_effort = None;
        st.applied_mode = None;
    }
    let effort = {
        let st = proc.state.lock();
        next_choice(
            request.reasoning_effort.as_deref(),
            st.applied_effort.as_deref(),
            st.baseline_effort.as_deref(),
        )
    };
    if let Some(effort) = effort {
        let option = effort_key(&proc.state.lock().options);
        proc.configure(&acp_session_id, option, &effort, None)
            .await?;
        proc.state.lock().applied_effort = Some(effort);
    }

    let modes = {
        let st = proc.state.lock();
        // DSH 0.2.2 exposes only model and reasoning_effort. Use its startup
        // policy when neither ACP mode API is advertised.
        if dialect.id == "dsh"
            && st.advertised_modes.is_empty()
            && !st.options.iter().any(|id| id == dialect.mode_config_id)
        {
            return Ok(acp_session_id);
        }
        st.advertised_modes.clone()
    };
    let resolution = map_execution_mode_to_acp(
        manifest.dialect_id.as_deref(),
        request.execution_mode,
        Some(&modes),
    );
    let native_mode = resolution.native_mode.ok_or_else(|| {
        AgentError::Protocol(format!(
            "ACP agent does not offer {:?} mode",
            request.execution_mode
        ))
    })?;
    // Generic ACP agents without any mode API may operate under their default
    // supervised policy. Never substitute a prompt for a required policy downgrade.
    let require_mode = !modes.is_empty()
        || dialect.id == "antigravity"
        || request.execution_mode != AgentExecutionMode::Supervised
        || proc.state.lock().applied_mode.is_some();
    if require_mode && proc.state.lock().applied_mode.as_deref() != Some(native_mode.as_str()) {
        proc.configure(
            &acp_session_id,
            dialect.mode_config_id,
            &native_mode,
            Some(("session/set_mode", "modeId")),
        )
        .await?;
        proc.state.lock().applied_mode = Some(native_mode);
    }
    Ok(acp_session_id)
}

#[allow(clippy::too_many_arguments)]
async fn run_prompt(
    proc: &WarmAcpProcess,
    acp_session_id: &str,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: Arc<dyn PermissionGate>,
    question_gate: Arc<dyn QuestionGate>,
    cancel_token: CancellationToken,
    mut steer_rx: mpsc::Receiver<SteerRequest>,
    watchdog: &ActivityWatchdog,
    mut acc: TurnAccumulator,
) -> Result<AgentTurnOutcome, AgentError> {
    let format = InputFormat::Acp(proc.state.lock().prompt_caps);
    let (prompt, compiled_prompt_len) =
        prepare_prompt(request, &request.context_blocks, format, event_tx).await?;
    let (line_tx, mut line_rx) = mpsc::channel::<Frame>(transport::STDOUT_CAPACITY);
    proc.state.lock().active_turn_tx = Some(line_tx);
    if cancel_token.is_cancelled() {
        return Err(AgentError::Cancelled);
    }
    let mut params = json!({"sessionId": acp_session_id});
    params["prompt"] = prompt;
    let (_pending, mut prompt_done_rx) = proc.rpc.begin("session/prompt", params)?;

    let mut dsh_calls = (manifest.dialect_id.as_deref() == Some("dsh"))
        .then(|| dsh_approvals::Calls::new(acp_session_id));
    let mut cancelling = false;
    let mut timed_out = false;
    let mut steering = Vec::new();
    let deadline = tokio::time::sleep(Duration::ZERO);
    tokio::pin!(deadline);
    watchdog.touch();
    let rpc_outcome = loop {
        tokio::select! {
            biased;
            _ = cancel_token.cancelled(), if !cancelling => {
                cancelling = true;
                proc.rpc.send(&json!({
                    "jsonrpc":"2.0", "method":"session/cancel",
                    "params":{"sessionId":acp_session_id}
                }))?;
                deadline.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(5));
            }
            _ = &mut deadline, if cancelling => {
                return Err(AgentError::Protocol("ACP cancellation unconfirmed; terminating the worker".into()));
            }
            res = &mut prompt_done_rx => {
                // Notifications and final response share a single stdout reader.
                while let Ok(line) = line_rx.try_recv() {
                    handle_acp_line(&line, proc, manifest, request, event_tx, &permission_gate,
                        &question_gate, watchdog, &cancel_token, &mut acc, dsh_calls.as_mut()).await?;
                }
                break Some(res.map_err(|_|"ACP response channel closed".to_owned()).and_then(|result|result.map_err(Failure::message)));
            }
            maybe_line = line_rx.recv() => {
                let Some(line) = maybe_line else { break None };
                watchdog.touch();
                handle_acp_line(&line, proc, manifest, request, event_tx, &permission_gate,
                    &question_gate, watchdog, &cancel_token, &mut acc, dsh_calls.as_mut()).await?;
            }
            _ = proc.rpc.writer_closed() => {
                return Err(AgentError::Protocol("ACP stdin closed unexpectedly".into()));
            }
            Some(control) = steer_rx.recv(), if !cancelling => {
                if control.expired() { continue; }
                let SteerRequest { note, ack, .. } = control;
                watchdog.touch();
                proc.rpc.steer(&mut steering, "session/prompt", json!({
                    "sessionId": acp_session_id, "prompt":[{"type":"text","text":note}],
                }), None, ack);
            }
            _ = watchdog.wait_expired(), if !cancelling => {
                timed_out = true;
                cancel_token.cancel();
            }
        }
    };

    if timed_out {
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Failed,
            Some(format!(
                "ACP turn became silent for {}s",
                request.idle_timeout.as_secs()
            )),
            compiled_prompt_len,
        ));
    }

    match rpc_outcome {
        Some(Ok(resp)) => {
            if let Some(usage) = resp
                .pointer("/result/usage")
                .and_then(extract_usage_from_value)
            {
                acc.usage = Some(usage.clone());
                emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage }).await;
            }
            let stop = resp
                .pointer("/result/stopReason")
                .or_else(|| resp.pointer("/result/stop_reason"));
            if matches!(stop.and_then(Value::as_str), Some("cancelled" | "canceled")) {
                Ok(acc.into_outcome(
                    TurnOutcomeStatus::Cancelled,
                    Some("ACP cancelled the turn".into()),
                    compiled_prompt_len,
                ))
            } else if acc.rate_limited.is_some() {
                Ok(acc.into_outcome(TurnOutcomeStatus::RateLimited, None, compiled_prompt_len))
            } else if acc.error_message.is_some() {
                Ok(acc.into_outcome(TurnOutcomeStatus::Failed, None, compiled_prompt_len))
            } else if let Some(reason) =
                stop.filter(|v| !matches!(v.as_str(), Some("end_turn" | "endTurn")))
            {
                // Partial answers and refusals cannot advance a native cursor
                // or trigger review. Legacy adapters may omit stopReason.
                let reason = reason.as_str().unwrap_or("invalid stopReason");
                Ok(acc.into_outcome(
                    TurnOutcomeStatus::Failed,
                    Some(format!("ACP stopped before completion: {reason}")),
                    compiled_prompt_len,
                ))
            } else {
                Ok(acc.into_outcome(TurnOutcomeStatus::Completed, None, compiled_prompt_len))
            }
        }
        Some(Err(err_msg)) => {
            if is_rate_limit_message(&err_msg) {
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::RateLimited {
                        message: err_msg.clone(),
                        reset_at: None,
                    },
                )
                .await;
                Ok(acc.into_outcome(
                    TurnOutcomeStatus::RateLimited,
                    Some(err_msg),
                    compiled_prompt_len,
                ))
            } else {
                Ok(acc.into_outcome(
                    TurnOutcomeStatus::Failed,
                    Some(err_msg),
                    compiled_prompt_len,
                ))
            }
        }
        None => {
            let stderr = proc.stderr_buf.lock().trim().to_string();
            let msg = if stderr.is_empty() {
                "ACP stream closed unexpectedly".to_string()
            } else {
                stderr
            };
            if is_rate_limit_message(&msg) {
                Ok(acc.into_outcome(
                    TurnOutcomeStatus::RateLimited,
                    Some(msg),
                    compiled_prompt_len,
                ))
            } else {
                Ok(acc.into_outcome(TurnOutcomeStatus::Failed, Some(msg), compiled_prompt_len))
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_acp_line(
    line: &Frame,
    proc: &WarmAcpProcess,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: &Arc<dyn PermissionGate>,
    question_gate: &Arc<dyn QuestionGate>,
    watchdog: &ActivityWatchdog,
    cancel: &CancellationToken,
    acc: &mut TurnAccumulator,
    mut dsh_calls: Option<&mut dsh_approvals::Calls<'_>>,
) -> Result<(), Failure> {
    if let Some(session_id) = line
        .get("params")
        .and_then(|p| p.get("sessionId"))
        .and_then(Value::as_str)
    {
        if Some(session_id) != acc.native_session_id.as_deref() {
            reject_server_request(&proc.rpc, line)?;
            return Ok(());
        }
    }
    let events = parse_json_object(line);
    if line.contains_key("id")
        && !events.iter().any(|ev| {
            matches!(
                ev,
                ParsedProtocolEvent::PermissionRequest {
                    rpc_id: Some(_),
                    ..
                } | ParsedProtocolEvent::QuestionRequest {
                    rpc_id: Some(_),
                    ..
                }
            )
        })
    {
        reject_server_request(&proc.rpc, line)?;
        return Ok(());
    }
    for ev in events {
        match ev {
            ParsedProtocolEvent::TextDelta { text, .. } => {
                acc.answer_text.push_str(&text);
                emit_event(event_tx, AgentRuntimeEvent::TextDelta { delta: text }).await;
            }
            ParsedProtocolEvent::ReasoningDelta { text, .. } => {
                acc.reasoning_text.push_str(&text);
                emit_event(event_tx, AgentRuntimeEvent::ReasoningDelta { delta: text }).await;
            }
            ParsedProtocolEvent::ToolStarted {
                call_id,
                parent_call_id,
                tool_name,
                summary,
            } => {
                if let Some(calls) = dsh_calls.as_deref_mut() {
                    calls.started(line, &call_id, acc);
                }
                let rec = acc.record_tool_started_with_parent(
                    call_id,
                    parent_call_id,
                    tool_name,
                    summary,
                );
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::ToolCallStarted { tool_call: rec },
                )
                .await;
            }
            ParsedProtocolEvent::ToolOutputDelta {
                call_id,
                text,
                stream,
            } => {
                acc.append_tool_output_delta(&call_id, &text);
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::ToolCallOutputDelta {
                        call_id,
                        delta: text,
                        stream,
                    },
                )
                .await;
            }
            ParsedProtocolEvent::ToolCompleted {
                call_id,
                tool_name,
                summary,
                output_preview,
                status,
                files_read,
                files_modified,
                command_run,
            } => {
                if let Some(calls) = dsh_calls.as_deref_mut() {
                    calls.finished(&call_id);
                }
                let rec = acc.record_tool_completed(
                    call_id,
                    tool_name,
                    summary,
                    output_preview,
                    status,
                    &files_read,
                    &files_modified,
                    command_run.as_deref(),
                );
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::ToolCallCompleted {
                        tool_call: rec,
                        files_read,
                        files_modified,
                        command_run,
                    },
                )
                .await;
            }
            ParsedProtocolEvent::PlanUpdated { plan_items } => {
                acc.plan_items = plan_items.clone();
                emit_event(event_tx, AgentRuntimeEvent::PlanUpdated { plan_items }).await;
            }
            ParsedProtocolEvent::Usage { usage } => {
                acc.usage = Some(usage.clone());
                emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage }).await;
            }
            ParsedProtocolEvent::PermissionRequest {
                rpc_id,
                tool_name,
                summary,
                detail,
                options,
                ..
            } => {
                let risk_level = classify_risk_level(&tool_name, &summary);
                let mut prompt = ApprovalPrompt {
                    thread_id: request.thread_id.clone(),
                    turn_id: request.turn_id.clone(),
                    agent_id: manifest.id.clone(),
                    tool_name,
                    risk_level,
                    target_summary: summary,
                    detail,
                    options: options.clone(),
                };
                if line.get("method").and_then(Value::as_str) == Some("session/request_permission")
                {
                    if let Some(calls) = &dsh_calls {
                        calls.describe(&mut prompt, &request.workspace_root);
                    }
                }
                let decision = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => None,
                    decision = evaluate_permission(request.execution_mode, permission_gate.as_ref(), prompt, watchdog) => Some(decision),
                };
                let result_payload = match decision {
                    Some(d) if !cancel.is_cancelled() => {
                        format_acp_permission_response(&options, d)
                    }
                    _ => json!({"outcome":{"outcome":"cancelled"}}),
                };
                if let Some(id) = rpc_id {
                    proc.rpc.send(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result_payload,
                    }))?;
                }
            }
            ParsedProtocolEvent::QuestionRequest {
                rpc_id,
                prompt,
                options,
                allow_multiple,
                allow_free_text,
                detail,
                ..
            } => {
                let q_prompt = QuestionPrompt {
                    thread_id: request.thread_id.clone(),
                    turn_id: request.turn_id.clone(),
                    agent_id: manifest.id.clone(),
                    prompt,
                    options,
                    allow_multiple,
                    allow_free_text,
                    detail,
                };
                let answer = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => None,
                    answer = evaluate_question(question_gate.as_ref(), q_prompt, watchdog) => answer,
                };
                let result_payload = match answer {
                    Some(ans) => json!({
                        "outcome": "answered",
                        "answers": { "q_1": [ans.clone()] },
                        "freeText": ans,
                    }),
                    None => json!({
                        "outcome": "cancelled",
                        "answers": {},
                    }),
                };
                if let Some(id) = rpc_id {
                    proc.rpc.send(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result_payload,
                    }))?;
                }
            }
            ParsedProtocolEvent::RateLimited { message, reset_at } => {
                acc.rate_limited = Some((message.clone(), reset_at.clone()));
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::RateLimited { message, reset_at },
                )
                .await;
            }
            ParsedProtocolEvent::Error { message } => {
                acc.error_message = Some(message);
            }
            ParsedProtocolEvent::SessionReady { session_ref } => {
                acc.native_session_id = Some(session_ref.clone());
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::SessionReady {
                        native_session_id: session_ref,
                    },
                )
                .await;
            }
            ParsedProtocolEvent::FinalAnswer { text, usage, .. } => {
                if !text.is_empty() {
                    acc.final_answer_override = Some(text);
                }
                if let Some(u) = usage {
                    acc.usage = Some(u.clone());
                    emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage: u }).await;
                }
            }
        }
    }
    Ok(())
}

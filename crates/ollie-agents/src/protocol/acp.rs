//! Async JSON-RPC 2.0 ACP v1 runner with dialect mapping (`antigravity`, `dsh`, `generic`),
//! passive `configOptions` model discovery, Fail-Closed permissions, warm session reuse,
//! `session/cancel`, and live steering.

use ollie_core::{AgentExecutionMode, AgentModelDescriptor, ApprovalDecision};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot};

use crate::manifest::{build_sanitized_env, current_host_env, AgentManifest};
use crate::process::{spawn_agent_process, terminate_child};
use crate::protocol::normalizer::{parse_protocol_line, ParsedProtocolEvent};
use crate::protocol::{
    build_plan_mode_fallback_block, build_prompt_with_context, classify_risk_level,
    compute_env_hash, emit_event, evaluate_permission, evaluate_question, extract_usage_from_value,
    is_rate_limit_message, ActivityWatchdog, AgentError, AgentEventCallback, AgentRuntimeEvent,
    AgentTurnOutcome, AgentTurnRequest, ApprovalOptionHint, ApprovalOptionKind, ApprovalPrompt,
    CancellationToken, PermissionGate, QuestionGate, QuestionPrompt, TurnAccumulator,
    TurnOutcomeStatus, DEFAULT_WARM_POOL_TTL, OLLIE_CLIENT_VERSION,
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
    auto_candidates: &["auto", "yolo"],
    thought_config_id: "thought_level",
    model_config_id: "model",
    mode_config_id: "mode",
};

pub const ACP_DIALECT_DSH: AcpDialect = AcpDialect {
    id: "dsh",
    plan_candidates: &["plan", "read-only"],
    supervised_candidates: &["default"],
    accept_edits_candidates: &["workspace-write", "accept-edits"],
    auto_candidates: &["auto", "full-auto", "workspace-write"],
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
        "code",
        "workspace-write",
    ],
    auto_candidates: &["auto", "yolo", "full-auto", "bypass", "bypassPermissions"],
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
        for cand in candidates {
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
            native_mode: if requested_mode == AgentExecutionMode::Supervised {
                lower_map.get("default").cloned()
            } else {
                None
            },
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

/// Probes the live model catalog from an ACP v1 CLI agent via `initialize` + `session/new`,
/// then cleanly closes the temporary session and terminates the probe process.
pub async fn probe_acp_models(
    manifest: &AgentManifest,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<AcpDiscoveredCatalog, AgentError> {
    let proc = WarmAcpProcess::spawn(manifest, cwd, env)?;
    let step_timeout = timeout.min(Duration::from_secs(12));

    let res = async {
        let init_resp = proc
            .call_rpc(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {
                        "name": "ollie",
                        "version": OLLIE_CLIENT_VERSION,
                    }
                }),
                Some(step_timeout),
            )
            .await
            .map_err(AgentError::Protocol)?;

        let supports_close = init_resp
            .pointer("/result/agentCapabilities/sessionCapabilities/close")
            .is_some()
            || init_resp
                .pointer("/result/agentCapabilities/session_capabilities/close")
                .is_some();

        let session_resp = proc
            .call_rpc(
                "session/new",
                json!({
                    "cwd": cwd.to_string_lossy(),
                    "mcpServers": [],
                }),
                Some(step_timeout),
            )
            .await
            .map_err(AgentError::Protocol)?;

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
                let _ = proc
                    .call_rpc(
                        "session/close",
                        json!({ "sessionId": sid }),
                        Some(Duration::from_millis(500)),
                    )
                    .await;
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
            .or_else(|| options.iter().find(|o| o.kind == ApprovalOptionKind::AllowOnce)),
        ApprovalDecision::Allow => options
            .iter()
            .find(|o| o.kind == ApprovalOptionKind::AllowOnce)
            .or_else(|| {
                options
                    .iter()
                    .find(|o| o.kind == ApprovalOptionKind::AllowAlways)
            }),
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

struct WarmAcpState {
    initialized: bool,
    acp_session_id: Option<String>,
    advertised_modes: Vec<String>,
    applied_model: Option<String>,
    applied_effort: Option<String>,
    applied_mode: Option<String>,
    discovered_emitted: bool,
    active_turn_tx: Option<mpsc::UnboundedSender<String>>,
    last_used: Instant,
    busy: bool,
    closed: bool,
}

type PendingRpcMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct WarmAcpProcess {
    stdin_tx: mpsc::UnboundedSender<String>,
    pending_rpc: PendingRpcMap,
    rpc_seq: AtomicU64,
    stderr_buf: Arc<Mutex<String>>,
    state: Arc<Mutex<WarmAcpState>>,
    child: tokio::sync::Mutex<Child>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl WarmAcpProcess {
    fn spawn(
        manifest: &AgentManifest,
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<Arc<Self>, AgentError> {
        let binary = manifest
            .binary()
            .ok_or_else(|| AgentError::Protocol("empty ACP command".to_string()))?;
        let args = if manifest.command.len() > 1 {
            &manifest.command[1..]
        } else {
            &[]
        };
        let mut child = spawn_agent_process(binary, args, cwd, env)?;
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

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let state = Arc::new(Mutex::new(WarmAcpState {
            initialized: false,
            acp_session_id: None,
            advertised_modes: Vec::new(),
            applied_model: None,
            applied_effort: None,
            applied_mode: None,
            discovered_emitted: false,
            active_turn_tx: None,
            last_used: Instant::now(),
            busy: false,
            closed: false,
        }));

        // Stdin writer task
        let writer_handle = tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                if stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        // Stderr drainer task
        let stderr_clone = stderr_buf.clone();
        let stderr_handle = tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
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
        let pending_clone = pending_rpc.clone();
        let state_clone = state.clone();
        let stderr_for_exit = stderr_buf.clone();
        let binary_name = binary.to_string();
        let reader_handle = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
                    // JSON-RPC response frame (has id, no method)
                    if obj.contains_key("id") && !obj.contains_key("method") {
                        if let Some(id_num) = obj.get("id").and_then(Value::as_u64) {
                            let tx = pending_clone.lock().remove(&id_num);
                            if let Some(tx) = tx {
                                if let Some(err) = obj.get("error") {
                                    let msg = err
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string)
                                        .unwrap_or_else(|| err.to_string());
                                    let _ = tx.send(Err(msg));
                                } else {
                                    let _ = tx.send(Ok(Value::Object(obj)));
                                }
                            }
                        }
                        continue;
                    }
                }

                let turn_tx = state_clone.lock().active_turn_tx.clone();
                if let Some(tx) = turn_tx {
                    let _ = tx.send(line);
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
            let pending: Vec<_> = pending_clone.lock().drain().collect();
            for (_, tx) in pending {
                let _ = tx.send(Err(err_msg.clone()));
            }
        });

        Ok(Arc::new(Self {
            stdin_tx,
            pending_rpc,
            rpc_seq: AtomicU64::new(1),
            stderr_buf,
            state,
            child: tokio::sync::Mutex::new(child),
            tasks: Mutex::new(vec![writer_handle, stderr_handle, reader_handle]),
        }))
    }

    fn is_alive(&self) -> bool {
        !self.state.lock().closed
    }

    fn send_json(&self, val: &Value) {
        if let Ok(serialized) = serde_json::to_string(val) {
            let _ = self.stdin_tx.send(serialized);
        }
    }

    async fn call_rpc(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, String> {
        if !self.is_alive() {
            return Err(format!("ACP process closed when calling '{method}'"));
        }
        let id = self.rpc_seq.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending_rpc.lock().insert(id, tx);
        self.send_json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }));

        match timeout {
            Some(dur) => match tokio::time::timeout(dur, rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(format!("ACP process closed during '{method}'")),
                Err(_) => {
                    self.pending_rpc.lock().remove(&id);
                    Err(format!("ACP call '{method}' timed out after {dur:?}"))
                }
            },
            None => match rx.await {
                Ok(res) => res,
                Err(_) => Err(format!("ACP process closed during '{method}'")),
            },
        }
    }

    async fn dispose(&self) {
        {
            let mut st = self.state.lock();
            st.closed = true;
            st.active_turn_tx = None;
        }
        let pending: Vec<_> = self.pending_rpc.lock().drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err("ACP process disposed".to_string()));
        }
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
        manifest: &AgentManifest,
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<(Arc<WarmAcpProcess>, Option<Arc<WarmAcpProcess>>), AgentError> {
        let mut guard = self.procs.lock();
        if let Some(existing) = guard.get(key) {
            if existing.is_alive() {
                return Ok((existing.clone(), None));
            }
        }
        let old = guard.remove(key);
        let fresh = WarmAcpProcess::spawn(manifest, cwd, env)?;
        guard.insert(key.to_string(), fresh.clone());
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
        let expired: Vec<Arc<WarmAcpProcess>> = {
            let mut guard = self.procs.lock();
            let mut stale_keys = Vec::new();
            for (k, proc) in guard.iter() {
                let st = proc.state.lock();
                if st.closed || (!st.busy && st.last_used.elapsed() >= self.idle_ttl) {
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
    mut steer_rx: mpsc::UnboundedReceiver<String>,
) -> Result<AgentTurnOutcome, AgentError> {
    let base_env = current_host_env();
    let env = build_sanitized_env(
        manifest,
        &base_env,
        request.account.as_ref(),
        request.api_key_secret.as_deref(),
        if request.extra_env.is_empty() {
            None
        } else {
            Some(&request.extra_env)
        },
    );
    let env_hash = compute_env_hash(
        &env,
        request.account.as_ref().map(|a| a.account_id.as_str()),
    );
    let pool_key = format!("{}::{}::{}", request.thread_id, manifest.id, env_hash);

    let (proc, old_proc) = pool.acquire(&pool_key, manifest, &request.workspace_root, &env)?;
    if let Some(old) = old_proc {
        old.dispose().await;
    }

    {
        let mut st = proc.state.lock();
        st.busy = true;
    }

    let dialect = get_acp_dialect(manifest.dialect_id.as_deref());
    let watchdog = ActivityWatchdog::new(request.idle_timeout);
    let mut acc = TurnAccumulator::default();
    let mut compiled_prompt_len = request.prompt.len();

    let result: Result<AgentTurnOutcome, AgentError> = async {
        // 1. Handshake initialize
        let needs_init = !proc.state.lock().initialized;
        if needs_init {
            proc.call_rpc(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {
                        "name": "ollie",
                        "version": OLLIE_CLIENT_VERSION,
                    }
                }),
                Some(Duration::from_secs(20)),
            )
            .await
            .map_err(AgentError::Protocol)?;
            proc.state.lock().initialized = true;
        }

        // 2. Session creation or resume + passive catalog discovery
        let existing_sid = proc.state.lock().acp_session_id.clone();
        if existing_sid.is_none() {
            let session_result_val: Option<Value>;
            let sid: String = if let Some(native_id) = request
                .native_session_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                match proc
                    .call_rpc(
                        "session/load",
                        json!({
                            "sessionId": native_id,
                            "cwd": request.workspace_root.to_string_lossy(),
                            "mcpServers": [],
                        }),
                        Some(Duration::from_secs(20)),
                    )
                    .await
                {
                    Ok(resp) => {
                        session_result_val = resp.get("result").cloned();
                        native_id.to_string()
                    }
                    Err(_) => {
                        let created = proc
                            .call_rpc(
                                "session/new",
                                json!({
                                    "cwd": request.workspace_root.to_string_lossy(),
                                    "mcpServers": [],
                                }),
                                Some(Duration::from_secs(25)),
                            )
                            .await
                            .map_err(AgentError::Protocol)?;
                        session_result_val = created.get("result").cloned();
                        created
                            .pointer("/result/sessionId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string()
                    }
                }
            } else {
                let created = proc
                    .call_rpc(
                        "session/new",
                        json!({
                            "cwd": request.workspace_root.to_string_lossy(),
                            "mcpServers": [],
                        }),
                        Some(Duration::from_secs(25)),
                    )
                    .await
                    .map_err(AgentError::Protocol)?;
                session_result_val = created.get("result").cloned();
                created
                    .pointer("/result/sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };

            if sid.is_empty() {
                return Err(AgentError::Protocol(format!(
                    "{} did not return a sessionId",
                    manifest.id
                )));
            }

            let mut discovered_models_to_emit: Option<Vec<AgentModelDescriptor>> = None;
            {
                let mut st = proc.state.lock();
                st.acp_session_id = Some(sid);
                if let Some(ref res_val) = session_result_val {
                    let catalog = extract_acp_config_catalog(res_val);
                    if !catalog.modes.is_empty() {
                        st.advertised_modes = catalog.modes;
                    }
                    if !catalog.models.is_empty() && !st.discovered_emitted {
                        st.discovered_emitted = true;
                        discovered_models_to_emit = Some(catalog.models);
                    }
                }
            }

            if let Some(models) = discovered_models_to_emit {
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::ModelsDiscovered {
                        agent_id: manifest.id.clone(),
                        models,
                    },
                );
            }
        }

        let acp_session_id = proc
            .state
            .lock()
            .acp_session_id
            .clone()
            .ok_or_else(|| AgentError::Protocol("missing ACP sessionId".to_string()))?;

        acc.native_session_id = Some(acp_session_id.clone());
        emit_event(
            event_tx,
            AgentRuntimeEvent::SessionReady {
                native_session_id: acp_session_id.clone(),
            },
        );

        // 3. Apply model / thought_level / mode config options on change
        if let Some(model_id) = request
            .model_id
            .as_deref()
            .filter(|m| !m.is_empty() && *m != "default")
        {
            let changed = proc.state.lock().applied_model.as_deref() != Some(model_id);
            if changed {
                let res = proc
                    .call_rpc(
                        "session/set_config_option",
                        json!({
                            "sessionId": acp_session_id,
                            "configId": dialect.model_config_id,
                            "value": model_id,
                        }),
                        Some(Duration::from_secs(10)),
                    )
                    .await;
                if res.is_err() {
                    let _ = proc
                        .call_rpc(
                            "session/set_model",
                            json!({
                                "sessionId": acp_session_id,
                                "modelId": model_id,
                            }),
                            Some(Duration::from_secs(10)),
                        )
                        .await;
                }
                proc.state.lock().applied_model = Some(model_id.to_string());
            }
        }

        if let Some(effort) = request
            .reasoning_effort
            .as_deref()
            .filter(|e| !e.is_empty() && *e != "default")
        {
            let changed = proc.state.lock().applied_effort.as_deref() != Some(effort);
            if changed {
                let _ = proc
                    .call_rpc(
                        "session/set_config_option",
                        json!({
                            "sessionId": acp_session_id,
                            "configId": dialect.thought_config_id,
                            "value": effort,
                        }),
                        Some(Duration::from_secs(10)),
                    )
                    .await;
                proc.state.lock().applied_effort = Some(effort.to_string());
            }
        }

        let advertised_modes = proc.state.lock().advertised_modes.clone();
        let mode_res = map_execution_mode_to_acp(
            manifest.dialect_id.as_deref(),
            request.execution_mode,
            if advertised_modes.is_empty() {
                None
            } else {
                Some(&advertised_modes)
            },
        );
        let mut need_plan_fallback = mode_res.requires_prompt_plan_fallback;
        if let Some(native_mode) = mode_res.native_mode {
            let changed = proc.state.lock().applied_mode.as_deref() != Some(native_mode.as_str());
            if changed {
                match proc
                    .call_rpc(
                        "session/set_config_option",
                        json!({
                            "sessionId": acp_session_id,
                            "configId": dialect.mode_config_id,
                            "value": native_mode,
                        }),
                        Some(Duration::from_secs(10)),
                    )
                    .await
                {
                    Ok(_) => {
                        proc.state.lock().applied_mode = Some(native_mode);
                    }
                    Err(_) if mode_res.mode == AgentExecutionMode::Plan => {
                        need_plan_fallback = true;
                    }
                    Err(_) => {}
                }
            }
        }

        // 4. Compile prompt and stream session/prompt
        let mut blocks = request.context_blocks.clone();
        if need_plan_fallback {
            blocks.insert(0, build_plan_mode_fallback_block());
        }
        let compiled_prompt =
            build_prompt_with_context(&request.prompt, &request.attachments, &blocks);
        compiled_prompt_len = compiled_prompt.len();

        let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();
        proc.state.lock().active_turn_tx = Some(line_tx);

        let prompt_rpc_id = proc.rpc_seq.fetch_add(1, Ordering::Relaxed);
        let (prompt_done_tx, mut prompt_done_rx) = oneshot::channel::<Result<Value, String>>();
        proc.pending_rpc.lock().insert(prompt_rpc_id, prompt_done_tx);
        proc.send_json(&json!({
            "jsonrpc": "2.0",
            "id": prompt_rpc_id,
            "method": "session/prompt",
            "params": {
                "sessionId": acp_session_id,
                "prompt": [{ "type": "text", "text": compiled_prompt }],
            }
        }));

        let mut cancelled = false;
        let mut timed_out = false;
        let mut rpc_outcome: Option<Result<Value, String>> = None;

        loop {
            tokio::select! {
                biased;

                _ = cancel_token.cancelled(), if !cancelled => {
                    cancelled = true;
                    proc.send_json(&json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": acp_session_id }
                    }));
                    break;
                }

                maybe_steer = steer_rx.recv() => {
                    if let Some(note) = maybe_steer {
                        if !note.trim().is_empty() {
                            watchdog.touch();
                            proc.send_json(&json!({
                                "jsonrpc": "2.0",
                                "method": "session/prompt",
                                "params": {
                                    "sessionId": acp_session_id,
                                    "prompt": [{ "type": "text", "text": note }],
                                }
                            }));
                        }
                    }
                }

                maybe_line = line_rx.recv() => {
                    match maybe_line {
                        Some(line) => {
                            watchdog.touch();
                            handle_acp_line(
                                &line,
                                &proc,
                                manifest,
                                request,
                                event_tx,
                                &permission_gate,
                                &question_gate,
                                &watchdog,
                                &mut acc,
                            ).await;
                        }
                        None => {
                            break;
                        }
                    }
                }

                res = &mut prompt_done_rx => {
                    rpc_outcome = Some(res.unwrap_or_else(|_| Err("ACP prompt channel closed".to_string())));
                    // Drain any remaining buffered notifications that arrived before response.
                    while let Ok(line) = line_rx.try_recv() {
                        handle_acp_line(
                            &line,
                            &proc,
                            manifest,
                            request,
                            event_tx,
                            &permission_gate,
                            &question_gate,
                            &watchdog,
                            &mut acc,
                        ).await;
                    }
                    break;
                }

                _ = watchdog.wait_expired() => {
                    timed_out = true;
                    break;
                }
            }
        }

        if cancelled {
            return Ok(acc.into_outcome(
                TurnOutcomeStatus::Cancelled,
                Some("Turn cancelled by user".to_string()),
                compiled_prompt_len,
            ));
        }

        if timed_out {
            pool.remove_if_same(&pool_key, &proc);
            proc.dispose().await;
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
                    emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage });
                }
                if acc.rate_limited.is_some() {
                    Ok(acc.into_outcome(TurnOutcomeStatus::RateLimited, None, compiled_prompt_len))
                } else if acc.error_message.is_some() {
                    Ok(acc.into_outcome(TurnOutcomeStatus::Failed, None, compiled_prompt_len))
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
                    );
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
                    Ok(acc.into_outcome(
                        TurnOutcomeStatus::Failed,
                        Some(msg),
                        compiled_prompt_len,
                    ))
                }
            }
        }
    }
    .await;

    watchdog.stop();
    {
        let mut st = proc.state.lock();
        st.active_turn_tx = None;
        st.busy = false;
        st.last_used = Instant::now();
    }

    // Schedule lightweight idle TTL check
    let pool_clone = pool.clone();
    let ttl = pool.idle_ttl;
    if !ttl.is_zero() {
        tokio::spawn(async move {
            tokio::time::sleep(ttl).await;
            pool_clone.sweep_idle().await;
        });
    }

    result
}

#[allow(clippy::too_many_arguments)]
async fn handle_acp_line(
    line: &str,
    proc: &WarmAcpProcess,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: &Arc<dyn PermissionGate>,
    question_gate: &Arc<dyn QuestionGate>,
    watchdog: &ActivityWatchdog,
    acc: &mut TurnAccumulator,
) {
    for ev in parse_protocol_line(line) {
        match ev {
            ParsedProtocolEvent::TextDelta { text, .. } => {
                acc.answer_text.push_str(&text);
                emit_event(event_tx, AgentRuntimeEvent::TextDelta { delta: text });
            }
            ParsedProtocolEvent::ReasoningDelta { text, .. } => {
                acc.reasoning_text.push_str(&text);
                emit_event(event_tx, AgentRuntimeEvent::ReasoningDelta { delta: text });
            }
            ParsedProtocolEvent::ToolStarted {
                call_id,
                tool_name,
                summary,
            } => {
                let rec = acc.record_tool_started(call_id, tool_name, summary);
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::ToolCallStarted { tool_call: rec },
                );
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
                );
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
                );
            }
            ParsedProtocolEvent::PlanUpdated { plan_items } => {
                acc.plan_items = plan_items.clone();
                emit_event(event_tx, AgentRuntimeEvent::PlanUpdated { plan_items });
            }
            ParsedProtocolEvent::Usage { usage } => {
                acc.usage = Some(usage.clone());
                emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage });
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
                let prompt = ApprovalPrompt {
                    thread_id: request.thread_id.clone(),
                    turn_id: request.turn_id.clone(),
                    agent_id: manifest.id.clone(),
                    tool_name,
                    risk_level,
                    target_summary: summary,
                    detail,
                    options: options.clone(),
                };
                let decision = evaluate_permission(
                    request.execution_mode,
                    permission_gate.as_ref(),
                    prompt,
                    watchdog,
                )
                .await;
                let result_payload = format_acp_permission_response(&options, decision);
                if let Some(id) = rpc_id {
                    proc.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result_payload,
                    }));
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
                let answer = evaluate_question(question_gate.as_ref(), q_prompt, watchdog).await;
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
                    proc.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result_payload,
                    }));
                }
            }
            ParsedProtocolEvent::RateLimited { message, reset_at } => {
                acc.rate_limited = Some((message.clone(), reset_at.clone()));
                emit_event(
                    event_tx,
                    AgentRuntimeEvent::RateLimited { message, reset_at },
                );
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
                );
            }
            ParsedProtocolEvent::FinalAnswer { text, usage, .. } => {
                if !text.is_empty() {
                    acc.final_answer_override = Some(text);
                }
                if let Some(u) = usage {
                    acc.usage = Some(u.clone());
                    emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage: u });
                }
            }
        }
    }
}

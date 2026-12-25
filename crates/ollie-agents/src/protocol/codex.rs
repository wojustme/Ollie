//! Async OpenAI Codex `codex app-server` JSON-RPC 2.0 runner with shared warm process pool
//! (`CodexWarmPool`), concurrent thread multiplexing, 4-tier execution mode mapping,
//! `turn/steer`, `turn/interrupt`, approvals, `requestUserInput`, and 429 rate-limit detection.

use ollie_core::{AgentExecutionMode, AgentModelDescriptor, ApprovalDecision};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, OnceCell};

use crate::manifest::{build_sanitized_env, current_host_env, AgentManifest};
use crate::process::{spawn_agent_process, terminate_child};
use crate::protocol::normalizer::{parse_protocol_line, ParsedProtocolEvent};
use crate::protocol::{
    build_plan_mode_fallback_block, build_prompt_with_context, classify_risk_level,
    compute_env_hash, emit_event, evaluate_permission, evaluate_question, is_rate_limit_message,
    ActivityWatchdog, AgentError, AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome,
    AgentTurnRequest, ApprovalPrompt, CancellationToken, PermissionGate, QuestionGate,
    QuestionPrompt, TurnAccumulator, TurnOutcomeStatus, DEFAULT_WARM_POOL_TTL,
    OLLIE_CLIENT_VERSION,
};

/// Codex `codex app-server` execution mode parameters derived from Ollie's unified 4-tier mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodexModeMapping {
    pub mode: AgentExecutionMode,
    pub sandbox: &'static str,
    pub approval_policy: &'static str,
    pub collaboration_mode: Option<&'static str>,
}

/// Maps Ollie's unified 4-tier [`AgentExecutionMode`] to Codex App-Server parameters.
pub fn map_execution_mode_to_codex(mode: AgentExecutionMode) -> CodexModeMapping {
    match mode {
        AgentExecutionMode::Plan => CodexModeMapping {
            mode,
            sandbox: "read-only",
            approval_policy: "on-request",
            collaboration_mode: Some("plan"),
        },
        AgentExecutionMode::Supervised => CodexModeMapping {
            mode,
            sandbox: "workspace-write",
            approval_policy: "on-request",
            collaboration_mode: None,
        },
        AgentExecutionMode::AcceptEdits => CodexModeMapping {
            mode,
            sandbox: "workspace-write",
            approval_policy: "on-request",
            collaboration_mode: None,
        },
        AgentExecutionMode::Auto => CodexModeMapping {
            mode,
            sandbox: "workspace-write",
            approval_policy: "never",
            collaboration_mode: None,
        },
    }
}

/// Maps Ollie's canonical `inference_speed` value to a Codex App-Server `serviceTier` ID.
///
/// Codex uses `"priority"` for Fast mode and `None` (omitted) for Standard speed.
/// Legacy `"flex"` values from older persisted rows are gracefully ignored (`None`).
pub fn map_inference_speed_to_codex_service_tier(speed: Option<&str>) -> Option<String> {
    let trimmed = speed?.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "fast" | "priority" => Some("priority".to_string()),
        "default" | "standard" | "flex" => None,
        _ => Some(trimmed.to_string()),
    }
}

fn extract_codex_tier_ids(arr: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for item in arr {
        let raw = item.as_str().or_else(|| {
            item.as_object().and_then(|o| {
                o.get("id")
                    .or_else(|| o.get("tier"))
                    .and_then(Value::as_str)
            })
        });
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let mapped = if trimmed.eq_ignore_ascii_case("priority")
            || trimmed.eq_ignore_ascii_case("fast")
        {
            "fast".to_string()
        } else if trimmed.eq_ignore_ascii_case("standard")
            || trimmed.eq_ignore_ascii_case("default")
        {
            continue;
        } else {
            trimmed.to_string()
        };
        if !out.contains(&mapped) {
            out.push(mapped);
        }
    }
    out
}

fn parse_codex_supported_speeds(entry: &serde_json::Map<String, Value>) -> Option<Vec<String>> {
    let service_tiers = entry
        .get("serviceTiers")
        .or_else(|| entry.get("service_tiers"))
        .and_then(Value::as_array);
    let additional_tiers = entry
        .get("additionalSpeedTiers")
        .or_else(|| entry.get("additional_speed_tiers"))
        .and_then(Value::as_array);

    if service_tiers.is_none() && additional_tiers.is_none() {
        return None;
    }

    let mut extra = service_tiers
        .map(|arr| extract_codex_tier_ids(arr))
        .unwrap_or_default();

    if extra.is_empty() {
        if let Some(arr) = additional_tiers {
            extra = extract_codex_tier_ids(arr);
        }
    }

    if extra.is_empty() {
        Some(Vec::new())
    } else {
        let mut speeds = Vec::with_capacity(extra.len() + 1);
        speeds.push("standard".to_string());
        speeds.extend(extra);
        Some(speeds)
    }
}

/// Parses a `codex app-server` `model/list` JSON-RPC result into standard model descriptors.
pub fn parse_codex_model_list_response(raw: &Value) -> Vec<AgentModelDescriptor> {
    let list = match raw {
        Value::Array(arr) => Some(arr),
        Value::Object(obj) => obj
            .get("data")
            .and_then(Value::as_array)
            .or_else(|| obj.get("models").and_then(Value::as_array)),
        _ => None,
    };
    let Some(items) = list else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut parsed = Vec::new();

    for item in items {
        let Some(entry) = item.as_object() else {
            continue;
        };
        if entry.get("hidden").and_then(Value::as_bool) == Some(true)
            || entry.get("visibility").and_then(Value::as_str) == Some("hide")
        {
            continue;
        }
        let id = entry
            .get("model")
            .or_else(|| entry.get("id"))
            .or_else(|| entry.get("slug"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        let display_name = entry
            .get("displayName")
            .or_else(|| entry.get("display_name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let context_window = entry
            .get("contextWindow")
            .or_else(|| entry.get("context_window"))
            .and_then(Value::as_u64);
        let is_default = entry
            .get("isDefault")
            .or_else(|| entry.get("is_default"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let supported_efforts = entry
            .get("supportedReasoningEfforts")
            .or_else(|| entry.get("supported_reasoning_levels"))
            .and_then(Value::as_array)
            .map(|arr| {
                let mut out = Vec::new();
                for item in arr {
                    let val = item.as_str().or_else(|| {
                        item.as_object().and_then(|o| {
                            o.get("reasoningEffort")
                                .or_else(|| o.get("effort"))
                                .and_then(Value::as_str)
                        })
                    });
                    if let Some(s) = val.map(str::trim).filter(|s| !s.is_empty()) {
                        let owned = s.to_string();
                        if !out.contains(&owned) {
                            out.push(owned);
                        }
                    }
                }
                out
            });
        let default_effort = entry
            .get("defaultReasoningEffort")
            .or_else(|| entry.get("default_reasoning_level"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                supported_efforts
                    .as_ref()
                    .and_then(|v| v.first().cloned())
            });

        let supported_speeds = parse_codex_supported_speeds(entry);

        parsed.push(AgentModelDescriptor {
            id: id.to_string(),
            display_name,
            context_window,
            is_default,
            supported_efforts,
            default_effort,
            supported_speeds,
        });
    }

    if !parsed.is_empty() && !parsed.iter().any(|m| m.is_default) {
        parsed[0].is_default = true;
    }

    parsed
}

struct TurnRouteEntry {
    tx: mpsc::UnboundedSender<String>,
}

struct CodexServerState {
    routes: HashMap<String, TurnRouteEntry>,
    last_used: Instant,
    closed: bool,
    cached_models: Option<(Instant, Vec<AgentModelDescriptor>)>,
    codex_home: Option<PathBuf>,
}

type PendingRpcMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

/// Shared warm `codex app-server` instance multiplexing multiple concurrent threads.
struct WarmCodexServer {
    stdin_tx: mpsc::UnboundedSender<String>,
    pending_rpc: PendingRpcMap,
    rpc_seq: AtomicU64,
    stderr_buf: Arc<Mutex<String>>,
    state: Arc<Mutex<CodexServerState>>,
    init_once: OnceCell<Result<(), String>>,
    child: tokio::sync::Mutex<Child>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl WarmCodexServer {
    fn spawn(
        manifest: &AgentManifest,
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<Arc<Self>, AgentError> {
        let binary = manifest
            .binary()
            .ok_or_else(|| AgentError::Protocol("empty Codex command".to_string()))?;
        let args = if manifest.command.len() > 1 {
            &manifest.command[1..]
        } else {
            &[]
        };
        let mut child = spawn_agent_process(binary, args, cwd, env)?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AgentError::Protocol("missing Codex child stdin".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AgentError::Protocol("missing Codex child stdout".to_string()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AgentError::Protocol("missing Codex child stderr".to_string()))?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let state = Arc::new(Mutex::new(CodexServerState {
            routes: HashMap::new(),
            last_used: Instant::now(),
            closed: false,
            cached_models: None,
            codex_home: None,
        }));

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

        let pending_clone = pending_rpc.clone();
        let state_clone = state.clone();
        let stderr_for_exit = stderr_buf.clone();
        let reader_handle = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                // JSON-RPC response frame (id present, no method)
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

                // Route notification / server-initiated request to target Codex thread
                let thread_id = extract_codex_thread_id(&obj);
                let target_tx = {
                    let st = state_clone.lock();
                    if let Some(ref tid) = thread_id {
                        st.routes.get(tid).map(|r| r.tx.clone())
                    } else if st.routes.len() == 1 {
                        st.routes.values().next().map(|r| r.tx.clone())
                    } else {
                        None
                    }
                };
                if let Some(tx) = target_tx {
                    let _ = tx.send(line);
                }
            }

            let err_msg = {
                let stderr = stderr_for_exit.lock().trim().to_string();
                if stderr.is_empty() {
                    "codex app-server exited unexpectedly".to_string()
                } else {
                    stderr
                }
            };
            {
                let mut st = state_clone.lock();
                st.closed = true;
                st.routes.clear();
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
            init_once: OnceCell::new(),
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
        timeout: Duration,
    ) -> Result<Value, String> {
        if !self.is_alive() {
            return Err(format!("codex app-server closed when calling '{method}'"));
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

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(format!("codex app-server closed during '{method}'")),
            Err(_) => {
                self.pending_rpc.lock().remove(&id);
                Err(format!(
                    "codex app-server call '{method}' timed out after {timeout:?}"
                ))
            }
        }
    }

    async fn ensure_initialized(&self) -> Result<(), String> {
        let res = self
            .init_once
            .get_or_init(|| async {
                let init_resp = self
                    .call_rpc(
                        "initialize",
                        json!({
                            "clientInfo": {
                                "name": "ollie",
                                "version": OLLIE_CLIENT_VERSION,
                            },
                            "capabilities": { "experimentalApi": true },
                        }),
                        Duration::from_secs(20),
                    )
                    .await?;
                if let Some(home) = init_resp
                    .pointer("/result/codexHome")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    self.state.lock().codex_home = Some(PathBuf::from(home));
                }
                self.send_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "initialized",
                    "params": {},
                }));
                Ok(())
            })
            .await;
        res.clone()
    }

    async fn fetch_models(
        &self,
        env: &BTreeMap<String, String>,
        force_refresh: bool,
    ) -> Result<Vec<AgentModelDescriptor>, String> {
        if !force_refresh {
            let st = self.state.lock();
            if let Some((ts, ref cached)) = st.cached_models {
                if ts.elapsed() < Duration::from_secs(300) && !cached.is_empty() {
                    return Ok(cached.clone());
                }
            }
        }

        let mut all_models: Vec<AgentModelDescriptor> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut cursor: Option<String> = None;

        for _ in 0..5 {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let resp = self
                .call_rpc("model/list", params, Duration::from_secs(10))
                .await?;
            let Some(res) = resp.get("result") else {
                break;
            };
            for model in parse_codex_model_list_response(res) {
                if seen.insert(model.id.clone()) {
                    all_models.push(model);
                }
            }
            cursor = res
                .get("nextCursor")
                .or_else(|| res.get("next_cursor"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if cursor.is_none() {
                break;
            }
        }

        if !all_models.is_empty() && !all_models.iter().any(|m| m.is_default) {
            all_models[0].is_default = true;
        }

        // Enrich missing context_window metadata from Codex's local models_cache.json
        // without altering the live model list returned by `model/list`.
        if all_models.iter().any(|m| m.context_window.is_none()) {
            let codex_home = self
                .state
                .lock()
                .codex_home
                .clone()
                .or_else(|| env.get("CODEX_HOME").filter(|s| !s.trim().is_empty()).map(PathBuf::from))
                .or_else(|| dirs::home_dir().map(|h| h.join(".codex")));
            if let Some(home) = codex_home {
                enrich_context_windows_from_codex_cache(&home, &mut all_models);
            }
        }

        if !all_models.is_empty() {
            self.state.lock().cached_models = Some((Instant::now(), all_models.clone()));
        }

        Ok(all_models)
    }

    fn register_route(&self, codex_thread_id: &str) -> mpsc::UnboundedReceiver<String> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut st = self.state.lock();
        st.routes
            .insert(codex_thread_id.to_string(), TurnRouteEntry { tx });
        rx
    }

    fn unregister_route(&self, codex_thread_id: &str) {
        let mut st = self.state.lock();
        st.routes.remove(codex_thread_id);
        st.last_used = Instant::now();
    }

    async fn dispose(&self) {
        {
            let mut st = self.state.lock();
            st.closed = true;
            st.routes.clear();
        }
        let pending: Vec<_> = self.pending_rpc.lock().drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err("codex app-server disposed".to_string()));
        }
        let handles: Vec<_> = self.tasks.lock().drain(..).collect();
        for h in handles {
            h.abort();
        }
        let mut child = self.child.lock().await;
        terminate_child(&mut child).await;
    }
}

fn extract_codex_thread_id(obj: &serde_json::Map<String, Value>) -> Option<String> {
    let params = obj.get("params")?;
    params
        .get("threadId")
        .and_then(Value::as_str)
        .or_else(|| params.pointer("/turn/threadId").and_then(Value::as_str))
        .or_else(|| params.pointer("/thread/id").and_then(Value::as_str))
        .or_else(|| params.pointer("/item/threadId").and_then(Value::as_str))
        .map(ToString::to_string)
}

/// Shared warm process pool for `codex app-server` keyed by `(account_id, env_hash)`
/// with automatic idle TTL cleanup.
pub struct CodexWarmPool {
    servers: Mutex<HashMap<(String, String), Arc<WarmCodexServer>>>,
    idle_ttl: Duration,
}

impl Default for CodexWarmPool {
    fn default() -> Self {
        Self::new(DEFAULT_WARM_POOL_TTL)
    }
}

impl CodexWarmPool {
    pub fn new(idle_ttl: Duration) -> Self {
        Self {
            servers: Mutex::new(HashMap::new()),
            idle_ttl,
        }
    }

    /// Number of currently pooled warm Codex servers.
    pub fn len(&self) -> usize {
        self.servers.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.servers.lock().is_empty()
    }

    async fn acquire(
        &self,
        manifest: &AgentManifest,
        cwd: &Path,
        env: &BTreeMap<String, String>,
        account_id: Option<&str>,
    ) -> Result<Arc<WarmCodexServer>, AgentError> {
        let acct_key = account_id.unwrap_or("default").to_string();
        let env_hash = compute_env_hash(env, account_id);
        let key = (acct_key, env_hash);

        let existing = {
            let guard = self.servers.lock();
            guard.get(&key).cloned()
        };
        if let Some(srv) = existing {
            if srv.is_alive() && srv.ensure_initialized().await.is_ok() {
                return Ok(srv);
            }
            self.remove_if_same(&key, &srv);
            srv.dispose().await;
        }

        let fresh = WarmCodexServer::spawn(manifest, cwd, env)?;
        {
            self.servers.lock().insert(key.clone(), fresh.clone());
        }
        if let Err(err) = fresh.ensure_initialized().await {
            self.remove_if_same(&key, &fresh);
            fresh.dispose().await;
            return Err(AgentError::Protocol(err));
        }
        Ok(fresh)
    }

    fn remove_if_same(&self, key: &(String, String), target: &Arc<WarmCodexServer>) {
        let mut guard = self.servers.lock();
        if let Some(cur) = guard.get(key) {
            if Arc::ptr_eq(cur, target) {
                guard.remove(key);
            }
        }
    }

    /// Sweeps and terminates warm Codex servers that have been idle past `idle_ttl`.
    pub async fn sweep_idle(&self) {
        let expired: Vec<Arc<WarmCodexServer>> = {
            let mut guard = self.servers.lock();
            let mut stale = Vec::new();
            for (k, srv) in guard.iter() {
                let st = srv.state.lock();
                if st.closed || (st.routes.is_empty() && st.last_used.elapsed() >= self.idle_ttl) {
                    stale.push(k.clone());
                }
            }
            stale.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for srv in expired {
            srv.dispose().await;
        }
    }

    /// Gracefully terminates all warm Codex child processes.
    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<WarmCodexServer>> = {
            let mut guard = self.servers.lock();
            guard.drain().map(|(_, s)| s).collect()
        };
        for srv in all {
            srv.dispose().await;
        }
    }
}

/// Probes the live model catalog from `codex app-server` (`model/list`),
/// reusing the shared warm process pool when available.
pub async fn probe_codex_models(
    pool: &Arc<CodexWarmPool>,
    manifest: &AgentManifest,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    account_id: Option<&str>,
    force_refresh: bool,
) -> Result<Vec<AgentModelDescriptor>, AgentError> {
    let server = pool.acquire(manifest, cwd, env, account_id).await?;
    server
        .fetch_models(env, force_refresh)
        .await
        .map_err(AgentError::Protocol)
}

fn enrich_context_windows_from_codex_cache(
    codex_home: &Path,
    models: &mut [AgentModelDescriptor],
) {
    let cache_path = codex_home.join("models_cache.json");
    let Ok(raw) = std::fs::read_to_string(&cache_path) else {
        return;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(entries) = val.get("models").and_then(Value::as_array) else {
        return;
    };
    let mut ctx_by_slug: HashMap<&str, u64> = HashMap::new();
    for entry in entries {
        if let Some(obj) = entry.as_object() {
            let slug = obj
                .get("slug")
                .or_else(|| obj.get("id"))
                .or_else(|| obj.get("model"))
                .and_then(Value::as_str);
            let ctx = obj
                .get("context_window")
                .or_else(|| obj.get("contextWindow"))
                .and_then(Value::as_u64);
            if let (Some(slug), Some(ctx)) = (slug, ctx) {
                ctx_by_slug.insert(slug, ctx);
            }
        }
    }
    for m in models.iter_mut() {
        if m.context_window.is_none() {
            if let Some(&ctx) = ctx_by_slug.get(m.id.as_str()) {
                m.context_window = Some(ctx);
            }
        }
    }
}

/// Executes a single turn against a shared warm `codex app-server`.
#[allow(clippy::too_many_arguments)]
pub async fn run_codex_turn(
    pool: &Arc<CodexWarmPool>,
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
    let account_id = request.account.as_ref().map(|a| a.account_id.as_str());
    let server = pool
        .acquire(manifest, &request.workspace_root, &env, account_id)
        .await?;

    let mode_mapping = map_execution_mode_to_codex(request.execution_mode);
    let watchdog = ActivityWatchdog::new(request.idle_timeout);
    let mut acc = TurnAccumulator::default();

    // Optional model discovery (cached 5 min per warm server)
    if let Ok(discovered) = server.fetch_models(&env, false).await {
        if !discovered.is_empty() {
            emit_event(
                event_tx,
                AgentRuntimeEvent::ModelsDiscovered {
                    agent_id: manifest.id.clone(),
                    models: discovered,
                },
            );
        }
    }

    // Start or resume Codex thread
    let mut thread_params = json!({
        "cwd": request.workspace_root.to_string_lossy(),
        "sandbox": mode_mapping.sandbox,
        "approvalPolicy": mode_mapping.approval_policy,
    });
    if let Some(model) = request
        .model_id
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        thread_params["model"] = Value::String(model.to_string());
    }
    if let Some(effort) = request
        .reasoning_effort
        .as_deref()
        .filter(|e| !e.is_empty() && *e != "default")
    {
        thread_params["reasoningEffort"] = Value::String(effort.to_string());
    }
    let mapped_service_tier =
        map_inference_speed_to_codex_service_tier(request.inference_speed.as_deref());
    if let Some(ref tier) = mapped_service_tier {
        thread_params["serviceTier"] = Value::String(tier.clone());
    }

    let codex_thread_id: String = if let Some(native_id) = request
        .native_session_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        match server
            .call_rpc(
                "thread/resume",
                json!({
                    "threadId": native_id,
                    "cwd": request.workspace_root.to_string_lossy(),
                    "sandbox": mode_mapping.sandbox,
                    "approvalPolicy": mode_mapping.approval_policy,
                }),
                Duration::from_secs(20),
            )
            .await
        {
            Ok(resp) => resp
                .pointer("/result/thread/id")
                .and_then(Value::as_str)
                .unwrap_or(native_id)
                .to_string(),
            Err(_) => {
                let created = server
                    .call_rpc("thread/start", thread_params, Duration::from_secs(20))
                    .await
                    .map_err(AgentError::Protocol)?;
                created
                    .pointer("/result/thread/id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            }
        }
    } else {
        let created = server
            .call_rpc("thread/start", thread_params, Duration::from_secs(20))
            .await
            .map_err(AgentError::Protocol)?;
        created
            .pointer("/result/thread/id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };

    if codex_thread_id.is_empty() {
        return Err(AgentError::Protocol(
            "codex app-server did not return a thread.id".to_string(),
        ));
    }

    acc.native_session_id = Some(codex_thread_id.clone());
    emit_event(
        event_tx,
        AgentRuntimeEvent::SessionReady {
            native_session_id: codex_thread_id.clone(),
        },
    );

    let mut line_rx = server.register_route(&codex_thread_id);

    let mut blocks = request.context_blocks.clone();
    if mode_mapping.mode == AgentExecutionMode::Plan {
        blocks.insert(0, build_plan_mode_fallback_block());
    }
    let compiled_prompt =
        build_prompt_with_context(&request.prompt, &request.attachments, &blocks);
    let compiled_prompt_len = compiled_prompt.len();

    let mut turn_start_params = json!({
        "threadId": codex_thread_id,
        "input": [{ "type": "text", "text": compiled_prompt }],
        "sandbox": mode_mapping.sandbox,
        "approvalPolicy": mode_mapping.approval_policy,
    });
    if let Some(cm) = mode_mapping.collaboration_mode {
        turn_start_params["collaborationMode"] = Value::String(cm.to_string());
    }
    if let Some(model) = request
        .model_id
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        turn_start_params["model"] = Value::String(model.to_string());
    }
    if let Some(effort) = request
        .reasoning_effort
        .as_deref()
        .filter(|e| !e.is_empty() && *e != "default")
    {
        turn_start_params["effort"] = Value::String(effort.to_string());
    }
    let explicit_standard_speed = request
        .inference_speed
        .as_deref()
        .map(str::trim)
        .map(|s| s.eq_ignore_ascii_case("standard"))
        .unwrap_or(false);
    let has_service_tier = if let Some(ref tier) = mapped_service_tier {
        turn_start_params["serviceTier"] = Value::String(tier.clone());
        true
    } else if explicit_standard_speed {
        turn_start_params["serviceTierForTurn"] = Value::String("default".to_string());
        true
    } else {
        false
    };

    let start_res = server
        .call_rpc(
            "turn/start",
            turn_start_params.clone(),
            Duration::from_secs(30),
        )
        .await;
    if let Err(err) = start_res {
        if mode_mapping.collaboration_mode.is_some() || has_service_tier {
            // Retry without optional collaborationMode / serviceTier / serviceTierForTurn for older Codex versions
            if let Some(obj) = turn_start_params.as_object_mut() {
                obj.remove("collaborationMode");
                obj.remove("serviceTier");
                obj.remove("serviceTierForTurn");
            }
            if let Err(retry_err) = server
                .call_rpc("turn/start", turn_start_params, Duration::from_secs(30))
                .await
            {
                server.unregister_route(&codex_thread_id);
                watchdog.stop();
                return Ok(outcome_from_codex_error(acc, retry_err, compiled_prompt_len));
            }
        } else {
            server.unregister_route(&codex_thread_id);
            watchdog.stop();
            return Ok(outcome_from_codex_error(acc, err, compiled_prompt_len));
        }
    }

    let mut cancelled = false;
    let mut timed_out = false;
    let mut turn_completed = false;

    loop {
        tokio::select! {
            biased;

            _ = cancel_token.cancelled(), if !cancelled => {
                cancelled = true;
                let _ = server
                    .call_rpc(
                        "turn/interrupt",
                        json!({ "threadId": codex_thread_id }),
                        Duration::from_secs(5),
                    )
                    .await;
                break;
            }

            maybe_steer = steer_rx.recv() => {
                if let Some(note) = maybe_steer {
                    if !note.trim().is_empty() {
                        watchdog.touch();
                        server.send_json(&json!({
                            "jsonrpc": "2.0",
                            "method": "turn/steer",
                            "params": {
                                "threadId": codex_thread_id,
                                "input": [{ "type": "text", "text": note }],
                            }
                        }));
                    }
                }
            }

            maybe_line = line_rx.recv() => {
                match maybe_line {
                    Some(line) => {
                        watchdog.touch();
                        let is_turn_completed = serde_json::from_str::<Value>(&line)
                            .ok()
                            .and_then(|v| v.get("method").and_then(Value::as_str).map(|m| m == "turn/completed"))
                            .unwrap_or(false);

                        handle_codex_line(
                            &line,
                            &server,
                            manifest,
                            request,
                            event_tx,
                            &permission_gate,
                            &question_gate,
                            &watchdog,
                            &mut acc,
                        ).await;

                        if is_turn_completed {
                            turn_completed = true;
                            break;
                        }
                    }
                    None => {
                        break;
                    }
                }
            }

            _ = watchdog.wait_expired() => {
                timed_out = true;
                break;
            }
        }
    }

    watchdog.stop();
    server.unregister_route(&codex_thread_id);

    // Schedule idle TTL sweep
    let pool_clone = pool.clone();
    let ttl = pool.idle_ttl;
    if !ttl.is_zero() {
        tokio::spawn(async move {
            tokio::time::sleep(ttl).await;
            pool_clone.sweep_idle().await;
        });
    }

    if cancelled {
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Cancelled,
            Some("Turn cancelled by user".to_string()),
            compiled_prompt_len,
        ));
    }

    if timed_out {
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Failed,
            Some(format!(
                "Codex turn became silent for {}s",
                request.idle_timeout.as_secs()
            )),
            compiled_prompt_len,
        ));
    }

    if !turn_completed && acc.rate_limited.is_none() && acc.error_message.is_none() {
        let stderr = server.stderr_buf.lock().trim().to_string();
        let msg = if stderr.is_empty() {
            "codex app-server exited before turn/completed".to_string()
        } else {
            stderr
        };
        return Ok(outcome_from_codex_error(acc, msg, compiled_prompt_len));
    }

    if acc.rate_limited.is_some() {
        Ok(acc.into_outcome(TurnOutcomeStatus::RateLimited, None, compiled_prompt_len))
    } else if acc.error_message.is_some() {
        Ok(acc.into_outcome(TurnOutcomeStatus::Failed, None, compiled_prompt_len))
    } else {
        Ok(acc.into_outcome(TurnOutcomeStatus::Completed, None, compiled_prompt_len))
    }
}

fn outcome_from_codex_error(
    acc: TurnAccumulator,
    err_msg: String,
    compiled_prompt_len: usize,
) -> AgentTurnOutcome {
    if is_rate_limit_message(&err_msg) {
        acc.into_outcome(
            TurnOutcomeStatus::RateLimited,
            Some(err_msg),
            compiled_prompt_len,
        )
    } else {
        acc.into_outcome(TurnOutcomeStatus::Failed, Some(err_msg), compiled_prompt_len)
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_codex_line(
    line: &str,
    server: &WarmCodexServer,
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
                    options,
                };
                let decision = evaluate_permission(
                    request.execution_mode,
                    permission_gate.as_ref(),
                    prompt,
                    watchdog,
                )
                .await;
                let decision_str = match decision {
                    ApprovalDecision::Allow | ApprovalDecision::AllowAlways => "accept",
                    ApprovalDecision::Deny => "decline",
                };
                if let Some(id) = rpc_id {
                    server.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "decision": decision_str },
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
                let payload = match answer {
                    Some(ans) => json!({
                        "answers": { "q_1": { "answers": [ans] } }
                    }),
                    None => json!({
                        "cancelled": true,
                        "answers": {}
                    }),
                };
                if let Some(id) = rpc_id {
                    server.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": payload,
                    }));
                }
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
        }
    }
}

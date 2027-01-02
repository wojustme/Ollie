//! Async OpenAI Codex `codex app-server` JSON-RPC 2.0 runner with shared warm process pool
//! (`CodexWarmPool`), exclusive turn leases, 4-tier execution mode mapping,
//! `turn/steer`, `turn/interrupt`, approvals, `requestUserInput`, and 429 rate-limit detection.

mod elicitation;
mod permissions;

use super::attachments::{prepare_prompt, InputFormat};
use super::rpc::{Failure, Frame, Rpc};
use super::{transport, SteerRequest};
use ollie_core::{AgentExecutionMode, AgentModelDescriptor, ApprovalDecision};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::BufReader;
use tokio::process::Child;
use tokio::sync::{mpsc, OnceCell};

use crate::manifest::AgentManifest;
use crate::process::{spawn_agent_process, terminate_child};
use crate::protocol::normalizer::{parse_json_object, ParsedProtocolEvent};
use crate::protocol::{
    build_plan_mode_fallback_block, classify_risk_level, compute_env_hash, compute_mcp_signature,
    emit_event, evaluate_permission, evaluate_question, is_prototype_mcp_prompt,
    is_rate_limit_message, read_lossy_line_limited, read_lossy_line_limited_inner,
    ActivityWatchdog, AgentError, AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome,
    AgentTurnRequest, ApprovalPrompt, CancellationToken, PermissionGate, QuestionGate,
    QuestionPrompt, ResolvedMcpServer, TurnAccumulator, TurnOutcomeStatus, DEFAULT_WARM_POOL_TTL,
    MAX_CLI_LINE_BYTES, MAX_CLI_STDERR_LINE_BYTES, OLLIE_CLIENT_VERSION,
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
            sandbox: "read-only",
            approval_policy: "on-request",
            collaboration_mode: None,
        },
        AgentExecutionMode::AcceptEdits => CodexModeMapping {
            mode,
            sandbox: "workspace-write",
            approval_policy: "untrusted",
            collaboration_mode: None,
        },
        // Keep approvals available when an operation exceeds the workspace.
        AgentExecutionMode::Auto => CodexModeMapping {
            mode,
            sandbox: "workspace-write",
            approval_policy: "on-request",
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

/// Normalizes a Codex `serviceTier` or Ollie `inference_speed` value into Ollie's canonical
/// inference speed ID (`"fast"`, `"standard"`, or another non-empty tier ID).
pub fn normalize_codex_service_tier_to_speed(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "priority" | "fast" => Some("fast".to_string()),
        "default" | "standard" => Some("standard".to_string()),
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
        let mapped =
            if trimmed.eq_ignore_ascii_case("priority") || trimmed.eq_ignore_ascii_case("fast") {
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

fn model_entries(raw: &Value) -> &[Value] {
    raw.as_array()
        .or_else(|| raw.get("data").and_then(Value::as_array))
        .or_else(|| raw.get("models").and_then(Value::as_array))
        .map_or(&[], Vec::as_slice)
}

/// Codex defaults to text and images if the field is omitted. Respect any explicit exclusion.
fn excludes_images(item: &Value) -> bool {
    item.get("inputModalities")
        .or_else(|| item.get("input_modalities"))
        .and_then(Value::as_array)
        .is_some_and(|modes| !modes.iter().any(|v| v == "image"))
}

/// Parses a `codex app-server` `model/list` JSON-RPC result into standard model descriptors.
pub fn parse_codex_model_list_response(raw: &Value) -> Vec<AgentModelDescriptor> {
    let items = model_entries(raw);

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
            .or_else(|| supported_efforts.as_ref().and_then(|v| v.first().cloned()));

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

    // A page's first entry is not necessarily the CLI default. A later page
    // may carry the actual default, which we also use to restore a session.
    parsed
}

struct TurnRouteEntry {
    tx: mpsc::Sender<Frame>,
}

struct CodexServerState {
    routes: HashMap<String, TurnRouteEntry>,
    last_used: Instant,
    closed: bool,
    cached_models: Option<(Instant, Vec<AgentModelDescriptor>)>,
    text_only_models: HashSet<String>,
    codex_home: Option<PathBuf>,
}

/// One warm `codex app-server` instance with a single active lease.
struct WarmCodexServer {
    spawn_cwd: PathBuf,
    rpc: Arc<Rpc>,
    stderr_buf: Arc<Mutex<String>>,
    state: Arc<Mutex<CodexServerState>>,
    init_once: OnceCell<Result<(), String>>,
    child: tokio::sync::Mutex<Child>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

fn encode_toml_basic_string(raw: &str) -> String {
    let json_quoted = serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string());
    // TOML 1.0 forbids unescaped DEL (U+007F) in basic strings.
    json_quoted.replace('\x7f', "\\u007F")
}

fn is_bare_toml_key(raw: &str) -> bool {
    !raw.is_empty()
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

fn sanitize_codex_mcp_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "mcp_server".to_string()
    } else {
        cleaned
    }
}

fn is_valid_env_var_name(raw: &str) -> bool {
    let mut chars = raw.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn sanitize_env_key_fragment(raw: &str) -> String {
    let out: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    if out.is_empty() {
        "HDR".to_string()
    } else {
        out
    }
}

/// Spawn arguments and child environment overrides for `codex app-server`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexSpawnConfig {
    pub args: Vec<String>,
    pub extra_env: BTreeMap<String, String>,
}

/// Builds deterministic CLI arguments (excluding binary name) and child environment injections
/// for `codex app-server`, keeping MCP HTTP headers and stdio environment secrets off `argv`.
///
/// - HTTP servers pass header values via uniquely named process environment variables referenced
///   by `-c mcp_servers.<safe_id>.env_http_headers.<key>="<ENV_VAR>"`.
/// - Stdio servers pass non-colliding valid environment variables via the child environment and
///   `-c mcp_servers.<safe_id>.env_vars=["K1","K2",...]`, falling back to inline
///   `-c mcp_servers.<safe_id>.env.<key>=...` only if two distinct stdio servers define the same
///   env key with different values, if a key collides with a different value in `base_env`, or
///   if the key is not a portable env var identifier.
pub fn build_codex_spawn_config(
    manifest_command: &[String],
    base_env: &BTreeMap<String, String>,
    mcp_servers: &[ResolvedMcpServer],
) -> CodexSpawnConfig {
    let mut args: Vec<String> = if manifest_command.len() > 1 {
        manifest_command[1..].to_vec()
    } else {
        Vec::new()
    };
    let mut extra_env = BTreeMap::new();

    if mcp_servers.is_empty() {
        return CodexSpawnConfig { args, extra_env };
    }

    // Detect stdio env key collisions across distinct stdio servers (case-insensitive to be safe
    // across Windows & Unix) and against existing `base_env` entries with different values.
    let mut stdio_key_values: HashMap<String, Option<&str>> = HashMap::new();
    for srv in mcp_servers {
        let is_http = srv
            .url
            .as_deref()
            .map(str::trim)
            .is_some_and(|u| !u.is_empty());
        if is_http || srv.command.trim().is_empty() {
            continue;
        }
        for (k, v) in &srv.env {
            let norm = k.to_ascii_uppercase();
            stdio_key_values
                .entry(norm)
                .and_modify(|existing| {
                    if *existing != Some(v.as_str()) {
                        *existing = None;
                    }
                })
                .or_insert(Some(v.as_str()));
        }
    }

    let base_env_upper: HashMap<String, &str> = base_env
        .iter()
        .map(|(k, v)| (k.to_ascii_uppercase(), v.as_str()))
        .collect();

    let mut used_ids: HashSet<String> = HashSet::new();
    let mut hdr_idx = 0usize;

    for srv in mcp_servers {
        let url = srv.url.as_deref().map(str::trim).filter(|u| !u.is_empty());
        if url.is_none() && srv.command.trim().is_empty() {
            continue;
        }
        let base_id = sanitize_codex_mcp_id(&srv.id);
        let mut safe_id = base_id.clone();
        let mut suffix = 2usize;
        while !used_ids.insert(safe_id.clone()) {
            safe_id = format!("{base_id}_{suffix}");
            suffix += 1;
        }

        if let Some(endpoint) = url {
            args.push("-c".to_string());
            args.push(format!(
                "mcp_servers.{safe_id}.url={}",
                encode_toml_basic_string(endpoint)
            ));
            for (k, v) in &srv.env {
                let key_segment = if is_bare_toml_key(k) {
                    k.clone()
                } else {
                    encode_toml_basic_string(k)
                };
                let frag = sanitize_env_key_fragment(k);
                let env_name = loop {
                    let cand = format!("OLLIE_CODEX_MCP_HDR_{hdr_idx}_{frag}");
                    hdr_idx += 1;
                    if !base_env_upper.contains_key(&cand) && !extra_env.contains_key(&cand) {
                        break cand;
                    }
                };
                extra_env.insert(env_name.clone(), v.clone());
                args.push("-c".to_string());
                args.push(format!(
                    "mcp_servers.{safe_id}.env_http_headers.{key_segment}={}",
                    encode_toml_basic_string(&env_name)
                ));
            }
            continue;
        }

        args.push("-c".to_string());
        args.push(format!(
            "mcp_servers.{safe_id}.command={}",
            encode_toml_basic_string(&srv.command)
        ));

        if !srv.args.is_empty() {
            let encoded_args: Vec<String> = srv
                .args
                .iter()
                .map(|a| encode_toml_basic_string(a))
                .collect();
            args.push("-c".to_string());
            args.push(format!(
                "mcp_servers.{safe_id}.args=[{}]",
                encoded_args.join(",")
            ));
        }

        let mut env_vars_list = Vec::new();
        for (k, v) in &srv.env {
            let norm = k.to_ascii_uppercase();
            let unique_across_stdio = matches!(stdio_key_values.get(&norm), Some(Some(_)));
            let conflicts_with_base = base_env_upper
                .get(&norm)
                .is_some_and(|existing| *existing != v.as_str());
            if is_valid_env_var_name(k) && unique_across_stdio && !conflicts_with_base {
                extra_env.insert(k.clone(), v.clone());
                env_vars_list.push(encode_toml_basic_string(k));
            } else {
                let key_segment = if is_bare_toml_key(k) {
                    k.clone()
                } else {
                    encode_toml_basic_string(k)
                };
                args.push("-c".to_string());
                args.push(format!(
                    "mcp_servers.{safe_id}.env.{key_segment}={}",
                    encode_toml_basic_string(v)
                ));
            }
        }
        if !env_vars_list.is_empty() {
            args.push("-c".to_string());
            args.push(format!(
                "mcp_servers.{safe_id}.env_vars=[{}]",
                env_vars_list.join(",")
            ));
        }
    }

    CodexSpawnConfig { args, extra_env }
}

/// Builds deterministic CLI arguments (excluding binary name) for `codex app-server`.
///
/// Codex does not spawn MCP servers from `thread/start.config`; instead, MCP server
/// overrides are passed via `-c mcp_servers.<safe_id>.*` TOML CLI flags on spawn.
pub fn build_codex_spawn_args(
    manifest_command: &[String],
    mcp_servers: &[ResolvedMcpServer],
) -> Vec<String> {
    build_codex_spawn_config(manifest_command, &BTreeMap::new(), mcp_servers).args
}

impl WarmCodexServer {
    fn spawn(
        manifest: &AgentManifest,
        cwd: &Path,
        env: &BTreeMap<String, String>,
        mcp_servers: &[ResolvedMcpServer],
    ) -> Result<Arc<Self>, AgentError> {
        let binary = manifest
            .binary()
            .ok_or_else(|| AgentError::Protocol("empty Codex command".to_string()))?;
        let spawn_cfg = build_codex_spawn_config(&manifest.command, env, mcp_servers);
        let mut merged_env = env.clone();
        merged_env.extend(spawn_cfg.extra_env);
        let mut child = spawn_agent_process(binary, &spawn_cfg.args, cwd, &merged_env)?;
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

        let (stdin_tx, writer_handle) = transport::spawn_writer(stdin, true);
        let rpc = Arc::new(Rpc::new(stdin_tx));
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let state = Arc::new(Mutex::new(CodexServerState {
            routes: HashMap::new(),
            last_used: Instant::now(),
            closed: false,
            cached_models: None,
            text_only_models: HashSet::new(),
            codex_home: None,
        }));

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

        let reader_rpc = rpc.clone();
        let state_clone = state.clone();
        let stderr_for_exit = stderr_buf.clone();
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
                // Late requests may race route removal. Never let an approval
                // linger on a warm worker or reach the next turn.
                let orphan = match target_tx {
                    Some(tx) => match tx.send(obj).await {
                        Ok(()) => continue,
                        Err(err) => err.0,
                    },
                    None => obj,
                };
                if orphan.get("method").and_then(Value::as_str) == Some(permissions::METHOD) {
                    if let Some(id) = orphan.get("id") {
                        if let Err(err) = reader_rpc.send(&json!({
                            "jsonrpc":"2.0", "id":id, "result":permissions::denied()
                        })) {
                            reader_rpc.fail_all(&err.message());
                            break;
                        }
                    }
                } else if orphan.get("method").and_then(Value::as_str) == Some(elicitation::METHOD)
                {
                    if let Some(id) = orphan.get("id") {
                        if let Err(err) = reader_rpc.send(&json!({
                            "jsonrpc":"2.0", "id":id, "result":elicitation::declined()
                        })) {
                            reader_rpc.fail_all(&err.message());
                            break;
                        }
                    }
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
            reader_rpc.fail_all(&err_msg);
        });

        Ok(Arc::new(Self {
            spawn_cwd: cwd.to_path_buf(),
            rpc,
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

    async fn ensure_initialized(&self) -> Result<(), String> {
        let res = self
            .init_once
            .get_or_init(|| async {
                let init_resp = self
                    .rpc
                    .call(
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
                    .await
                    .map_err(Failure::message)?;
                if let Some(home) = init_resp
                    .pointer("/result/codexHome")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    self.state.lock().codex_home = Some(PathBuf::from(home));
                }
                self.rpc
                    .send(&json!({
                        "jsonrpc": "2.0",
                        "method": "initialized",
                    }))
                    .map_err(Failure::message)?;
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
        let mut text_only = HashSet::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut cursor: Option<String> = None;

        for _ in 0..5 {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let resp = self
                .rpc
                .call("model/list", params, Duration::from_secs(10))
                .await
                .map_err(Failure::message)?;
            let Some(res) = resp.get("result") else {
                break;
            };
            for item in model_entries(res)
                .iter()
                .filter(|item| excludes_images(item))
            {
                for key in ["model", "id", "slug"] {
                    if let Some(id) = item.get(key).and_then(Value::as_str) {
                        text_only.insert(id.trim().to_owned());
                    }
                }
            }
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

        // Enrich missing context_window metadata from Codex's local models_cache.json
        // without altering the live model list returned by `model/list`.
        if all_models.iter().any(|m| m.context_window.is_none()) {
            let codex_home = self
                .state
                .lock()
                .codex_home
                .clone()
                .or_else(|| {
                    env.get("CODEX_HOME")
                        .filter(|s| !s.trim().is_empty())
                        .map(PathBuf::from)
                })
                .or_else(|| dirs::home_dir().map(|h| h.join(".codex")));
            if let Some(home) = codex_home {
                enrich_context_windows_from_codex_cache(&home, &mut all_models);
            }
        }

        if !all_models.is_empty() {
            let mut state = self.state.lock();
            state.text_only_models = text_only;
            state.cached_models = Some((Instant::now(), all_models.clone()));
        }

        Ok(all_models)
    }

    fn register_route(&self, codex_thread_id: &str) -> mpsc::Receiver<Frame> {
        let (tx, rx) = mpsc::channel(transport::STDOUT_CAPACITY);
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
        self.rpc.fail_all("CLI process disposed");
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
    servers: Mutex<HashMap<(String, usize), Arc<WarmCodexServer>>>,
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
        mcp_servers: &[ResolvedMcpServer],
    ) -> Result<Arc<WarmCodexServer>, AgentError> {
        // Only the pool holds a strong reference while idle. Reserve a process for the
        // duration of a turn so a hard cancellation cannot kill an unrelated thread.
        let identity = format!(
            "{:?}:{}:{}",
            manifest.command,
            compute_env_hash(env, account_id),
            compute_mcp_signature(mcp_servers),
        );
        let mut dead_to_dispose: Vec<Arc<WarmCodexServer>> = Vec::new();
        let (key, server) = {
            let mut servers = self.servers.lock();
            // Prune unreferenced dead processes before choosing a slot so dead slots
            // never leak or push slot indices upward until the next idle sweep.
            servers.retain(|_, srv| {
                if Arc::strong_count(srv) == 1 && !srv.is_alive() {
                    dead_to_dispose.push(srv.clone());
                    false
                } else {
                    true
                }
            });
            let mut slot = 0;
            loop {
                let key = (identity.clone(), slot);
                match servers.get(&key) {
                    Some(srv) if Arc::strong_count(srv) == 1 && srv.is_alive() => {
                        srv.state.lock().last_used = Instant::now();
                        break (key, srv.clone());
                    }
                    Some(_) => slot += 1,
                    None => {
                        let srv = WarmCodexServer::spawn(manifest, cwd, env, mcp_servers)?;
                        servers.insert(key.clone(), srv.clone());
                        break (key, srv);
                    }
                }
            }
        };
        for dead in dead_to_dispose {
            dead.dispose().await;
        }
        if let Err(err) = server.ensure_initialized().await {
            self.servers.lock().remove(&key);
            server.dispose().await;
            return Err(AgentError::Protocol(err));
        }
        Ok(server)
    }

    /// Sweeps and terminates warm Codex servers that have been idle past `idle_ttl`.
    pub async fn sweep_idle(&self) {
        self.sweep_idle_for(self.idle_ttl).await;
    }

    pub fn idle_since_times(&self) -> Vec<Instant> {
        self.servers
            .lock()
            .values()
            .filter_map(|proc| {
                let st = proc.state.lock();
                (!st.closed && st.routes.is_empty() && Arc::strong_count(proc) == 1)
                    .then_some(st.last_used)
            })
            .collect()
    }

    pub async fn sweep_idle_for(&self, ttl: Duration) {
        let expired: Vec<Arc<WarmCodexServer>> = {
            let mut guard = self.servers.lock();
            let mut stale = Vec::new();
            for (k, srv) in guard.iter() {
                let st = srv.state.lock();
                if st.closed
                    || (st.routes.is_empty()
                        && Arc::strong_count(srv) == 1
                        && st.last_used.elapsed() >= ttl)
                {
                    stale.push(k.clone());
                }
            }
            stale.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for srv in expired {
            srv.dispose().await;
        }
    }

    /// A shared server keeps its original process cwd across turns in other
    /// workspaces. Never interrupt a turn or a model probe using that server.
    pub(crate) async fn release_workspace(&self, path: &Path) {
        let idle = super::take_unleased(&self.servers, |srv| {
            srv.spawn_cwd == path && srv.state.lock().routes.is_empty()
        });
        for srv in idle {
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
    let server = pool.acquire(manifest, cwd, env, account_id, &[]).await?;
    server
        .fetch_models(env, force_refresh)
        .await
        .map_err(AgentError::Protocol)
}

fn enrich_context_windows_from_codex_cache(codex_home: &Path, models: &mut [AgentModelDescriptor]) {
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

fn codex_thread_params(
    request: &AgentTurnRequest,
    mode: CodexModeMapping,
    source: Option<&str>,
) -> Value {
    let mut params = json!({
        "cwd": request.workspace_root.to_string_lossy(),
        "sandbox": mode.sandbox,
        "approvalPolicy": mode.approval_policy,
        "approvalsReviewer": "user",
    });
    if let Some(model) = request
        .model_id
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default")
    {
        params["model"] = json!(model);
    }
    if let Some(id) = source {
        params["threadId"] = json!(id);
        params["excludeTurns"] = json!(true);
    }
    params
}

/// A resumed thread retains turn overrides. Read the active workspace's
/// preferences, not another thread's settings or a process-wide cached value.
/// Missing fields mean unknown; an explicit null means automatic selection.
#[derive(Default)]
struct CodexDefaults {
    model: Option<String>,
    effort: Option<String>,
    auto_effort: bool,
    tier: Option<String>,
}

impl WarmCodexServer {
    async fn resume_defaults(&self, cwd: &Path) -> CodexDefaults {
        let Ok(reply) = self
            .rpc
            .call(
                "config/read",
                json!({"cwd": cwd, "includeLayers": false, "excludeOrigins": true}),
                Duration::from_secs(1),
            )
            .await
        else {
            return CodexDefaults::default();
        };
        let Some(config) = reply.pointer("/result/config") else {
            return CodexDefaults::default();
        };
        let text = |key: &str| {
            config
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        let model = if config.get("model") == Some(&Value::Null) {
            let state = self.state.lock();
            state.cached_models.as_ref().and_then(|(_, models)| {
                let mut defaults = models.iter().filter(|m| m.is_default);
                let first = defaults.next()?;
                defaults.next().is_none().then(|| first.id.clone())
            })
        } else {
            text("model")
        };
        let tier = match config.get("service_tier") {
            Some(Value::Null) => Some("default".into()),
            Some(Value::String(v)) if matches!(v.as_str(), "default" | "standard") => {
                Some("default".into())
            }
            Some(Value::String(v)) => map_inference_speed_to_codex_service_tier(Some(v)),
            _ => None,
        };
        CodexDefaults {
            model,
            effort: text("model_reasoning_effort"),
            auto_effort: config.get("model_reasoning_effort") == Some(&Value::Null),
            tier,
        }
    }
}

fn validate_codex_workspace(response: &Value, workspace: &Path) -> Result<(), AgentError> {
    // The effective cwd overrides the directory recorded in the original thread.
    let Some(cwd) = response
        .pointer("/result/cwd")
        .or_else(|| response.pointer("/result/thread/cwd"))
    else {
        // Older servers may omit both fields.
        return Ok(());
    };
    let target = cwd
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| AgentError::Protocol("Codex returned an invalid workspace".into()))?;
    if target != workspace && target.canonicalize()? != workspace.canonicalize()? {
        return Err(AgentError::Protocol(
            "Codex returned an unexpected workspace".into(),
        ));
    }
    Ok(())
}

pub(crate) async fn fork_codex_thread(
    pool: &CodexWarmPool,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    parent: &str,
) -> Result<Option<String>, AgentError> {
    let env = request.sanitized_env(manifest);
    let account_id = request.account.as_ref().map(|a| a.account_id.as_str());
    let server = pool
        .acquire(
            manifest,
            &request.workspace_root,
            &env,
            account_id,
            request.effective_mcp_servers(),
        )
        .await?;
    let mode = map_execution_mode_to_codex(request.execution_mode);
    let params = codex_thread_params(request, mode, Some(parent));
    // Codex advertises no capability list at initialization. A missing RPC method
    // or a missing rollout is a definitive miss and can use local replay.
    let response = server
        .rpc
        .call("thread/fork", params, Duration::from_secs(20))
        .await;
    server.state.lock().last_used = Instant::now();
    let response = match response {
        Ok(value) => value,
        Err(err @ Failure::Transport(_)) => {
            server.dispose().await;
            return Err(err.into());
        }
        Err(err) => return Err(err.resume_error()),
    };
    let id = super::rpc::fork_id(parent, response.pointer("/result/thread/id"))?;
    if response
        .pointer("/result/thread/forkedFromId")
        .and_then(Value::as_str)
        .is_some_and(|source| source != parent)
    {
        return Err(AgentError::Protocol(
            "Codex forked an unexpected thread".into(),
        ));
    }
    validate_codex_workspace(&response, &request.workspace_root)?;
    Ok(Some(id))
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
    mut steer_rx: mpsc::Receiver<SteerRequest>,
) -> Result<AgentTurnOutcome, AgentError> {
    let env = request.sanitized_env(manifest);
    let account_id = request.account.as_ref().map(|a| a.account_id.as_str());
    let effective_mcp = request.effective_mcp_servers();
    let server = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return Err(AgentError::Cancelled),
        result = pool.acquire(manifest, &request.workspace_root, &env, account_id, effective_mcp) => result?,
    };

    let peer_review = request.is_peer_review();
    let mut mode_mapping = map_execution_mode_to_codex(request.execution_mode);
    if peer_review {
        // Review needs read-only access without the planning instructions or permission prompts.
        mode_mapping.approval_policy = "never";
        mode_mapping.collaboration_mode = None;
    }
    let watchdog = ActivityWatchdog::new(request.idle_timeout);
    let mut acc = TurnAccumulator::default();

    if cancel_token.is_cancelled() {
        return Err(AgentError::Cancelled);
    }

    let native_id = request
        .native_session_id
        .as_deref()
        .filter(|s| !s.trim().is_empty());
    let mut thread_params = codex_thread_params(request, mode_mapping, native_id);
    if peer_review {
        thread_params["ephemeral"] = json!(true);
    }
    let method = if native_id.is_some() {
        "thread/resume"
    } else {
        "thread/start"
    };
    let requested_model = request
        .model_id
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "default");
    let requested_effort = request
        .reasoning_effort
        .as_deref()
        .filter(|e| !e.is_empty() && *e != "default");
    // Only image turns and resumes following the CLI model need the catalog.
    let thread = {
        let discover = server.fetch_models(&env, false);
        let open = server
            .rpc
            .call(method, thread_params, Duration::from_secs(20));
        tokio::pin!(discover, open);
        let mut probing = server
            .state
            .lock()
            .cached_models
            .as_ref()
            .is_none_or(|(time, _)| time.elapsed() >= Duration::from_secs(300));
        let opened = loop {
            tokio::select! {
                biased;
                _ = cancel_token.cancelled() => {
                    server.dispose().await;
                    return Err(AgentError::Cancelled);
                }
                models = &mut discover, if probing => {
                    probing = false;
                    if let Ok(models) = models {
                        if !models.is_empty() {
                            emit_event(event_tx, AgentRuntimeEvent::ModelsDiscovered { agent_id:manifest.id.clone(), models }).await;
                        }
                    }
                }
                result = &mut open => break match result {
                    Ok(value) => value,
                    Err(err) if native_id.is_some() => return Err(err.resume_error()),
                    Err(err) => return Err(err.into()),
                },
            }
        };
        if probing
            && ((native_id.is_some()
                && requested_model.is_none()
                && opened.pointer("/result/model").is_some())
                || request
                    .attachments
                    .iter()
                    .any(|a| a.mime_type.starts_with("image/")))
        {
            let pending = tokio::select! {
                _ = cancel_token.cancelled() => return Err(AgentError::Cancelled),
                result = tokio::time::timeout(Duration::from_secs(1), discover) => result,
            };
            if let Ok(Ok(models)) = pending {
                if !models.is_empty() {
                    emit_event(
                        event_tx,
                        AgentRuntimeEvent::ModelsDiscovered {
                            agent_id: manifest.id.clone(),
                            models,
                        },
                    )
                    .await;
                }
            }
        }
        opened
    };
    let codex_thread_id = thread
        .pointer("/result/thread/id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| AgentError::Protocol("codex app-server did not return a thread.id".into()))?
        .to_owned();
    if native_id.is_some_and(|id| id != codex_thread_id) {
        return Err(AgentError::Protocol(
            "Codex resumed an unexpected thread".into(),
        ));
    }
    validate_codex_workspace(&thread, &request.workspace_root)?;
    if cancel_token.is_cancelled() {
        return Err(AgentError::Cancelled);
    }

    acc.native_session_id = Some(codex_thread_id.clone());
    emit_event(
        event_tx,
        AgentRuntimeEvent::SessionReady {
            native_session_id: codex_thread_id.clone(),
        },
    )
    .await;

    let mut blocks = request.context_blocks.clone();
    if mode_mapping.collaboration_mode.is_some() {
        blocks.insert(0, build_plan_mode_fallback_block());
    }
    let mut turn_start_params = json!({
        "threadId": codex_thread_id,
        "cwd": request.workspace_root.to_string_lossy(),
        "sandboxPolicy": { "type": if mode_mapping.sandbox == "workspace-write" { "workspaceWrite" } else { "readOnly" } },
        "approvalPolicy": mode_mapping.approval_policy,
        "approvalsReviewer": "user",
    });
    let current_model = thread.pointer("/result/model").and_then(Value::as_str);
    let current_effort = thread
        .pointer("/result/reasoningEffort")
        .and_then(Value::as_str);
    let defaults = if native_id.is_some()
        && current_model.is_some()
        && (requested_model.is_none()
            || requested_effort.is_none()
            || request.inference_speed.is_none())
    {
        tokio::select! {
            _ = cancel_token.cancelled() => return Err(AgentError::Cancelled),
            defaults = server.resume_defaults(&request.workspace_root) => defaults,
        }
    } else {
        CodexDefaults::default()
    };
    let model = requested_model.or(defaults
        .model
        .as_deref()
        .filter(|m| Some(*m) != current_model));
    let effort = requested_effort.or(defaults
        .effort
        .as_deref()
        .filter(|e| Some(*e) != current_effort));
    let reset_effort =
        requested_effort.is_none() && defaults.auto_effort && current_effort.is_some();
    let image = model
        .or(current_model)
        .is_none_or(|id| !server.state.lock().text_only_models.contains(id));
    let (input, compiled_prompt_len) =
        prepare_prompt(request, &blocks, InputFormat::Codex { image }, event_tx).await?;
    turn_start_params["input"] = input;
    // Top-level effort:null inherits the last override. Collaboration settings
    // can restore automatic reasoning and must also be reset when leaving Plan.
    if mode_mapping.collaboration_mode.is_some()
        || reset_effort
        || thread
            .pointer("/result/collaborationMode/mode")
            .and_then(Value::as_str)
            == Some("plan")
    {
        let effective_model = model
            .or(current_model)
            .filter(|m| !m.is_empty())
            .ok_or_else(|| {
                AgentError::Protocol("Codex Plan mode requires a resolved model".into())
            })?;
        turn_start_params["collaborationMode"] = json!({
            "mode": mode_mapping.collaboration_mode.unwrap_or("default"),
            "settings": {
                "model": effective_model,
                "reasoning_effort": if reset_effort { None } else { effort.or(current_effort) },
                "developer_instructions": null
            }
        });
    }
    if let Some(model) = model {
        turn_start_params["model"] = json!(model);
    }
    if let Some(effort) = effort {
        turn_start_params["effort"] = json!(effort);
    }
    let explicit_standard_speed = request
        .inference_speed
        .as_deref()
        .map(str::trim)
        .map(|s| s.eq_ignore_ascii_case("standard"))
        .unwrap_or(false);
    // serviceTier persists into future turns. Ollie's speed is scoped to a
    // message, including when undoing an old thread-level priority override.
    let applied_service_tier = if explicit_standard_speed {
        Some("default".to_string())
    } else {
        map_inference_speed_to_codex_service_tier(request.inference_speed.as_deref()).or_else(
            || {
                defaults.tier.clone().filter(|_| {
                    request.inference_speed.is_none()
                        && thread.pointer("/result/serviceTier").is_some()
                })
            },
        )
    };
    if let Some(ref tier) = applied_service_tier {
        turn_start_params["serviceTierForTurn"] = json!(tier);
    }

    if cancel_token.is_cancelled() {
        return Err(AgentError::Cancelled);
    }

    let resolved_model = model
        .or(current_model)
        .or(defaults.model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default")
        .map(str::to_string);
    let resolved_effort = if reset_effort {
        resolved_model.as_deref().and_then(|mid| {
            let st = server.state.lock();
            st.cached_models.as_ref().and_then(|(_, models)| {
                models
                    .iter()
                    .find(|m| m.id == mid)
                    .and_then(|m| m.default_effort.clone())
            })
        })
    } else {
        effort
            .or(current_effort)
            .or(defaults.effort.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "default")
            .map(str::to_string)
    };
    let resolved_speed = normalize_codex_service_tier_to_speed(request.inference_speed.as_deref())
        .or_else(|| normalize_codex_service_tier_to_speed(applied_service_tier.as_deref()))
        .or_else(|| {
            normalize_codex_service_tier_to_speed(
                thread.pointer("/result/serviceTier").and_then(Value::as_str),
            )
        })
        .or_else(|| normalize_codex_service_tier_to_speed(defaults.tier.as_deref()))
        .or_else(|| Some("standard".to_string()));
    acc.record_metadata(resolved_model, resolved_effort, resolved_speed);
    emit_event(
        event_tx,
        AgentRuntimeEvent::MetadataResolved {
            model_id: acc.resolved_model_id.clone(),
            reasoning_effort: acc.resolved_reasoning_effort.clone(),
            inference_speed: acc.resolved_inference_speed.clone(),
        },
    )
    .await;
    let mut line_rx = server.register_route(&codex_thread_id);
    // Never replay turn/start on timeout or a broad RPC error: the CLI may have started work.
    let start = tokio::select! {
        biased;
        response = server.rpc.call("turn/start", turn_start_params, Duration::from_secs(30)) => response,
        _ = cancel_token.cancelled() => {
            // A pending start has no addressable remote turn ID yet.
            server.dispose().await;
            return Err(AgentError::Cancelled);
        }
    };
    let response = match start {
        Ok(response) => response,
        Err(err) => {
            server.unregister_route(&codex_thread_id);
            if matches!(err, Failure::Transport(_)) {
                server.dispose().await;
            }
            return Ok(outcome_from_codex_error(
                acc,
                err.message(),
                compiled_prompt_len,
            ));
        }
    };
    let Some(turn_id) = response
        .pointer("/result/turn/id")
        .or_else(|| response.pointer("/result/turnId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        server.dispose().await;
        return Err(AgentError::Protocol(
            "Codex did not acknowledge the remote turn ID, stopped its worker".into(),
        ));
    };
    let mut messages = CodexMessages::default();
    let mut steering = Vec::new();
    let mut interrupt = None;
    let mut interrupted = false;
    let mut timed_out = false;
    let mut turn_completed = false;
    let deadline = tokio::time::sleep(Duration::ZERO);
    tokio::pin!(deadline);
    watchdog.touch();

    loop {
        tokio::select! {
            biased;
            _ = cancel_token.cancelled(), if interrupt.is_none() => {
                match server.rpc.begin("turn/interrupt", json!({
                    "threadId": codex_thread_id, "turnId": turn_id,
                })) {
                    Ok(pending) => interrupt = Some(pending),
                    Err(err) => {
                        server.dispose().await;
                        return Err(err.into());
                    }
                }
                deadline.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(5));
            }
            _ = &mut deadline, if interrupt.is_some() => {
                // No terminal event, so never return this process to the warm pool.
                server.dispose().await;
                return Ok(outcome_from_codex_error(acc,
                    "Codex failed to confirm cancellation; its worker was terminated".into(), compiled_prompt_len));
            }
            _ = server.rpc.writer_closed() => {
                server.dispose().await;
                return Err(AgentError::Protocol("Codex stdin closed unexpectedly".into()));
            }
            Some(control) = steer_rx.recv(), if interrupt.is_none() => {
                if control.expired() { continue; }
                let SteerRequest { note, ack, .. } = control;
                watchdog.touch();
                server.rpc.steer(&mut steering, "turn/steer", json!({
                    "threadId": codex_thread_id, "expectedTurnId":turn_id,
                    "input": [{ "type":"text", "text": note }],
                }), Some(turn_id), ack);
            }
            maybe_line = line_rx.recv() => {
                let Some(line) = maybe_line else { break; };
                let params = line.get("params");
                if line.get("method").and_then(Value::as_str) == Some(permissions::METHOD) {
                    // A stale request still needs an explicit denial, even though
                    // stale notifications below can simply be ignored.
                    if let Some(id) = line.get("id") {
                        let result = permissions::response(params, (&codex_thread_id, turn_id),
                            request, permission_gate.as_ref(), &watchdog, &cancel_token).await;
                        if let Err(err) = server.rpc.send(&json!({"jsonrpc":"2.0","id":id,"result":result})) {
                            server.dispose().await;
                            return Err(err.into());
                        }
                    }
                    continue;
                }
                if line.get("method").and_then(Value::as_str) == Some(elicitation::METHOD) {
                    if let Some(id) = line.get("id") {
                        let result = elicitation::response(
                            params,
                            (&codex_thread_id, turn_id),
                            request,
                            permission_gate.as_ref(),
                            question_gate.as_ref(),
                            &watchdog,
                            &cancel_token,
                        )
                        .await;
                        if let Err(err) =
                            server.rpc.send(&json!({"jsonrpc":"2.0","id":id,"result":result}))
                        {
                            server.dispose().await;
                            return Err(err.into());
                        }
                    }
                    continue;
                }
                if let Some(id) = params.and_then(|p| p.get("turnId").or_else(|| p.pointer("/turn/id"))).and_then(Value::as_str) {
                    if id != turn_id { continue; }
                }
                watchdog.touch();
                let done = line.get("method").and_then(Value::as_str) == Some("turn/completed");
                if let Err(err) = handle_codex_line(&line, &server, manifest, request, event_tx,
                    &permission_gate, &question_gate, &watchdog, &cancel_token, &mut acc, &mut messages).await {
                    server.dispose().await;
                    return Err(err.into());
                }
                if done {
                    interrupted = params.and_then(|p| p.pointer("/turn/status")).and_then(Value::as_str) == Some("interrupted");
                    turn_completed = true;
                    break;
                }
            }
            _ = watchdog.wait_expired(), if interrupt.is_none() => {
                timed_out = true;
                cancel_token.cancel();
            }
        }
    }
    watchdog.stop();
    server.unregister_route(&codex_thread_id);
    messages.finish(&mut acc);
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
    if interrupted {
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Cancelled,
            Some("Codex interrupted the turn".into()),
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
        acc.into_outcome(
            TurnOutcomeStatus::Failed,
            Some(err_msg),
            compiled_prompt_len,
        )
    }
}

/// Codex streams progress and answers over the same delta channel. Keep
/// progress visible while running, but never send it as part of a declared
/// answer to a reviewer or to the next agent. Older CLIs only emit deltas.
#[derive(Default)]
struct CodexMessages {
    last_streamed_id: Option<String>,
    answers: Vec<(String, String)>,
    has_final: bool,
}

impl CodexMessages {
    fn delta(&mut self, params: Option<&Value>, mut text: String) -> String {
        if let Some(id) = params.and_then(|p| p.get("itemId")).and_then(Value::as_str) {
            if self.last_streamed_id.as_deref() != Some(id) {
                if self.last_streamed_id.is_some() {
                    text.insert_str(0, "\n\n");
                }
                self.last_streamed_id = Some(id.to_owned());
            }
        }
        text
    }

    fn completed(&mut self, item: &Value, text: String) {
        let phase = item.get("phase").and_then(Value::as_str);
        if !matches!(phase, Some("partial_answer" | "final_answer")) {
            return;
        }
        self.has_final |= phase == Some("final_answer");
        let id = item.get("id").and_then(Value::as_str).unwrap_or_default();
        if let Some((_, prev)) = self
            .answers
            .iter_mut()
            .find(|(key, _)| !id.is_empty() && key == id)
        {
            *prev = text;
        } else {
            self.answers.push((id.to_owned(), text));
        }
    }

    fn finish(self, acc: &mut TurnAccumulator) {
        // Without a terminal item the stream can contain a newer, unfinished
        // answer (e.g. on interrupt). Do not lose it to an earlier snapshot.
        if self.has_final || (acc.answer_text.is_empty() && !self.answers.is_empty()) {
            acc.answer_text.clear();
            for (_, text) in self.answers {
                if !acc.answer_text.is_empty() {
                    acc.answer_text.push_str("\n\n");
                }
                acc.answer_text.push_str(&text);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_codex_line(
    line: &Frame,
    server: &WarmCodexServer,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: &Arc<dyn PermissionGate>,
    question_gate: &Arc<dyn QuestionGate>,
    watchdog: &ActivityWatchdog,
    cancel: &CancellationToken,
    acc: &mut TurnAccumulator,
    messages: &mut CodexMessages,
) -> Result<(), Failure> {
    let events = parse_json_object(line);
    if events.is_empty() {
        if let Some(id) = line.get("id") {
            server.rpc.send(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported client request"}}))?;
        }
        return Ok(());
    }
    for ev in events {
        match ev {
            ParsedProtocolEvent::TextDelta { text, .. } => {
                let text = messages.delta(line.get("params"), text);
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
                mut detail,
                ..
            } => {
                // Codex only receives a one-time decision. Do not expose ACP
                // choices from the shared normalizer to the card or IPC gate.
                if let Some(params) = detail.as_object_mut() {
                    params.remove("options");
                }
                // Use the RPC method for the approval card and risk level.
                let tool_name = match line.get("method").and_then(Value::as_str) {
                    Some(
                        method @ ("item/commandExecution/requestApproval"
                        | "item/fileChange/requestApproval"),
                    ) => method.to_owned(),
                    _ => tool_name,
                };
                let can_accept = match &detail["availableDecisions"] {
                    Value::Null => true, // Older servers omit the list.
                    Value::Array(choices) => choices.iter().any(|choice| choice == "accept"),
                    _ => false,
                };
                let risk_level = classify_risk_level(&tool_name, &summary);
                let prompt = ApprovalPrompt {
                    thread_id: request.thread_id.clone(),
                    turn_id: request.turn_id.clone(),
                    agent_id: manifest.id.clone(),
                    tool_name,
                    risk_level,
                    target_summary: summary,
                    detail,
                    options: Vec::new(),
                };
                let decision = if can_accept {
                    tokio::select! {
                        biased;
                        _ = cancel.cancelled() => ApprovalDecision::Deny,
                        decision = evaluate_permission(request.execution_mode, permission_gate.as_ref(), prompt, watchdog) => decision,
                    }
                } else {
                    ApprovalDecision::Deny
                };
                let decision_str = match decision {
                    ApprovalDecision::Allow
                    | ApprovalDecision::AllowTurn
                    | ApprovalDecision::AllowSession
                    | ApprovalDecision::AllowAlways => "accept",
                    ApprovalDecision::Deny => "decline",
                };
                if let Some(id) = rpc_id {
                    server.rpc.send(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "decision": decision_str },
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
                // A single request can carry multiple independent choice lists. Ask the
                // existing one-question UI in order, then reply exactly once per RPC.
                let mut questions = Vec::new();
                if let Some(items) = detail.get("questions").and_then(Value::as_array) {
                    for item in items {
                        let Some(id) = item.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let single = json!({"questions":[item]});
                        if let Some(parsed) = single
                            .as_object()
                            .and_then(super::normalizer::extract_question_payload)
                        {
                            questions.push((id.to_owned(), parsed));
                        }
                    }
                } else {
                    questions.push((
                        "q_1".to_string(),
                        (prompt, options, allow_multiple, allow_free_text),
                    ));
                }
                let mut answers = Frame::new();
                for (question_id, (prompt, options, allow_multiple, allow_free_text)) in questions {
                    let q_prompt = QuestionPrompt {
                        thread_id: request.thread_id.clone(),
                        turn_id: request.turn_id.clone(),
                        agent_id: manifest.id.clone(),
                        prompt,
                        options,
                        allow_multiple,
                        allow_free_text,
                        detail: detail.clone(),
                    };
                    let answer = tokio::select! {
                        biased;
                        _ = cancel.cancelled() => None,
                        answer = evaluate_question(question_gate.as_ref(), q_prompt, watchdog) => answer,
                    };
                    let Some(answer) = answer else {
                        answers.clear();
                        break;
                    };
                    answers.insert(question_id, json!({"answers":[answer]}));
                }
                if let Some(id) = rpc_id {
                    server
                        .rpc
                        .send(&json!({"jsonrpc":"2.0", "id":id, "result":{"answers":answers}}))?;
                }
            }
            ParsedProtocolEvent::FinalAnswer { text, usage, .. } => {
                if !text.is_empty() {
                    match line.get("params").and_then(|p| p.get("item")) {
                        Some(item) if item.get("phase").and_then(Value::as_str).is_some() => {
                            messages.completed(item, text);
                        }
                        _ => acc.final_answer_override = Some(text),
                    }
                }
                if let Some(u) = usage {
                    acc.usage = Some(u.clone());
                    emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage: u }).await;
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
        }
    }
    Ok(())
}

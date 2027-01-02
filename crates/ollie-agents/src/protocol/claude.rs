//! Async Claude Code CLI (`claude -p --output-format stream-json --verbose
//! --include-partial-messages --input-format stream-json`) bidirectional runner
//! with Fail-Closed `control_request` (`can_use_tool`) & `AskUserQuestion` handling,
//! warm process reuse, and streaming event normalization.

use super::{transport, SteerRequest};
use ollie_core::{AgentExecutionMode, AgentModelDescriptor, ApprovalDecision};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::mpsc;

use crate::manifest::{build_sanitized_env, current_host_env, AgentManifest};
use crate::process::{spawn_agent_process, terminate_child};
use crate::protocol::normalizer::{parse_protocol_line, ParsedProtocolEvent};
use crate::protocol::{
    build_prompt_with_context, classify_risk_level, collect_attachment_dirs, compute_env_hash,
    compute_mcp_signature, emit_event, evaluate_permission, evaluate_question,
    is_rate_limit_message, read_lossy_line_limited, read_lossy_line_limited_inner,
    ActivityWatchdog, AgentError, AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome,
    AgentTurnRequest, ApprovalPrompt, CancellationToken, PermissionGate, QuestionGate,
    QuestionPrompt, ResolvedMcpServer, TurnAccumulator, TurnOutcomeStatus, DEFAULT_WARM_POOL_TTL,
    MAX_CLI_LINE_BYTES, MAX_CLI_STDERR_LINE_BYTES,
};

const CLAUDE_VALID_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// Maps Ollie's unified 4-tier execution mode to Claude Code's `--permission-mode` value.
pub fn normalize_claude_permission_mode(mode: AgentExecutionMode) -> Option<&'static str> {
    match mode {
        AgentExecutionMode::Plan => Some("plan"),
        // "default" is the backward-compatible spelling of Manual. Omitting the
        // flag would let a user's defaultMode override the thread's selection.
        AgentExecutionMode::Supervised => Some("default"),
        // Native "auto" uses a classifier that can approve actions outside the
        // workspace. Only allow automatic commands inside the CLI's sandbox.
        AgentExecutionMode::AcceptEdits | AgentExecutionMode::Auto => Some("acceptEdits"),
    }
}

/// Serializes resolved MCP servers into Claude Code's `--mcp-config` JSON payload.
///
/// Returns `None` when no valid servers are present.
pub fn build_claude_mcp_config_json(servers: &[ResolvedMcpServer]) -> Option<String> {
    let mut map = BTreeMap::new();
    for srv in servers {
        let id = srv.id.trim();
        if id.is_empty() {
            continue;
        }
        if let Some(url) = srv.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            map.insert(
                id.to_string(),
                json!({
                    "type": "http",
                    "url": url,
                    "headers": srv.env,
                }),
            );
            continue;
        }
        let command = srv.command.trim();
        if command.is_empty() {
            continue;
        }
        map.insert(
            id.to_string(),
            json!({
                "command": srv.command,
                "args": srv.args,
                "env": srv.env,
            }),
        );
    }
    if map.is_empty() {
        return None;
    }
    serde_json::to_string(&json!({ "mcpServers": map })).ok()
}

/// Computes the warm-process reuse signature for a Claude Code session.
pub fn build_claude_process_signature(request: &AgentTurnRequest, env_hash: &str) -> String {
    let attach_dirs = collect_attachment_dirs(&request.attachments);
    let mcp_sig = compute_mcp_signature(request.effective_mcp_servers());
    format!(
        "mode={};model={};effort={};env={};dirs={};mcp={}",
        request.execution_mode.as_str(),
        request.model_id.as_deref().unwrap_or("default"),
        request.reasoning_effort.as_deref().unwrap_or(""),
        env_hash,
        attach_dirs.join(","),
        mcp_sig,
    )
}

/// RAII guard for a `0600` temporary `--mcp-config` file passed to Claude Code CLI.
///
/// Automatically deletes the temporary file and its private `0700` parent directory when dropped.
pub struct ClaudeMcpConfigFile {
    _dir: tempfile::TempDir,
    path: PathBuf,
}

impl ClaudeMcpConfigFile {
    /// Writes `json` to a fresh temporary file with owner-only (`0600`) permissions on Unix.
    pub fn write(json: &str) -> Result<Self, AgentError> {
        let mut builder = tempfile::Builder::new();
        builder.prefix("ollie-claude-mcp-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let dir = builder.tempdir()?;
        let path = dir.path().join("mcp-config.json");
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&path)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
            file.write_all(json.as_bytes())?;
            file.sync_all()?;
        }
        #[cfg(not(unix))]
        {
            std::fs::write(&path, json.as_bytes())?;
        }
        Ok(Self { _dir: dir, path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Writes resolved MCP servers into a temporary `0600` Claude `--mcp-config` JSON file.
///
/// Returns `Ok(None)` when no valid servers are present.
pub fn write_claude_mcp_config_file(
    servers: &[ResolvedMcpServer],
) -> Result<Option<ClaudeMcpConfigFile>, AgentError> {
    let Some(json) = build_claude_mcp_config_json(servers) else {
        return Ok(None);
    };
    Ok(Some(ClaudeMcpConfigFile::write(&json)?))
}

/// Builds deterministic CLI arguments (excluding binary name) for Claude Code `stream-json`.
///
/// Pass `mcp_config_path` (from [`write_claude_mcp_config_file`]) rather than inline JSON so
/// Keychain MCP secrets never appear on process `argv`.
pub fn build_claude_spawn_args(
    manifest_command: &[String],
    native_session_id: Option<&str>,
    request: &AgentTurnRequest,
    bidirectional_stream: bool,
    mcp_config_path: Option<&Path>,
) -> Vec<String> {
    let mut args: Vec<String> = if manifest_command.len() > 1 {
        manifest_command[1..].to_vec()
    } else {
        vec![
            "-p".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
        ]
    };

    let has_stream_json = args.iter().any(|a| a == "stream-json");
    if has_stream_json && !args.iter().any(|a| a == "--include-partial-messages") {
        args.push("--include-partial-messages".to_string());
    }
    if bidirectional_stream && has_stream_json && !args.iter().any(|a| a == "--input-format") {
        args.push("--input-format".to_string());
        args.push("stream-json".to_string());
    }

    if let Some(sid) = native_session_id.filter(|s| !s.trim().is_empty()) {
        args.push("--resume".to_string());
        args.push(sid.to_string());
    }

    if let Some(model) = request
        .model_id
        .as_deref()
        .filter(|m| !m.trim().is_empty() && *m != "default")
    {
        args.push("--model".to_string());
        args.push(model.to_string());
    }

    if let Some(effort) = request
        .reasoning_effort
        .as_deref()
        .filter(|e| CLAUDE_VALID_EFFORTS.contains(e))
    {
        args.push("--effort".to_string());
        args.push(effort.to_string());
    }

    if let Some(perm_mode) = normalize_claude_permission_mode(request.execution_mode) {
        args.push("--permission-mode".to_string());
        args.push(perm_mode.to_string());
    }

    if request.agent_id == "claude" {
        // Use the bidirectional host channel, including on older CLIs that
        // predate --permission-prompts. Leave custom launchers' settings alone.
        if bidirectional_stream && has_stream_json {
            args.extend(["--permission-prompt-tool".into(), "stdio".into()]);
        }
        if request.execution_mode == AgentExecutionMode::Auto {
            args.push("--settings".into());
            args.push(r#"{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}"#.into());
        }
    }

    for dir in collect_attachment_dirs(&request.attachments) {
        args.push("--add-dir".to_string());
        args.push(dir);
    }

    if let Some(path) = mcp_config_path {
        args.push("--mcp-config".to_string());
        args.push(path.to_string_lossy().into_owned());
    }

    args
}

/// Encodes a Fail-Closed permission decision into a Claude Code `stream-json` control response frame.
pub fn format_claude_permission_response(
    request_id: &str,
    frame_type: &str,
    detail: &Value,
    decision: ApprovalDecision,
    reason: Option<&str>,
) -> Value {
    let is_allow = matches!(
        decision,
        ApprovalDecision::Allow
            | ApprovalDecision::AllowTurn
            | ApprovalDecision::AllowSession
            | ApprovalDecision::AllowAlways
    );
    let msg = reason
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if is_allow {
            "Allowed"
        } else {
            "Permission denied (fail-closed)"
        });

    let is_control_req = frame_type == "control_request"
        || detail.get("subtype").and_then(Value::as_str) == Some("can_use_tool");

    if is_control_req {
        let updated_input = detail
            .get("input")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));

        let inner_resp = if is_allow {
            json!({
                "behavior": "allow",
                "updatedInput": updated_input,
            })
        } else {
            json!({
                "behavior": "deny",
                "message": msg,
            })
        };

        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request_id,
                "response": inner_resp,
            }
        })
    } else {
        let behavior = if is_allow { "allow" } else { "deny" };
        json!({
            "type": "permission_response",
            "request_id": request_id,
            "decision": behavior,
            "behavior": behavior,
            "reason": msg,
        })
    }
}

/// Encodes an interactive `AskUserQuestion` response into a Claude Code `control_response` frame.
pub fn format_claude_question_response(
    request_id: &str,
    detail: &Value,
    answer: Option<&str>,
) -> Value {
    let mut updated_input = detail
        .get("input")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let inner_resp = match answer {
        Some(ans) => {
            let mut answers_map = serde_json::Map::new();
            // Map the answer to the first question's key (or default "q_1")
            let key = updated_input
                .get("questions")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(Value::as_object)
                .and_then(|q| {
                    q.get("question")
                        .or_else(|| q.get("header"))
                        .or_else(|| q.get("id"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("q_1")
                .to_string();
            answers_map.insert(key, Value::String(ans.to_string()));
            updated_input.insert("answers".to_string(), Value::Object(answers_map));
            json!({
                "behavior": "allow",
                "updatedInput": Value::Object(updated_input),
            })
        }
        None => json!({
            "behavior": "deny",
            "message": "Question cancelled by user",
        }),
    };

    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": inner_resp,
        }
    })
}

/// Extracts the resolved model identifier reported by Claude Code `stream-json` frames
/// (`system` init, top-level `assistant` messages, or `stream_event` `message_start`).
///
/// Ignores subagent messages carrying a non-null `parent_tool_use_id`.
pub fn extract_claude_model_from_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let Value::Object(obj) = serde_json::from_str::<Value>(trimmed).ok()? else {
        return None;
    };
    if obj
        .get("parent_tool_use_id")
        .is_some_and(|v| !v.is_null())
    {
        return None;
    }
    let raw = match obj.get("type").and_then(Value::as_str)? {
        "system" => obj.get("model"),
        "assistant" => obj
            .get("message")
            .and_then(|m| m.get("model"))
            .or_else(|| obj.get("model")),
        "stream_event" => {
            if obj
                .get("event")
                .and_then(|e| e.get("type"))
                .and_then(Value::as_str)
                == Some("message_start")
            {
                obj.get("event")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.get("model"))
            } else {
                None
            }
        }
        _ => None,
    };
    raw.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default")
        .map(str::to_string)
}

fn trim_utf8_tail(buf: &mut String, max_bytes: usize) {
    if buf.len() <= max_bytes {
        return;
    }
    let mut split = buf.len() - max_bytes;
    while split < buf.len() && !buf.is_char_boundary(split) {
        split += 1;
    }
    buf.drain(..split);
}

struct WarmClaudeState {
    signature: String,
    session_id: Option<String>,
    resolved_model: Option<String>,
    active_turn_tx: Option<mpsc::Sender<String>>,
    last_used: Instant,
    busy: bool,
    closed: bool,
}

struct WarmClaudeProcess {
    spawn_cwd: PathBuf,
    stdin_tx: mpsc::Sender<String>,
    stderr_buf: Arc<Mutex<String>>,
    state: Arc<Mutex<WarmClaudeState>>,
    child: tokio::sync::Mutex<Child>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    mcp_config_file: Mutex<Option<ClaudeMcpConfigFile>>,
}

impl WarmClaudeProcess {
    #[allow(clippy::too_many_arguments)]
    fn spawn(
        binary: &str,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
        signature: String,
        session_id: Option<String>,
        mcp_config_file: Option<ClaudeMcpConfigFile>,
    ) -> Result<Arc<Self>, AgentError> {
        let mut child = spawn_agent_process(binary, args, cwd, env)?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AgentError::Protocol("missing Claude child stdin".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AgentError::Protocol("missing Claude child stdout".to_string()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AgentError::Protocol("missing Claude child stderr".to_string()))?;

        let (stdin_tx, writer_handle) = transport::spawn_writer(stdin, true);
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let state = Arc::new(Mutex::new(WarmClaudeState {
            signature,
            session_id,
            resolved_model: None,
            active_turn_tx: None,
            last_used: Instant::now(),
            busy: false,
            closed: false,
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
                trim_utf8_tail(&mut buf, 8192);
            }
        });

        let state_clone = state.clone();
        let reader_handle = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line_buf = Vec::new();
            while let Ok(Some(line)) =
                read_lossy_line_limited(&mut reader, &mut line_buf, MAX_CLI_LINE_BYTES).await
            {
                let turn_tx = state_clone.lock().active_turn_tx.clone();
                if let Some(tx) = turn_tx {
                    let _ = tx.send(line).await;
                }
            }
            let mut st = state_clone.lock();
            st.closed = true;
            st.active_turn_tx = None;
        });

        Ok(Arc::new(Self {
            spawn_cwd: cwd.to_owned(),
            stdin_tx,
            stderr_buf,
            state,
            child: tokio::sync::Mutex::new(child),
            tasks: Mutex::new(vec![writer_handle, stderr_handle, reader_handle]),
            mcp_config_file: Mutex::new(mcp_config_file),
        }))
    }

    async fn send_frame(&self, frame: &Value) -> Result<(), AgentError> {
        if let Err(message) = transport::enqueue(&self.stdin_tx, frame.to_string()) {
            // A missing permission response makes reuse unsafe.
            self.dispose().await;
            return Err(AgentError::Protocol(message));
        }
        Ok(())
    }

    async fn dispose(&self) {
        {
            let mut st = self.state.lock();
            st.closed = true;
            st.active_turn_tx = None;
        }
        let handles: Vec<_> = self.tasks.lock().drain(..).collect();
        for h in handles {
            h.abort();
        }
        let mut child = self.child.lock().await;
        terminate_child(&mut child).await;
        self.mcp_config_file.lock().take();
    }
}

/// Per-session warm Claude Code bidirectional `stream-json` process pool.
pub struct ClaudeWarmPool {
    procs: Mutex<HashMap<String, Arc<WarmClaudeProcess>>>,
    idle_ttl: Duration,
}

impl Default for ClaudeWarmPool {
    fn default() -> Self {
        Self::new(DEFAULT_WARM_POOL_TTL)
    }
}

impl ClaudeWarmPool {
    pub fn new(idle_ttl: Duration) -> Self {
        Self {
            procs: Mutex::new(HashMap::new()),
            idle_ttl,
        }
    }

    #[allow(clippy::type_complexity, clippy::too_many_arguments)]
    fn acquire(
        &self,
        key: &str,
        signature: &str,
        native_id: Option<&str>,
        manifest_command: &[String],
        binary: &str,
        request: &AgentTurnRequest,
        env: &BTreeMap<String, String>,
    ) -> Result<(Arc<WarmClaudeProcess>, Option<Arc<WarmClaudeProcess>>), AgentError> {
        let mut guard = self.procs.lock();
        if let Some(existing) = guard.get(key) {
            let st = existing.state.lock();
            // A replay, fork, revert, or re-edit clears native_id. Never reuse an
            // older process whose in-memory session still holds discarded turns.
            if !st.closed
                && !st.busy
                && st.signature == signature
                && native_id.is_some()
                && st.session_id.as_deref() == native_id
            {
                return Ok((existing.clone(), None));
            }
        }
        let old = guard.remove(key);
        let mcp_config_file = write_claude_mcp_config_file(request.effective_mcp_servers())?;
        let args = build_claude_spawn_args(
            manifest_command,
            native_id,
            request,
            true,
            mcp_config_file.as_ref().map(ClaudeMcpConfigFile::path),
        );
        let fresh = WarmClaudeProcess::spawn(
            binary,
            &args,
            &request.workspace_root,
            env,
            signature.to_string(),
            native_id.map(str::to_string),
            mcp_config_file,
        )?;
        guard.insert(key.to_string(), fresh.clone());
        Ok((fresh, old))
    }

    fn remove_if_same(&self, key: &str, target: &Arc<WarmClaudeProcess>) {
        let mut guard = self.procs.lock();
        if let Some(cur) = guard.get(key) {
            if Arc::ptr_eq(cur, target) {
                guard.remove(key);
            }
        }
    }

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
        let expired: Vec<Arc<WarmClaudeProcess>> = {
            let mut guard = self.procs.lock();
            let mut stale = Vec::new();
            for (k, proc) in guard.iter() {
                let st = proc.state.lock();
                if st.closed
                    || (!st.busy && Arc::strong_count(proc) == 1 && st.last_used.elapsed() >= ttl)
                {
                    stale.push(k.clone());
                }
            }
            stale.into_iter().filter_map(|k| guard.remove(&k)).collect()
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

    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<WarmClaudeProcess>> = {
            let mut guard = self.procs.lock();
            guard.drain().map(|(_, p)| p).collect()
        };
        for proc in all {
            proc.dispose().await;
        }
    }
}

/// Probes live models from Claude Code CLI using its `stream-json` control `initialize` handshake.
///
/// Returns an empty list if the installed Claude version does not expose models on `initialize`
/// so callers gracefully fall back to the static catalog.
pub async fn probe_claude_models(
    manifest: &AgentManifest,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<Vec<AgentModelDescriptor>, AgentError> {
    let binary = manifest
        .binary()
        .ok_or_else(|| AgentError::Protocol("empty Claude command".to_string()))?;

    let mut args: Vec<String> = if manifest.command.len() > 1 {
        manifest.command[1..].to_vec()
    } else {
        vec![
            "-p".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
        ]
    };
    if !args.iter().any(|a| a == "--input-format") {
        args.push("--input-format".to_string());
        args.push("stream-json".to_string());
    }

    let mut child = spawn_agent_process(binary, &args, cwd, env)?;
    let Some(mut stdin) = child.stdin.take() else {
        terminate_child(&mut child).await;
        return Ok(Vec::new());
    };
    let Some(stdout) = child.stdout.take() else {
        terminate_child(&mut child).await;
        return Ok(Vec::new());
    };

    let req = json!({
        "type": "control_request",
        "request_id": "ollie-probe-init",
        "request": {
            "subtype": "initialize"
        }
    });
    let mut models = Vec::new();
    if let Ok(line) = serde_json::to_string(&req) {
        let _ = stdin.write_all(line.as_bytes()).await;
        let _ = stdin.write_all(b"\n").await;
        let _ = stdin.flush().await;
    }

    let read_fut = async {
        let mut reader = BufReader::new(stdout);
        let mut line_buf = Vec::new();
        while let Ok(Some(line)) =
            read_lossy_line_limited(&mut reader, &mut line_buf, MAX_CLI_LINE_BYTES).await
        {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let candidate = val
                .pointer("/response/response/models")
                .or_else(|| val.pointer("/response/models"))
                .or_else(|| val.get("models"));
            if let Some(raw_models) = candidate.and_then(Value::as_array) {
                let parsed = parse_claude_models_array(raw_models);
                if !parsed.is_empty() {
                    return parsed;
                }
            }
            if val.get("type").and_then(Value::as_str) == Some("control_response") {
                break;
            }
        }
        Vec::new()
    };

    if let Ok(parsed) = tokio::time::timeout(timeout, read_fut).await {
        models = parsed;
    }

    drop(stdin);
    terminate_child(&mut child).await;
    Ok(models)
}

fn parse_claude_models_array(items: &[Value]) -> Vec<AgentModelDescriptor> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("value")
            .or_else(|| obj.get("id"))
            .or_else(|| obj.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        let display_name = obj
            .get("displayName")
            .or_else(|| obj.get("display_name"))
            .or_else(|| obj.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let context_window = obj
            .get("contextWindow")
            .or_else(|| obj.get("context_window"))
            .and_then(Value::as_u64);
        let is_default = obj
            .get("isDefault")
            .or_else(|| obj.get("is_default"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        out.push(AgentModelDescriptor {
            id: id.to_string(),
            display_name,
            context_window,
            is_default,
            supported_efforts: None,
            default_effort: None,
            supported_speeds: None,
        });
    }
    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    }
    out
}

/// Executes a single turn against Claude Code CLI using bidirectional `stream-json`.
#[allow(clippy::too_many_arguments)]
pub async fn run_claude_turn(
    pool: &Arc<ClaudeWarmPool>,
    manifest: &AgentManifest,
    request: &AgentTurnRequest,
    event_tx: &AgentEventCallback,
    permission_gate: Arc<dyn PermissionGate>,
    question_gate: Arc<dyn QuestionGate>,
    cancel_token: CancellationToken,
    mut steer_rx: mpsc::Receiver<SteerRequest>,
) -> Result<AgentTurnOutcome, AgentError> {
    let binary = manifest
        .binary()
        .ok_or_else(|| AgentError::Protocol("empty Claude command".to_string()))?;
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
    let signature = build_claude_process_signature(request, &env_hash);
    let pool_key = format!("{}::{}", request.thread_id, manifest.id);

    let native_id = request
        .native_session_id
        .as_deref()
        .filter(|s| !s.trim().is_empty());
    // A mode change or cleared session ID starts a fresh process so discarded
    // history or an old permission policy can never leak into the next turn.
    let (proc, old_proc) = pool.acquire(
        &pool_key,
        &signature,
        native_id,
        &manifest.command,
        binary,
        request,
        &env,
    )?;
    if let Some(old) = old_proc {
        old.dispose().await;
    }

    let (line_tx, mut line_rx) = mpsc::channel(transport::STDOUT_CAPACITY);
    {
        let mut st = proc.state.lock();
        st.busy = true;
        st.active_turn_tx = Some(line_tx);
    }
    proc.stderr_buf.lock().clear();

    let compiled_prompt = build_prompt_with_context(
        &request.prompt,
        &request.attachments,
        &request.context_blocks,
    );
    let compiled_prompt_len = compiled_prompt.len();

    // Send user prompt frame on stdin
    proc.send_frame(&json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": compiled_prompt,
        }
    }))
    .await?;

    let watchdog = ActivityWatchdog::new(request.idle_timeout);
    let mut acc = TurnAccumulator::default();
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
    let initial_model = requested_model.or_else(|| proc.state.lock().resolved_model.clone());
    acc.record_metadata(initial_model, requested_effort, requested_speed);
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
    let mut received_partial_text = false;
    let mut received_partial_thinking = false;
    let mut saw_terminal = false;
    let mut cancelled = false;
    let mut timed_out = false;

    'turn: loop {
        tokio::select! {
            biased;

            _ = cancel_token.cancelled(), if !cancelled => {
                cancelled = true;
                // Terminate warm Claude process on cancel so in-flight turn stops immediately.
                pool.remove_if_same(&pool_key, &proc);
                proc.dispose().await;
                break;
            }

            _ = proc.stdin_tx.closed() => {
                pool.remove_if_same(&pool_key, &proc);
                proc.dispose().await;
                return Err(AgentError::Protocol("Claude stdin closed unexpectedly".into()));
            }

            Some(control) = steer_rx.recv() => {
                if control.expired() { continue; }
                watchdog.touch();
                let frame = json!({
                    "type": "user",
                    "message": { "role": "user", "content": control.note }
                });
                let result = transport::enqueue(&proc.stdin_tx, frame.to_string());
                let _ = control.ack.send(result);
            }

            maybe_line = line_rx.recv() => {
                match maybe_line {
                    Some(line) => {
                        watchdog.touch();
                        let events = parse_protocol_line(&line);
                        let mut saw_snapshot = false;
                        for ev in events {
                            match ev {
                                ParsedProtocolEvent::SessionReady { session_ref } => {
                                    proc.state.lock().session_id = Some(session_ref.clone());
                                    acc.native_session_id = Some(session_ref.clone());
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::SessionReady {
                                            native_session_id: session_ref,
                                        },
                                    ).await;
                                }
                                ParsedProtocolEvent::TextDelta {
                                    text,
                                    is_message_snapshot,
                                } => {
                                    if is_message_snapshot {
                                        saw_snapshot = true;
                                        if received_partial_text {
                                            continue;
                                        }
                                    } else {
                                        received_partial_text = true;
                                    }
                                    acc.answer_text.push_str(&text);
                                    emit_event(event_tx, AgentRuntimeEvent::TextDelta { delta: text }).await;
                                }
                                ParsedProtocolEvent::ReasoningDelta {
                                    text,
                                    is_message_snapshot,
                                } => {
                                    if is_message_snapshot {
                                        saw_snapshot = true;
                                        if received_partial_thinking {
                                            continue;
                                        }
                                    } else {
                                        received_partial_thinking = true;
                                    }
                                    acc.reasoning_text.push_str(&text);
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::ReasoningDelta { delta: text },
                                    ).await;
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
                                    ).await;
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
                                    ).await;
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
                                    received_partial_text = false;
                                    received_partial_thinking = false;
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
                                    ).await;
                                }
                                ParsedProtocolEvent::PlanUpdated { plan_items } => {
                                    acc.plan_items = plan_items.clone();
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::PlanUpdated { plan_items },
                                    ).await;
                                }
                                ParsedProtocolEvent::Usage { usage } => {
                                    acc.usage = Some(usage.clone());
                                    emit_event(event_tx, AgentRuntimeEvent::UsageUpdated { usage }).await;
                                }
                                ParsedProtocolEvent::PermissionRequest {
                                    request_id,
                                    frame_type,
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
                                        detail: detail.clone(),
                                        options,
                                    };
                                    let decision = tokio::select! {
                                        biased;
                                        _ = cancel_token.cancelled() => {
                                            cancelled = true;
                                            pool.remove_if_same(&pool_key, &proc);
                                            proc.dispose().await;
                                            break 'turn;
                                        }
                                        decision = evaluate_permission(
                                            request.execution_mode,
                                            permission_gate.as_ref(),
                                            prompt,
                                            &watchdog,
                                        ) => decision,
                                    };
                                    let resp_frame = format_claude_permission_response(
                                        &request_id,
                                        &frame_type,
                                        &detail,
                                        decision,
                                        None,
                                    );
                                    proc.send_frame(&resp_frame).await?;
                                }
                                ParsedProtocolEvent::QuestionRequest {
                                    request_id,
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
                                        detail: detail.clone(),
                                    };
                                    let answer = tokio::select! {
                                        biased;
                                        _ = cancel_token.cancelled() => {
                                            cancelled = true;
                                            pool.remove_if_same(&pool_key, &proc);
                                            proc.dispose().await;
                                            break 'turn;
                                        }
                                        answer = evaluate_question(
                                            question_gate.as_ref(),
                                            q_prompt,
                                            &watchdog,
                                        ) => answer,
                                    };
                                    let resp_frame = format_claude_question_response(
                                        &request_id,
                                        &detail,
                                        answer.as_deref(),
                                    );
                                    proc.send_frame(&resp_frame).await?;
                                }
                                ParsedProtocolEvent::RateLimited { message, reset_at } => {
                                    acc.rate_limited = Some((message.clone(), reset_at.clone()));
                                    emit_event(
                                        event_tx,
                                        AgentRuntimeEvent::RateLimited { message, reset_at },
                                    ).await;
                                    saw_terminal = true;
                                }
                                ParsedProtocolEvent::FinalAnswer {
                                    text,
                                    session_ref,
                                    usage,
                                } => {
                                    if let Some(sid) = session_ref {
                                        proc.state.lock().session_id = Some(sid.clone());
                                        if acc.native_session_id.is_none() {
                                            acc.native_session_id = Some(sid.clone());
                                            emit_event(
                                                event_tx,
                                                AgentRuntimeEvent::SessionReady {
                                                    native_session_id: sid,
                                                },
                                            ).await;
                                        }
                                    }
                                    if !text.is_empty() {
                                        acc.final_answer_override = Some(text);
                                    }
                                    if let Some(u) = usage {
                                        acc.usage = Some(u.clone());
                                        emit_event(
                                            event_tx,
                                            AgentRuntimeEvent::UsageUpdated { usage: u },
                                        ).await;
                                    }
                                    saw_terminal = true;
                                }
                                ParsedProtocolEvent::Error { message } => {
                                    acc.error_message = Some(message);
                                    saw_terminal = true;
                                }
                            }
                        }
                        if let Some(discovered_model) = extract_claude_model_from_line(&line) {
                            if acc.resolved_model_id.as_deref() != Some(discovered_model.as_str()) {
                                acc.record_metadata(Some(discovered_model.clone()), None, None);
                                proc.state.lock().resolved_model = Some(discovered_model);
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
                        }
                        if saw_snapshot {
                            received_partial_text = false;
                            received_partial_thinking = false;
                        }
                        if saw_terminal {
                            break;
                        }
                    }
                    None => {
                        pool.remove_if_same(&pool_key, &proc);
                        break;
                    }
                }
            }

            _ = watchdog.wait_expired() => {
                timed_out = true;
                pool.remove_if_same(&pool_key, &proc);
                proc.dispose().await;
                break;
            }
        }
    }

    watchdog.stop();
    {
        let mut st = proc.state.lock();
        st.active_turn_tx = None;
        st.busy = false;
        st.last_used = Instant::now();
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
                "Claude turn became silent for {}s",
                request.idle_timeout.as_secs()
            )),
            compiled_prompt_len,
        ));
    }

    if acc.rate_limited.is_some() {
        return Ok(acc.into_outcome(TurnOutcomeStatus::RateLimited, None, compiled_prompt_len));
    }

    let stderr_tail = proc.stderr_buf.lock().trim().to_string();
    if is_rate_limit_message(&stderr_tail) {
        emit_event(
            event_tx,
            AgentRuntimeEvent::RateLimited {
                message: stderr_tail.clone(),
                reset_at: None,
            },
        )
        .await;
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::RateLimited,
            Some(stderr_tail),
            compiled_prompt_len,
        ));
    }

    if acc.error_message.is_some() {
        return Ok(acc.into_outcome(TurnOutcomeStatus::Failed, None, compiled_prompt_len));
    }

    if !saw_terminal {
        pool.remove_if_same(&pool_key, &proc);
        proc.dispose().await;
        let msg = if stderr_tail.is_empty() {
            "Claude CLI exited unexpectedly before completing the turn".to_string()
        } else {
            stderr_tail
        };
        return Ok(acc.into_outcome(
            TurnOutcomeStatus::Failed,
            Some(msg),
            compiled_prompt_len,
        ));
    }

    Ok(acc.into_outcome(TurnOutcomeStatus::Completed, None, compiled_prompt_len))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_mode_changes_require_a_fresh_process_with_the_same_session() {
        let manifest = crate::manifest::builtin_manifest("claude").unwrap();
        let mut request = AgentTurnRequest::new("thread", "turn", "claude", ".", "task");
        let mut signatures = HashSet::new();
        for (mode, native) in [
            (AgentExecutionMode::Auto, "acceptEdits"),
            (AgentExecutionMode::AcceptEdits, "acceptEdits"),
            (AgentExecutionMode::Supervised, "default"),
            (AgentExecutionMode::Plan, "plan"),
        ] {
            request.execution_mode = mode;
            assert!(signatures.insert(build_claude_process_signature(&request, "env")));
            let args =
                build_claude_spawn_args(&manifest.command, Some("session"), &request, true, None);
            let arg = |flag: &str| {
                args.windows(2)
                    .find(|p| p[0] == flag)
                    .map(|p| p[1].as_str())
            };
            assert_eq!(arg("--resume"), Some("session"));
            assert_eq!(arg("--permission-mode"), Some(native));
            assert_eq!(arg("--permission-prompt-tool"), Some("stdio"));
            if mode == AgentExecutionMode::Auto {
                let settings: Value = serde_json::from_str(arg("--settings").unwrap()).unwrap();
                assert_eq!(settings["sandbox"]["enabled"], true);
                assert_eq!(settings["sandbox"]["autoAllowBashIfSandboxed"], true);
            } else {
                assert_eq!(arg("--settings"), None);
            }
        }
    }

    #[test]
    fn custom_claude_launcher_keeps_its_settings_and_permission_handler() {
        let mut request = AgentTurnRequest::new("thread", "turn", "custom", ".", "task");
        request.execution_mode = AgentExecutionMode::Auto;
        let command = [
            "custom",
            "--output-format",
            "stream-json",
            "--settings",
            "existing.json",
            "--permission-prompt-tool",
            "custom_handler",
        ]
        .map(String::from);
        let args = build_claude_spawn_args(&command, None, &request, true, None);
        assert_eq!(args.iter().filter(|a| *a == "--settings").count(), 1);
        assert_eq!(
            args.iter()
                .filter(|a| *a == "--permission-prompt-tool")
                .count(),
            1
        );
        assert!(args.starts_with(&command[1..]));
    }
}

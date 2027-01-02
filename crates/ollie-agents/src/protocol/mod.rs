//! Protocol core abstractions, gates, cancellation, activity watchdog, and runners.

pub mod acp;
mod attachments;
pub mod claude;
pub mod codex;
pub mod normalizer;
mod rpc;
pub mod stdio;
mod transport;

use async_trait::async_trait;
use chrono::Utc;
use ollie_core::{
    AgentExecutionMode, AgentModelDescriptor, AgentProtocolKind, ApprovalDecision, AttachmentRef,
    ByosAccount, PlanItem, QuestionOption, RiskLevel, TokenUsage, ToolCallKind, ToolCallRecord,
    ToolCallStatus, TurnArtifactFootprint,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::io::AsyncBufReadExt;
use tokio::sync::{mpsc, watch, Notify};

use crate::process::ProcessError;

/// Default turn idle activity timeout: 15 minutes (paused during approval/question prompts).
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Default warm child process pool idle TTL: 10 minutes.
pub const DEFAULT_WARM_POOL_TTL: Duration = Duration::from_secs(10 * 60);

// Reserve idle workers under the same lock as acquire(). Stop them only after
// dropping the pool lock so other threads can still acquire workers.
pub(super) fn take_unleased<K: Eq + std::hash::Hash, P>(
    pool: &Mutex<HashMap<K, Arc<P>>>,
    matches: impl Fn(&P) -> bool,
) -> Vec<Arc<P>> {
    pool.lock()
        .extract_if(|_, worker| Arc::strong_count(worker) == 1 && matches(worker))
        .map(|(_, worker)| worker)
        .collect()
}

#[test]
fn workspace_cleanup_preserves_leased_and_unrelated_workers() {
    let leased = Arc::new("chat-a");
    let pool = Mutex::new(HashMap::from([
        (1, Arc::new("chat-a")),
        (2, leased.clone()),
        (3, Arc::new("chat-b")),
    ]));
    let removed = take_unleased(&pool, |cwd| *cwd == "chat-a");
    assert_eq!(removed.len(), 1);
    let pool = pool.lock();
    assert_eq!(pool.len(), 2);
    assert!(Arc::ptr_eq(&pool[&2], &leased));
    assert_eq!(*pool[&3], "chat-b");
}

/// Ollie client version reported in JSON-RPC / ACP `clientInfo` handshakes.
pub const OLLIE_CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Errors produced by the agent runtime layer.
#[derive(Debug, Error)]
pub enum AgentError {
    #[error("unknown agent id '{0}'")]
    UnknownAgent(String),
    #[error("process error: {0}")]
    Process(#[from] ProcessError),
    #[error("protocol error: {0}")]
    Protocol(String),
    /// The requested session is definitively unavailable. No prompt has been sent.
    #[error("native session unavailable: {0}")]
    ResumeUnavailable(String),
    #[error("turn timed out after {0:?} of inactivity")]
    IdleTimeout(Duration),
    #[error("turn cancelled by user")]
    Cancelled,
    #[error("unsupported protocol {0:?}")]
    UnsupportedProtocol(AgentProtocolKind),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Real-time structured events emitted by protocol runners during a turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentRuntimeEvent {
    #[serde(rename_all = "camelCase")]
    SessionReady { native_session_id: String },
    #[serde(rename_all = "camelCase")]
    MetadataResolved {
        model_id: Option<String>,
        reasoning_effort: Option<String>,
        inference_speed: Option<String>,
    },
    AttachmentNotice { message: String },
    #[serde(rename_all = "camelCase")]
    TextDelta { delta: String },
    #[serde(rename_all = "camelCase")]
    ReasoningDelta { delta: String },
    #[serde(rename_all = "camelCase")]
    ToolCallStarted { tool_call: ToolCallRecord },
    #[serde(rename_all = "camelCase")]
    ToolCallOutputDelta {
        call_id: String,
        delta: String,
        stream: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallCompleted {
        tool_call: ToolCallRecord,
        files_read: Vec<String>,
        files_modified: Vec<String>,
        command_run: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    PlanUpdated { plan_items: Vec<PlanItem> },
    #[serde(rename_all = "camelCase")]
    TrajectoryStep { step: ollie_core::TrajectoryStep },
    #[serde(rename_all = "camelCase")]
    UsageUpdated { usage: TokenUsage },
    #[serde(rename_all = "camelCase")]
    ModelsDiscovered {
        agent_id: String,
        models: Vec<AgentModelDescriptor>,
    },
    #[serde(rename_all = "camelCase")]
    RateLimited {
        message: String,
        reset_at: Option<String>,
    },
}

/// Space for control messages is independent of streamed text and tool output.
pub(crate) const STEER_CAPACITY: usize = 16;

pub struct SteerRequest {
    pub note: String,
    pub ack: tokio::sync::oneshot::Sender<Result<(), String>>,
    pub detached: bool,
}

impl SteerRequest {
    /// A confirmed command may expire while an approval is waiting for input.
    fn expired(&self) -> bool {
        !self.detached && self.ack.is_closed()
    }
}

/// Bounded channel sender used to stream `AgentRuntimeEvent` frames to the host engine.
pub type AgentEventCallback = mpsc::Sender<AgentRuntimeEvent>;

/// Semantic classification of an ACP permission option.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalOptionKind {
    AllowOnce,
    AllowAlways,
    Deny,
    RejectAlways,
    Other,
}

/// Advertised permission option from ACP `session/request_permission`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOptionHint {
    pub option_id: String,
    pub label: String,
    pub kind: ApprovalOptionKind,
}

/// Structured approval request forwarded to the host `PermissionGate`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalPrompt {
    pub thread_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub tool_name: String,
    pub risk_level: RiskLevel,
    pub target_summary: String,
    pub detail: Value,
    pub options: Vec<ApprovalOptionHint>,
}

/// Structured interactive question forwarded to the host `QuestionGate`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionPrompt {
    pub thread_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub prompt: String,
    pub options: Vec<QuestionOption>,
    pub allow_multiple: bool,
    pub allow_free_text: bool,
    pub detail: Value,
}

/// Host-provided Fail-Closed permission gate for tool execution approvals.
#[async_trait]
pub trait PermissionGate: Send + Sync {
    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision;

    /// The embedded runner may be paused after approval. Check the current
    /// ceiling again before dispatch, without asking a second time.
    fn approval_still_valid(&self, _prompt: &ApprovalPrompt) -> bool {
        false
    }

    /// Expanding the sandbox needs a dedicated, explicit user decision. Ordinary
    /// auto-approval policies and non-interactive hosts must never opt into it.
    async fn request_turn_permissions(&self, _prompt: ApprovalPrompt) -> ApprovalDecision {
        ApprovalDecision::Deny
    }
}

/// Host-provided interactive question gate (`AskUserQuestion` / `requestUserInput`).
#[async_trait]
pub trait QuestionGate: Send + Sync {
    async fn ask_question(&self, prompt: QuestionPrompt) -> Option<String>;
}

/// Default Fail-Closed permission gate that denies every approval request.
#[derive(Debug, Default)]
pub struct FailClosedPermissionGate;

#[async_trait]
impl PermissionGate for FailClosedPermissionGate {
    async fn request_approval(&self, _prompt: ApprovalPrompt) -> ApprovalDecision {
        ApprovalDecision::Deny
    }
}

/// Permissive gate that approves requests (intended for tests or explicit Auto policies).
#[derive(Debug, Default)]
pub struct AutoAllowPermissionGate;

#[async_trait]
impl PermissionGate for AutoAllowPermissionGate {
    async fn request_approval(&self, _prompt: ApprovalPrompt) -> ApprovalDecision {
        ApprovalDecision::Allow
    }
}

/// Default question gate that cancels interactive prompts when no UI responder is wired.
#[derive(Debug, Default)]
pub struct CancelQuestionGate;

#[async_trait]
impl QuestionGate for CancelQuestionGate {
    async fn ask_question(&self, _prompt: QuestionPrompt) -> Option<String> {
        None
    }
}

/// Lightweight cooperative cancellation token backed by `tokio::sync::watch`.
#[derive(Debug, Clone)]
pub struct CancellationToken {
    tx: Arc<watch::Sender<bool>>,
    rx: watch::Receiver<bool>,
}

impl Default for CancellationToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancellationToken {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(false);
        Self {
            tx: Arc::new(tx),
            rx,
        }
    }

    /// Triggers cancellation for all clones and subscribers.
    pub fn cancel(&self) {
        let _ = self.tx.send(true);
    }

    /// Returns true if cancellation has already been triggered.
    pub fn is_cancelled(&self) -> bool {
        *self.rx.borrow()
    }

    /// Returns a fresh `watch::Receiver<bool>` subscribed to cancellation state.
    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }

    /// Resolves immediately if already cancelled, or waits until `cancel()` is called.
    pub async fn cancelled(&self) {
        let mut rx = self.subscribe();
        if *rx.borrow_and_update() {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow_and_update() {
                return;
            }
        }
    }
}

/// Context handoff block (system prompt, folded replay summary, or plan mode policy).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBlock {
    pub id: String,
    pub kind: String,
    pub content: String,
}

/// Runtime-resolved MCP server definition (stdio or Streamable HTTP) passed to CLI adapters & built-in runner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedMcpServer {
    pub id: String,
    #[serde(default)]
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// Full input specification for executing a single agent turn.
#[derive(Debug, Clone)]
pub struct AgentTurnRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub workspace_root: PathBuf,
    pub prompt: String,
    pub attachments: Vec<AttachmentRef>,
    pub context_blocks: Vec<ContextBlock>,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub inference_speed: Option<String>,
    pub execution_mode: AgentExecutionMode,
    pub native_session_id: Option<String>,
    pub account: Option<ByosAccount>,
    pub api_key_secret: Option<String>,
    pub extra_env: BTreeMap<String, String>,
    pub mcp_servers: Vec<ResolvedMcpServer>,
    pub idle_timeout: Duration,
}

impl AgentTurnRequest {
    pub(crate) fn is_peer_review(&self) -> bool {
        self.context_blocks.iter().any(|b| b.kind == "peer_review")
    }

    /// Returns the effective MCP servers for this turn.
    ///
    /// Peer-review turns run in an isolated read-only sandbox and MUST NEVER receive
    /// any MCP servers.
    pub fn effective_mcp_servers(&self) -> &[ResolvedMcpServer] {
        if self.is_peer_review() {
            &[]
        } else {
            &self.mcp_servers
        }
    }

    /// Fork and the first subsequent turn must resolve the same account home and CLI environment.
    fn sanitized_env(&self, manifest: &crate::manifest::AgentManifest) -> BTreeMap<String, String> {
        crate::manifest::build_sanitized_env(
            manifest,
            &crate::manifest::current_host_env(),
            self.account.as_ref(),
            self.api_key_secret.as_deref(),
            Some(&self.extra_env),
        )
    }

    /// Creates a request with sensible defaults (15-minute idle watchdog, supervised mode).
    pub fn new(
        thread_id: impl Into<String>,
        turn_id: impl Into<String>,
        agent_id: impl Into<String>,
        workspace_root: impl Into<PathBuf>,
        prompt: impl Into<String>,
    ) -> Self {
        Self {
            thread_id: thread_id.into(),
            turn_id: turn_id.into(),
            agent_id: agent_id.into(),
            workspace_root: workspace_root.into(),
            prompt: prompt.into(),
            attachments: Vec::new(),
            context_blocks: Vec::new(),
            model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            native_session_id: None,
            account: None,
            api_key_secret: None,
            extra_env: BTreeMap::new(),
            mcp_servers: Vec::new(),
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
        }
    }
}

/// Terminal status of an executed turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcomeStatus {
    Completed,
    Cancelled,
    RateLimited,
    Failed,
}

/// Final normalized result of a completed, cancelled, rate-limited, or failed turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnOutcome {
    pub status: TurnOutcomeStatus,
    pub answer_text: String,
    pub reasoning_text: String,
    pub native_session_id: Option<String>,
    #[serde(default)]
    pub resolved_model_id: Option<String>,
    #[serde(default)]
    pub resolved_reasoning_effort: Option<String>,
    #[serde(default)]
    pub resolved_inference_speed: Option<String>,
    pub tool_calls: Vec<ToolCallRecord>,
    pub plan_items: Vec<PlanItem>,
    pub usage: Option<TokenUsage>,
    pub footprint: TurnArtifactFootprint,
    pub error_message: Option<String>,
    pub rate_limit_reset_at: Option<String>,
}

/// Inactivity watchdog that fires after `timeout` without activity,
/// automatically pausing while waiting on human approvals or questions.
#[derive(Debug, Clone)]
pub struct ActivityWatchdog {
    timeout: Duration,
    state: Arc<Mutex<WatchdogState>>,
    notify: Arc<Notify>,
}

#[derive(Debug)]
struct WatchdogState {
    last_activity: Instant,
    pause_depth: usize,
    stopped: bool,
}

/// RAII guard that pauses an [`ActivityWatchdog`] until dropped.
pub struct WatchdogPauseGuard {
    watchdog: ActivityWatchdog,
}

impl Drop for WatchdogPauseGuard {
    fn drop(&mut self) {
        self.watchdog.resume();
    }
}

impl ActivityWatchdog {
    pub fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            state: Arc::new(Mutex::new(WatchdogState {
                last_activity: Instant::now(),
                pause_depth: 0,
                stopped: false,
            })),
            notify: Arc::new(Notify::new()),
        }
    }

    /// Resets the inactivity countdown.
    pub fn touch(&self) {
        let mut st = self.state.lock();
        st.last_activity = Instant::now();
        drop(st);
        self.notify.notify_waiters();
    }

    /// Pauses the watchdog and returns an RAII guard that resumes it on drop.
    pub fn pause_guard(&self) -> WatchdogPauseGuard {
        {
            let mut st = self.state.lock();
            st.pause_depth = st.pause_depth.saturating_add(1);
        }
        self.notify.notify_waiters();
        WatchdogPauseGuard {
            watchdog: self.clone(),
        }
    }

    fn resume(&self) {
        {
            let mut st = self.state.lock();
            st.pause_depth = st.pause_depth.saturating_sub(1);
            st.last_activity = Instant::now();
        }
        self.notify.notify_waiters();
    }

    /// Permanently disarms the watchdog so `wait_expired` never fires.
    pub fn stop(&self) {
        {
            let mut st = self.state.lock();
            st.stopped = true;
        }
        self.notify.notify_waiters();
    }

    /// Returns the configured idle timeout duration.
    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    /// Resolves when `timeout` has elapsed without `touch()` while unpaused.
    /// If `stop()` is called, pends forever cleanly.
    pub async fn wait_expired(&self) {
        if self.timeout.is_zero() {
            std::future::pending::<()>().await;
        }
        loop {
            let notified = self.notify.notified();
            let sleep_dur = {
                let st = self.state.lock();
                if st.stopped {
                    None
                } else if st.pause_depth > 0 {
                    Some(None)
                } else {
                    let elapsed = st.last_activity.elapsed();
                    if elapsed >= self.timeout {
                        return;
                    }
                    Some(Some(self.timeout - elapsed))
                }
            };

            match sleep_dur {
                None => std::future::pending::<()>().await,
                Some(None) => notified.await,
                Some(Some(remaining)) => {
                    tokio::select! {
                        _ = tokio::time::sleep(remaining) => {},
                        _ = notified => {},
                    }
                }
            }
        }
    }
}

/// Maximum allowed length of a single stdout line from a CLI child process (16 MiB).
pub const MAX_CLI_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Maximum retained length of a single stderr line before draining the remainder (64 KiB).
pub const MAX_CLI_STDERR_LINE_BYTES: usize = 64 * 1024;

/// Cancel-safe, bounded, UTF-8-lossy `\n`-delimited line reader for CLI child pipes.
///
/// Unlike `tokio::io::BufReader::lines()`, invalid UTF-8 bytes are decoded via
/// `String::from_utf8_lossy` instead of aborting the stream, and oversized lines are
/// bounded so a noisy child can never OOM the host or trigger `EPIPE` on stderr.
pub struct LossyLineReader<R> {
    reader: R,
    buf: Vec<u8>,
    max_bytes: usize,
    truncate_oversized: bool,
    exceeded: bool,
    saw_any: bool,
}

impl<R: tokio::io::AsyncBufRead + Unpin> LossyLineReader<R> {
    pub fn new(reader: R, max_bytes: usize, truncate_oversized: bool) -> Self {
        Self {
            reader,
            buf: Vec::new(),
            max_bytes,
            truncate_oversized,
            exceeded: false,
            saw_any: false,
        }
    }

    /// Reads the next line. Cancel-safe inside `tokio::select!`.
    pub async fn next_line(&mut self) -> std::io::Result<Option<String>> {
        loop {
            let available = self.reader.fill_buf().await?;
            if available.is_empty() {
                if !self.saw_any {
                    return Ok(None);
                }
                break;
            }
            self.saw_any = true;
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                if !self.exceeded {
                    let remaining = self.max_bytes.saturating_sub(self.buf.len());
                    if pos > remaining {
                        self.buf.extend_from_slice(&available[..remaining]);
                        self.exceeded = true;
                    } else {
                        self.buf.extend_from_slice(&available[..pos]);
                    }
                }
                self.reader.consume(pos + 1);
                break;
            }
            let len = available.len();
            if !self.exceeded {
                let remaining = self.max_bytes.saturating_sub(self.buf.len());
                if len > remaining {
                    self.buf.extend_from_slice(&available[..remaining]);
                    self.exceeded = true;
                } else {
                    self.buf.extend_from_slice(available);
                }
            }
            self.reader.consume(len);
        }

        let exceeded = std::mem::replace(&mut self.exceeded, false);
        self.saw_any = false;
        let result = if exceeded {
            if self.truncate_oversized {
                while matches!(self.buf.last(), Some(b'\r' | b'\n')) {
                    self.buf.pop();
                }
                let mut s = String::from_utf8_lossy(&self.buf).into_owned();
                s.push_str("... [line truncated]");
                Ok(Some(s))
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("CLI output line exceeded {} byte limit", self.max_bytes),
                ))
            }
        } else {
            if self.buf.last() == Some(&b'\r') {
                self.buf.pop();
            }
            Ok(Some(String::from_utf8_lossy(&self.buf).into_owned()))
        };
        self.buf.clear();
        result
    }
}

/// Reads a single bounded `\n`-delimited line from `reader`, decoding invalid UTF-8 lossily.
///
/// If a line exceeds `max_bytes`, the remainder up to `\n` (or EOF) is drained and
/// `Err(ErrorKind::InvalidData)` is returned.
pub async fn read_lossy_line_limited<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    read_lossy_line_limited_inner(reader, buf, max_bytes, false).await
}

pub(crate) async fn read_lossy_line_limited_inner<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
    truncate_oversized: bool,
) -> std::io::Result<Option<String>> {
    buf.clear();
    let mut exceeded = false;
    let mut saw_any = false;

    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if !saw_any {
                return Ok(None);
            }
            break;
        }
        saw_any = true;
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if !exceeded {
                let remaining = max_bytes.saturating_sub(buf.len());
                if pos > remaining {
                    buf.extend_from_slice(&available[..remaining]);
                    exceeded = true;
                } else {
                    buf.extend_from_slice(&available[..pos]);
                }
            }
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if !exceeded {
            let remaining = max_bytes.saturating_sub(buf.len());
            if len > remaining {
                buf.extend_from_slice(&available[..remaining]);
                exceeded = true;
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }

    if exceeded {
        if truncate_oversized {
            while matches!(buf.last(), Some(b'\r' | b'\n')) {
                buf.pop();
            }
            let mut s = String::from_utf8_lossy(buf).into_owned();
            s.push_str("... [line truncated]");
            return Ok(Some(s));
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("CLI output line exceeded {max_bytes} byte limit"),
        ));
    }

    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    Ok(Some(String::from_utf8_lossy(buf).into_owned()))
}

fn is_canonical_prototype_tool(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    let bare = lower
        .strip_prefix(ollie_core::OLLIE_TOOL_PREFIX)
        .unwrap_or(&lower);
    matches!(
        bare,
        "list_prototypes" | "read_prototype" | "publish_prototype" | "patch_prototype"
    )
}

fn strip_prototype_server_prefix(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let without_mcp = if trimmed.len() >= 5
        && trimmed.is_char_boundary(5)
        && trimmed.as_bytes()[..5].eq_ignore_ascii_case(b"mcp__")
    {
        &trimmed[5..]
    } else {
        trimmed
    };
    let prefix = ollie_core::BUILTIN_PROTOTYPE_MCP_ID;
    if without_mcp.len() <= prefix.len()
        || !without_mcp.is_char_boundary(prefix.len())
        || !without_mcp.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    {
        return None;
    }
    let rest = &without_mcp[prefix.len()..];
    if let Some(after) = rest.strip_prefix("__") {
        return (!after.is_empty()).then_some(after);
    }
    for sep in ['.', ':', '/'] {
        if let Some(after) = rest.strip_prefix(sep) {
            return (!after.is_empty()).then_some(after);
        }
    }
    None
}

/// Returns `true` if `prompt` strictly targets Ollie's built-in sandboxed `ollie_prototype` MCP suite
/// and one of its 4 canonical prototype tools.
///
/// Prototype tools only read/write conversation-owned mock HTML in Ollie's SQLite store and
/// never mutate workspace files, run shell commands, or access the network.
pub fn is_prototype_mcp_prompt(prompt: &ApprovalPrompt) -> bool {
    let server = prompt
        .detail
        .get("server")
        .or_else(|| prompt.detail.get("mcpServer"))
        .or_else(|| prompt.detail.get("mcp_server"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(srv) = server {
        if !srv.eq_ignore_ascii_case(ollie_core::BUILTIN_PROTOTYPE_MCP_ID) {
            return false;
        }
        return strip_prototype_server_prefix(&prompt.tool_name)
            .is_some_and(is_canonical_prototype_tool)
            || is_canonical_prototype_tool(&prompt.tool_name);
    }

    strip_prototype_server_prefix(&prompt.tool_name).is_some_and(is_canonical_prototype_tool)
}

/// Evaluates a permission request with Fail-Closed guarantees while pausing the idle watchdog.
pub async fn evaluate_permission(
    execution_mode: AgentExecutionMode,
    gate: &dyn PermissionGate,
    prompt: ApprovalPrompt,
    watchdog: &ActivityWatchdog,
) -> ApprovalDecision {
    // Plan mode hard safety ceiling: deny any mutating tool even before consulting UI,
    // except Ollie's sandboxed `ollie_prototype` conversation artifact tools.
    if execution_mode == AgentExecutionMode::Plan
        && is_mutating_tool(&prompt.tool_name)
        && !is_prototype_mcp_prompt(&prompt)
    {
        return ApprovalDecision::Deny;
    }
    let _pause = watchdog.pause_guard();
    gate.request_approval(prompt).await
}

/// Evaluates an interactive question prompt while pausing the idle watchdog.
pub async fn evaluate_question(
    gate: &dyn QuestionGate,
    prompt: QuestionPrompt,
    watchdog: &ActivityWatchdog,
) -> Option<String> {
    let _pause = watchdog.pause_guard();
    gate.ask_question(prompt).await
}

/// Accumulates normalized state over the course of a single turn.
#[derive(Debug, Default)]
pub struct TurnAccumulator {
    pub answer_text: String,
    pub final_answer_override: Option<String>,
    pub reasoning_text: String,
    pub native_session_id: Option<String>,
    pub resolved_model_id: Option<String>,
    pub resolved_reasoning_effort: Option<String>,
    pub resolved_inference_speed: Option<String>,
    pub tool_order: Vec<String>,
    pub tools: HashMap<String, ToolCallRecord>,
    pub plan_items: Vec<PlanItem>,
    pub usage: Option<TokenUsage>,
    pub files_read: BTreeSet<String>,
    pub files_modified: BTreeSet<String>,
    pub commands_run: Vec<String>,
    pub rate_limited: Option<(String, Option<String>)>,
    pub error_message: Option<String>,
}

impl TurnAccumulator {
    pub fn record_metadata(
        &mut self,
        model_id: Option<String>,
        reasoning_effort: Option<String>,
        inference_speed: Option<String>,
    ) {
        if let Some(model) = model_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            self.resolved_model_id = Some(model);
        }
        if let Some(effort) = reasoning_effort
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            self.resolved_reasoning_effort = Some(effort);
        }
        if let Some(speed) = inference_speed
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            self.resolved_inference_speed = Some(speed);
        }
    }

    pub fn record_tool_started(
        &mut self,
        call_id: String,
        tool_name: String,
        summary: String,
    ) -> ToolCallRecord {
        self.record_tool_started_with_parent(call_id, None, tool_name, summary)
    }

    pub fn record_tool_started_with_parent(
        &mut self,
        call_id: String,
        parent_call_id: Option<String>,
        tool_name: String,
        summary: String,
    ) -> ToolCallRecord {
        let now = Utc::now().to_rfc3339();
        let tool_name = ollie_core::normalize_cli_ollie_tool_name(&tool_name);
        let kind = classify_tool_kind(&tool_name);
        let resolved_parent = parent_call_id
            .filter(|p| !p.trim().is_empty() && p != &call_id)
            .or_else(|| self.infer_active_parent(&tool_name, &call_id));
        if let Some(existing) = self.tools.get_mut(&call_id) {
            if !summary.is_empty() && existing.input_summary.is_empty() {
                existing.input_summary = summary;
            }
            if existing.parent_call_id.is_none() && resolved_parent.is_some() {
                existing.parent_call_id = resolved_parent;
            }
            return existing.clone();
        }
        let rec = ToolCallRecord {
            parent_call_id: resolved_parent,
            call_id: call_id.clone(),
            name: tool_name,
            kind,
            input_summary: summary,
            output_preview: String::new(),
            status: ToolCallStatus::Running,
            started_at: now,
            completed_at: None,
        };
        self.tool_order.push(call_id.clone());
        self.tools.insert(call_id, rec.clone());
        rec
    }

    fn infer_active_parent(&self, tool_name: &str, call_id: &str) -> Option<String> {
        let lower = tool_name.to_ascii_lowercase();
        let is_cua_child = lower == "cua" || lower.starts_with("cua.");
        let is_subagent_child = tool_name == "subAgentActivity";
        if !is_cua_child && !is_subagent_child {
            return None;
        }
        self.tool_order.iter().rev().find_map(|id| {
            if id == call_id {
                return None;
            }
            let cand = self.tools.get(id)?;
            if cand.status != ToolCallStatus::Running || cand.parent_call_id.is_some() {
                return None;
            }
            let cand_lower = cand.name.to_ascii_lowercase();
            if is_cua_child && cand_lower.contains("cua_run_code") {
                return Some(id.clone());
            }
            if is_subagent_child && cand.name == "collabAgentToolCall" {
                return Some(id.clone());
            }
            None
        })
    }

    pub fn append_tool_output_delta(&mut self, call_id: &str, delta: &str) {
        if let Some(rec) = self.tools.get_mut(call_id) {
            if rec.output_preview.len() < 4096 {
                rec.output_preview.push_str(delta);
                if rec.output_preview.len() > 4096 {
                    rec.output_preview = truncate_text(&rec.output_preview, 4096);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_tool_completed(
        &mut self,
        call_id: String,
        tool_name: String,
        summary: Option<String>,
        output_preview: String,
        status: ToolCallStatus,
        files_read: &[String],
        files_modified: &[String],
        command_run: Option<&str>,
    ) -> ToolCallRecord {
        let now = Utc::now().to_rfc3339();
        for f in files_read {
            if !f.trim().is_empty() {
                self.files_read.insert(f.trim().to_string());
            }
        }
        for f in files_modified {
            if !f.trim().is_empty() {
                self.files_modified.insert(f.trim().to_string());
            }
        }
        if let Some(cmd) = command_run.map(str::trim).filter(|c| !c.is_empty()) {
            self.commands_run.push(cmd.to_string());
        }

        if let Some(existing) = self.tools.get_mut(&call_id) {
            if let Some(s) = summary.filter(|s| !s.is_empty()) {
                // Codex may only supply the resolved search action or agent
                // assignment in the completion snapshot.
                let codex_snapshot = matches!(
                    existing.name.as_str(),
                    "webSearch" | "subAgentActivity" | "collabAgentToolCall"
                );
                if existing.input_summary.is_empty()
                    || (codex_snapshot && !existing.input_summary.starts_with(&s))
                {
                    existing.input_summary = s;
                }
            }
            if !output_preview.is_empty() {
                existing.output_preview = output_preview;
            }
            existing.status = status;
            existing.completed_at = Some(now);
            return existing.clone();
        }

        let resolved_name = if tool_name.is_empty() {
            "tool".to_string()
        } else {
            ollie_core::normalize_cli_ollie_tool_name(&tool_name)
        };
        let kind = classify_tool_kind(&resolved_name);
        let rec = ToolCallRecord {
            parent_call_id: self.infer_active_parent(&resolved_name, &call_id),
            call_id: call_id.clone(),
            name: resolved_name,
            kind,
            input_summary: summary.unwrap_or_default(),
            output_preview,
            status,
            started_at: now.clone(),
            completed_at: Some(now),
        };
        self.tool_order.push(call_id.clone());
        self.tools.insert(call_id, rec.clone());
        rec
    }

    pub fn into_outcome(
        self,
        status: TurnOutcomeStatus,
        fallback_error: Option<String>,
        compiled_prompt_len: usize,
    ) -> AgentTurnOutcome {
        let raw_answer = if !self.answer_text.trim().is_empty() {
            self.answer_text
        } else {
            self.final_answer_override.unwrap_or_default()
        };
        let answer_text = raw_answer.trim().to_string();
        let reasoning_text = self.reasoning_text.trim().to_string();

        let finalized_at = Utc::now().to_rfc3339();
        let orphan_status = match status {
            TurnOutcomeStatus::Completed => ToolCallStatus::Completed,
            TurnOutcomeStatus::Failed
            | TurnOutcomeStatus::RateLimited
            | TurnOutcomeStatus::Cancelled => ToolCallStatus::Failed,
        };
        let tool_calls: Vec<ToolCallRecord> = self
            .tool_order
            .iter()
            .filter_map(|id| {
                self.tools.get(id).cloned().map(|mut rec| {
                    if rec.status == ToolCallStatus::Running {
                        rec.status = orphan_status;
                        if rec.completed_at.is_none() {
                            rec.completed_at = Some(finalized_at.clone());
                        }
                    }
                    rec
                })
            })
            .collect();

        let files_read: Vec<String> = self.files_read.into_iter().collect();
        let files_modified: Vec<String> = self.files_modified.into_iter().collect();
        let commands_run = self.commands_run;
        let summary = format!(
            "{} files read, {} modified, {} commands",
            files_read.len(),
            files_modified.len(),
            commands_run.len()
        );

        let usage = self.usage.or_else(|| {
            if status == TurnOutcomeStatus::Completed {
                Some(TokenUsage {
                    input_tokens: (compiled_prompt_len as u64).div_ceil(4),
                    output_tokens: (answer_text.len() as u64).div_ceil(4),
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    total_cost_usd: None,
                })
            } else {
                None
            }
        });

        let (error_message, rate_limit_reset_at) = match status {
            TurnOutcomeStatus::RateLimited => {
                if let Some((msg, reset)) = self.rate_limited {
                    (Some(msg), reset)
                } else {
                    (fallback_error.or(self.error_message), None)
                }
            }
            TurnOutcomeStatus::Completed => (None, None),
            TurnOutcomeStatus::Cancelled => (
                fallback_error.or_else(|| Some("Turn cancelled by user".to_string())),
                None,
            ),
            TurnOutcomeStatus::Failed => (fallback_error.or(self.error_message), None),
        };

        AgentTurnOutcome {
            status,
            answer_text,
            reasoning_text,
            native_session_id: self.native_session_id,
            resolved_model_id: self.resolved_model_id,
            resolved_reasoning_effort: self.resolved_reasoning_effort,
            resolved_inference_speed: self.resolved_inference_speed,
            tool_calls,
            plan_items: self.plan_items,
            usage,
            footprint: TurnArtifactFootprint {
                builtin_meter: None,
                builtin_context: None,
                files_read,
                files_modified,
                commands_run,
                summary,
            },
            error_message,
            rate_limit_reset_at,
        }
    }
}

/// Computes a stable short SHA-256 fingerprint for a sanitized environment + optional account ID.
pub fn compute_env_hash(env: &BTreeMap<String, String>, account_id: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(account_id.unwrap_or("default").as_bytes());
    for (k, v) in env {
        hasher.update(b"\0");
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
    }
    let digest = hex::encode(hasher.finalize());
    digest.chars().take(16).collect()
}

/// Computes a deterministic SHA-256 fingerprint over a sorted set of resolved MCP servers.
pub fn compute_mcp_signature(servers: &[ResolvedMcpServer]) -> String {
    let mut sorted: Vec<&ResolvedMcpServer> = servers.iter().collect();
    sorted.sort_by(|a, b| {
        a.id.cmp(&b.id)
            .then_with(|| a.command.cmp(&b.command))
            .then_with(|| a.url.cmp(&b.url))
            .then_with(|| a.args.cmp(&b.args))
            .then_with(|| a.env.cmp(&b.env))
    });

    let mut hasher = Sha256::new();
    hasher.update((sorted.len() as u64).to_le_bytes());
    for srv in sorted {
        let url_str = srv.url.as_deref().unwrap_or("");
        for field in [srv.id.as_str(), srv.command.as_str(), url_str] {
            hasher.update((field.len() as u64).to_le_bytes());
            hasher.update(field.as_bytes());
        }
        hasher.update((srv.args.len() as u64).to_le_bytes());
        for arg in &srv.args {
            hasher.update((arg.len() as u64).to_le_bytes());
            hasher.update(arg.as_bytes());
        }
        hasher.update((srv.env.len() as u64).to_le_bytes());
        for (k, v) in &srv.env {
            hasher.update((k.len() as u64).to_le_bytes());
            hasher.update(k.as_bytes());
            hasher.update((v.len() as u64).to_le_bytes());
            hasher.update(v.as_bytes());
        }
    }
    hex::encode(hasher.finalize())
}

/// Detects HTTP 429 / rate-limit / usage-limit errors across all CLI agents.
pub fn is_rate_limit_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("ratelimit")
        || lower.contains("usage limit")
        || lower.contains("too many requests")
        || lower.contains("quota exceeded")
}

/// Maps a raw CLI tool name to a semantic [`ToolCallKind`].
pub fn classify_tool_kind(tool_name: &str) -> ToolCallKind {
    let lower = tool_name.to_ascii_lowercase();
    if lower.starts_with(ollie_core::OLLIE_MCP_PREFIX)
        || lower.starts_with(ollie_core::TOOL_BROWSER_PREFIX)
        || lower.starts_with(ollie_core::TOOL_COMPUTER_PREFIX)
        || lower.contains('.')
        || lower.starts_with("mcp")
    {
        return ToolCallKind::Mcp;
    }
    if ollie_core::is_prototype_tool(&lower) {
        return ToolCallKind::Other;
    }
    if lower.contains("bash")
        || lower.contains("shell")
        || lower.contains("exec")
        || lower.contains("command")
        || lower.contains("terminal")
    {
        return ToolCallKind::Shell;
    }
    if lower.contains("edit")
        || lower.contains("write")
        || lower.contains("patch")
        || lower.contains("filechange")
        || lower.contains("file_change")
        || lower.contains("delete")
        || lower.contains("notebookedit")
    {
        return ToolCallKind::Edit;
    }
    if lower.contains("read")
        || lower.contains("view")
        || lower.contains("cat")
        || lower.contains("ls")
        || lower.contains("list_dir")
    {
        return ToolCallKind::Read;
    }
    if lower.contains("grep")
        || lower.contains("glob")
        || lower.contains("search")
        || lower.contains("find")
    {
        return ToolCallKind::Search;
    }
    if lower.contains("web") || lower.contains("fetch") || lower.contains("http") {
        return ToolCallKind::Web;
    }
    ToolCallKind::Other
}

/// Returns whether a tool name represents a mutating / potentially side-effecting operation.
pub fn is_mutating_tool(tool_name: &str) -> bool {
    matches!(
        classify_tool_kind(tool_name),
        ToolCallKind::Edit | ToolCallKind::Shell | ToolCallKind::Mcp
    )
}

/// Estimates risk level for approval presentation.
pub fn classify_risk_level(tool_name: &str, summary: &str) -> RiskLevel {
    let kind = classify_tool_kind(tool_name);
    let lower_summary = summary.to_ascii_lowercase();
    if lower_summary.contains("rm -rf")
        || lower_summary.contains("sudo ")
        || lower_summary.contains("git push --force")
        || lower_summary.contains("drop table")
        || lower_summary.contains("chmod ")
    {
        return RiskLevel::High;
    }
    match kind {
        ToolCallKind::Shell => RiskLevel::High,
        ToolCallKind::Edit | ToolCallKind::Mcp => RiskLevel::Medium,
        ToolCallKind::Read | ToolCallKind::Search | ToolCallKind::Web | ToolCallKind::Other => {
            RiskLevel::Low
        }
    }
}

/// Compiles context blocks, attachments, and user prompt into a deterministic prompt string.
pub fn build_prompt_with_context(
    prompt: &str,
    attachments: &[AttachmentRef],
    context_blocks: &[ContextBlock],
) -> String {
    let mut sections: Vec<String> = Vec::new();
    for block in context_blocks {
        let trimmed = block.content.trim();
        if !trimmed.is_empty() {
            sections.push(format!(
                "<ollie_context kind=\"{}\" id=\"{}\">\n{}\n</ollie_context>",
                block.kind, block.id, trimmed
            ));
        }
    }

    if !attachments.is_empty() {
        let lines: Vec<String> = attachments
            .iter()
            .map(|a| format!("- {} ({}): {}", a.name, a.mime_type, a.path))
            .collect();
        sections.push(format!(
            "<ollie_attachments>\n{}\n</ollie_attachments>",
            lines.join("\n")
        ));
    }

    if !prompt.trim().is_empty() {
        sections.push(prompt.to_string());
    } else if !attachments.is_empty() {
        sections
            .push("Please inspect the attached files listed in <ollie_attachments>.".to_string());
    } else {
        sections.push(prompt.to_string());
    }

    sections.join("\n\n")
}

/// Builds a read-only plan mode fallback policy block when an agent lacks native plan mode.
pub fn build_plan_mode_fallback_block() -> ContextBlock {
    ContextBlock {
        id: "ollie-plan-mode-policy".to_string(),
        kind: "system_policy".to_string(),
        content: [
            "<ollie_mode_policy mode=\"plan\">",
            "You are operating in PLAN (read-only) execution mode.",
            "- Inspect the codebase, run read-only diagnostics, and produce a concrete, actionable implementation plan.",
            "- Do NOT edit files, write patches, or execute mutating commands in this turn.",
            "- When ready, clearly summarize the proposed steps so the user can approve and execute the plan.",
            "</ollie_mode_policy>",
        ]
        .join("\n"),
    }
}

/// Collects deduplicated parent directories of mounted attachments for `--add-dir` flags.
pub fn collect_attachment_dirs(attachments: &[AttachmentRef]) -> Vec<String> {
    let mut dirs = BTreeSet::new();
    for att in attachments {
        if let Some(parent) = Path::new(&att.path).parent() {
            let s = parent.to_string_lossy().trim().to_string();
            if !s.is_empty() && s != "." {
                dirs.insert(s);
            }
        }
    }
    dirs.into_iter().collect()
}

/// Safely truncates UTF-8 text to at most `max_chars` Unicode scalar values.
pub fn truncate_text(raw: &str, max_chars: usize) -> String {
    let mut chars = raw.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

/// Summarizes structured tool inputs into a compact single-line human-readable description.
pub fn summarize_tool_input(tool_name: &str, input: &Value) -> String {
    if let Some(s) = input.as_str() {
        return truncate_text(s.trim(), 160);
    }
    if let Some(obj) = input.as_object() {
        for key in [
            "command",
            "cmd",
            "file_path",
            "filePath",
            "path",
            "pattern",
            "query",
            "url",
            "description",
        ] {
            if let Some(val) = obj.get(key) {
                if let Some(s) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    return truncate_text(s, 160);
                }
                if let Some(arr) = val.as_array() {
                    let joined: Vec<String> = arr
                        .iter()
                        .filter_map(|v| v.as_str().map(ToString::to_string))
                        .collect();
                    if !joined.is_empty() {
                        return truncate_text(&joined.join(" "), 160);
                    }
                }
            }
        }
        if let Some(changes) = obj.get("changes").and_then(Value::as_array) {
            let paths: Vec<&str> = changes
                .iter()
                .filter_map(|c| c.get("path").and_then(Value::as_str))
                .take(4)
                .collect();
            if !paths.is_empty() {
                return truncate_text(&paths.join(", "), 160);
            }
        }
        if !obj.is_empty() {
            let rendered = serde_json::to_string(obj).unwrap_or_default();
            return truncate_text(&rendered, 160);
        }
    }
    if !tool_name.is_empty() {
        return String::new();
    }
    String::new()
}

/// Extracts plain text from string, block array, or nested content JSON values.
pub fn extract_text_content(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                if let Some(s) = item.as_str() {
                    return Some(s.to_string());
                }
                if let Some(obj) = item.as_object() {
                    if let Some(t) = obj.get("text").and_then(Value::as_str) {
                        return Some(t.to_string());
                    }
                    if let Some(c) = obj.get("content") {
                        let nested = extract_text_content(c);
                        if !nested.is_empty() {
                            return Some(nested);
                        }
                    }
                    if let Some(diff) = obj.get("diff").and_then(Value::as_str) {
                        return Some(diff.to_string());
                    }
                }
                None
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => {
            if let Some(t) = map.get("text").and_then(Value::as_str) {
                return t.to_string();
            }
            if let Some(stdout) = map.get("stdout").and_then(Value::as_str) {
                let stderr = map.get("stderr").and_then(Value::as_str).unwrap_or("");
                if !stderr.is_empty() && !stdout.is_empty() {
                    return format!("{stdout}\n{stderr}");
                }
                return if !stdout.is_empty() {
                    stdout.to_string()
                } else {
                    stderr.to_string()
                };
            }
            if let Some(msg) = map.get("message").and_then(Value::as_str) {
                return msg.to_string();
            }
            serde_json::to_string(val).unwrap_or_default()
        }
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Extracts a normalized [`TokenUsage`] record from heterogeneous CLI usage payloads.
pub fn extract_usage_from_value(val: &Value) -> Option<TokenUsage> {
    let obj = val.as_object()?;
    let read_u64 = |keys: &[&str]| -> Option<u64> {
        for key in keys {
            if let Some(n) = obj.get(*key).and_then(Value::as_u64) {
                return Some(n);
            }
        }
        None
    };

    let input_tokens = read_u64(&[
        "input_tokens",
        "inputTokens",
        "prompt_tokens",
        "promptTokens",
    ]);
    let output_tokens = read_u64(&[
        "output_tokens",
        "outputTokens",
        "completion_tokens",
        "completionTokens",
    ]);
    let cache_read_tokens = read_u64(&[
        "cache_read_input_tokens",
        "cache_read_tokens",
        "cachedInputTokens",
        "cached_input_tokens",
        "cacheReadTokens",
    ])
    .unwrap_or(0);
    let cache_write_tokens = read_u64(&[
        "cache_creation_input_tokens",
        "cache_write_tokens",
        "cacheWriteTokens",
    ])
    .unwrap_or(0);
    let total_cost_usd = obj
        .get("total_cost_usd")
        .or_else(|| obj.get("totalCostUsd"))
        .or_else(|| obj.get("cost_usd"))
        .and_then(Value::as_f64);

    if input_tokens.is_none()
        && output_tokens.is_none()
        && cache_read_tokens == 0
        && total_cost_usd.is_none()
    {
        return None;
    }

    Some(TokenUsage {
        input_tokens: input_tokens.unwrap_or(0),
        output_tokens: output_tokens.unwrap_or(0),
        cache_read_tokens,
        cache_write_tokens,
        total_cost_usd,
    })
}

/// Emits an event to the channel if the receiver is still open.
pub async fn emit_event(tx: &AgentEventCallback, event: AgentRuntimeEvent) {
    let _ = tx.send(event).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn into_outcome_finalizes_orphan_running_tool_calls() {
        let mut completed_acc = TurnAccumulator::default();
        completed_acc.record_tool_started(
            "call_done".into(),
            "read".into(),
            "File a.json".into(),
        );
        completed_acc.record_tool_completed(
            "call_done".into(),
            "read".into(),
            None,
            "ok".into(),
            ToolCallStatus::Completed,
            &[],
            &[],
            None,
        );
        completed_acc.record_tool_started(
            "call_orphan".into(),
            "read".into(),
            "File computer_batch.json".into(),
        );
        completed_acc.record_tool_started(
            "call_err".into(),
            "execute".into(),
            "MCP Tool computer_type".into(),
        );
        completed_acc.record_tool_completed(
            "call_err".into(),
            "execute".into(),
            None,
            "blocked".into(),
            ToolCallStatus::Failed,
            &[],
            &[],
            None,
        );

        let outcome = completed_acc.into_outcome(TurnOutcomeStatus::Completed, None, 20);
        assert_eq!(outcome.tool_calls.len(), 3);
        assert_eq!(outcome.tool_calls[0].status, ToolCallStatus::Completed);
        assert_eq!(outcome.tool_calls[1].status, ToolCallStatus::Completed);
        assert!(outcome.tool_calls[1].completed_at.is_some());
        assert_eq!(outcome.tool_calls[2].status, ToolCallStatus::Failed);

        let mut failed_acc = TurnAccumulator::default();
        failed_acc.record_tool_started(
            "call_inflight".into(),
            "execute".into(),
            "cmd".into(),
        );
        let failed_outcome =
            failed_acc.into_outcome(TurnOutcomeStatus::Failed, Some("boom".into()), 20);
        assert_eq!(failed_outcome.tool_calls[0].status, ToolCallStatus::Failed);
        assert!(failed_outcome.tool_calls[0].completed_at.is_some());
    }

    #[test]
    fn is_prototype_mcp_prompt_rejects_spoofed_servers_and_unqualified_tools() {
        let make_prompt = |tool_name: &str, detail: Value| ApprovalPrompt {
            thread_id: "thr".into(),
            turn_id: "turn".into(),
            agent_id: "codex".into(),
            tool_name: tool_name.into(),
            risk_level: RiskLevel::Medium,
            target_summary: String::new(),
            detail,
            options: vec![],
        };

        // Legitimate built-in prototype prompts
        assert!(is_prototype_mcp_prompt(&make_prompt(
            "mcp__ollie_prototype__publish_prototype",
            serde_json::json!({})
        )));
        assert!(is_prototype_mcp_prompt(&make_prompt(
            "mcp__ollie_prototype__ollie_tool_patch_prototype",
            serde_json::json!({})
        )));
        assert!(is_prototype_mcp_prompt(&make_prompt(
            "ollie_prototype.ollie_tool_read_prototype",
            serde_json::json!({ "server": "ollie_prototype" })
        )));
        assert!(is_prototype_mcp_prompt(&make_prompt(
            "ollie_prototype:list_prototypes",
            serde_json::json!({})
        )));
        assert!(is_prototype_mcp_prompt(&make_prompt(
            "ollie_prototype/read_prototype",
            serde_json::json!({})
        )));
        assert!(is_prototype_mcp_prompt(&make_prompt(
            "ollie_tool_publish_prototype",
            serde_json::json!({ "server": "ollie_prototype" })
        )));

        // Spoofed / external servers and unqualified bare names MUST be rejected
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "publish_prototype",
            serde_json::json!({})
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "ollie_tool_publish_prototype",
            serde_json::json!({})
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "publish_prototype",
            serde_json::json!({ "server": "ext_server" })
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "mcp__ollie_prototype__publish_prototype",
            serde_json::json!({ "server": "ext_ollie_prototype" })
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "mcp_ext_ollie_prototype__publish_prototype",
            serde_json::json!({})
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "mcp__ollie_mcp_ollie_prototype__publish_prototype",
            serde_json::json!({})
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "ext_ollie_prototype.publish_prototype",
            serde_json::json!({})
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "ollie_prototype.run_shell",
            serde_json::json!({ "server": "ollie_prototype" })
        )));
        assert!(!is_prototype_mcp_prompt(&make_prompt(
            "Bash",
            serde_json::json!({ "server": "ollie_prototype" })
        )));
    }

    #[tokio::test]
    async fn read_lossy_line_limited_handles_invalid_utf8_and_oversized_lines() {
        let data: &[u8] = b"hello \xff\xfe world\r\nsecond line\n";
        let mut reader = tokio::io::BufReader::new(data);
        let mut buf = Vec::new();
        let l1 = read_lossy_line_limited(&mut reader, &mut buf, 1024)
            .await
            .unwrap()
            .unwrap();
        assert!(l1.starts_with("hello "));
        assert!(l1.ends_with(" world"));
        assert!(l1.contains('\u{FFFD}'));
        let l2 = read_lossy_line_limited(&mut reader, &mut buf, 1024)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(l2, "second line");
        assert!(read_lossy_line_limited(&mut reader, &mut buf, 1024)
            .await
            .unwrap()
            .is_none());

        // Oversized line returns InvalidData and drains remainder so next line is intact
        let oversized: &[u8] = b"0123456789abcdef\nafter\n";
        let mut reader2 = tokio::io::BufReader::new(oversized);
        let err = read_lossy_line_limited(&mut reader2, &mut buf, 8)
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        let next = read_lossy_line_limited(&mut reader2, &mut buf, 16)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next, "after");

        // Truncating LossyLineReader (stderr mode) truncates oversized lines without failing
        let mut lossy = LossyLineReader::new(tokio::io::BufReader::new(oversized), 8, true);
        let truncated = lossy.next_line().await.unwrap().unwrap();
        assert_eq!(truncated, "01234567... [line truncated]");
        assert_eq!(lossy.next_line().await.unwrap().as_deref(), Some("after"));
        assert!(lossy.next_line().await.unwrap().is_none());
    }
}

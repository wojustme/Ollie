//! Versioned NDJSON shared by the desktop and the one-shot SSH helper.
//! Frames omit local credentials and paths. Only approved MCP commands and staged blobs are portable.

#[doc(hidden)]
pub mod runtime;

use ollie_agents::{
    AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest, ApprovalPrompt, ContextBlock,
    QuestionPrompt,
};
use ollie_core::{AgentExecutionMode, ApprovalDecision, WorktreeDiffResponse};
use ollie_workspace::recovery::{rescue_ref, FileRecovery, RecoveryTrees, Rescue};
use ollie_workspace::{DiffView, SnapshotPhase, WorkspaceError, WorkspaceResult};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

// Protocol v4 adds `BeginAgentSession` for remote `ollie-agent` workspace tool execution
// and `ollie_agent_version` verification on `Probe`.
pub const PROTOCOL_VERSION: u32 = ollie_agent::REMOTE_PROTOCOL_VERSION;
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_STEERING_BYTES: usize = 64 * 1024;

#[derive(Serialize, Deserialize)]
struct Frame<T> {
    version: u32,
    message: T,
}

/// Read exactly one complete frame. A partial line on disconnect is never accepted.
/// Do not drop this future mid-read unless the channel is being closed.
pub async fn read_frame<R: AsyncBufRead + Unpin, T: DeserializeOwned>(
    reader: &mut R,
) -> io::Result<T> {
    let mut line = Vec::new();
    let n = reader
        .take(MAX_FRAME_BYTES as u64 + 1)
        .read_until(b'\n', &mut line)
        .await?;
    if n > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SSH helper frame too large",
        ));
    }
    if line.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "SSH helper connection closed",
        ));
    }
    let frame: Frame<T> = serde_json::from_slice(&line).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid SSH helper frame or incompatible version",
        )
    })?;
    if frame.version != PROTOCOL_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incompatible SSH helper version",
        ));
    }
    Ok(frame.message)
}

pub async fn write_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    msg: &T,
) -> io::Result<()> {
    let mut line = serde_json::to_vec(&Frame {
        version: PROTOCOL_VERSION,
        message: msg,
    })?;
    if line.len() >= MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SSH helper frame too large",
        ));
    }
    line.push(b'\n');
    writer.write_all(&line).await?;
    writer.flush().await
}

/// Short-lived capability for a single SSH stream. Never part of a project,
/// transcript, command line or recovery receipt.
#[derive(Clone, Serialize, Deserialize)]
pub struct ForwardedProxy {
    pub port: u16,
    pub password: String,
}

impl std::fmt::Debug for ForwardedProxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForwardedProxy")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSessionInit {
    pub workspace: Workspace,
    pub seq: i64,
    pub turn_id: String,
    #[serde(default)]
    pub mcp_servers: Vec<ollie_core::SshMcpServer>,
    #[serde(default)]
    pub allow_actions: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AgentToolCommand {
    RunRead {
        call_id: String,
        name: String,
        arguments: String,
    },
    PrepareAction {
        call_id: String,
        name: String,
        arguments: String,
    },
    ExecuteAction {
        call_id: String,
    },
    DiscardAction {
        call_id: String,
    },
    CancelTool,
    Ping,
    Finish {
        outcome: Option<Box<AgentTurnOutcome>>,
        error: Option<String>,
        cancelled: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AgentToolReply {
    Prepared {
        call_id: String,
        kind: ollie_core::ToolCallKind,
        input_summary: String,
        approval: Option<ollie_agent::tools::ApprovalDetail>,
    },
    Output {
        call_id: String,
        output: ollie_agent::tools::ToolOutput,
    },
    ToolError {
        call_id: String,
        message: String,
    },
    Discarded {
        call_id: String,
    },
    Pong,
    Finished(Box<Finished>),
    Fatal(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Request {
    BeginStream,
    BeginProxiedStream(ForwardedProxy),
    BeginAgentSession(Box<AgentSessionInit>),
    Probe,
    List {
        path: String,
    },
    Inspect {
        path: String,
    },
    Prepare {
        workspace: Workspace,
        seq: i64,
    },
    /// One file per bounded frame, only after a successful stream handshake.
    Upload {
        name: String,
        digest: String,
        data: String,
    },
    Run(Box<Run>),
    Diff {
        workspace: Workspace,
        turn_seq: Option<i64>,
        view: View,
    },
    Worktree {
        workspace: Workspace,
        action: WorktreeAction,
    },
    Status {
        turn_id: String,
    },
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RecoveryTarget {
    Turn { seq: i64 },
    BeforeTurn { seq: i64 },
    Rescue { commit: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryRequest {
    pub target: RecoveryTarget,
    pub latest: Option<(i64, SnapshotPhase)>,
    pub reviewed: Option<RecoveryTrees>,
}

/// Mutations and their previews are scoped to the bound checkout. The caller
/// supplies turn numbers and thread IDs rather than arbitrary refs or paths.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum WorktreeAction {
    ListRescues,
    ReviewRecovery(Box<RecoveryRequest>),
    DiscardEditPre {
        seq: i64,
    },
    Revert {
        turn_seq: i64,
        latest_writer: i64,
        latest_phase: ollie_workspace::SnapshotPhase,
    },
    Fork {
        child_id: String,
        writer_seq: i64,
    },
    PreviewLanding {
        target_branch: String,
    },
    LandingPatch {
        base_ref: String,
        head_ref: String,
        path: String,
        old_path: Option<String>,
    },
    Land(ollie_core::LandingRequest),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum WorktreeReply {
    Rescues(Vec<Rescue>),
    Recovery(Box<FileRecovery>),
    DiscardedEditPre,
    Reverted {
        turn_seq: i64,
    },
    Forked {
        child_id: String,
        worktree_path: String,
    },
    Preview(ollie_core::LandingPreview),
    Patch(String),
    Landed(ollie_core::LandWorktreeResult),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub repo_root: String,
    pub project_id: String,
    pub thread_id: String,
    pub default_branch: Option<String>,
    pub worktree_path: Option<String>,
    /// Only the versions needed for this operation (e.g. target and latest
    /// writer during a guarded revert). The helper reconstructs all ref names.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub snapshot_edits: std::collections::BTreeMap<i64, String>,
}

impl Workspace {
    pub async fn review_recovery(
        &self,
        root: &std::path::Path,
        request: &RecoveryRequest,
        remote: bool,
    ) -> WorkspaceResult<FileRecovery> {
        let invalid = || WorkspaceError::Other("Invalid recovery point".into());
        let latest = match request.latest {
            Some((seq, phase)) if seq > 0 => Some(self.snapshot_ref(seq, phase)),
            Some(_) => return Err(invalid()),
            None => None,
        };
        let (target, strict) = match &request.target {
            RecoveryTarget::Turn { seq } => {
                if *seq < 0 || request.latest.is_none_or(|(tip, _)| tip < *seq) {
                    return Err(invalid());
                }
                let phase = if *seq == 0 {
                    SnapshotPhase::Pre
                } else {
                    SnapshotPhase::Post
                };
                (self.snapshot_ref((*seq).max(1), phase), remote)
            }
            RecoveryTarget::BeforeTurn { seq } => {
                if *seq <= 0
                    || !matches!(request.latest, Some((tip, SnapshotPhase::Post)) if tip == *seq)
                {
                    return Err(invalid());
                }
                (self.snapshot_ref(*seq, SnapshotPhase::Pre), true)
            }
            RecoveryTarget::Rescue { commit } => (rescue_ref(commit)?, false),
        };
        ollie_workspace::snapshot::review_recovery(
            root,
            &target,
            latest.as_deref(),
            strict,
            request.reviewed.as_ref(),
        )
        .await
    }

    pub fn snapshot_ref(&self, seq: i64, phase: ollie_workspace::SnapshotPhase) -> String {
        ollie_workspace::snapshot::snapshot_ref_for(
            &self.thread_id,
            seq,
            phase,
            self.snapshot_edits.get(&seq).map(String::as_str),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Run {
    #[serde(default)]
    pub review: bool,
    #[serde(default)]
    pub mcp_servers: Vec<ollie_core::SshMcpServer>,
    /// Digests, in the exact order the blobs were sent on this stream.
    #[serde(default)]
    pub attachments: Vec<String>,
    pub agent_id: String,
    pub workspace: Workspace,
    pub seq: i64,
    pub turn_id: String,
    pub prompt: String,
    pub context_blocks: Vec<ContextBlock>,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub inference_speed: Option<String>,
    pub execution_mode: AgentExecutionMode,
    pub native_session_id: Option<String>,
}

impl Run {
    pub fn new(workspace: Workspace, seq: i64, req: &AgentTurnRequest) -> Self {
        Self {
            agent_id: req.agent_id.clone(),
            workspace,
            seq,
            turn_id: req.turn_id.clone(),
            review: false,
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            prompt: req.prompt.clone(),
            context_blocks: req.context_blocks.clone(),
            model_id: req.model_id.clone(),
            reasoning_effort: req.reasoning_effort.clone(),
            inference_speed: req.inference_speed.clone(),
            execution_mode: req.execution_mode,
            native_session_id: req.native_session_id.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum View {
    Full,
    Count {
        after_turn_seq: Option<i64>,
    },
    Summary,
    Preview {
        preferred_path: Option<String>,
    },
    SummaryWithOptions {
        preview: Option<Option<String>>,
        include_stats: bool,
        head_ref: Option<String>,
    },
    File {
        path: String,
        old_path: Option<String>,
        head_ref: Option<String>,
    },
}

impl From<DiffView<'_>> for View {
    fn from(view: DiffView<'_>) -> Self {
        match view {
            DiffView::Full => Self::Full,
            DiffView::Count { after_turn_seq } => Self::Count { after_turn_seq },
            DiffView::Summary => Self::Summary,
            DiffView::Preview { preferred_path } => Self::Preview {
                preferred_path: preferred_path.map(str::to_owned),
            },
            DiffView::SummaryWithOptions {
                preview,
                include_stats,
                head_ref,
            } => Self::SummaryWithOptions {
                preview: preview.map(|p| p.map(str::to_owned)),
                include_stats,
                head_ref: head_ref.map(str::to_owned),
            },
            DiffView::File {
                path,
                old_path,
                head_ref,
            } => Self::File {
                path: path.to_owned(),
                old_path: old_path.map(str::to_owned),
                head_ref: head_ref.map(str::to_owned),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Control {
    Steer { id: u64, note: String },
    Approve { id: u64, decision: ApprovalDecision },
    Answer { id: u64, answer: Option<String> },
    Cancel,
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Response {
    Steered {
        id: u64,
        error: Option<String>,
    },
    Ready,
    AgentSessionReady {
        worktree_path: String,
        agent_version: String,
    },
    Probe(Probe),
    Directories(Directories),
    Repository(Repository),
    Prepared(Prepared),
    Diff(WorktreeDiffResponse),
    Worktree(WorktreeReply),
    Status(Status),
    Finished(Box<Finished>),
    Event(AgentRuntimeEvent),
    Approval {
        id: u64,
        prompt: ApprovalPrompt,
        permissions: bool,
    },
    Question {
        id: u64,
        prompt: QuestionPrompt,
    },
    Error(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub agent_ids: Vec<String>,
    pub home: String,
    pub git_version: Option<String>,
    pub codex_version: Option<String>,
    pub codex_logged_in: bool,
    pub os: String,
    pub arch: String,
    #[serde(default)]
    pub ollie_agent_version: String,
    #[serde(default)]
    pub protocol_version: u32,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Directories {
    pub path: String,
    pub entries: Vec<Directory>,
    pub truncated: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    pub name: String,
    pub is_git: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    pub path: String,
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Prepared {
    pub worktree_path: String,
    pub worktree_branch: String,
    pub pre_snapshot_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finished {
    pub outcome: Option<AgentTurnOutcome>,
    pub error: Option<String>,
    pub cancelled: bool,
    pub resume_unavailable: bool,
    pub post_snapshot_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Status {
    Unknown,
    Running,
    Finished(Box<Finished>),
}

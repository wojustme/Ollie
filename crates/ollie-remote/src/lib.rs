//! Versioned NDJSON shared by the desktop and the one-shot SSH helper.
//! Frames deliberately omit local credentials, custom binaries, MCP and attachments.

use ollie_agents::{
    AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest, ApprovalPrompt, ContextBlock,
    QuestionPrompt,
};
use ollie_core::{AgentExecutionMode, ApprovalDecision, WorktreeDiffResponse};
use ollie_workspace::DiffView;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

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
pub enum Request {
    BeginStream,
    BeginProxiedStream(ForwardedProxy),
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
    Run(Box<Run>),
    Diff {
        workspace: Workspace,
        turn_seq: Option<i64>,
        view: View,
    },
    Status {
        turn_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub repo_root: String,
    pub project_id: String,
    pub thread_id: String,
    pub default_branch: Option<String>,
    pub worktree_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Run {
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
            workspace,
            seq,
            turn_id: req.turn_id.clone(),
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
            DiffView::SummaryWithOptions { preview, .. } => match preview {
                None => Self::Summary,
                Some(preferred_path) => Self::Preview {
                    preferred_path: preferred_path.map(str::to_owned),
                },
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
    Approve { id: u64, decision: ApprovalDecision },
    Answer { id: u64, answer: Option<String> },
    Cancel,
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Response {
    Ready,
    Probe(Probe),
    Directories(Directories),
    Repository(Repository),
    Prepared(Prepared),
    Diff(WorktreeDiffResponse),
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
    pub home: String,
    pub git_version: Option<String>,
    pub codex_version: Option<String>,
    pub codex_logged_in: bool,
    pub os: String,
    pub arch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Directories {
    pub path: String,
    pub entries: Vec<Directory>,
    pub truncated: bool,
}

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

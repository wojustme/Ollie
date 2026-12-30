//! Run one builtin agent turn and relay gates over its private SSH stream.
use super::{proxy, uploads, workspace, Input, Output, Result, GIT_TIMEOUT};
use async_trait::async_trait;
use ollie_agents::{
    AgentError, AgentRuntime, AgentTurnOutcome, AgentTurnRequest, ApprovalPrompt,
    CancellationToken, PermissionGate, QuestionGate, QuestionPrompt, TurnOutcomeStatus,
};
use ollie_core::{AgentExecutionMode, ApprovalDecision};
use crate::{read_frame, Control, Finished, Response, Run, Status, MAX_FRAME_BYTES};
use ollie_workspace::{snapshot::capture_snapshot_for, SnapshotPhase};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;
use tempfile::NamedTempFile;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(90);

// The CLI asks one question at a time. Each response must match the pending
// request ID and type on this turn's channel; unrequested replies cancel it.
struct Gate {
    review: bool,
    read_only: bool,
    next_id: AtomicU64,
    sender: mpsc::Sender<(Response, oneshot::Sender<Control>)>,
    cancel: CancellationToken,
}

impl Gate {
    async fn ask(&self, message: Response) -> Option<Control> {
        if self.review {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        let wait = async {
            self.sender.send((message, tx)).await.ok()?;
            rx.await.ok()
        };
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => None,
            answer = wait => answer,
        }
    }

    async fn approve(&self, prompt: ApprovalPrompt, permissions: bool) -> ApprovalDecision {
        if self.read_only
            || (!prompt.options.is_empty()
                && !prompt
                    .options
                    .iter()
                    .any(|o| o.kind == ollie_agents::ApprovalOptionKind::AllowOnce))
        {
            return ApprovalDecision::Deny;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        match self
            .ask(Response::Approval {
                id,
                prompt,
                permissions,
            })
            .await
        {
            Some(Control::Approve {
                id: key,
                decision: ApprovalDecision::Allow,
            }) if key == id => ApprovalDecision::Allow,
            _ => ApprovalDecision::Deny,
        }
    }
}

#[async_trait]
impl PermissionGate for Gate {
    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        self.approve(prompt, false).await
    }
    async fn request_turn_permissions(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        self.approve(prompt, true).await
    }
}

#[async_trait]
impl QuestionGate for Gate {
    async fn ask_question(&self, prompt: QuestionPrompt) -> Option<String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        match self.ask(Response::Question { id, prompt }).await {
            Some(Control::Answer { id: key, answer }) if key == id => answer,
            _ => None,
        }
    }
}

async fn controls(input: &mut Input, replies: mpsc::Sender<Control>) {
    while let Ok(Ok(control)) = timeout(HEARTBEAT_TIMEOUT, read_frame(input)).await {
        match control {
            Control::Cancel => break,
            Control::Ping => continue,
            _ if replies.try_send(control).is_err() => break,
            _ => {}
        }
    }
}

async fn drive(
    request: &AgentTurnRequest,
    input: &mut Input,
    output: &mut Output,
) -> std::result::Result<AgentTurnOutcome, AgentError> {
    let runtime = Arc::new(AgentRuntime::new());
    let cancel = CancellationToken::new();
    let (events, mut stream) = mpsc::channel(64);
    let (sender, mut prompts) = mpsc::channel(1);
    // One prompt answer and one independent steering note may cross on the wire.
    let (replies, mut decisions) = mpsc::channel(2);
    let review = request
        .context_blocks
        .iter()
        .any(|c| c.kind == "peer_review");
    let can_steer = !review
        && ollie_agents::builtin_manifest(&request.agent_id).is_some_and(|m| m.capabilities.steer);
    let gate = Arc::new(Gate {
        review,
        read_only: request.execution_mode == AgentExecutionMode::Plan,
        next_id: AtomicU64::new(1),
        sender,
        cancel: cancel.clone(),
    });
    let run = runtime.run_controlled(request, events, gate.clone(), gate, cancel.clone());
    let reader = controls(input, replies);
    let writer = async {
        let mut pending: Option<oneshot::Sender<Control>> = None;
        let mut steering = tokio::task::JoinSet::new();
        let mut last_steer = 0;
        let mut drained = false;
        loop {
            tokio::select! {
                Some((prompt,tx)) = prompts.recv(), if pending.is_none() => {
                    if output.send(prompt).await.is_err() {break;}
                    pending = Some(tx);
                }
                Some(control) = decisions.recv(), if !drained => {
                    if let Control::Steer { id, note } = control {
                        if id <= last_steer || !steering.is_empty() {break;}
                        last_steer = id;
                        let runtime = Arc::clone(&runtime);
                        let thread = request.thread_id.clone();
                        // A CLI may be waiting on a question. Keep relaying its
                        // gates and events while waiting for the actual CLI ack.
                        steering.spawn(async move {
                            let error = if !can_steer || note.trim().is_empty()
                                || note.len() > crate::MAX_STEERING_BYTES
                            {
                                Some("Invalid or unsupported remote steering note".into())
                            } else {
                                runtime.steer_confirmed(&thread, note).await.err()
                                    .map(|e| e.to_string().chars().take(1024).collect())
                            };
                            Response::Steered { id, error }
                        });
                    } else {
                        let Some(tx) = pending.take() else {break;};
                        if tx.send(control).is_err() {break;}
                    }
                }
                Some(result) = steering.join_next(), if !steering.is_empty() => {
                    let Ok(ack) = result else {break;};
                    if output.send(ack).await.is_err() {break;}
                }
                event = stream.recv(), if !drained => match event {
                    Some(ev) => if output.send(Response::Event(ev)).await.is_err() {break;},
                    None => drained = true,
                }
            }
            if drained && steering.is_empty() {
                return;
            }
        }
        cancel.cancel();
    };
    // Never abandon a partial frame and resume reading the same stream. The
    // one reader lives for the entire turn, independent of output backpressure.
    let run_and_drain = async { tokio::join!(run, writer).0 };
    tokio::pin!(run_and_drain);
    let result = tokio::select! {
        biased;
        result = &mut run_and_drain => result,
        _ = reader => {
            cancel.cancel();
            run_and_drain.await
        }
    };
    runtime.shutdown().await;
    result
}

pub(crate) fn marker(turn_id: &str) -> Result<PathBuf> {
    workspace::valid_id(turn_id)?;
    let path = workspace::private_dir("remote/turns")?.join(format!("{turn_id}.json"));
    if path.is_symlink() {
        return Err("Refusing symlink at remote turn marker".into());
    }
    Ok(path)
}

/// An empty locked file marks a running turn. The lock is released by the OS
/// on crash. A stale empty marker is unknown, never permission to resubmit.
pub fn status(turn_id: &str) -> Result<Status> {
    let path = marker(turn_id)?;
    let file = match File::open(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Status::Unknown),
        other => other?,
    };
    match file.try_lock_shared() {
        Err(TryLockError::WouldBlock) => return Ok(Status::Running),
        Err(TryLockError::Error(e)) => return Err(e.into()),
        Ok(()) => {}
    }
    if file.metadata()?.len() == 0 {
        return Ok(Status::Unknown);
    }
    let finished: Finished = serde_json::from_reader(file.take(MAX_FRAME_BYTES as u64))?;
    Ok(Status::Finished(Box::new(finished)))
}

pub(crate) fn claim(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    file.try_lock()?;
    file.sync_all()?;
    Ok(file)
}

pub(crate) fn save_result(path: &Path, finished: &mut Finished) -> Result<()> {
    let mut bytes = serde_json::to_vec(finished)?;
    if bytes.len() > MAX_FRAME_BYTES - 1024 {
        finished.outcome = None;
        finished.error = Some(
            "Agent result exceeded the SSH frame limit. Inspect the worktree before continuing."
                .into(),
        );
        bytes = serde_json::to_vec(finished)?;
    }
    let mut temp = NamedTempFile::new_in(path.parent().ok_or("Invalid turn marker")?)?;
    std::io::Write::write_all(&mut temp, &bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

pub async fn execute(
    run: Run,
    input: &mut Input,
    output: &mut Output,
    proxy: Option<crate::ForwardedProxy>,
    mut uploads: uploads::Uploads,
) -> Result<Box<Finished>> {
    if !ollie_core::BUILTIN_AGENT_IDS.contains(&run.agent_id.as_str()) {
        return Err("Unknown remote agent".into());
    }
    if proxy.is_some() && run.agent_id != "codex" {
        return Err("The SSH Codex proxy cannot be shared with other agents".into());
    }
    if !matches!(
        run.execution_mode,
        AgentExecutionMode::Plan | AgentExecutionMode::Supervised
    ) {
        return Err("Remote agents allow only Plan and Supervised execution".into());
    }
    let path = marker(&run.turn_id)?;
    if let Status::Finished(result) = status(&run.turn_id)? {
        return Ok(result);
    }
    let _lease = workspace::lock_workspace(&run.workspace)?;
    let thread_id = &run.workspace.thread_id;
    let edit = run
        .workspace
        .snapshot_edits
        .get(&run.seq)
        .map(String::as_str);
    if edit.is_some_and(|id| id != run.turn_id) {
        return Err("Snapshot version does not belong to this turn".into());
    }
    let attachments = uploads.take_files(&run.attachments)?;
    workspace::check_seq(run.seq)?;
    if run.mcp_servers.len() > 32 || run.mcp_servers.iter().any(|s| !s.portable()) {
        return Err("Invalid remote MCP command".into());
    }
    if run.review != run.context_blocks.iter().any(|c| c.kind == "peer_review") {
        return Err("Invalid peer review context".into());
    }
    let review_dir = if run.review {
        if run.execution_mode != AgentExecutionMode::Plan
            || run.native_session_id.is_some()
            || !attachments.is_empty()
            || !run.mcp_servers.is_empty()
        {
            return Err("A review requires an isolated Plan session".into());
        }
        Some(tempfile::Builder::new().prefix("ollie-review-").tempdir()?)
    } else {
        None
    };
    let root = if let Some(dir) = &review_dir {
        dir.path().canonicalize()?
    } else {
        timeout(GIT_TIMEOUT, async {
            let root = workspace::bound(&run.workspace).await?;
            workspace::check_pre(&root, &run.workspace, run.seq).await?;
            Result::Ok(root)
        })
        .await??
    };
    // create_new is the idempotency barrier. A stale or running marker also
    // blocks a duplicate, including an attempt from another client process.
    let _running = claim(&path)?;
    let mut req = AgentTurnRequest::new(thread_id, run.turn_id, run.agent_id, &root, run.prompt);
    req.context_blocks = run.context_blocks;
    req.model_id = run.model_id;
    req.reasoning_effort = run.reasoning_effort;
    req.inference_speed = run.inference_speed;
    req.execution_mode = run.execution_mode;
    req.native_session_id = run.native_session_id;
    req.attachments = attachments;
    req.mcp_servers = run
        .mcp_servers
        .into_iter()
        .map(|server| ollie_agents::ResolvedMcpServer {
            id: server.id,
            command: server.command,
            url: None,
            args: server.args,
            env: Default::default(),
        })
        .collect();
    output.redactor = proxy.map(|p| proxy::apply(p, &mut req.extra_env));
    let result = drive(&req, input, output).await;
    let post_snapshot_ref = if run.review {
        None
    } else {
        timeout(GIT_TIMEOUT, async {
            let dir = workspace::bound(&run.workspace).await.ok()?;
            capture_snapshot_for(dir, thread_id, run.seq, SnapshotPhase::Post, edit)
                .await
                .ok()
                .flatten()
        })
        .await
        .unwrap_or(None)
    };
    let mut finished = Box::new(Finished {
        cancelled: matches!(&result, Err(AgentError::Cancelled))
            || result
                .as_ref()
                .is_ok_and(|o| o.status == TurnOutcomeStatus::Cancelled),
        resume_unavailable: matches!(&result, Err(AgentError::ResumeUnavailable(_))),
        error: result.as_ref().err().map(ToString::to_string),
        outcome: result.ok(),
        post_snapshot_ref,
    });
    if let Some(redactor) = output.redactor.take() {
        finished = redactor.scrub(finished)?;
    }
    // A storage failure after the CLI finished does not change its outcome.
    // Send the actual receipt while connected. If the channel is already lost,
    // the empty marker remains Unknown and still prevents a duplicate run.
    if save_result(&path, &mut finished).is_err() {
        eprintln!("Could not persist the remote turn receipt");
    }
    Ok(finished)
}

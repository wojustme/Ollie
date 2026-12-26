//! Dispatch to an authenticated, immutable SSH target. Only the helper can
//! interpret its paths. A connection is a checked target, not a local mount.
use super::*;
use crate::codex_proxy::CodexProxy;
use ollie_agents::{AgentError, AgentTurnOutcome, CancellationToken};
use ollie_core::{SshBinding, SshProbe, SshProxy, SshTarget};
use ollie_remote::{
    read_frame, write_frame, Control, Finished, Prepared, Repository, Request, Response, Run,
    Status, Workspace,
};
use ollie_workspace::{snapshot_ref_name, DiffView};
use std::time::Duration;
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    task::JoinSet,
    time::{timeout, Instant},
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const UNCONFIRMED: &str =
    "SSH turn result unconfirmed. Reconnect to check its status and review the remote diff. The request will not be resent.";

/// Invalidate all pending gates and streams on the old connection, even if
/// another request immediately reconnects to the same host.
pub(super) struct Session {
    binding: SshBinding,
    revoked: CancellationToken,
}

impl std::ops::Deref for Session {
    type Target = SshBinding;

    fn deref(&self) -> &Self::Target {
        &self.binding
    }
}

pub(super) struct RemoteTurn {
    session: Arc<Session>,
    proxy: Option<SshProxy>,
    workspace: Workspace,
    pub prepared: Prepared,
    seq: i64,
}

fn protocol_error() -> OllieError {
    OllieError::Agent("Unexpected response from the Ollie SSH helper".into())
}

pub(super) fn check_agent(id: Option<&str>) -> OllieResult<()> {
    if id.is_some_and(|s| s.trim() != "codex") {
        return Err(OllieError::InvalidInput(
            "SSH projects support Codex only".into(),
        ));
    }
    Ok(())
}

fn workspace(project: &ProjectRecord, thread: &ThreadRecord) -> Workspace {
    Workspace {
        repo_root: project.repo_root_path.clone(),
        project_id: project.project_id.clone(),
        thread_id: thread.thread_id.clone(),
        default_branch: project.default_branch.clone(),
        worktree_path: thread.worktree_path.clone(),
    }
}

pub(super) fn outcome(done: Finished) -> Result<AgentTurnOutcome, AgentError> {
    done.outcome.ok_or_else(|| {
        let message = done.error.unwrap_or_else(|| "Remote Codex failed".into());
        if done.cancelled {
            AgentError::Cancelled
        } else if done.resume_unavailable {
            // Do not send a second Run over an uncertain transport. The next
            // explicit message will rebuild context from local history.
            AgentError::ResumeUnavailable(message)
        } else {
            AgentError::Protocol(message)
        }
    })
}

struct Channel {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Channel {
    async fn open(ssh: &SshBinding) -> OllieResult<Self> {
        Self::from_child(ssh_transport::spawn(&ssh.target, &ssh.identity).await?)
    }

    fn from_child(mut child: Child) -> OllieResult<Self> {
        let input = child.stdin.take().ok_or_else(protocol_error)?;
        let output = BufReader::new(child.stdout.take().ok_or_else(protocol_error)?);
        if let Some(mut stderr) = child.stderr.take() {
            // Drain without retaining server banners, shell startup messages
            // or local SSH diagnostics that may contain credentials.
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            });
        }
        Ok(Self {
            child,
            input,
            output,
        })
    }

    /// Spawning a local ssh process does not confirm that authentication or
    /// the remote helper succeeded. Wait for the actual endpoint before we
    /// record an uncertain dispatch or send any user content.
    async fn open_stream(ssh: &SshBinding, proxy: Option<&CodexProxy>) -> OllieResult<Self> {
        timeout(REQUEST_TIMEOUT, async {
            let (mut channel, handshake) = if let Some(proxy) = proxy {
                let (child, port) =
                    ssh_transport::spawn_forwarded(&ssh.target, &ssh.identity, proxy.port())
                        .await?;
                let handshake = Request::BeginProxiedStream(ollie_remote::ForwardedProxy {
                    port,
                    password: proxy.password().to_owned(),
                });
                (Self::from_child(child)?, handshake)
            } else {
                (Self::open(ssh).await?, Request::BeginStream)
            };
            write_frame(&mut channel.input, &handshake).await?;
            match read_frame(&mut channel.output).await? {
                Response::Ready => Ok(channel),
                Response::Error(e) => Err(OllieError::Config(e)),
                _ => Err(protocol_error()),
            }
        })
        .await
        .map_err(|_| OllieError::Agent("SSH helper handshake timed out".into()))?
    }

    async fn finish(mut self) {
        drop(self.input);
        if timeout(Duration::from_secs(2), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

async fn rpc(ssh: &SshBinding, request: Request) -> OllieResult<Response> {
    timeout(REQUEST_TIMEOUT, async {
        let mut channel = Channel::open(ssh).await?;
        write_frame(&mut channel.input, &request).await?;
        let response = read_frame(&mut channel.output).await?;
        channel.finish().await;
        Ok(response)
    })
    .await
    .map_err(|_| OllieError::Agent("SSH helper request timed out".into()))?
}

impl OllieEngine {
    pub async fn list_ssh_hosts(&self) -> OllieResult<Vec<String>> {
        ssh_transport::list_hosts().await
    }

    pub async fn connect_ssh(
        &self,
        target: SshTarget,
        fingerprint: Option<&str>,
        install: bool,
        expected_identity: Option<&str>,
    ) -> OllieResult<SshProbe> {
        let mut probe =
            ssh_transport::probe(&target, fingerprint, install, expected_identity).await?;
        if probe.state != "ready" {
            return Ok(probe);
        }
        if expected_identity.is_some_and(|id| id != probe.identity) {
            return Err(OllieError::PermissionDenied("SSH identity changed".into()));
        }
        let ssh = Arc::new(Session {
            binding: SshBinding {
                proxy: None,
                target: probe.target.clone(),
                address: probe.address.clone(),
                identity: probe.identity.clone(),
            },
            revoked: CancellationToken::new(),
        });
        let info = match rpc(&ssh, Request::Probe).await? {
            Response::Probe(info) => info,
            Response::Error(e) => return Err(OllieError::Agent(e)),
            _ => return Err(protocol_error()),
        };
        if info.git_version.is_none() {
            return Err(OllieError::Git(
                "Git is unavailable on the remote PATH".into(),
            ));
        }
        if info.codex_version.is_none() || !info.codex_logged_in {
            return Err(OllieError::Agent(
                "Install Codex on the remote PATH and run 'codex login' on the SSH host first"
                    .into(),
            ));
        }
        probe.home = Some(info.home);
        let session = self
            .ssh
            .lock()
            .entry(ssh.identity.clone())
            .or_insert(ssh)
            .clone();
        // A previous crash may have interrupted the desktop between dispatch
        // and the final receipt. Never retry a write while reconciling.
        for (thread_id, _) in self.store.pending_ssh_turns()? {
            if self
                .ssh_for_thread(&thread_id)?
                .as_ref()
                .is_some_and(|s| s.identity == session.identity)
            {
                if let Ok(_lease) = self.scheduler.exclusive(&thread_id) {
                    if let Err(err) = self.ensure_ssh_writable(&session, &thread_id).await {
                        if !self.ssh_status(&session) {
                            return Err(err);
                        }
                        self.emit(EngineEvent::SystemNotice {
                            level: "warning".into(),
                            message: err.to_string(),
                            meta: None,
                        });
                    }
                }
            }
        }
        if session.revoked.is_cancelled() {
            return Err(OllieError::Agent(
                "SSH disconnected while checking the session".into(),
            ));
        }
        self.emit(EngineEvent::SshStatusChanged {
            identity: probe.identity.clone(),
            connected: true,
        });
        Ok(probe)
    }

    pub fn ssh_status(&self, ssh: &SshBinding) -> bool {
        self.session(ssh).is_ok()
    }

    fn session(&self, ssh: &SshBinding) -> OllieResult<Arc<Session>> {
        self.ssh
            .lock()
            .get(&ssh.identity)
            .filter(|session| session.address == ssh.address)
            .cloned()
            .ok_or_else(|| {
                OllieError::Agent("SSH disconnected. Reconnect before continuing.".into())
            })
    }

    pub fn disconnect_ssh(&self, ssh: &SshBinding) -> OllieResult<()> {
        let mut sessions = self.ssh.lock();
        if sessions
            .get(&ssh.identity)
            .is_some_and(|s| Arc::strong_count(s) > 1)
        {
            return Err(OllieError::InvalidInput(
                "SSH is busy. Cancel the running task before disconnecting.".into(),
            ));
        }
        sessions.remove(&ssh.identity);
        drop(sessions);
        self.emit(EngineEvent::SshStatusChanged {
            identity: ssh.identity.clone(),
            connected: false,
        });
        Ok(())
    }

    fn lost(&self, ssh: &Arc<Session>) {
        let mut sessions = self.ssh.lock();
        if sessions
            .get(&ssh.identity)
            .is_some_and(|s| Arc::ptr_eq(s, ssh))
        {
            sessions.remove(&ssh.identity);
            ssh.revoked.cancel();
            drop(sessions);
            self.emit(EngineEvent::SshStatusChanged {
                identity: ssh.identity.clone(),
                connected: false,
            });
        }
    }

    async fn remote_request(&self, ssh: &Arc<Session>, req: Request) -> OllieResult<Response> {
        match rpc(ssh, req).await {
            Ok(Response::Error(e)) => Err(OllieError::Agent(e)),
            Ok(response) => Ok(response),
            Err(e) => {
                self.lost(ssh);
                Err(e)
            }
        }
    }

    pub async fn list_remote_dirs(
        &self,
        ssh: &SshBinding,
        path: String,
    ) -> OllieResult<RemoteDirectories> {
        match self
            .remote_request(&self.session(ssh)?, Request::List { path })
            .await?
        {
            Response::Directories(d) => Ok(d),
            _ => Err(protocol_error()),
        }
    }

    pub(super) fn ssh_for_thread(&self, thread_id: &str) -> OllieResult<Option<SshBinding>> {
        let thread = self.store.get_thread(thread_id)?;
        Ok(match thread.project_id {
            Some(pid) => self.store.get_project(&pid)?.ssh,
            None => None,
        })
    }

    pub(super) fn require_local_thread(&self, thread_id: &str) -> OllieResult<()> {
        if self.ssh_for_thread(thread_id)?.is_some() {
            return Err(OllieError::PermissionDenied(
                "This action is unavailable for SSH projects".into(),
            ));
        }
        Ok(())
    }

    pub(super) async fn inspect_remote(
        &self,
        ssh: &SshBinding,
        path: &str,
    ) -> OllieResult<(SshBinding, Repository)> {
        let session = self.session(ssh)?;
        match self
            .remote_request(
                &session,
                Request::Inspect {
                    path: path.to_string(),
                },
            )
            .await?
        {
            Response::Repository(r) if r.path.starts_with('/') && r.path.trim() == r.path => Ok((
                SshBinding {
                    proxy: ssh.proxy.clone(),
                    ..session.binding.clone()
                },
                r,
            )),
            _ => Err(protocol_error()),
        }
    }

    pub(super) async fn remote_diff(
        &self,
        ssh: &SshBinding,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        turn_seq: Option<i64>,
        view: DiffView<'_>,
    ) -> OllieResult<WorktreeDiffResponse> {
        let session = self.session(ssh)?;
        if thread.worktree_path.is_none() {
            return Ok(WorktreeDiffResponse {
                thread_id: thread.thread_id.clone(),
                base_ref: String::new(),
                head_ref: String::new(),
                files: vec![],
                raw_diff: String::new(),
                total_additions: 0,
                total_deletions: 0,
            });
        }
        if let Some(seq) = turn_seq {
            if !matches!(
                self.store.snapshot_refs(&thread.thread_id, seq)?,
                Some((Some(_), Some(_)))
            ) {
                return Err(OllieError::Git(
                    "No complete snapshot pair for the requested turn".into(),
                ));
            }
        }
        let req = Request::Diff {
            workspace: workspace(project, thread),
            turn_seq,
            view: view.into(),
        };
        match self.remote_request(&session, req).await? {
            Response::Diff(d) if d.thread_id == thread.thread_id => Ok(d),
            _ => Err(protocol_error()),
        }
    }

    pub(super) async fn prepare_remote(
        &self,
        ssh: &SshBinding,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        seq: i64,
        cancel: &CancellationToken,
    ) -> OllieResult<RemoteTurn> {
        let session = self.session(ssh)?;
        let mut workspace = workspace(project, thread);
        let req = Request::Prepare {
            workspace: workspace.clone(),
            seq,
        };
        let response = tokio::select! {
            _=cancel.cancelled()=>return Err(OllieError::Cancelled("Cancelled during SSH setup".into())),
            response=self.remote_request(&session,req)=>response?,
        };
        let Response::Prepared(prepared) = response else {
            return Err(protocol_error());
        };
        if !prepared.worktree_path.starts_with('/')
            || prepared.worktree_branch != WorktreeEngine::thread_branch(&thread.thread_id)
            || thread
                .worktree_path
                .as_ref()
                .is_some_and(|old| old != &prepared.worktree_path)
            || prepared.pre_snapshot_ref
                != snapshot_ref_name(&thread.thread_id, seq, SnapshotPhase::Pre)
        {
            return Err(protocol_error());
        }
        workspace.worktree_path = Some(prepared.worktree_path.clone());
        Ok(RemoteTurn {
            session,
            proxy: ssh.proxy.clone(),
            workspace,
            prepared,
            seq,
        })
    }

    pub(super) async fn ensure_ssh_writable(
        &self,
        ssh: &SshBinding,
        thread_id: &str,
    ) -> OllieResult<()> {
        let session = self.session(ssh)?;
        let Some((_, turn_id)) = self
            .store
            .pending_ssh_turns()?
            .into_iter()
            .find(|(t, _)| t == thread_id)
        else {
            return Ok(());
        };
        let result = self
            .remote_request(
                &session,
                Request::Status {
                    turn_id: turn_id.clone(),
                },
            )
            .await?;
        let Response::Status(Status::Finished(done)) = result else {
            return Err(OllieError::Agent(UNCONFIRMED.into()));
        };
        let mut turn = self.store.get_turn(&turn_id)?;
        if turn.thread_id != thread_id {
            return Err(protocol_error());
        }
        validate_post(&done, thread_id, turn.seq)?;
        turn.post_snapshot_ref = done.post_snapshot_ref.clone();
        turn.completed_at = Some(now_rfc3339());
        // Do not reuse a native cursor from before the disconnect. Rebuild
        // context from the reconciled transcript on the next explicit send.
        let mut update = ThreadRuntimeUpdate {
            native_session_id: Some(None),
            native_session_agent_id: Some(None),
            ..Default::default()
        };
        match outcome(*done) {
            Ok(result) => {
                turn.status = match result.status {
                    TurnOutcomeStatus::Completed => TurnStatus::Completed,
                    TurnOutcomeStatus::Cancelled => TurnStatus::Cancelled,
                    _ => TurnStatus::Failed,
                };
                turn.assistant_text = result.answer_text;
                turn.reasoning_text = result.reasoning_text;
                turn.tool_calls = result.tool_calls;
                turn.plan_items = result.plan_items;
                turn.error_message = result.error_message;
                turn.usage = result.usage;
                turn.footprint = Some(merge_footprints(
                    result.footprint,
                    extract_footprint(&turn.tool_calls, &turn.assistant_text),
                ));
                if let Some(usage) = &turn.usage {
                    update.add_input_tokens = usage.input_tokens as i64;
                    update.add_output_tokens = usage.output_tokens as i64;
                }
            }
            Err(e) => {
                turn.status = if matches!(e, AgentError::Cancelled) {
                    TurnStatus::Cancelled
                } else {
                    TurnStatus::Failed
                };
                turn.error_message = Some(e.to_string());
            }
        }
        update.status = Some(if turn.status == TurnStatus::Failed {
            ThreadStatus::Error
        } else {
            ThreadStatus::Idle
        });
        self.store.finish_ssh_turn(&turn)?;
        let thread = self.store.update_thread_runtime_state(thread_id, update)?;
        self.emit(EngineEvent::TurnFinished { turn });
        self.emit(EngineEvent::ThreadUpdated { thread });
        Ok(())
    }

    pub(super) async fn drive_remote(
        self: &Arc<Self>,
        run: &RemoteTurn,
        request: &AgentTurnRequest,
        events: mpsc::Sender<AgentRuntimeEvent>,
        cancel: CancellationToken,
    ) -> OllieResult<Finished> {
        if cancel.is_cancelled() {
            return Ok(cancelled());
        }
        let session = &run.session;
        if !Arc::ptr_eq(session, &self.session(session)?) {
            return Err(OllieError::Agent("SSH connection replaced".into()));
        }
        // Each turn owns its listener. Sessions shared by projects never
        // retain a proxy or inherit another project's networking settings.
        let proxy = match &run.proxy {
            None => None,
            Some(settings) => Some(CodexProxy::start(settings.port.map(|p| p.get())).await?),
        };
        let opened = tokio::select! {
            _ = cancel.cancelled() => return Ok(cancelled()),
            result = Channel::open_stream(session, proxy.as_ref()) => result,
        };
        let mut channel = match opened {
            Ok(channel) => channel,
            Err(e) => {
                // A forward denied by sshd does not invalidate other projects
                // or disconnect Git operations on this verified endpoint.
                if proxy.is_none() || !matches!(e, OllieError::Config(_)) {
                    self.lost(session);
                }
                return Err(e);
            }
        };
        if cancel.is_cancelled() {
            return Ok(cancelled());
        }
        let req = Request::Run(Box::new(Run::new(run.workspace.clone(), run.seq, request)));
        // Check the complete frame before reserving a durable dispatch. An
        // oversized prompt never reaches SSH and should not lock the thread.
        let mut payload = Vec::new();
        write_frame(&mut payload, &req).await?;
        let mut gates = JoinSet::new();
        if session.revoked.is_cancelled() {
            return Err(OllieError::Agent("SSH disconnected before dispatch".into()));
        }
        self.store.begin_ssh_dispatch(&request.turn_id)?;
        let dispatch = async {
            timeout(Duration::from_secs(30), channel.input.write_all(&payload))
                .await
                .map_err(|_| OllieError::Agent("SSH write timed out".into()))??;
            drop(payload);
            self.stream_ssh_turn(&mut channel, request, events, cancel, &mut gates)
                .await
        };
        let result = tokio::select! {
            biased;
            _ = session.revoked.cancelled() => Err(OllieError::Agent(UNCONFIRMED.into())),
            result = dispatch => result,
        };
        gates.shutdown().await;
        drop(proxy);
        let done = match result {
            Ok(done) if validate_post(&done, &request.thread_id, run.seq).is_ok() => done,
            _ => {
                self.lost(session);
                return Err(OllieError::Agent(UNCONFIRMED.into()));
            }
        };
        channel.finish().await;
        Ok(done)
    }

    async fn stream_ssh_turn(
        self: &Arc<Self>,
        channel: &mut Channel,
        request: &AgentTurnRequest,
        events: mpsc::Sender<AgentRuntimeEvent>,
        cancel: CancellationToken,
        gates: &mut JoinSet<Control>,
    ) -> OllieResult<Finished> {
        let mut pulse = tokio::time::interval(Duration::from_secs(15));
        pulse.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        pulse.tick().await;
        let mut stopping = false;
        let mut stop_at = Instant::now();
        let mut last_gate = 0;
        loop {
            // Keep a partially read frame alive while writing heartbeats or
            // answers. This also lets EOF revoke pending interactive gates.
            let read = read_frame::<_, Response>(&mut channel.output);
            tokio::pin!(read);
            let message = loop {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled(), if !stopping => {
                        stopping = true;
                        stop_at = Instant::now() + Duration::from_secs(20);
                        send(&mut channel.input, &Control::Cancel).await?;
                    }
                    _ = tokio::time::sleep_until(stop_at), if stopping => {
                        return Err(OllieError::Cancelled("No remote cancellation receipt".into()))
                    }
                    _ = pulse.tick() => send(&mut channel.input, &Control::Ping).await?,
                    Some(answer) = gates.join_next(), if !gates.is_empty() => {
                        if !stopping {
                            send(&mut channel.input, &answer.map_err(|_| protocol_error())?).await?;
                        }
                    }
                    frame = &mut read => break frame?,
                }
            };
            match message {
                Response::Finished(done) => return Ok(*done),
                Response::Error(e) => {
                    return Ok(Finished {
                        error: Some(e),
                        ..failed()
                    })
                }
                // Remote model catalogues must not change the desktop Doctor.
                Response::Event(AgentRuntimeEvent::ModelsDiscovered { .. }) => {}
                Response::Event(event) => {
                    let _ = events.send(event).await;
                }
                Response::Approval { .. } | Response::Question { .. } if stopping => {}
                Response::Approval {
                    id,
                    mut prompt,
                    permissions,
                } => {
                    if prompt.thread_id != request.thread_id
                        || prompt.turn_id != request.turn_id
                        || prompt.agent_id != "codex"
                        || !gates.is_empty()
                        || id <= last_gate
                    {
                        return Err(protocol_error());
                    }
                    last_gate = id;
                    let gate = EnginePermissionGate {
                        engine: self.clone(),
                        execution_mode: request.execution_mode,
                    };
                    prompt
                        .options
                        .retain(|item| item.kind != ollie_agents::ApprovalOptionKind::AllowAlways);
                    gates.spawn(async move {
                        let decision = if permissions {
                            gate.request_turn_permissions(prompt).await
                        } else {
                            gate.request_approval(prompt).await
                        };
                        Control::Approve { id, decision }
                    });
                }
                Response::Question { id, prompt } => {
                    if prompt.thread_id != request.thread_id
                        || prompt.turn_id != request.turn_id
                        || prompt.agent_id != "codex"
                        || !gates.is_empty()
                        || id <= last_gate
                    {
                        return Err(protocol_error());
                    }
                    last_gate = id;
                    let gate = EngineQuestionGate {
                        engine: self.clone(),
                    };
                    gates.spawn(async move {
                        Control::Answer {
                            id,
                            answer: gate.ask_question(prompt).await,
                        }
                    });
                }
                _ => return Err(protocol_error()),
            }
        }
    }
}

fn validate_post(done: &Finished, thread_id: &str, seq: i64) -> OllieResult<()> {
    if done
        .post_snapshot_ref
        .as_ref()
        .is_some_and(|r| r != &snapshot_ref_name(thread_id, seq, SnapshotPhase::Post))
    {
        return Err(protocol_error());
    }
    Ok(())
}

fn failed() -> Finished {
    Finished {
        outcome: None,
        error: None,
        cancelled: false,
        resume_unavailable: false,
        post_snapshot_ref: None,
    }
}

fn cancelled() -> Finished {
    Finished {
        cancelled: true,
        ..failed()
    }
}

async fn send<W: tokio::io::AsyncWrite + Unpin, T: serde::Serialize>(
    writer: &mut W,
    value: &T,
) -> OllieResult<()> {
    timeout(Duration::from_secs(15), write_frame(writer, value))
        .await
        .map_err(|_| OllieError::Agent("SSH write timed out".into()))??;
    Ok(())
}

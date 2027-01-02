//! Dispatch to an authenticated, immutable SSH target. Only the helper can
//! interpret its paths. A connection is a checked target, not a local mount.
use super::*;
use crate::codex_proxy::CodexProxy;
use ollie_agents::{AgentError, AgentTurnOutcome, CancellationToken};
use ollie_core::{SshBinding, SshProbe, SshProxy, SshTarget};
use ollie_remote::{
    read_frame, write_frame, AgentSessionInit, AgentToolCommand, AgentToolReply, Control, Finished,
    Prepared, Repository, Request, Response, Run, Status, Workspace,
};
use ollie_workspace::{snapshot::snapshot_ref_for, DiffView};
use std::time::Duration;
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::Child,
    task::JoinSet,
    time::{timeout, timeout_at, Instant},
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const UNCONFIRMED: &str =
    "SSH turn result unconfirmed. Reconnect to check its status and review the remote diff. The request will not be resent.";

/// Invalidate all pending gates and streams on the old connection, even if
/// another request immediately reconnects to the same host.
pub(super) struct Session {
    binding: SshBinding,
    revoked: CancellationToken,
    agents: Mutex<Vec<AgentDoctorItem>>,
    ollie_agent_version: Mutex<Option<String>>,
    steering: Mutex<HashMap<String, mpsc::Sender<Steering>>>,
}

struct Steering {
    note: String,
    ack: oneshot::Sender<OllieResult<()>>,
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
    review: bool,
    mcp_servers: Vec<ollie_core::SshMcpServer>,
    seq: i64,
}

fn protocol_error() -> OllieError {
    OllieError::Agent("Unexpected response from the Ollie SSH helper".into())
}

fn available_agents(ids: &[String]) -> Vec<AgentDoctorItem> {
    // A helper can attest availability, never prescribe a local executable,
    // display name, model override or command line.
    ollie_agents::builtin_manifests()
        .into_iter()
        .filter(|m| ids.contains(&m.id))
        .map(|m| AgentDoctorItem {
            agent_id: m.id,
            display_name: m.display_name,
            protocol: m.protocol,
            custom: false,
            installed: true,
            binary_path: None,
            version: None,
            models: m.fallback_models,
            models_live: false,
            supported_efforts: m.supported_efforts,
            supported_speeds: m.supported_speeds,
            error: None,
        })
        .collect()
}

pub(super) fn workspace(project: &ProjectRecord, thread: &ThreadRecord) -> Workspace {
    Workspace {
        repo_root: project.repo_root_path.clone(),
        project_id: project.project_id.clone(),
        thread_id: thread.thread_id.clone(),
        default_branch: project.default_branch.clone(),
        worktree_path: thread.worktree_path.clone(),
        snapshot_edits: Default::default(),
    }
}

pub(super) fn outcome(done: Finished) -> Result<AgentTurnOutcome, AgentError> {
    done.outcome.ok_or_else(|| {
        let message = done.error.unwrap_or_else(|| "Remote agent failed".into());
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
    child: Option<Child>,
    input: Box<dyn tokio::io::AsyncWrite + Send + Unpin>,
    output: BufReader<Box<dyn tokio::io::AsyncRead + Send + Unpin>>,
}

impl Channel {
    async fn open(ssh: &SshBinding) -> OllieResult<Self> {
        Self::from_child(ssh_transport::spawn(&ssh.target, &ssh.identity).await?)
    }

    fn from_child(mut child: Child) -> OllieResult<Self> {
        let input = Box::new(child.stdin.take().ok_or_else(protocol_error)?);
        let stdout: Box<dyn tokio::io::AsyncRead + Send + Unpin> =
            Box::new(child.stdout.take().ok_or_else(protocol_error)?);
        let output = BufReader::new(stdout);
        if let Some(mut stderr) = child.stderr.take() {
            // Drain without retaining server banners, shell startup messages
            // or local SSH diagnostics that may contain credentials.
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            });
        }
        Ok(Self {
            child: Some(child),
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

    // Validate each blob again at send time. No local path or attachment
    // receipt is serialized. A failed upload cannot start a remote turn.
    async fn upload(&mut self, attachment: &ollie_core::AttachmentRef) -> OllieResult<String> {
        use base64::Engine as _;
        let file = attachment.clone();
        let (digest, data) = tokio::task::spawn_blocking(move || {
            let bytes = ollie_core::attachments::read_blob(&file)?;
            Ok::<_, OllieError>((
                ollie_core::sha256_hex(&bytes),
                base64::engine::general_purpose::STANDARD.encode(bytes),
            ))
        })
        .await
        .map_err(|err| OllieError::Storage(err.to_string()))??;
        let upload = Request::Upload {
            name: attachment.name.clone(),
            digest: digest.clone(),
            data,
        };
        timeout(REQUEST_TIMEOUT, async {
            write_frame(&mut self.input, &upload).await?;
            match read_frame(&mut self.output).await? {
                Response::Ready => Ok(digest),
                Response::Error(e) => Err(OllieError::InvalidInput(e)),
                _ => Err(protocol_error()),
            }
        })
        .await
        .map_err(|_| OllieError::Agent("SSH attachment timed out".into()))?
    }

    async fn finish(mut self) {
        drop(self.input);
        if let Some(mut child) = self.child.take() {
            if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
                let _ = child.kill().await;
            }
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
                mcp_servers: Vec::new(),
                proxy: None,
                target: probe.target.clone(),
                address: probe.address.clone(),
                identity: probe.identity.clone(),
            },
            revoked: CancellationToken::new(),
            agents: Mutex::default(),
            ollie_agent_version: Mutex::default(),
            steering: Mutex::default(),
        });
        let info = match rpc(&ssh, Request::Probe).await? {
            Response::Probe(info) => info,
            Response::Error(e) => return Err(OllieError::Agent(e)),
            _ => return Err(protocol_error()),
        };
        if info.ollie_agent_version != env!("CARGO_PKG_VERSION")
            || info.protocol_version != ollie_remote::PROTOCOL_VERSION
        {
            return Err(OllieError::Config(format!(
                "Remote ollie-agent version mismatch (remote: '{}', protocol v{}; desktop: '{}', protocol v{}). Reconnect to sync.",
                info.ollie_agent_version,
                info.protocol_version,
                env!("CARGO_PKG_VERSION"),
                ollie_remote::PROTOCOL_VERSION
            )));
        }
        if info.git_version.is_none() {
            return Err(OllieError::Git(
                "Git is unavailable on the remote PATH".into(),
            ));
        }
        probe.agents = available_agents(&info.agent_ids);
        probe.ollie_agent_version = Some(info.ollie_agent_version.clone());
        probe.home = Some(info.home);
        let session = self
            .ssh
            .lock()
            .entry(ssh.identity.clone())
            .or_insert(ssh)
            .clone();
        *session.agents.lock() = probe.agents.clone();
        *session.ollie_agent_version.lock() = Some(info.ollie_agent_version);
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
            agents: probe.agents.clone(),
        });
        Ok(probe)
    }

    pub fn ssh_status(&self, ssh: &SshBinding) -> bool {
        self.session(ssh).is_ok()
    }

    pub(crate) fn connected_ssh_keys(&self) -> Vec<String> {
        self.ssh
            .lock()
            .iter()
            .filter(|(_, session)| !session.revoked.is_cancelled())
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub fn ssh_agents(&self, ssh: &SshBinding) -> Vec<AgentDoctorItem> {
        self.session(ssh)
            .map(|s| s.agents.lock().clone())
            .unwrap_or_default()
    }

    #[cfg(test)]
    pub(crate) fn insert_mock_ssh_session(
        &self,
        binding: SshBinding,
        agent_ids: &[&str],
        ollie_agent_version: Option<&str>,
    ) {
        let ids: Vec<String> = agent_ids.iter().map(|s| (*s).to_string()).collect();
        let session = Arc::new(Session {
            binding: binding.clone(),
            revoked: CancellationToken::new(),
            agents: Mutex::new(available_agents(&ids)),
            ollie_agent_version: Mutex::new(ollie_agent_version.map(str::to_string)),
            steering: Mutex::default(),
        });
        self.ssh.lock().insert(binding.identity, session);
    }

    pub(super) fn default_ssh_agent(&self, ssh: &SshBinding) -> OllieResult<String> {
        let session = self.session(ssh)?;
        let desktop_default = self
            .store
            .get_settings()
            .ok()
            .map(|s| s.default_agent_id);
        let builtin_ready = self.is_llm_agent(ollie_core::OLLIE_AGENT_ID).unwrap_or(false)
            && self.check_builtin_enabled().is_ok()
            && session.ollie_agent_version.lock().is_some();
        let agents = session.agents.lock();
        if builtin_ready
            && (desktop_default.as_deref() == Some(ollie_core::OLLIE_AGENT_ID)
                || agents.is_empty())
        {
            return Ok(ollie_core::OLLIE_AGENT_ID.to_owned());
        }
        if let Some(preferred) = desktop_default.as_deref() {
            if agents.iter().any(|agent| agent.agent_id == preferred) {
                return Ok(preferred.to_owned());
            }
        }
        agents
            .first()
            .map(|agent| agent.agent_id.clone())
            .or_else(|| builtin_ready.then(|| ollie_core::OLLIE_AGENT_ID.to_owned()))
            .ok_or_else(|| OllieError::Agent("No available SSH agent".into()))
    }

    pub(super) fn check_ssh_agent(&self, ssh: &SshBinding, id: Option<&str>) -> OllieResult<()> {
        if let Some(id) = id {
            let trimmed = id.trim();
            let session = self.session(ssh)?;
            if trimmed == ollie_core::OLLIE_AGENT_ID && self.is_llm_agent(trimmed)? {
                self.check_builtin_enabled()?;
                if session.ollie_agent_version.lock().is_some() {
                    return Ok(());
                }
            }
            if !session
                .agents
                .lock()
                .iter()
                .any(|item| item.agent_id == trimmed)
            {
                return Err(OllieError::InvalidInput(format!(
                    "'{id}' is unavailable on {}. Install and sign in on the remote host, then reconnect.",
                    ssh.address
                )));
            }
        }
        Ok(())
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
            agents: vec![],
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
                agents: vec![],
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
                    mcp_servers: ssh.mcp_servers.clone(),
                    proxy: ssh.proxy.clone(),
                    ..session.binding.clone()
                },
                r,
            )),
            _ => Err(protocol_error()),
        }
    }

    /// The caller holds the thread lease and checks pending receipts before
    /// any write. Preserve a lost reply as an error, never resend a mutation.
    pub(super) async fn remote_worktree(
        &self,
        ssh: &SshBinding,
        workspace: Workspace,
        action: ollie_remote::WorktreeAction,
    ) -> OllieResult<ollie_remote::WorktreeReply> {
        let session = self.session(ssh)?;
        let request = Request::Worktree { workspace, action };
        match self.remote_request(&session, request).await? {
            Response::Worktree(reply) => Ok(reply),
            _ => Err(protocol_error()),
        }
    }

    pub(super) async fn remote_diff(
        &self,
        ssh: &SshBinding,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        turn_seq: Option<i64>,
        mut view: DiffView<'_>,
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
        let mut ws = workspace(project, thread);
        if let Some(seq) = turn_seq {
            let snapshots = self.turn_snapshots(&thread.thread_id, seq)?;
            if snapshots.pre.is_none() || snapshots.post.is_none() {
                return Err(OllieError::Git(
                    "No complete snapshot pair for the requested turn".into(),
                ));
            }
            snapshots.bind(&mut ws, seq);
        } else {
            // The helper falls back to the first pre snapshot on detached HEAD.
            if let Some((Some(_), _)) = self.store.snapshot_refs(&thread.thread_id, 1)? {
                self.turn_snapshots(&thread.thread_id, 1)?.bind(&mut ws, 1);
            }
            if let DiffView::Count {
                after_turn_seq: Some(seq),
            } = view
            {
                let snapshots = self.turn_snapshots(&thread.thread_id, seq)?;
                if snapshots.post.is_some() {
                    snapshots.bind(&mut ws, seq);
                } else {
                    // A failed writer or a review has no post snapshot. Never
                    // reuse an older writer's ref at a recycled sequence.
                    view = DiffView::Count {
                        after_turn_seq: None,
                    };
                }
            }
        }
        let req = Request::Diff {
            workspace: ws,
            turn_seq,
            view: view.into(),
        };
        match self.remote_request(&session, req).await? {
            Response::Diff(d) if d.thread_id == thread.thread_id => Ok(d),
            _ => Err(protocol_error()),
        }
    }

    pub(super) async fn discard_remote_edit(&self, run: &RemoteTurn) {
        let request = Request::Worktree {
            workspace: run.workspace.clone(),
            action: ollie_remote::WorktreeAction::DiscardEditPre { seq: run.seq },
        };
        let _ = self.remote_request(&run.session, request).await;
    }

    pub(super) async fn prepare_remote(
        self: &Arc<Self>,
        ssh: &SshBinding,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        seq: i64,
        edit: Option<&str>,
        cancel: &CancellationToken,
    ) -> OllieResult<(RemoteTurn, Prepared)> {
        let session = self.session(ssh)?;
        self.check_remote_mcp(&ssh.mcp_servers)?;
        let mut workspace = workspace(project, thread);
        if let Some(id) = edit {
            workspace.snapshot_edits.insert(seq, id.into());
        }
        let req = Request::Prepare {
            workspace: workspace.clone(),
            seq,
        };
        let engine = self.clone();
        let preparing = session.clone();
        let mut pending = Box::pin(async move { engine.remote_request(&preparing, req).await });
        let response = tokio::select! {
            response = &mut pending => response?,
            _ = cancel.cancelled() => {
                // Let an in-flight edit preparation release its remote lock
                // before discarding its unique candidate. Never dispatch a run.
                if edit.is_some() && workspace.worktree_path.is_some() {
                    tokio::spawn(async move {
                        if let Ok(Response::Prepared(prepared)) = pending.await {
                            if prepared.pre_snapshot_ref == workspace.snapshot_ref(seq, SnapshotPhase::Pre)
                                && workspace.worktree_path.as_ref() == Some(&prepared.worktree_path)
                            {
                                let request = Request::Worktree {
                                    workspace,
                                    action: ollie_remote::WorktreeAction::DiscardEditPre { seq },
                                };
                                let _ = rpc(&session, request).await;
                            }
                        }
                    });
                }
                return Err(OllieError::Cancelled("Cancelled during SSH setup".into()));
            }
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
            || prepared.pre_snapshot_ref != workspace.snapshot_ref(seq, SnapshotPhase::Pre)
        {
            return Err(protocol_error());
        }
        workspace.worktree_path = Some(prepared.worktree_path.clone());
        Ok((
            RemoteTurn {
                session,
                proxy: ssh.proxy.clone(),
                workspace,
                review: false,
                mcp_servers: ssh.mcp_servers.clone(),
                seq,
            },
            prepared,
        ))
    }

    pub(super) fn remote_review(
        &self,
        ssh: &SshBinding,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        seq: i64,
    ) -> OllieResult<RemoteTurn> {
        Ok(RemoteTurn {
            session: self.session(ssh)?,
            proxy: ssh.proxy.clone(),
            workspace: workspace(project, thread),
            review: true,
            mcp_servers: Vec::new(),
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
        let snapshots = self.turn_snapshots(thread_id, turn.seq)?;
        validate_post(&done, thread_id, turn.seq, snapshots.edit.as_deref())?;
        turn.post_snapshot_ref = done.post_snapshot_ref.clone();
        turn.completed_at = Some(now_rfc3339());
        // Do not reuse a native cursor from before the disconnect. Rebuild
        // context from the reconciled transcript on the next explicit send.
        let mut update = ThreadRuntimeUpdate {
            native_session_id: turn.review_of_seq.is_none().then_some(None),
            native_session_agent_id: turn.review_of_seq.is_none().then_some(None),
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
        let thread = self.persist_finalized_turn(ollie_storage::TurnCommit {
            turn: turn.clone(), trajectory: Vec::new(), thread_update: update,
            binding: None, remote_confirmed: true,
        })?;
        self.emit(EngineEvent::TurnFinished { turn });
        self.emit(EngineEvent::ThreadUpdated { thread });
        Ok(())
    }

    pub(super) async fn steer_remote(
        &self,
        ssh: &SshBinding,
        turn: &TurnRecord,
        note: &str,
    ) -> OllieResult<()> {
        if !ollie_agents::builtin_manifest(&turn.agent_id).is_some_and(|m| m.capabilities.steer) {
            return Err(OllieError::InvalidInput(
                "This remote agent does not support steering".into(),
            ));
        }
        if note.len() > ollie_remote::MAX_STEERING_BYTES {
            return Err(OllieError::InvalidInput(
                "SSH steering note exceeds 64 KiB".into(),
            ));
        }
        let session = self.session(ssh)?;
        let channel = session
            .steering
            .lock()
            .get(&turn.turn_id)
            .cloned()
            .ok_or_else(|| OllieError::Agent("Remote turn is not ready for steering".into()))?;
        let (ack, wait) = oneshot::channel();
        channel
            .try_send(Steering {
                note: note.into(),
                ack,
            })
            .map_err(|_| OllieError::Agent("Remote steering queue busy or closed".into()))?;
        timeout(Duration::from_secs(35), wait)
            .await
            .map_err(|_| {
                OllieError::Agent("Remote steering unconfirmed. Check the active turn.".into())
            })?
            .map_err(|_| {
                OllieError::Agent("Remote turn ended before steering was confirmed".into())
            })?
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
        let proxy = match run.proxy.as_ref().filter(|_| request.agent_id == "codex") {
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
        let mut wire = Run::new(run.workspace.clone(), run.seq, request);
        wire.review = run.review;
        wire.mcp_servers.clone_from(&run.mcp_servers);
        for file in &request.attachments {
            let digest = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Ok(cancelled()),
                _ = session.revoked.cancelled() => return Err(OllieError::Agent("SSH connection lost during upload".into())),
                result = channel.upload(file) => result?,
            };
            wire.attachments.push(digest);
        }
        if cancel.is_cancelled() {
            return Ok(cancelled());
        }
        let req = Request::Run(Box::new(wire));
        // Check the complete frame before reserving a durable dispatch. An
        // oversized prompt never reaches SSH and should not lock the thread.
        let mut payload = Vec::new();
        write_frame(&mut payload, &req).await?;
        let mut gates = JoinSet::new();
        if session.revoked.is_cancelled() {
            return Err(OllieError::Agent("SSH disconnected before dispatch".into()));
        }
        self.store.begin_ssh_dispatch(&request.turn_id)?;
        let (steer_tx, steering) = mpsc::channel(1);
        let dispatch = async {
            timeout(Duration::from_secs(30), channel.input.write_all(&payload))
                .await
                .map_err(|_| OllieError::Agent("SSH write timed out".into()))??;
            drop(payload);
            session
                .steering
                .lock()
                .insert(request.turn_id.clone(), steer_tx);
            self.stream_ssh_turn(&mut channel, request, events, cancel, &mut gates, steering)
                .await
        };
        let result = tokio::select! {
            biased;
            _ = session.revoked.cancelled() => Err(OllieError::Agent(UNCONFIRMED.into())),
            result = dispatch => result,
        };
        session.steering.lock().remove(&request.turn_id);
        gates.shutdown().await;
        drop(proxy);
        let done = match result {
            Ok(done)
                if validate_post(
                    &done,
                    &request.thread_id,
                    run.seq,
                    run.workspace
                        .snapshot_edits
                        .get(&run.seq)
                        .map(String::as_str),
                )
                .is_ok() =>
            {
                done
            }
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
        mut steering: mpsc::Receiver<Steering>,
    ) -> OllieResult<Finished> {
        let mut pulse = tokio::time::interval(Duration::from_secs(15));
        pulse.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        pulse.tick().await;
        let mut stopping = false;
        let mut stop_at = Instant::now();
        let mut last_gate = 0;
        let mut steering_id = 0;
        let mut pending_steer = None;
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
                    Some(item) = steering.recv(), if !stopping && pending_steer.is_none() => {
                        if !item.ack.is_closed() {
                            steering_id += 1;
                            send(&mut channel.input, &Control::Steer { id: steering_id, note: item.note.clone() }).await?;
                            pending_steer = Some(item);
                        }
                    }
                    Some(answer) = gates.join_next(), if !gates.is_empty() => {
                        if !stopping {
                            send(&mut channel.input, &answer.map_err(|_| protocol_error())?).await?;
                        }
                    }
                    frame = &mut read => break frame?,
                }
            };
            match message {
                Response::Steered { id, error } if id == steering_id => {
                    let Steering { note, ack } = pending_steer.take().ok_or_else(protocol_error)?;
                    // Persist in frame order. Finished may follow immediately,
                    // before the IPC caller wakes up to process its acknowledgement.
                    let result = match error {
                        None => self.store.append_steering(&request.turn_id, &note),
                        Some(reason) => Err(OllieError::Agent(reason)),
                    };
                    if result.is_ok() {
                        self.emit(EngineEvent::TurnSteered {
                            thread_id: request.thread_id.clone(),
                            turn_id: request.turn_id.clone(),
                            note,
                        });
                    }
                    let _ = ack.send(result);
                }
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
                        || prompt.agent_id != request.agent_id
                        || !gates.is_empty()
                        || id <= last_gate
                    {
                        return Err(protocol_error());
                    }
                    last_gate = id;
                    let gate = EnginePermissionGate::new(self.clone(), request.execution_mode);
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
                        || prompt.agent_id != request.agent_id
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

fn validate_post(
    done: &Finished,
    thread_id: &str,
    seq: i64,
    edit: Option<&str>,
) -> OllieResult<()> {
    if done
        .post_snapshot_ref
        .as_ref()
        .is_some_and(|r| r != &snapshot_ref_for(thread_id, seq, SnapshotPhase::Post, edit))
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

/// Active per-turn SSH tool channel for the built-in `ollie-agent`.
/// Desktop drives LLM requests using local credentials; remote `ollie-agent`
/// holds the worktree lock, turn lock, and pinned file handles across approvals.
pub(crate) struct RemoteAgentSession {
    session: Arc<Session>,
    channel: tokio::sync::Mutex<Option<Channel>>,
    workspace: Workspace,
    seq: i64,
    worktree_path: String,
}

impl RemoteAgentSession {
    pub(crate) fn worktree_path(&self) -> &str {
        &self.worktree_path
    }

    pub(crate) async fn ping(&self) -> Result<(), String> {
        let mut guard = self.channel.lock().await;
        let Some(mut ch) = guard.take() else {
            return Err("SSH agent session closed.".into());
        };
        send(&mut ch.input, &AgentToolCommand::Ping)
            .await
            .map_err(|e| e.to_string())?;
        match timeout(Duration::from_secs(20), read_frame::<_, AgentToolReply>(&mut ch.output))
            .await
        {
            Ok(Ok(AgentToolReply::Pong)) => {
                *guard = Some(ch);
                Ok(())
            }
            _ => Err("SSH agent heartbeat failed.".into()),
        }
    }

    pub(crate) async fn run_read(
        &self,
        call: &ollie_agent::tools::Call,
        cancel: &CancellationToken,
    ) -> Result<ollie_agent::tools::ToolOutput, String> {
        let mut guard = self.channel.lock().await;
        let Some(mut ch) = guard.take() else {
            return Err("SSH connection lost.".into());
        };
        let cmd = AgentToolCommand::RunRead {
            call_id: call.id.clone(),
            name: call.name.clone(),
            arguments: call.arguments.clone(),
        };
        send(&mut ch.input, &cmd).await.map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let reply = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err("Cancelled".into()),
                _ = self.session.revoked.cancelled() => return Err("SSH disconnected.".into()),
                res = timeout_at(deadline, read_frame::<_, AgentToolReply>(&mut ch.output)) => {
                    res.map_err(|_| "Remote tool request timed out.".to_owned())?
                        .map_err(|_| "SSH connection lost during remote read.".to_owned())?
                }
            };
            match reply {
                AgentToolReply::Pong => continue,
                AgentToolReply::Output { call_id, output } if call_id == call.id => {
                    *guard = Some(ch);
                    return Ok(output);
                }
                AgentToolReply::ToolError { call_id, message } if call_id == call.id => {
                    *guard = Some(ch);
                    return Err(message);
                }
                AgentToolReply::Fatal(msg) => return Err(msg),
                _ => return Err("Unexpected response from remote ollie-agent.".into()),
            }
        }
    }

    pub(crate) async fn prepare_action(
        &self,
        call: &ollie_agent::tools::Call,
        cancel: &CancellationToken,
    ) -> Result<
        (
            ollie_core::ToolCallKind,
            String,
            Option<ollie_agent::tools::ApprovalDetail>,
        ),
        String,
    > {
        let mut guard = self.channel.lock().await;
        let Some(mut ch) = guard.take() else {
            return Err("SSH connection lost.".into());
        };
        let cmd = AgentToolCommand::PrepareAction {
            call_id: call.id.clone(),
            name: call.name.clone(),
            arguments: call.arguments.clone(),
        };
        send(&mut ch.input, &cmd).await.map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let reply = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err("Cancelled".into()),
                _ = self.session.revoked.cancelled() => return Err("SSH disconnected.".into()),
                res = timeout_at(deadline, read_frame::<_, AgentToolReply>(&mut ch.output)) => {
                    res.map_err(|_| "Remote tool preparation timed out.".to_owned())?
                        .map_err(|_| "SSH connection lost during remote tool preparation.".to_owned())?
                }
            };
            match reply {
                AgentToolReply::Pong => continue,
                AgentToolReply::Prepared {
                    call_id,
                    kind,
                    input_summary,
                    approval,
                } if call_id == call.id => {
                    *guard = Some(ch);
                    return Ok((kind, input_summary, approval));
                }
                AgentToolReply::ToolError { call_id, message } if call_id == call.id => {
                    *guard = Some(ch);
                    return Err(message);
                }
                AgentToolReply::Fatal(msg) => return Err(msg),
                _ => return Err("Unexpected response from remote ollie-agent.".into()),
            }
        }
    }

    pub(crate) async fn execute_action(
        &self,
        call_id: &str,
        cancel: &CancellationToken,
    ) -> Result<ollie_agent::tools::ToolOutput, String> {
        let mut guard = self.channel.lock().await;
        let Some(mut ch) = guard.take() else {
            return Err("SSH connection lost.".into());
        };
        send(
            &mut ch.input,
            &AgentToolCommand::ExecuteAction {
                call_id: call_id.to_owned(),
            },
        )
        .await
        .map_err(|e| e.to_string())?;

        let mut pulse = tokio::time::interval(Duration::from_secs(15));
        pulse.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        pulse.tick().await;
        let mut cancelling = false;
        let mut stop_at = Instant::now();

        loop {
            let reply = {
                let read = read_frame::<_, AgentToolReply>(&mut ch.output);
                tokio::pin!(read);
                loop {
                    tokio::select! {
                        biased;
                        _ = self.session.revoked.cancelled() => {
                            return Err("SSH disconnected.".into());
                        }
                        _ = cancel.cancelled(), if !cancelling => {
                            cancelling = true;
                            stop_at = Instant::now() + Duration::from_secs(15);
                            let _ = send(&mut ch.input, &AgentToolCommand::CancelTool).await;
                        }
                        _ = tokio::time::sleep_until(stop_at), if cancelling => {
                            return Err("Cancelled".into());
                        }
                        _ = pulse.tick(), if !cancelling => {
                            if send(&mut ch.input, &AgentToolCommand::Ping).await.is_err() {
                                return Err("SSH connection lost.".into());
                            }
                        }
                        frame = &mut read => match frame {
                            Ok(r) => break r,
                            Err(_) => {
                                return Err("SSH connection lost during remote execution.".into());
                            }
                        }
                    }
                }
            };
            match reply {
                AgentToolReply::Pong => continue,
                AgentToolReply::Output {
                    call_id: id,
                    output,
                } if id == call_id => {
                    *guard = Some(ch);
                    return Ok(output);
                }
                AgentToolReply::ToolError {
                    call_id: id,
                    message,
                } if id == call_id => {
                    *guard = Some(ch);
                    return Err(message);
                }
                AgentToolReply::Fatal(msg) => {
                    return Err(msg);
                }
                _ => {
                    return Err("Unexpected response from remote ollie-agent.".into());
                }
            }
        }
    }

    pub(crate) async fn discard_action(&self, call_id: &str) {
        let mut guard = self.channel.lock().await;
        let Some(mut ch) = guard.take() else {
            return;
        };
        if send(
            &mut ch.input,
            &AgentToolCommand::DiscardAction {
                call_id: call_id.to_owned(),
            },
        )
        .await
        .is_err()
        {
            return;
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match timeout_at(deadline, read_frame::<_, AgentToolReply>(&mut ch.output)).await {
                Ok(Ok(AgentToolReply::Pong)) => continue,
                Ok(Ok(AgentToolReply::Discarded { call_id: id })) if id == call_id => {
                    *guard = Some(ch);
                    return;
                }
                _ => return,
            }
        }
    }

    pub(crate) async fn finish(
        &self,
        engine: &OllieEngine,
        outcome: Option<AgentTurnOutcome>,
        error: Option<String>,
        cancelled: bool,
    ) -> OllieResult<Finished> {
        let mut guard = self.channel.lock().await;
        let Some(mut ch) = guard.take() else {
            engine.lost(&self.session);
            return Err(OllieError::Agent(UNCONFIRMED.into()));
        };
        let cmd = AgentToolCommand::Finish {
            outcome: outcome.map(Box::new),
            error,
            cancelled,
        };
        let res = async {
            send(&mut ch.input, &cmd).await?;
            loop {
                match timeout(
                    Duration::from_secs(60),
                    read_frame::<_, AgentToolReply>(&mut ch.output),
                )
                .await
                .map_err(|_| OllieError::Agent("Remote agent finalization timed out".into()))??
                {
                    AgentToolReply::Pong => continue,
                    AgentToolReply::Finished(done) => return Ok(*done),
                    AgentToolReply::Fatal(msg) => return Err(OllieError::Agent(msg)),
                    _ => return Err(protocol_error()),
                }
            }
        }
        .await;
        ch.finish().await;
        match res {
            Ok(done)
                if validate_post(
                    &done,
                    &self.workspace.thread_id,
                    self.seq,
                    self.workspace
                        .snapshot_edits
                        .get(&self.seq)
                        .map(String::as_str),
                )
                .is_ok() =>
            {
                Ok(done)
            }
            _ => {
                engine.lost(&self.session);
                Err(OllieError::Agent(UNCONFIRMED.into()))
            }
        }
    }
}

impl OllieEngine {
    pub(super) async fn open_remote_agent_session(
        self: &Arc<Self>,
        run: &RemoteTurn,
        turn_id: &str,
        allow_actions: bool,
        cancel: &CancellationToken,
    ) -> OllieResult<Arc<RemoteAgentSession>> {
        if cancel.is_cancelled() {
            return Err(OllieError::Cancelled("Turn cancelled.".into()));
        }
        let session = &run.session;
        if !Arc::ptr_eq(session, &self.session(session)?) {
            return Err(OllieError::Agent("SSH connection replaced".into()));
        }
        let opened = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(OllieError::Cancelled("Turn cancelled.".into())),
            res = timeout(REQUEST_TIMEOUT, async {
                let mut channel = Channel::open(session).await?;
                let init = Request::BeginAgentSession(Box::new(AgentSessionInit {
                    workspace: run.workspace.clone(),
                    seq: run.seq,
                    turn_id: turn_id.to_owned(),
                    mcp_servers: run.mcp_servers.clone(),
                    allow_actions,
                }));
                write_frame(&mut channel.input, &init).await?;
                match read_frame(&mut channel.output).await? {
                    Response::AgentSessionReady {
                        worktree_path,
                        agent_version,
                    } => {
                        if agent_version != env!("CARGO_PKG_VERSION") {
                            return Err(OllieError::Config(format!(
                                "Remote ollie-agent version mismatch (remote: {agent_version}; desktop: {}). Reconnect to sync.",
                                env!("CARGO_PKG_VERSION")
                            )));
                        }
                        Ok((channel, worktree_path))
                    }
                    Response::Error(e) => Err(OllieError::Agent(e)),
                    _ => Err(protocol_error()),
                }
            }) => res.map_err(|_| OllieError::Agent("SSH agent handshake timed out".into()))?,
        };
        let (channel, worktree_path) = match opened {
            Ok(pair) => pair,
            Err(err) => {
                if !matches!(err, OllieError::Config(_)) {
                    self.lost(session);
                }
                return Err(err);
            }
        };
        if session.revoked.is_cancelled() {
            return Err(OllieError::Agent("SSH disconnected before dispatch".into()));
        }
        self.store.begin_ssh_dispatch(turn_id)?;
        Ok(Arc::new(RemoteAgentSession {
            session: Arc::clone(session),
            channel: tokio::sync::Mutex::new(Some(channel)),
            workspace: run.workspace.clone(),
            seq: run.seq,
            worktree_path,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_mock_remote_session() -> (
        RemoteAgentSession,
        BufReader<tokio::io::DuplexStream>,
        tokio::io::DuplexStream,
    ) {
        let (client_tx, server_rx) = tokio::io::duplex(64 * 1024);
        let (server_tx, client_rx) = tokio::io::duplex(64 * 1024);
        let ch = Channel {
            child: None,
            input: Box::new(client_tx),
            output: BufReader::new(Box::new(client_rx)),
        };
        let session = Arc::new(Session {
            binding: SshBinding {
                mcp_servers: Vec::new(),
                proxy: None,
                target: SshTarget {
                    host: "mock".into(),
                    user: None,
                    port: None,
                },
                address: "mock".into(),
                identity: "mock-id".into(),
            },
            revoked: CancellationToken::new(),
            agents: Mutex::default(),
            ollie_agent_version: Mutex::default(),
            steering: Mutex::default(),
        });
        let remote_sess = RemoteAgentSession {
            session,
            channel: tokio::sync::Mutex::new(Some(ch)),
            workspace: Workspace {
                repo_root: "/repo".into(),
                project_id: "proj_1".into(),
                thread_id: "thr_1".into(),
                default_branch: None,
                worktree_path: Some("/repo".into()),
                snapshot_edits: Default::default(),
            },
            seq: 1,
            worktree_path: "/repo".into(),
        };
        (remote_sess, BufReader::new(server_rx), server_tx)
    }

    #[tokio::test]
    async fn remote_agent_session_skips_interleaved_pong_frames_in_read_prepare_and_discard() {
        let (sess, mut server_rx, mut server_tx) = make_mock_remote_session();
        let peer = tokio::spawn(async move {
            // 1. RunRead -> send late Pong first, then Output
            let cmd: AgentToolCommand = read_frame(&mut server_rx).await.unwrap();
            assert!(matches!(cmd, AgentToolCommand::RunRead { ref call_id, .. } if call_id == "c1"));
            write_frame(&mut server_tx, &AgentToolReply::Pong)
                .await
                .unwrap();
            write_frame(
                &mut server_tx,
                &AgentToolReply::Output {
                    call_id: "c1".into(),
                    output: ollie_agent::tools::ToolOutput {
                        ok: true,
                        content: "ok".into(),
                        receipt: "ok".into(),
                        files_read: vec![],
                        files_modified: vec![],
                        command_summary: None,
                    },
                },
            )
            .await
            .unwrap();

            // 2. PrepareAction -> send late Pong first, then Prepared
            let cmd: AgentToolCommand = read_frame(&mut server_rx).await.unwrap();
            assert!(matches!(cmd, AgentToolCommand::PrepareAction { ref call_id, .. } if call_id == "c2"));
            write_frame(&mut server_tx, &AgentToolReply::Pong)
                .await
                .unwrap();
            write_frame(
                &mut server_tx,
                &AgentToolReply::Prepared {
                    call_id: "c2".into(),
                    kind: ollie_core::ToolCallKind::Edit,
                    input_summary: "edit a.rs".into(),
                    approval: None,
                },
            )
            .await
            .unwrap();

            // 3. DiscardAction -> send late Pong first, then Discarded
            let cmd: AgentToolCommand = read_frame(&mut server_rx).await.unwrap();
            assert!(matches!(cmd, AgentToolCommand::DiscardAction { ref call_id } if call_id == "c2"));
            write_frame(&mut server_tx, &AgentToolReply::Pong)
                .await
                .unwrap();
            write_frame(
                &mut server_tx,
                &AgentToolReply::Discarded {
                    call_id: "c2".into(),
                },
            )
            .await
            .unwrap();
        });

        let cancel = CancellationToken::new();
        let out = sess
            .run_read(
                &ollie_agent::tools::Call {
                    id: "c1".into(),
                    name: ollie_core::TOOL_READ_FILE.into(),
                    arguments: "{}".into(),
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(out.content, "ok");

        let (kind, summary, _) = sess
            .prepare_action(
                &ollie_agent::tools::Call {
                    id: "c2".into(),
                    name: ollie_core::TOOL_EDIT_FILE.into(),
                    arguments: "{}".into(),
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(kind, ollie_core::ToolCallKind::Edit);
        assert_eq!(summary, "edit a.rs");

        sess.discard_action("c2").await;
        assert!(
            sess.channel.lock().await.is_some(),
            "channel must remain alive after clean Pong-interleaved exchanges"
        );
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn remote_agent_session_discards_channel_on_cancellation() {
        let (sess, mut server_rx, _server_tx) = make_mock_remote_session();
        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        let read_peer = tokio::spawn(async move {
            let _cmd: AgentToolCommand = read_frame(&mut server_rx).await.unwrap();
            cancel_clone.cancel();
            // Keep server_tx alive so read_frame blocks until cancelled.
            tokio::time::sleep(Duration::from_secs(10)).await;
        });

        let err = sess
            .run_read(
                &ollie_agent::tools::Call {
                    id: "c_cancel".into(),
                    name: ollie_core::TOOL_READ_FILE.into(),
                    arguments: "{}".into(),
                },
                &cancel,
            )
            .await
            .unwrap_err();
        assert_eq!(err, "Cancelled");
        assert!(
            sess.channel.lock().await.is_none(),
            "cancelled mid-RPC call must discard channel to prevent stream desync"
        );
        let follow_up_err = sess.ping().await.unwrap_err();
        assert!(follow_up_err.contains("closed"));
        read_peer.abort();
    }
}

//! Clone a conversation without moving the parent's native cursor or checkout.
use super::*;
use crate::session_manager::{choose_account, MAX_HANDOFF_GAP};
use ollie_core::WorktreePolicy;
use ollie_workspace::{run_git, snapshot_ref_name, validate_worktree, WorkspaceError};

fn git_err(e: WorkspaceError) -> OllieError {
    OllieError::Git(e.to_string())
}

impl OllieEngine {
    pub async fn fork_thread(
        &self,
        thread_id: &str,
        through_seq: Option<i64>,
    ) -> OllieResult<ThreadRecord> {
        self.refresh_power();
        let mut lease = self.scheduler.acquire(thread_id).await?;
        let parent = self.store.get_thread(thread_id)?;
        self.require_local_thread(thread_id)?;
        let project = match parent.project_id.as_deref() {
            Some(pid) => Some(self.store.get_project(pid)?),
            None => None,
        };
        let tip = self.store.next_turn_seq(thread_id)? - 1;
        let seq = through_seq.unwrap_or(tip);
        if !(0..=tip).contains(&seq) {
            return Err(OllieError::InvalidInput("Invalid fork point".into()));
        }
        let (source, seed) = if let Some(ref proj) = project {
            let source_path = PathBuf::from(
                parent
                    .worktree_path
                    .as_deref()
                    .unwrap_or(&proj.repo_root_path),
            );
            lease.lock_workspace(&source_path)?;
            if parent.worktree_path.is_some() {
                let branch = WorktreeEngine::thread_branch(thread_id);
                if parent.worktree_branch.as_ref() != Some(&branch) {
                    return Err(OllieError::Git("Mismatched parent worktree".into()));
                }
                validate_worktree(&proj.repo_root_path, &source_path, &branch)
                    .await
                    .map_err(git_err)?;
            }
            let isolated =
                proj.worktree_policy == WorktreePolicy::IsolatedWorktree && proj.is_git_repo;
            if isolated && !is_git_repo(&proj.repo_root_path).await {
                return Err(OllieError::Git("Parent Git repository unavailable".into()));
            }
            // An unborn repository has no base commit for a linked checkout.
            let seed = isolated
                && seq > 0
                && ollie_workspace::current_head_sha(&proj.repo_root_path)
                    .await
                    .map_err(git_err)?
                    .is_some();
            (source_path, seed)
        } else {
            let source_path = self.paths.chat_workspace_dir(&parent.thread_id);
            fs::create_dir_all(&source_path)?;
            lease.lock_workspace(&source_path)?;
            (source_path, false)
        };
        let store = self.store.clone();
        let id = thread_id.to_string();
        let mut child = tokio::task::spawn_blocking(move || store.fork_thread(&id, Some(seq)))
            .await
            .map_err(|e| OllieError::Storage(e.to_string()))??;
        let _child_lease = self.scheduler.exclusive(&child.thread_id)?;
        if let Some(ref proj) = project {
            if seed {
                if let Err(err) = self.seed_fork(proj, thread_id, &mut child, seq).await {
                    self.cleanup_thread_workspace(proj, &child).await;
                    self.store.delete_thread(&child.thread_id)?;
                    return Err(err);
                }
            }
        } else {
            let child_dir = self.paths.chat_workspace_dir(&child.thread_id);
            if let Err(err) = fs::create_dir_all(&child_dir) {
                let _ = self.store.delete_thread(&child.thread_id);
                return Err(err.into());
            }
        }
        // Native fork clones the entire remote conversation. Historical
        // selections and stale identities always replay the selected prefix.
        if seq == tip
            && seq > 0
            && matches!(parent.active_agent_id.as_str(), "codex" | "antigravity")
        {
            match self
                .bind_fork(project.as_ref(), &parent, &child, &source, seq)
                .await
            {
                Ok(Some(bound)) => child = bound,
                Ok(None) => {}
                Err(err) => {
                    warn!(error=%err, "Native fork unavailable; using local history");
                    self.emit(EngineEvent::SystemNotice{level:"warning".into(),
                        message:"Native fork unavailable. The new thread will use local conversation history.".into(),meta:None});
                }
            }
        }
        self.emit(EngineEvent::ThreadUpdated {
            thread: child.clone(),
        });
        Ok(child)
    }

    async fn bind_fork(
        &self,
        project: Option<&ProjectRecord>,
        parent: &ThreadRecord,
        child: &ThreadRecord,
        source: &Path,
        seq: i64,
    ) -> OllieResult<Option<ThreadRecord>> {
        let Some((mut binding, gap)) = self.store.session_cursor(
            &parent.thread_id,
            Some(&parent.active_agent_id),
            MAX_HANDOFF_GAP,
        )?
        else {
            return Ok(None);
        };
        let instructions = project.and_then(|p| p.system_prompt.clone());
        // Review sessions do not advance the writer's remote conversation. Only
        // skip trailing reviews, never a later write by either agent. Bind the
        // copied writer so the child's first prompt receives the missing reviews.
        let writer_seq = seq - gap;
        if parent.native_session_id.as_deref() != Some(binding.session_id.as_str())
            || parent.native_session_agent_id.as_deref() != Some(binding.agent_id.as_str())
            || (gap > 0
                && self.store.writer_at_or_before(&parent.thread_id, seq)? != Some(writer_seq))
            || binding.instructions != instructions
            || Path::new(&binding.workspace_root) != source.canonicalize()?
        {
            return Ok(None);
        }
        let account = choose_account(&self.store, &binding.agent_id, Some(&binding))?;
        if binding.account_id.as_deref() != account.as_ref().map(|a| a.account_id.as_str()) {
            return Ok(None);
        }
        let workspace = match project {
            Some(proj) => PathBuf::from(
                child
                    .worktree_path
                    .as_deref()
                    .unwrap_or(&proj.repo_root_path),
            ),
            None => {
                let dir = self.paths.chat_workspace_dir(&child.thread_id);
                fs::create_dir_all(&dir)?;
                dir
            }
        }
        .canonicalize()?;
        let copied = self.store.turn_at(&child.thread_id, writer_seq)?;
        let mut request = AgentTurnRequest::new(
            &child.thread_id,
            &copied.turn_id,
            &binding.agent_id,
            workspace.clone(),
            "",
        );
        request.native_session_id = Some(binding.session_id.clone());
        request.execution_mode = child
            .execution_mode
            .clamp_to_ceiling(project.and_then(|p| p.max_execution_mode));
        request.mcp_servers = self.resolve_turn_mcp_servers(request.execution_mode);
        request.model_id = child.active_model_id.clone();
        request.reasoning_effort = child.reasoning_effort.clone();
        request.inference_speed = child.inference_speed.clone();
        request.api_key_secret = account
            .as_ref()
            .and_then(|a| keychain::load_account_secret(&a.account_id));
        request.account = account;
        let Some(id) = self
            .agents
            .fork_session(&request)
            .await
            .map_err(|e| OllieError::Agent(e.to_string()))?
            .filter(|id| !id.trim().is_empty() && id != &binding.session_id)
        else {
            return Ok(None);
        };
        binding.thread_id = child.thread_id.clone();
        binding.turn_id = copied.turn_id;
        binding.session_id = id.clone();
        binding.workspace_root = workspace.to_string_lossy().into_owned();
        binding.epoch = child.history_epoch;
        self.store.bind_session(&binding)?;
        self.store
            .update_thread_runtime_state(
                &child.thread_id,
                ThreadRuntimeUpdate {
                    native_session_id: Some(Some(id)),
                    native_session_agent_id: Some(Some(binding.agent_id)),
                    ..Default::default()
                },
            )
            .map(Some)
    }

    async fn seed_fork(
        &self,
        project: &ProjectRecord,
        parent: &str,
        child: &mut ThreadRecord,
        seq: i64,
    ) -> OllieResult<()> {
        let root = Path::new(&project.repo_root_path);
        // Reviews do not modify files. Use the preceding writer's snapshot pair.
        let Some(at) = self.store.writer_at_or_before(parent, seq)? else {
            return Ok(());
        };
        let (before, after) = self
            .store
            .snapshot_refs(parent, at)?
            .ok_or_else(|| OllieError::Git("Missing fork point".into()))?;
        let (Some(pre), Some(post)) = (before, after) else {
            return Err(OllieError::Git(
                "This turn has no complete Git snapshot pair for an isolated fork.".into(),
            ));
        };
        if pre != snapshot_ref_name(parent, at, SnapshotPhase::Pre)
            || post != snapshot_ref_name(parent, at, SnapshotPhase::Post)
        {
            return Err(OllieError::Git("Mismatched fork point".into()));
        }
        // Branch from the original commit, not the internal snapshot commit.
        // The child's working files then contain exactly the selected edits.
        let rev = format!("{post}^1");
        let base = run_git(root, &["rev-parse", "--verify", &rev])
            .await
            .map_err(git_err)?
            .stdout
            .trim()
            .to_string();
        let prepared = WorktreeEngine::ensure_thread_worktree(
            root,
            self.paths.worktrees_dir(),
            &project.project_id,
            &child.thread_id,
            WorktreePolicy::IsolatedWorktree,
            Some(&base),
        )
        .await
        .map_err(git_err)?;
        if !prepared.is_isolated {
            return Err(OllieError::Git("Cannot create isolated fork".into()));
        }
        let path = prepared.workspace_path;
        validate_worktree(
            root,
            &path,
            &WorktreeEngine::thread_branch(&child.thread_id),
        )
        .await
        .map_err(git_err)?;
        if ollie_workspace::current_head_sha(&path)
            .await
            .map_err(git_err)?
            .as_ref()
            != Some(&base)
            || !run_git(&path, &["status", "--porcelain"])
                .await
                .map_err(git_err)?
                .stdout
                .is_empty()
        {
            return Err(OllieError::Git(
                "Unexpected state in the new worktree".into(),
            ));
        }
        // Do not register an unexpected or dirty checkout for automatic cleanup.
        child.worktree_path = Some(path.to_string_lossy().into_owned());
        child.worktree_branch = prepared.branch;
        let mut anchor = self.store.turn_at(&child.thread_id, at)?;
        for (phase, original) in [(SnapshotPhase::Pre, pre), (SnapshotPhase::Post, post)] {
            let target = snapshot_ref_name(&child.thread_id, at, phase);
            let oid = run_git(
                root,
                &["rev-parse", "--verify", &format!("{original}^{{commit}}")],
            )
            .await
            .map_err(git_err)?;
            run_git(
                root,
                &["update-ref", "--no-deref", &target, oid.stdout.trim(), ""],
            )
            .await
            .map_err(git_err)?;
            match phase {
                SnapshotPhase::Pre => anchor.pre_snapshot_ref = Some(target),
                SnapshotPhase::Post => {
                    revert_to_snapshot(&path, &target).await.map_err(git_err)?;
                    anchor.post_snapshot_ref = Some(target);
                }
            }
        }
        self.store.update_turn(&anchor)?;
        *child = self.store.update_thread_runtime_state(
            &child.thread_id,
            ThreadRuntimeUpdate {
                worktree_path: Some(child.worktree_path.clone()),
                worktree_branch: Some(child.worktree_branch.clone()),
                ..Default::default()
            },
        )?;
        Ok(())
    }
}

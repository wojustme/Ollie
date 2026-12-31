use super::*;
use ollie_remote::RecoveryRequest;
pub use ollie_remote::RecoveryTarget;
use ollie_storage::store::RecoveryState;
pub use ollie_workspace::recovery::Rescue;
use ollie_workspace::recovery::{FileRecovery, RecoveryChange, RecoveryTrees};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStamp {
    pub thread_id: String,
    pub target: RecoveryTarget,
    pub trees: Option<RecoveryTrees>,
    pub revision: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPreview {
    pub stamp: RecoveryStamp,
    pub latest_seq: i64,
    pub removed_turns: i64,
    pub pending_request_ids: Vec<String>,
    pub changes: Vec<RecoveryChange>,
    pub since_latest: Vec<RecoveryChange>,
    pub blocked: bool,
}

struct Plan {
    state: RecoveryState,
    request: RecoveryRequest,
    workspace: Option<Workspace>,
    local: Option<PathBuf>,
    ssh: Option<SshBinding>,
    lease: scheduler::Lease,
}

fn stale() -> OllieError {
    OllieError::InvalidInput("Recovery preview expired. Review the updated plan.".into())
}

impl Plan {
    // Bind file checks to the selected history point (which may be a review),
    // original worktree, queue order and payloads. Do not return payloads over IPC.
    fn revision(&self, thread_id: &str, target: &RecoveryTarget) -> OllieResult<String> {
        let bytes = serde_json::to_vec(&(
            thread_id,
            target,
            self.state.epoch,
            self.state.tip,
            self.state.removed_turns,
            &self.state.queue,
            &self.workspace,
            self.ssh.as_ref().map(|s| &s.identity),
            &self.request,
        ))
        .map_err(|err| OllieError::InvalidInput(err.to_string()))?;
        Ok(hex::encode(Sha256::digest(bytes)))
    }

    async fn files(&self, engine: &OllieEngine) -> OllieResult<Option<FileRecovery>> {
        self.lease.check()?;
        let Some(workspace) = &self.workspace else {
            return Ok(None);
        };
        if let Some(ssh) = &self.ssh {
            let reply = engine
                .remote_worktree(
                    ssh,
                    workspace.clone(),
                    Action::ReviewRecovery(Box::new(self.request.clone())),
                )
                .await?;
            let Reply::Recovery(files) = reply else {
                return Err(invalid_reply());
            };
            if self
                .request
                .reviewed
                .as_ref()
                .is_some_and(|trees| trees != &files.trees)
            {
                return Err(invalid_reply());
            }
            Ok(Some(*files))
        } else {
            let dir = self.local.as_deref().ok_or_else(missing_checkout)?;
            let files = workspace
                .review_recovery(dir, &self.request, false)
                .await
                .map_err(git_error)?;
            if self.request.reviewed.is_some() {
                invalidate_workspace_files_cache(dir);
            }
            Ok(Some(files))
        }
    }
}

impl OllieEngine {
    async fn prepare_recovery(
        &self,
        thread_id: &str,
        target: &RecoveryTarget,
    ) -> OllieResult<Plan> {
        let lease = self.scheduler.exclusive(thread_id)?;
        let thread = self.store.get_thread(thread_id)?;
        let after = match target {
            RecoveryTarget::Turn { seq } => Some(*seq),
            RecoveryTarget::BeforeTurn { .. } | RecoveryTarget::Rescue { .. } => None,
        };
        let state = self.store.recovery_state(thread_id, after)?;
        let mut plan = Plan {
            state,
            lease,
            workspace: None,
            local: None,
            ssh: None,
            request: RecoveryRequest {
                target: target.clone(),
                latest: None,
                reviewed: None,
            },
        };
        if let RecoveryTarget::Turn { seq } = target {
            if *seq < 0 || *seq > plan.state.tip {
                return Err(OllieError::InvalidInput("Invalid turn number".into()));
            }
            if *seq > 0 {
                self.store
                    .snapshot_record(thread_id, *seq)?
                    .ok_or_else(|| OllieError::NotFound(format!("turn #{seq}")))?;
            }
        }
        let Some(project_id) = &thread.project_id else {
            return match target {
                RecoveryTarget::Turn { .. } => Ok(plan),
                _ => Err(missing_checkout()),
            };
        };
        let project = self.store.get_project(project_id)?;
        // The previous turn's post snapshot may predate the user's own edits.
        // Use this turn's exact pre snapshot and keep the conversation intact.
        if let RecoveryTarget::BeforeTurn { seq } = target {
            if *seq < 1 || *seq != plan.state.tip {
                return Err(stale());
            }
            let turn = self.store.turn_at(thread_id, *seq)?;
            if !self.is_llm_agent(&turn.agent_id)?
                || turn.pre_snapshot_ref.is_none()
                || turn.post_snapshot_ref.is_none()
            {
                return Err(stale());
            }
        }
        let mut ws = remote::workspace(&project, &thread);
        let git = if let Some(ssh) = &project.ssh {
            self.ensure_ssh_writable(ssh, thread_id).await?;
            plan.lease
                .lock_remote(&ssh.identity, isolated_path(&thread)?)?;
            plan.ssh = Some(ssh.clone());
            true
        } else {
            let dir = self
                .lock_recovery_directory(&project, &thread, &mut plan.lease)
                .await?;
            let git =
                project.is_git_repo || thread.worktree_path.is_some() || is_git_repo(&dir).await;
            plan.local = Some(dir);
            git
        };

        // Reviews have no checkout. A history rewind keeps the selected
        // review but restores the preceding writer's post-turn tree.
        if let RecoveryTarget::Turn { seq } = target {
            let writer = if *seq == 0 {
                0
            } else {
                self.store
                    .writer_at_or_before(thread_id, *seq)?
                    .ok_or_else(|| OllieError::Git("No writing turn to restore".into()))?
            };
            let snapshots = self.turn_snapshots(thread_id, writer.max(1))?;
            let reference = if writer == 0 {
                &snapshots.pre
            } else {
                &snapshots.post
            };
            if reference.is_none() {
                if !git && snapshots.pre.is_none() && snapshots.post.is_none() {
                    return Ok(plan);
                }
                return Err(OllieError::Git(format!(
                    "No matching snapshot for turn {seq}. Files and history left unchanged."
                )));
            }
            snapshots.bind(&mut ws, writer.max(1));
            plan.request.target = RecoveryTarget::Turn { seq: writer };
        }
        if let Some(seq) = self.store.writer_at_or_before(thread_id, i64::MAX)? {
            let latest = self.turn_snapshots(thread_id, seq)?;
            let phase = if latest.post.is_some() {
                Some(SnapshotPhase::Post)
            } else if latest.pre.is_some() {
                Some(SnapshotPhase::Pre)
            } else {
                None
            };
            if phase.is_none() && matches!(target, RecoveryTarget::Turn { .. }) {
                return Err(OllieError::Git(
                    "No matching snapshot for latest writer".into(),
                ));
            }
            latest.bind(&mut ws, seq);
            plan.request.latest = phase.map(|phase| (seq, phase));
        }
        plan.workspace = Some(ws);
        Ok(plan)
    }

    async fn lock_recovery_directory(
        &self,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        lease: &mut scheduler::Lease,
    ) -> OllieResult<PathBuf> {
        let dir = bound_workspace(project, thread)?.ok_or_else(missing_checkout)?;
        lease.lock_workspace(&dir)?;
        if thread.worktree_path.is_some() {
            isolated_path(thread)?;
            validate_worktree(
                &project.repo_root_path,
                &dir,
                &WorktreeEngine::thread_branch(&thread.thread_id),
            )
            .await
            .map_err(git_error)?;
        }
        Ok(dir)
    }

    pub async fn list_rescues(&self, thread_id: &str) -> OllieResult<Vec<Rescue>> {
        let mut lease = self.scheduler.exclusive(thread_id)?;
        let thread = self.store.get_thread(thread_id)?;
        let project = self
            .store
            .get_project(thread.project_id.as_deref().ok_or_else(missing_checkout)?)?;
        if let Some(ssh) = &project.ssh {
            lease.lock_remote(&ssh.identity, isolated_path(&thread)?)?;
            let ws = remote::workspace(&project, &thread);
            match self.remote_worktree(ssh, ws, Action::ListRescues).await? {
                Reply::Rescues(rescues) => Ok(rescues),
                _ => Err(invalid_reply()),
            }
        } else {
            let dir = self
                .lock_recovery_directory(&project, &thread, &mut lease)
                .await?;
            ollie_workspace::recovery::list_rescues(&dir)
                .await
                .map_err(git_error)
        }
    }

    pub async fn preview_recovery(
        &self,
        thread_id: &str,
        target: RecoveryTarget,
    ) -> OllieResult<RecoveryPreview> {
        let mut plan = self.prepare_recovery(thread_id, &target).await?;
        let mut changes = vec![];
        let mut since_latest = vec![];
        if let Some(files) = plan.files(self).await? {
            changes = files.changes;
            since_latest = files.since_latest;
            plan.request.reviewed = Some(files.trees);
        }
        let blocked = (matches!(target, RecoveryTarget::BeforeTurn { .. })
            || (plan.ssh.is_some() && matches!(target, RecoveryTarget::Turn { .. })))
            && !since_latest.is_empty()
            && !changes.is_empty();
        let revision = plan.revision(thread_id, &target)?;
        Ok(RecoveryPreview {
            stamp: RecoveryStamp {
                thread_id: thread_id.into(),
                target,
                trees: plan.request.reviewed,
                revision,
            },
            latest_seq: plan.state.tip,
            removed_turns: plan.state.removed_turns,
            pending_request_ids: plan.state.queue.into_iter().map(|(id, _)| id).collect(),
            changes,
            since_latest,
            blocked,
        })
    }

    pub async fn apply_recovery(&self, stamp: RecoveryStamp) -> OllieResult<ThreadRecord> {
        let id = &stamp.thread_id;
        let mut plan = self.prepare_recovery(id, &stamp.target).await?;
        plan.request.reviewed = stamp.trees;
        if plan.workspace.is_some() != plan.request.reviewed.is_some()
            || plan.revision(id, &stamp.target)? != stamp.revision
        {
            return Err(stale());
        }
        plan.files(self).await?;
        let after = match stamp.target {
            RecoveryTarget::Turn { seq } => Some(seq),
            RecoveryTarget::BeforeTurn { .. } | RecoveryTarget::Rescue { .. } => None,
        };
        let store = self.store.clone();
        let (updated, archive) = tokio::task::spawn_blocking(move || {
            // Keep the workspace lease until the archive transaction commits.
            store.commit_recovery(plan.lease.thread(), after, &plan.state)
        })
        .await
        .map_err(|err| OllieError::Storage(err.to_string()))??;
        if let Some(thread) = archive {
            self.emit(EngineEvent::ThreadUpdated { thread });
        }
        self.emit(EngineEvent::ThreadUpdated {
            thread: updated.clone(),
        });
        Ok(updated)
    }

    #[cfg(test)]
    pub(crate) async fn revert_thread_to_turn(
        &self,
        thread_id: &str,
        seq: i64,
    ) -> OllieResult<ThreadRecord> {
        let preview = self
            .preview_recovery(thread_id, RecoveryTarget::Turn { seq })
            .await?;
        self.apply_recovery(preview.stamp).await
    }
}

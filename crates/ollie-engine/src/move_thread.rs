//! Move a conversation between Direct Chat and projects, or across projects,
//! while safely handling source worktrees, chat directories, and SSH agent compatibility.
use super::*;
use ollie_storage::MoveThreadAgentOverride;

impl OllieEngine {
    /// Resolve whether moving `thread` into `target_project` requires falling back
    /// from the thread's current agent to the target project's default agent/model.
    fn resolve_move_agent_override(
        &self,
        thread: &ThreadRecord,
        target_project: Option<&ProjectRecord>,
    ) -> OllieResult<Option<MoveThreadAgentOverride>> {
        let Some(target) = target_project else {
            return Ok(None);
        };
        let Some(ssh) = target.ssh.as_ref() else {
            return Ok(None);
        };

        let current_agent = thread.active_agent_id.trim();
        let is_custom_local_cli = self
            .store
            .list_custom_agents()?
            .iter()
            .any(|agent| agent.agent_id == current_agent)
            || (ollie_agents::builtin_manifest(current_agent).is_none()
                && !self.is_llm_agent(current_agent)?);

        let unavailable_on_connected_ssh =
            self.ssh_status(ssh) && self.check_ssh_agent(ssh, Some(current_agent)).is_err();

        if is_custom_local_cli || unavailable_on_connected_ssh {
            Ok(Some(MoveThreadAgentOverride {
                active_agent_id: target.default_agent_id.clone(),
                active_model_id: target.default_model_id.clone(),
                reasoning_effort: target.default_reasoning_effort.clone(),
                inference_speed: target.default_inference_speed.clone(),
            }))
        } else {
            Ok(None)
        }
    }

    pub async fn move_thread(
        &self,
        thread_id: &str,
        target_project_id: Option<&str>,
        keep_workspaces: bool,
    ) -> OllieResult<ThreadRecord> {
        let _lease = self.scheduler.exclusive(thread_id)?;

        if self.pending_turn_saves.lock().contains_key(thread_id) {
            return Err(OllieError::Storage(
                "请先重试保存上一轮结果。 / Retry saving the previous turn before moving.".into(),
            ));
        }
        if self.running_turns.lock().contains_key(thread_id) {
            return Err(OllieError::InvalidInput(
                "Cannot move a conversation while a turn is running.".into(),
            ));
        }

        let thread = self.store.get_thread(thread_id)?;
        if matches!(
            thread.status,
            ThreadStatus::Running
                | ThreadStatus::AwaitingApproval
                | ThreadStatus::AwaitingQuestion
        ) {
            return Err(OllieError::InvalidInput(
                "Cannot move a conversation while a turn is active.".into(),
            ));
        }
        if self
            .store
            .pending_ssh_turns()?
            .iter()
            .any(|(tid, _)| tid == thread_id)
        {
            return Err(OllieError::InvalidInput(
                "Cannot move a conversation with an unconfirmed SSH turn.".into(),
            ));
        }

        let normalized_target = target_project_id
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let target_project = normalized_target
            .map(|pid| self.store.get_project(pid))
            .transpose()?;

        if thread.project_id.as_deref() == normalized_target && !thread.archived {
            return Ok(thread);
        }

        let source_project = thread
            .project_id
            .as_deref()
            .map(|pid| self.store.get_project(pid))
            .transpose()?;

        let agent_override =
            self.resolve_move_agent_override(&thread, target_project.as_ref())?;

        if let Some(ref src) = source_project {
            if src.ssh.is_none() {
                self.prepare_workspace_deletion(
                    src,
                    std::slice::from_ref(&thread),
                    keep_workspaces,
                )
                .await?;
            }
        }

        let updated = self
            .store
            .move_thread(thread_id, normalized_target, agent_override)?;

        match source_project.as_ref() {
            Some(src) if src.ssh.is_some() => {
                // Leave remote files untouched.
            }
            Some(src) => {
                if !keep_workspaces {
                    self.finish_workspace_cleanup(src, &thread, true).await;
                } else if let Some(path) = thread.worktree_path.as_deref() {
                    let wt = Path::new(path);
                    self.agents.release_workspace(wt).await;
                    workspace::invalidate_workspace_files_cache(wt);
                }
            }
            None => {
                let chat_dir = self.paths.chat_workspace_dir(thread_id);
                self.agents.release_workspace(&chat_dir).await;
                workspace::invalidate_workspace_files_cache(&chat_dir);
                if matches!(deletion::chat_has_files(&chat_dir), Ok(false)) {
                    // Fails harmlessly if a file appeared concurrently or directory does not exist.
                    let _ = fs::remove_dir(&chat_dir);
                }
            }
        }

        self.emit(EngineEvent::ThreadUpdated {
            thread: updated.clone(),
        });
        Ok(updated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::make_test_engine;
    use ollie_core::{AgentProtocolKind, SshBinding, SshTarget, WorktreePolicy};
    use ollie_storage::SessionBinding;
    use ollie_workspace::run_git;

    async fn init_git_repo(path: &Path) {
        fs::create_dir_all(path).unwrap();
        run_git(path, &["init", "-b", "main"]).await.unwrap();
        run_git(
            path,
            &[
                "-c",
                "user.name=Ollie",
                "-c",
                "user.email=ollie@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-m",
                "base",
            ],
        )
        .await
        .unwrap();
    }

    async fn attach_worktree(
        engine: &OllieEngine,
        project: &ProjectRecord,
        thread_id: &str,
    ) -> PathBuf {
        let workspace = WorktreeEngine::ensure_thread_worktree(
            Path::new(&project.repo_root_path),
            engine.paths.worktrees_dir(),
            &project.project_id,
            thread_id,
            WorktreePolicy::IsolatedWorktree,
            project.default_branch.as_deref(),
        )
        .await
        .unwrap();
        engine
            .store
            .update_thread_runtime_state(
                thread_id,
                ThreadRuntimeUpdate {
                    native_session_id: Some(Some("sess-old".into())),
                    native_session_agent_id: Some(Some("codex".into())),
                    worktree_path: Some(Some(workspace.workspace_path.display().to_string())),
                    worktree_branch: Some(workspace.branch),
                    ..Default::default()
                },
            )
            .unwrap();
        workspace.workspace_path
    }

    fn seed_turn_and_binding(engine: &OllieEngine, thread_id: &str, workspace_root: &str) -> TurnRecord {
        let turn = TurnRecord {
            turn_id: new_id("turn"),
            thread_id: thread_id.to_string(),
            seq: 1,
            agent_id: "codex".to_string(),
            model_id: Some("o3".to_string()),
            requested_model_id: None,
            reasoning_effort: Some("high".to_string()),
            inference_speed: Some("fast".to_string()),
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "Explain move thread behavior".to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: "History stays intact across moves".to_string(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Completed,
            error_message: None,
            pre_snapshot_ref: Some(format!("refs/ollie/snapshots/{thread_id}/1/pre")),
            post_snapshot_ref: Some(format!("refs/ollie/snapshots/{thread_id}/1/post")),
            footprint: Some(TurnArtifactFootprint {
                builtin_meter: None,
                builtin_context: None,
                files_read: vec!["src/main.rs".into()],
                files_modified: vec!["src/lib.rs".into()],
                commands_run: vec!["cargo test".into()],
                summary: "Updated lib.rs".into(),
            }),
            usage: None,
            context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
            started_at: now_rfc3339(),
            completed_at: Some(now_rfc3339()),
            review_of_seq: None,
            handoff_from_agent_id: None,
        };
        engine.store.create_turn(&turn).unwrap();
        engine
            .store
            .bind_session(&SessionBinding {
                thread_id: thread_id.to_string(),
                turn_id: turn.turn_id.clone(),
                agent_id: "codex".to_string(),
                session_id: "sess-old".to_string(),
                account_id: None,
                workspace_root: workspace_root.to_string(),
                epoch: 0,
                instructions: None,
                has_model_override: true,
                has_effort_override: true,
                has_speed_override: true,
            })
            .unwrap();
        turn
    }

    fn make_ssh_binding(identity: &str) -> SshBinding {
        SshBinding {
            mcp_servers: Vec::new(),
            proxy: None,
            target: SshTarget {
                host: "devbox".into(),
                user: Some("dev".into()),
                port: None,
            },
            identity: identity.into(),
            address: "dev@devbox:22".into(),
        }
    }

    #[tokio::test]
    async fn move_direct_chat_to_project_and_back_preserves_files_and_cleans_empty_dir() {
        let (tmp, engine, bridge) = make_test_engine();
        let repo_dir = tmp.path().join("repo-a");
        init_git_repo(&repo_dir).await;
        let project = engine
            .create_project(CreateProjectInput {
                name: "Alpha".into(),
                repo_root_path: repo_dir.display().to_string(),
                max_execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .await
            .unwrap();

        // 1. Direct chat with empty workspace dir -> moves into project, removes empty chat dir, clamps execution_mode.
        let empty_chat = engine
            .create_thread(CreateThreadInput {
                title: Some("Empty Direct".into()),
                agent_id: Some("codex".into()),
                model_id: Some("o3".into()),
                execution_mode: Some(AgentExecutionMode::Auto),
                ..Default::default()
            })
            .unwrap();
        let empty_dir = engine.paths.chat_workspace_dir(&empty_chat.thread_id);
        fs::create_dir_all(&empty_dir).unwrap();
        assert!(empty_dir.exists());

        bridge.events.lock().clear();
        let moved = engine
            .move_thread(&empty_chat.thread_id, Some(&project.project_id), false)
            .await
            .unwrap();
        assert_eq!(moved.project_id.as_deref(), Some(project.project_id.as_str()));
        assert_eq!(moved.execution_mode, AgentExecutionMode::Supervised);
        assert_eq!(moved.history_epoch, 1);
        assert!(!empty_dir.exists(), "empty direct chat dir should be removed");
        assert!(bridge.events.lock().iter().any(|ev| matches!(
            ev,
            EngineEvent::ThreadUpdated { thread }
                if thread.thread_id == empty_chat.thread_id
                    && thread.project_id.as_deref() == Some(project.project_id.as_str())
        )));

        // 2. Direct chat with user files -> files MUST remain in place even when keep_workspaces=false.
        let busy_chat = engine
            .create_thread(CreateThreadInput {
                title: Some("Non-Empty Direct".into()),
                ..Default::default()
            })
            .unwrap();
        let busy_dir = engine.paths.chat_workspace_dir(&busy_chat.thread_id);
        fs::create_dir_all(&busy_dir).unwrap();
        let user_file = busy_dir.join("notes.md");
        fs::write(&user_file, "important user notes").unwrap();

        let moved_busy = engine
            .move_thread(&busy_chat.thread_id, Some(&project.project_id), false)
            .await
            .unwrap();
        assert_eq!(
            moved_busy.project_id.as_deref(),
            Some(project.project_id.as_str())
        );
        assert_eq!(
            fs::read_to_string(&user_file).unwrap(),
            "important user notes"
        );
        assert!(
            !engine
                .paths
                .root()
                .join("recovered")
                .join(sanitize_path_segment(&busy_chat.thread_id))
                .exists(),
            "direct chat files should stay in place, not be moved to recovered/"
        );

        // 3. Project -> Direct Chat cleans up clean worktree and snapshots, clears bindings & snapshot refs.
        let wt = attach_worktree(&engine, &project, &moved.thread_id).await;
        let snap = capture_snapshot(&wt, &moved.thread_id, 1, SnapshotPhase::Post)
            .await
            .unwrap()
            .unwrap();
        seed_turn_and_binding(&engine, &moved.thread_id, &wt.display().to_string());
        assert!(wt.exists());
        assert!(run_git(&repo_dir, &["rev-parse", "--verify", &snap])
            .await
            .is_ok());

        let back = engine
            .move_thread(&moved.thread_id, None, false)
            .await
            .unwrap();
        assert_eq!(back.project_id, None);
        assert_eq!(back.history_epoch, 2);
        assert!(back.worktree_path.is_none());
        assert!(back.worktree_branch.is_none());
        assert!(back.native_session_id.is_none());
        assert!(!wt.exists(), "clean worktree should be removed");
        assert!(
            run_git(&repo_dir, &["rev-parse", "--verify", &snap])
                .await
                .is_err(),
            "hidden snapshot ref should be removed from source repo"
        );
        assert!(engine
            .store
            .list_snapshot_seqs(&moved.thread_id)
            .unwrap()
            .is_empty());
        assert!(engine
            .store
            .latest_session(&moved.thread_id)
            .unwrap()
            .is_none());
        let turns = engine.store.list_turns(&moved.thread_id).unwrap();
        assert_eq!(turns.len(), 1);
        assert!(turns[0].pre_snapshot_ref.is_none());
        assert!(turns[0].post_snapshot_ref.is_none());
        assert_eq!(
            turns[0].footprint.as_ref().unwrap().summary,
            "Updated lib.rs"
        );
    }

    #[tokio::test]
    async fn move_project_to_project_handles_clean_keep_dirty_and_unmerged_worktrees() {
        let (tmp, engine, _) = make_test_engine();
        let repo_a = tmp.path().join("repo-a");
        let repo_b = tmp.path().join("repo-b");
        init_git_repo(&repo_a).await;
        init_git_repo(&repo_b).await;

        let proj_a = engine
            .create_project(CreateProjectInput {
                name: "A".into(),
                repo_root_path: repo_a.display().to_string(),
                ..Default::default()
            })
            .await
            .unwrap();
        let proj_b = engine
            .create_project(CreateProjectInput {
                name: "B".into(),
                repo_root_path: repo_b.display().to_string(),
                ..Default::default()
            })
            .await
            .unwrap();

        // Case 1: Clean worktree with keep_workspaces=true -> retained & protected from GC.
        let t_keep = engine
            .create_thread(CreateThreadInput {
                project_id: Some(proj_a.project_id.clone()),
                title: Some("Keep Clean".into()),
                ..Default::default()
            })
            .unwrap();
        let wt_keep = attach_worktree(&engine, &proj_a, &t_keep.thread_id).await;
        let moved_keep = engine
            .move_thread(&t_keep.thread_id, Some(&proj_b.project_id), true)
            .await
            .unwrap();
        assert_eq!(moved_keep.project_id.as_deref(), Some(proj_b.project_id.as_str()));
        assert!(moved_keep.worktree_path.is_none());
        assert!(wt_keep.exists(), "kept worktree must stay on disk");
        assert!(
            WorktreeEngine::gc_orphaned_worktrees(&repo_a, &[])
                .await
                .unwrap()
                .removed_worktrees
                .is_empty(),
            "retained worktree must be protected from GC by .retained marker"
        );
        assert!(wt_keep.exists());

        // Case 2: Dirty worktree -> rejects keep_workspaces=false, succeeds on keep_workspaces=true.
        let t_dirty = engine
            .create_thread(CreateThreadInput {
                project_id: Some(proj_a.project_id.clone()),
                title: Some("Dirty Thread".into()),
                ..Default::default()
            })
            .unwrap();
        let wt_dirty = attach_worktree(&engine, &proj_a, &t_dirty.thread_id).await;
        let dirty_file = wt_dirty.join("wip.txt");
        fs::write(&dirty_file, "uncommitted change").unwrap();

        assert!(engine
            .move_thread(&t_dirty.thread_id, Some(&proj_b.project_id), false)
            .await
            .is_err());
        let still_a = engine.store.get_thread(&t_dirty.thread_id).unwrap();
        assert_eq!(still_a.project_id.as_deref(), Some(proj_a.project_id.as_str()));
        assert_eq!(still_a.history_epoch, 0);
        assert_eq!(fs::read_to_string(&dirty_file).unwrap(), "uncommitted change");

        let moved_dirty = engine
            .move_thread(&t_dirty.thread_id, Some(&proj_b.project_id), true)
            .await
            .unwrap();
        assert_eq!(moved_dirty.project_id.as_deref(), Some(proj_b.project_id.as_str()));
        assert!(moved_dirty.worktree_path.is_none());
        assert_eq!(fs::read_to_string(&dirty_file).unwrap(), "uncommitted change");
        assert!(WorktreeEngine::gc_orphaned_worktrees(&repo_a, &[])
            .await
            .unwrap()
            .removed_worktrees
            .is_empty());

        // Case 3: Unmerged commit in worktree -> rejects keep_workspaces=false, retains on true.
        let t_unmerged = engine
            .create_thread(CreateThreadInput {
                project_id: Some(proj_a.project_id.clone()),
                title: Some("Unmerged Thread".into()),
                ..Default::default()
            })
            .unwrap();
        let wt_unmerged = attach_worktree(&engine, &proj_a, &t_unmerged.thread_id).await;
        let committed_file = wt_unmerged.join("feature.rs");
        fs::write(&committed_file, "pub fn hi() {}").unwrap();
        run_git(&wt_unmerged, &["add", "feature.rs"]).await.unwrap();
        run_git(
            &wt_unmerged,
            &[
                "-c",
                "user.name=Ollie",
                "-c",
                "user.email=ollie@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "unmerged feature",
            ],
        )
        .await
        .unwrap();

        assert!(engine
            .move_thread(&t_unmerged.thread_id, Some(&proj_b.project_id), false)
            .await
            .is_err());
        assert_eq!(
            engine
                .store
                .get_thread(&t_unmerged.thread_id)
                .unwrap()
                .project_id
                .as_deref(),
            Some(proj_a.project_id.as_str())
        );

        let moved_unmerged = engine
            .move_thread(&t_unmerged.thread_id, Some(&proj_b.project_id), true)
            .await
            .unwrap();
        assert_eq!(
            moved_unmerged.project_id.as_deref(),
            Some(proj_b.project_id.as_str())
        );
        assert!(committed_file.exists());
    }

    #[tokio::test]
    async fn move_into_ssh_project_applies_agent_fallback_and_leaves_ssh_source_untouched() {
        let (tmp, engine, _) = make_test_engine();
        let repo_local = tmp.path().join("local-repo");
        init_git_repo(&repo_local).await;
        let local_proj = engine
            .create_project(CreateProjectInput {
                name: "Local".into(),
                repo_root_path: repo_local.display().to_string(),
                ..Default::default()
            })
            .await
            .unwrap();

        let ssh_binding = make_ssh_binding("ssh-move-id");
        let ssh_proj = engine
            .store
            .create_project(
                CreateProjectInput {
                    name: "Remote".into(),
                    repo_root_path: "/home/dev/remote-repo".into(),
                    default_agent_id: Some("claude".into()),
                    default_model_id: Some("claude-sonnet".into()),
                    default_reasoning_effort: Some("medium".into()),
                    default_inference_speed: Some("standard".into()),
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: Some(AgentExecutionMode::Supervised),
                    ssh: Some(ssh_binding.clone()),
                    ..Default::default()
                },
                true,
                Some("main".into()),
            )
            .unwrap();

        // Register a custom local CLI agent.
        engine
            .upsert_custom_agent(CustomAgentConfig {
                agent_id: "local-custom".into(),
                display_name: "Local Custom".into(),
                command: vec!["/bin/echo".into()],
                protocol: AgentProtocolKind::GenericStdio,
                env_allowlist: vec![],
                enabled: true,
                created_at: now_rfc3339(),
            })
            .unwrap();

        // 1. Custom local CLI moving into disconnected SSH project -> falls back to SSH project defaults.
        let t_custom = engine
            .create_thread(CreateThreadInput {
                agent_id: Some("local-custom".into()),
                model_id: Some("custom-m1".into()),
                reasoning_effort: Some("high".into()),
                inference_speed: Some("fast".into()),
                execution_mode: Some(AgentExecutionMode::Auto),
                ..Default::default()
            })
            .unwrap();
        let moved_custom = engine
            .move_thread(&t_custom.thread_id, Some(&ssh_proj.project_id), false)
            .await
            .unwrap();
        assert_eq!(moved_custom.active_agent_id, "claude");
        assert_eq!(moved_custom.active_model_id.as_deref(), Some("claude-sonnet"));
        assert_eq!(moved_custom.reasoning_effort.as_deref(), Some("medium"));
        assert_eq!(moved_custom.inference_speed.as_deref(), Some("standard"));
        assert_eq!(moved_custom.execution_mode, AgentExecutionMode::Supervised);

        // 2. Builtin agent moving into disconnected SSH project -> preserved.
        let t_offline_builtin = engine
            .create_thread(CreateThreadInput {
                agent_id: Some("codex".into()),
                model_id: Some("o3".into()),
                reasoning_effort: Some("high".into()),
                ..Default::default()
            })
            .unwrap();
        let moved_offline = engine
            .move_thread(&t_offline_builtin.thread_id, Some(&ssh_proj.project_id), false)
            .await
            .unwrap();
        assert_eq!(moved_offline.active_agent_id, "codex");
        assert_eq!(moved_offline.active_model_id.as_deref(), Some("o3"));
        assert_eq!(moved_offline.reasoning_effort.as_deref(), Some("high"));

        // 3. Connected SSH session with only `claude` installed:
        //    - `codex` falls back to `claude` + defaults
        //    - `claude` is preserved with its own model/effort
        engine.insert_mock_ssh_session(ssh_binding.clone(), &["claude"], Some("0.0.0-test"));

        let t_unavail = engine
            .create_thread(CreateThreadInput {
                agent_id: Some("codex".into()),
                model_id: Some("o3".into()),
                ..Default::default()
            })
            .unwrap();
        let moved_unavail = engine
            .move_thread(&t_unavail.thread_id, Some(&ssh_proj.project_id), false)
            .await
            .unwrap();
        assert_eq!(moved_unavail.active_agent_id, "claude");
        assert_eq!(moved_unavail.active_model_id.as_deref(), Some("claude-sonnet"));

        let t_avail = engine
            .create_thread(CreateThreadInput {
                agent_id: Some("claude".into()),
                model_id: Some("claude-opus".into()),
                reasoning_effort: Some("high".into()),
                ..Default::default()
            })
            .unwrap();
        let moved_avail = engine
            .move_thread(&t_avail.thread_id, Some(&ssh_proj.project_id), false)
            .await
            .unwrap();
        assert_eq!(moved_avail.active_agent_id, "claude");
        assert_eq!(moved_avail.active_model_id.as_deref(), Some("claude-opus"));
        assert_eq!(moved_avail.reasoning_effort.as_deref(), Some("high"));

        // 4. Moving FROM an SSH project with remote worktree_path -> succeeds without touching local fs.
        engine
            .store
            .update_thread_runtime_state(
                &moved_avail.thread_id,
                ThreadRuntimeUpdate {
                    worktree_path: Some(Some("/nonexistent/remote/worktree".into())),
                    worktree_branch: Some(Some(WorktreeEngine::thread_branch(&moved_avail.thread_id))),
                    ..Default::default()
                },
            )
            .unwrap();
        let moved_local = engine
            .move_thread(&moved_avail.thread_id, Some(&local_proj.project_id), false)
            .await
            .unwrap();
        assert_eq!(
            moved_local.project_id.as_deref(),
            Some(local_proj.project_id.as_str())
        );
        assert!(moved_local.worktree_path.is_none());
    }

    #[tokio::test]
    async fn move_rejects_active_or_unsaved_turns_and_handles_archived_and_noop() {
        let (tmp, engine, bridge) = make_test_engine();
        let repo_dir = tmp.path().join("repo");
        init_git_repo(&repo_dir).await;
        let project = engine
            .create_project(CreateProjectInput {
                name: "Guard".into(),
                repo_root_path: repo_dir.display().to_string(),
                ..Default::default()
            })
            .await
            .unwrap();

        let thread = engine
            .create_thread(CreateThreadInput {
                title: Some("Guarded".into()),
                ..Default::default()
            })
            .unwrap();

        // 1. Active scheduler lease rejects move.
        let lease = engine.scheduler.acquire(&thread.thread_id).await.unwrap();
        assert!(engine
            .move_thread(&thread.thread_id, Some(&project.project_id), false)
            .await
            .is_err());
        drop(lease);

        // 2. Unsaved turn blocks move.
        engine.scheduler.block_unsaved(&thread.thread_id);
        assert!(engine
            .move_thread(&thread.thread_id, Some(&project.project_id), false)
            .await
            .is_err());
        engine.scheduler.clear_unsaved(&thread.thread_id);

        // 3. Running / AwaitingApproval / AwaitingQuestion thread statuses reject move.
        for status in [
            ThreadStatus::Running,
            ThreadStatus::AwaitingApproval,
            ThreadStatus::AwaitingQuestion,
        ] {
            engine
                .store
                .update_thread_runtime_state(
                    &thread.thread_id,
                    ThreadRuntimeUpdate {
                        status: Some(status),
                        ..Default::default()
                    },
                )
                .unwrap();
            assert!(engine
                .move_thread(&thread.thread_id, Some(&project.project_id), false)
                .await
                .is_err());
        }
        engine
            .store
            .update_thread_runtime_state(
                &thread.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Idle),
                    ..Default::default()
                },
            )
            .unwrap();

        // 4. Same destination & not archived -> clean no-op without bumping epoch or emitting event.
        bridge.events.lock().clear();
        let noop = engine
            .move_thread(&thread.thread_id, None, false)
            .await
            .unwrap();
        assert_eq!(noop.history_epoch, 0);
        assert!(bridge.events.lock().is_empty());

        // 5. Archived thread auto-unarchives on move (including legacy ThreadStatus::Archived).
        engine
            .update_thread(UpdateThreadInput {
                thread_id: thread.thread_id.clone(),
                archived: Some(true),
                ..Default::default()
            })
            .unwrap();
        engine
            .store
            .update_thread_runtime_state(
                &thread.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Archived),
                    ..Default::default()
                },
            )
            .unwrap();
        let unarchived = engine
            .move_thread(&thread.thread_id, Some(&project.project_id), false)
            .await
            .unwrap();
        assert!(!unarchived.archived);
        assert_eq!(unarchived.status, ThreadStatus::Idle);
        assert_eq!(
            unarchived.project_id.as_deref(),
            Some(project.project_id.as_str())
        );
        assert_eq!(unarchived.history_epoch, 1);
    }
}

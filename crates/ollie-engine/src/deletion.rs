//! Deleting history and removing files are separate decisions. A preview is
//! informational, never authorization to remove a changed checkout.
use super::*;
use serde::Serialize;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeletionState {
    Clean,
    Dirty,
    Unmerged,
    DirtyUnmerged,
    Unknown,
    Remote,
    Shared,
    ChatFiles,
    ChatEmpty,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletionEntry {
    pub thread_id: String,
    pub title: String,
    pub path: Option<String>,
    pub branch: Option<String>,
    pub recovery_path: Option<String>,
    pub state: DeletionState,
}

pub(super) fn chat_has_files(dir: &Path) -> OllieResult<bool> {
    match fs::read_dir(dir) {
        Ok(mut entries) => Ok(entries.next().transpose()?.is_some()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

impl OllieEngine {
    fn recovery_dir(&self, thread_id: &str) -> PathBuf {
        self.paths
            .root()
            .join("recovered")
            .join(sanitize_path_segment(thread_id))
    }

    async fn deletion_entry(
        &self,
        project: Option<&ProjectRecord>,
        thread: &ThreadRecord,
    ) -> OllieResult<DeletionEntry> {
        use DeletionState::*;
        let mut path = thread.worktree_path.clone();
        let mut recovery_path = None;
        let state = match project {
            None => {
                let dir = self.paths.chat_workspace_dir(&thread.thread_id);
                path = Some(dir.to_string_lossy().into_owned());
                if chat_has_files(&dir)? {
                    recovery_path = Some(
                        self.recovery_dir(&thread.thread_id)
                            .to_string_lossy()
                            .into_owned(),
                    );
                    ChatFiles
                } else {
                    ChatEmpty
                }
            }
            Some(p) if p.ssh.is_some() => Remote,
            Some(p) => match (path.as_deref(), thread.worktree_branch.as_deref()) {
                (None, None) => Shared,
                (Some(dir), Some(branch))
                    if branch == WorktreeEngine::thread_branch(&thread.thread_id) =>
                {
                    match WorktreeEngine::inspect_thread_worktree(
                        Path::new(&p.repo_root_path),
                        Path::new(dir),
                        branch,
                        p.default_branch.as_deref(),
                    )
                    .await
                    {
                        Ok(status) => match (status.dirty, status.unmerged) {
                            (false, false) => Clean,
                            (true, false) => Dirty,
                            (false, true) => Unmerged,
                            (true, true) => DirtyUnmerged,
                        },
                        Err(_) => Unknown,
                    }
                }
                _ => Unknown,
            },
        };
        Ok(DeletionEntry {
            thread_id: thread.thread_id.clone(),
            title: thread.title.clone(),
            path,
            branch: thread.worktree_branch.clone(),
            recovery_path,
            state,
        })
    }

    pub async fn preview_deletion(
        &self,
        project_id: Option<&str>,
        thread_id: Option<&str>,
    ) -> OllieResult<Vec<DeletionEntry>> {
        match (project_id, thread_id) {
            (Some(id), None) => {
                let project = self.store.get_project(id)?;
                let mut entries = Vec::new();
                for thread in self.store.list_threads(Some(id), true)? {
                    entries.push(self.deletion_entry(Some(&project), &thread).await?);
                }
                Ok(entries)
            }
            (None, Some(id)) => {
                let thread = self.store.get_thread(id)?;
                let project = thread
                    .project_id
                    .as_deref()
                    .map(|pid| self.store.get_project(pid))
                    .transpose()?;
                Ok(vec![self.deletion_entry(project.as_ref(), &thread).await?])
            }
            _ => Err(OllieError::InvalidInput(
                "Select a project or conversation".into(),
            )),
        }
    }

    pub(super) async fn prepare_workspace_deletion(
        &self,
        project: &ProjectRecord,
        threads: &[ThreadRecord],
        keep: bool,
    ) -> OllieResult<()> {
        if project.ssh.is_some() {
            return Ok(());
        }
        if keep {
            for thread in threads {
                if thread.worktree_path.is_some() || thread.worktree_branch.is_some() {
                    WorktreeEngine::retain_thread_worktree(
                        &self.paths.worktrees_dir(),
                        &project.project_id,
                        &thread.thread_id,
                    )
                    .map_err(|err| OllieError::Git(err.to_string()))?;
                }
            }
            return Ok(());
        }
        // Check the whole set before touching the first checkout. The Git
        // layer rechecks each one again immediately before non-force removal.
        for thread in threads {
            let entry = self.deletion_entry(Some(project), thread).await?;
            if !matches!(entry.state, DeletionState::Clean | DeletionState::Shared) {
                return Err(OllieError::InvalidInput(format!(
                    "Cannot safely remove '{}'. Keep the working files and retry.",
                    thread.title
                )));
            }
        }
        Ok(())
    }

    // A concurrent thread creation can still invalidate the confirmed set
    // during Git checks. Never remove a checkout or its recovery refs before
    // SQLite commits the conditional history deletion.
    async fn finish_workspace_deletion(&self, project: &ProjectRecord, thread: &ThreadRecord) {
        self.finish_workspace_cleanup(project, thread, false).await;
    }

    pub(super) async fn finish_workspace_cleanup(
        &self,
        project: &ProjectRecord,
        thread: &ThreadRecord,
        moved: bool,
    ) {
        if let Err(err) = self.cleanup_thread_workspace(project, thread).await {
            let path = thread
                .worktree_path
                .as_deref()
                .unwrap_or(&project.repo_root_path);
            let zh = self.store.get_settings().is_ok_and(|s| s.locale == "zh-CN");
            self.emit(EngineEvent::SystemNotice {
                level: "warning".into(),
                message: if moved {
                    if zh {
                        format!("对话已移动，旧工作树未清理完成。请检查 {path}。{err}")
                    } else {
                        format!(
                            "Conversation moved. Old workspace cleanup incomplete. Check {path}. {err}"
                        )
                    }
                } else if zh {
                    format!("对话记录已删除，工作树未清理完成。请检查 {path}。{err}")
                } else {
                    format!("History deleted. Workspace cleanup incomplete. Check {path}. {err}")
                },
                meta: None,
            });
        }
    }

    pub(super) async fn cleanup_thread_workspace(
        &self,
        project: &ProjectRecord,
        thread: &ThreadRecord,
    ) -> OllieResult<()> {
        if project.ssh.is_some() {
            return Ok(());
        }
        let root = Path::new(&project.repo_root_path);
        if let Some(path) = thread.worktree_path.as_deref() {
            let branch = WorktreeEngine::thread_branch(&thread.thread_id);
            if thread.worktree_branch.as_ref() != Some(&branch) {
                return Err(OllieError::Git("Mismatched worktree branch".into()));
            }
            self.agents.release_workspace(Path::new(path)).await;
            workspace::invalidate_workspace_files_cache(Path::new(path));
            WorktreeEngine::remove_thread_worktree_against(
                root,
                path,
                Some(&branch),
                project.default_branch.as_deref(),
            )
            .await
            .map_err(|err| OllieError::Git(err.to_string()))?;
        }
        delete_thread_snapshots(root, &thread.thread_id)
            .await
            .map_err(|err| OllieError::Git(err.to_string()))?;
        Ok(())
    }

    pub async fn delete_project(&self, project_id: &str) -> OllieResult<()> {
        self.delete_project_checked(project_id, false, None).await
    }

    pub async fn delete_project_checked(
        &self,
        project_id: &str,
        keep_workspaces: bool,
        expected_thread_ids: Option<&[String]>,
    ) -> OllieResult<()> {
        let project = self.store.get_project(project_id)?;
        let threads = self.store.list_threads(Some(project_id), true)?;
        let ids = threads
            .iter()
            .map(|t| t.thread_id.clone())
            .collect::<HashSet<_>>();
        if let Some(expected) = expected_thread_ids {
            if expected.iter().cloned().collect::<HashSet<_>>() != ids {
                return Err(OllieError::InvalidInput(
                    "Project conversations changed. Review the deletion again.".into(),
                ));
            }
        }
        let _leases = ids
            .iter()
            .map(|id| self.scheduler.exclusive(id))
            .collect::<OllieResult<Vec<_>>>()?;
        let threads = ids
            .iter()
            .map(|id| self.store.get_thread(id))
            .collect::<OllieResult<Vec<_>>>()?;
        self.prepare_workspace_deletion(&project, &threads, keep_workspaces)
            .await?;
        self.store.delete_project_checked(project_id, Some(&ids))?;
        for thread in &threads {
            self.computer.remove_thread_scope(&thread.thread_id);
            if !keep_workspaces {
                self.finish_workspace_deletion(&project, thread).await;
            }
        }
        self.emit(EngineEvent::ProjectDeleted {
            project_id: project_id.to_string(),
        });
        Ok(())
    }

    pub async fn delete_thread(&self, thread_id: &str) -> OllieResult<()> {
        self.delete_thread_checked(thread_id, false).await
    }

    pub async fn delete_thread_checked(
        &self,
        thread_id: &str,
        keep_workspaces: bool,
    ) -> OllieResult<()> {
        let _lease = self.scheduler.exclusive(thread_id)?;
        let thread = self.store.get_thread(thread_id)?;
        if let Some(pid) = thread.project_id.as_deref() {
            let project = self.store.get_project(pid)?;
            self.prepare_workspace_deletion(
                &project,
                std::slice::from_ref(&thread),
                keep_workspaces,
            )
            .await?;
            self.store.delete_thread(thread_id)?;
            if !keep_workspaces {
                self.finish_workspace_deletion(&project, &thread).await;
            }
        } else {
            let dir = self.paths.chat_workspace_dir(thread_id);
            self.agents.release_workspace(&dir).await;
            if chat_has_files(&dir)? {
                let recovery = self.recovery_dir(thread_id);
                if recovery.try_exists()? {
                    return Err(OllieError::InvalidInput(format!(
                        "Recovery path already exists. Keep the files at {}.",
                        recovery.display()
                    )));
                }
                fs::create_dir_all(self.paths.root().join("recovered"))?;
                fs::rename(&dir, &recovery)?;
                if let Err(error) = self.store.delete_thread(thread_id) {
                    if dir.try_exists()? || fs::rename(&recovery, &dir).is_err() {
                        return Err(OllieError::Storage(format!(
                            "{error}. Files preserved at {}",
                            recovery.display()
                        )));
                    }
                    return Err(error);
                }
            } else {
                self.store.delete_thread(thread_id)?;
                // remove_dir fails harmlessly if a file has appeared meanwhile.
                let _ = fs::remove_dir(&dir);
            }
        }
        self.computer.remove_thread_scope(thread_id);
        self.emit(EngineEvent::ThreadDeleted {
            thread_id: thread_id.to_string(),
        });
        Ok(())
    }
}

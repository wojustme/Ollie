use super::*;
use ollie_core::WorktreePolicy;
use ollie_workspace::{
    compute_diff_view, snapshot_ref_name, validate_worktree, DiffView, WorkspaceError,
};

fn git_error(error: WorkspaceError) -> OllieError {
    OllieError::Git(error.to_string())
}

fn bound_workspace(project: &ProjectRecord, thread: &ThreadRecord) -> OllieResult<Option<PathBuf>> {
    match thread.worktree_path.as_deref() {
        Some(dir) if Path::new(dir).join(".git").is_file() => Ok(Some(PathBuf::from(dir))),
        Some(_) => Err(OllieError::Git(
            "Linked worktree is missing. Restore the original workspace first.".into(),
        )),
        None if thread.worktree_branch.is_some() => {
            Err(OllieError::Git("Incomplete worktree binding".into()))
        }
        None if project.worktree_policy == WorktreePolicy::SharedInPlace
            || !project.is_git_repo =>
        {
            Ok(Some(PathBuf::from(&project.repo_root_path)))
        }
        None => Ok(None),
    }
}

impl OllieEngine {
    // =========================================================================
    // Git Worktree Diff, Revert & Land
    // =========================================================================

    pub async fn get_thread_diff(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
    ) -> OllieResult<WorktreeDiffResponse> {
        self.get_thread_diff_view(thread_id, turn_seq, DiffView::Full)
            .await
    }

    /// Snapshot lookups must stay independent of the number and size of turns.
    pub async fn get_thread_diff_view(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
        view: DiffView<'_>,
    ) -> OllieResult<WorktreeDiffResponse> {
        let thread = self.store.get_thread(thread_id)?;
        let Some(ref project_id) = thread.project_id else {
            return Ok(WorktreeDiffResponse {
                thread_id: thread_id.into(),
                base_ref: String::new(),
                head_ref: String::new(),
                files: Vec::new(),
                raw_diff: String::new(),
                total_additions: 0,
                total_deletions: 0,
            });
        };
        let project = self.store.get_project(project_id)?;
        if let Some(ssh) = &project.ssh {
            return self
                .remote_diff(ssh, &project, &thread, turn_seq, view)
                .await;
        }
        let Some(workspace_dir) = bound_workspace(&project, &thread)? else {
            // An isolated thread acquires its first worktree on first send.
            return Ok(WorktreeDiffResponse {
                thread_id: thread_id.into(),
                base_ref: String::new(),
                head_ref: String::new(),
                files: Vec::new(),
                raw_diff: String::new(),
                total_additions: 0,
                total_deletions: 0,
            });
        };
        if let Some(seq) = turn_seq {
            let (before, after) = self.turn_snapshots(thread_id, seq)?;
            let (Some(before), Some(after)) = (before, after) else {
                return Err(OllieError::Git(format!(
                    "No complete snapshot pair for turn {seq}"
                )));
            };
            return compute_diff_view(workspace_dir, thread_id, Some(&before), Some(&after), view)
                .await
                .map_err(git_error);
        }

        let base = if thread.worktree_path.is_some() {
            project.default_branch
        } else {
            self.store
                .snapshot_refs(thread_id, 1)?
                .and_then(|(first, _)| first)
        };
        let head = match view {
            DiffView::Count {
                after_turn_seq: Some(seq),
            } => self
                .store
                .snapshot_refs(thread_id, seq)?
                .and_then(|(_, post)| post),
            _ => None,
        };
        match compute_diff_view(
            &workspace_dir,
            thread_id,
            base.as_deref(),
            head.as_deref(),
            view,
        )
        .await
        {
            Err(WorkspaceError::InvalidReference(missing)) if base.as_deref() == Some(&missing) => {
                compute_diff_view(&workspace_dir, thread_id, None, head.as_deref(), view)
                    .await
                    .map_err(git_error)
            }
            result => result.map_err(git_error),
        }
    }

    fn turn_snapshots(
        &self,
        thread_id: &str,
        seq: i64,
    ) -> OllieResult<(Option<String>, Option<String>)> {
        self.store
            .snapshot_refs(thread_id, seq)?
            .ok_or_else(|| OllieError::NotFound(format!("turn seq {seq} on {thread_id}")))
    }

    pub async fn revert_thread_to_turn(
        &self,
        thread_id: &str,
        turn_seq: i64,
    ) -> OllieResult<ThreadRecord> {
        let mut lease = self.scheduler.exclusive(thread_id)?;
        self.require_local_thread(thread_id)?;
        if turn_seq < 0 {
            return Err(OllieError::InvalidInput("Invalid turn number".into()));
        }
        let thread = self.store.get_thread(thread_id)?;
        if let Some(ref project_id) = thread.project_id {
            let project = self.store.get_project(project_id)?;
            let workspace_dir = bound_workspace(&project, &thread)?
                .ok_or_else(|| OllieError::Git("No worktree bound to this thread".into()))?;
            lease.lock_workspace(&workspace_dir)?;
            let seq = turn_seq.max(1);
            let (before, after) = self.turn_snapshots(thread_id, seq)?;
            let (target, phase) = if turn_seq == 0 {
                (before, SnapshotPhase::Pre)
            } else {
                (after, SnapshotPhase::Post)
            };
            // Only projects that have genuinely never had Git snapshots may
            // rewind history alone. A missing worktree or snapshot is an error.
            if project.is_git_repo
                || thread.worktree_path.is_some()
                || target.is_some()
                || is_git_repo(&workspace_dir).await
            {
                let expected = snapshot_ref_name(thread_id, seq, phase);
                if target.as_deref() != Some(&expected) {
                    return Err(OllieError::Git(format!(
                        "No matching snapshot for turn {turn_seq}. Files and history left unchanged."
                    )));
                }
                if thread.worktree_path.is_some() {
                    let branch = WorktreeEngine::thread_branch(thread_id);
                    if thread.worktree_branch.as_ref() != Some(&branch) {
                        return Err(OllieError::Git("Thread worktree branch mismatch".into()));
                    }
                    validate_worktree(&project.repo_root_path, &workspace_dir, &branch)
                        .await
                        .map_err(git_error)?;
                }
                lease.check()?;
                revert_to_snapshot(&workspace_dir, &expected)
                    .await
                    .map_err(git_error)?;
            }
        } else if turn_seq > 0 {
            self.store.turn_at(thread_id, turn_seq)?;
        }

        let deleted = self.store.delete_turns_after_seq(thread_id, turn_seq)?;
        let updated = if deleted > 0 {
            self.store.get_thread(thread_id)?
        } else {
            self.store.bump_history_epoch(thread_id)?
        };

        self.emit(EngineEvent::ThreadUpdated {
            thread: updated.clone(),
        });
        Ok(updated)
    }

    pub async fn land_worktree(
        &self,
        thread_id: &str,
        target_branch: Option<&str>,
        commit_message: Option<&str>,
    ) -> OllieResult<LandWorktreeResult> {
        let mut lease = self.scheduler.exclusive(thread_id)?;
        self.require_local_thread(thread_id)?;
        let thread = self.store.get_thread(thread_id)?;
        let Some(ref project_id) = thread.project_id else {
            return Err(OllieError::InvalidInput(
                "standalone chat does not use a Git worktree".into(),
            ));
        };
        let project = self.store.get_project(project_id)?;
        let Some(ref wt_path) = thread.worktree_path else {
            return Err(OllieError::InvalidInput(
                "thread does not use an isolated Git worktree".to_string(),
            ));
        };

        lease.lock_workspace(Path::new(wt_path))?;
        lease.lock_workspace(Path::new(&project.repo_root_path))?;
        let result = ws_land_worktree(
            &project.repo_root_path,
            wt_path,
            thread_id,
            target_branch,
            commit_message,
        )
        .await
        .map_err(|e| OllieError::Git(e.to_string()))?;

        self.emit(EngineEvent::SystemNotice {
            level: "info".to_string(),
            message: format!(
                "Landed {} file(s) onto '{}' ({})",
                result.files_changed,
                result.target_branch,
                &result.merged_commit[..result.merged_commit.len().min(8)]
            ),
            meta: None,
        });
        Ok(result)
    }

    pub async fn list_workspace_files(
        &self,
        thread_id: Option<&str>,
        project_id: Option<&str>,
        query: Option<&str>,
        limit: usize,
    ) -> OllieResult<Vec<String>> {
        let cap = limit.clamp(1, 100);
        let root_dir = self.resolve_local_workspace_dir(thread_id, project_id)?;
        let Some(root_dir) = root_dir else {
            return Ok(Vec::new());
        };
        let query_norm = query.unwrap_or("").trim().to_lowercase();

        tokio::task::spawn_blocking(move || collect_workspace_files(&root_dir, &query_norm, cap))
            .await
            .map_err(|e| OllieError::Io(std::io::Error::other(format!("workspace file listing join error: {e}"))))
    }

    fn resolve_local_workspace_dir(
        &self,
        thread_id: Option<&str>,
        project_id: Option<&str>,
    ) -> OllieResult<Option<PathBuf>> {
        if let Some(tid) = thread_id {
            if let Ok(thread) = self.store.get_thread(tid) {
                if let Some(ref pid) = thread.project_id {
                    if let Ok(project) = self.store.get_project(pid) {
                        if project.ssh.is_some() {
                            return Ok(None);
                        }
                        if let Some(ref wt) = thread.worktree_path {
                            let p = PathBuf::from(wt);
                            if p.is_dir() {
                                return Ok(Some(p));
                            }
                        }
                        let root = PathBuf::from(&project.repo_root_path);
                        return Ok(root.is_dir().then_some(root));
                    }
                }
            }
        }
        if let Some(pid) = project_id {
            if let Ok(project) = self.store.get_project(pid) {
                if project.ssh.is_some() {
                    return Ok(None);
                }
                let root = PathBuf::from(&project.repo_root_path);
                return Ok(root.is_dir().then_some(root));
            }
        }
        Ok(None)
    }

    pub(super) async fn cleanup_thread_workspace(
        &self,
        project: &ProjectRecord,
        thread: &ThreadRecord,
    ) {
        // Deleting local history must never delete an unmerged remote checkout
        // or touch a same-named local path.
        if project.ssh.is_some() {
            return;
        }
        let repo_root = Path::new(&project.repo_root_path);
        if let Some(ref wt_path) = thread.worktree_path {
            let expected = WorktreeEngine::thread_branch(&thread.thread_id);
            if thread.worktree_branch.as_deref() != Some(&expected) {
                warn!(thread_id = %thread.thread_id, "Refusing cleanup after worktree branch mismatch");
                return;
            }
            if let Err(err) = WorktreeEngine::remove_thread_worktree(
                repo_root,
                wt_path,
                thread.worktree_branch.as_deref(),
            )
            .await
            {
                warn!(
                    thread_id = %thread.thread_id,
                    error = %err,
                    "failed to remove isolated thread worktree during cleanup"
                );
                return;
            }
        }
        let _ = delete_thread_snapshots(repo_root, &thread.thread_id).await;
    }
}

fn collect_workspace_files(root: &Path, query: &str, limit: usize) -> Vec<String> {
    let mut files = git_ls_files(root).unwrap_or_else(|| walk_local_files(root, 4, 2500));
    files.sort();
    files.dedup();

    if query.is_empty() {
        files.truncate(limit);
        return files;
    }

    let mut scored: Vec<(i32, usize, String)> = Vec::new();
    for path in files {
        let lower = path.to_lowercase();
        let basename = lower.rsplit('/').next().unwrap_or(&lower);
        let score = if basename.starts_with(query) {
            0
        } else if basename.contains(query) {
            1
        } else if lower.contains(query) {
            2
        } else if is_subsequence(query, &lower) {
            3
        } else {
            continue;
        };
        scored.push((score, path.len(), path));
    }
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    scored.into_iter().take(limit).map(|(_, _, p)| p).collect()
}

fn git_ls_files(root: &Path) -> Option<Vec<String>> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "--cached", "--others", "--exclude-standard"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut result = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            result.push(trimmed.replace('\\', "/"));
        }
        if result.len() >= 10_000 {
            break;
        }
    }
    Some(result)
}

fn walk_local_files(root: &Path, max_depth: usize, max_entries: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth || out.len() >= max_entries {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if out.len() >= max_entries {
                break;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.')
                || matches!(
                    name_str.as_ref(),
                    "node_modules" | "target" | "dist" | "build" | "__pycache__"
                )
            {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                stack.push((path, depth + 1));
            } else if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    out
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut chars = needle.chars();
    let Some(mut cur) = chars.next() else {
        return true;
    };
    for ch in haystack.chars() {
        if ch == cur {
            if let Some(next) = chars.next() {
                cur = next;
            } else {
                return true;
            }
        }
    }
    false
}

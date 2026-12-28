use super::*;
use ollie_core::{LandingPreview, LandingRequest, SshBinding, WorktreePolicy};
use ollie_remote::{Workspace, WorktreeAction as Action, WorktreeReply as Reply};
use ollie_workspace::{
    compute_diff_view, snapshot::snapshot_ref_for, validate_worktree, DiffView, WorkspaceError,
};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const WORKSPACE_FILES_CACHE_TTL: Duration = Duration::from_secs(8);
const WORKSPACE_FILES_CACHE_MAX_ENTRIES: usize = 8;

struct WorkspaceFilesCacheEntry {
    canonical_root: PathBuf,
    files: Arc<Vec<(String, String)>>,
    fetched_at: Instant,
    last_used: Instant,
}

static WORKSPACE_FILES_CACHE: OnceLock<Mutex<Vec<WorkspaceFilesCacheEntry>>> = OnceLock::new();

fn workspace_files_cache() -> &'static Mutex<Vec<WorkspaceFilesCacheEntry>> {
    WORKSPACE_FILES_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn canonical_workspace_key(dir: &Path) -> PathBuf {
    std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
}

pub(crate) fn invalidate_workspace_files_cache(dir: &Path) {
    let canonical = canonical_workspace_key(dir);
    let mut cache = workspace_files_cache().lock();
    cache.retain(|entry| entry.canonical_root != canonical && entry.canonical_root != dir);
}

fn git_error(error: WorkspaceError) -> OllieError {
    OllieError::Git(error.to_string())
}

fn missing_checkout() -> OllieError {
    OllieError::InvalidInput("thread does not use an isolated Git worktree".into())
}

fn invalid_reply() -> OllieError {
    OllieError::Git("Unexpected worktree reply from the SSH helper".into())
}

pub(super) struct TurnSnapshots {
    pub pre: Option<String>,
    pub post: Option<String>,
    pub edit: Option<String>,
}

impl TurnSnapshots {
    pub fn bind(&self, ws: &mut Workspace, seq: i64) {
        if let Some(id) = &self.edit {
            ws.snapshot_edits.insert(seq, id.clone());
        }
    }
}

pub(super) fn isolated_path(thread: &ThreadRecord) -> OllieResult<&str> {
    let path = thread
        .worktree_path
        .as_deref()
        .ok_or_else(missing_checkout)?;
    if thread.worktree_branch.as_ref() != Some(&WorktreeEngine::thread_branch(&thread.thread_id)) {
        return Err(OllieError::Git("Thread worktree branch mismatch".into()));
    }
    Ok(path)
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
            let snapshots = self.turn_snapshots(thread_id, seq)?;
            let (Some(before), Some(after)) = (snapshots.pre, snapshots.post) else {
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

    pub(super) fn turn_snapshots(&self, thread_id: &str, seq: i64) -> OllieResult<TurnSnapshots> {
        let record = self
            .store
            .snapshot_record(thread_id, seq)?
            .ok_or_else(|| OllieError::NotFound(format!("turn seq {seq} on {thread_id}")))?;
        // Reconstruct only the two legal namespaces for this exact turn.
        // Never forward an arbitrary database ref to a workspace or SSH helper.
        let matches =
            |edit| {
                record.pre.as_ref().is_none_or(|r| {
                    r == &snapshot_ref_for(thread_id, seq, SnapshotPhase::Pre, edit)
                }) && record.post.as_ref().is_none_or(|r| {
                    r == &snapshot_ref_for(thread_id, seq, SnapshotPhase::Post, edit)
                })
            };
        let edit = if matches(None) {
            None
        } else if matches(Some(&record.turn_id)) {
            Some(record.turn_id)
        } else {
            return Err(OllieError::Git(format!(
                "Mismatched Git snapshot for turn {seq}"
            )));
        };
        Ok(TurnSnapshots {
            pre: record.pre,
            post: record.post,
            edit,
        })
    }

    pub async fn revert_thread_to_turn(
        &self,
        thread_id: &str,
        turn_seq: i64,
    ) -> OllieResult<ThreadRecord> {
        let mut lease = self.scheduler.exclusive(thread_id)?;
        if turn_seq < 0 {
            return Err(OllieError::InvalidInput("Invalid turn number".into()));
        }
        let thread = self.store.get_thread(thread_id)?;
        if let Some(ref project_id) = thread.project_id {
            let project = self.store.get_project(project_id)?;
            if let Some(ssh) = &project.ssh {
                self.ensure_ssh_writable(ssh, thread_id).await?;
                lease.lock_remote(&ssh.identity, isolated_path(&thread)?)?;
            }
            // Reviews have no files of their own. Keep their selected history
            // but restore the preceding writer's checkout.
            let writer = if turn_seq == 0 {
                0
            } else {
                self.store.turn_at(thread_id, turn_seq)?;
                self.store
                    .writer_at_or_before(thread_id, turn_seq)?
                    .ok_or_else(|| OllieError::Git("No writing turn to restore".into()))?
            };
            let seq = writer.max(1);
            let snapshots = self.turn_snapshots(thread_id, seq)?;
            let target = if writer == 0 {
                &snapshots.pre
            } else {
                &snapshots.post
            };
            if let Some(ssh) = &project.ssh {
                if target.is_none() {
                    return Err(OllieError::Git(format!(
                        "No matching snapshot for turn {turn_seq}"
                    )));
                }
                let latest_writer = self
                    .store
                    .writer_at_or_before(thread_id, i64::MAX)?
                    .ok_or_else(|| OllieError::Git("Missing latest writing turn".into()))?;
                let latest = self.turn_snapshots(thread_id, latest_writer)?;
                let latest_phase = if latest.post.is_some() {
                    SnapshotPhase::Post
                } else if latest.pre.is_some() {
                    SnapshotPhase::Pre
                } else {
                    return Err(OllieError::Git(
                        "No matching snapshot for latest writer".into(),
                    ));
                };
                let mut ws = remote::workspace(&project, &thread);
                snapshots.bind(&mut ws, seq);
                latest.bind(&mut ws, latest_writer);
                let request = Action::Revert {
                    turn_seq: writer,
                    latest_writer,
                    latest_phase,
                };
                lease.check()?;
                let reply = self.remote_worktree(ssh, ws, request).await?;
                if !matches!(reply, Reply::Reverted { turn_seq } if turn_seq == writer) {
                    return Err(invalid_reply());
                }
            } else {
                let workspace_dir = bound_workspace(&project, &thread)?
                    .ok_or_else(|| OllieError::Git("No worktree bound to this thread".into()))?;
                lease.lock_workspace(&workspace_dir)?;
                // Only projects that have genuinely never had Git snapshots may
                // rewind history alone. A missing worktree or snapshot is an error.
                if project.is_git_repo
                    || thread.worktree_path.is_some()
                    || target.is_some()
                    || is_git_repo(&workspace_dir).await
                {
                    let Some(expected) = target else {
                        return Err(OllieError::Git(format!(
                            "No matching snapshot for turn {turn_seq}. Files and history left unchanged."
                        )));
                    };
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
                    revert_to_snapshot(&workspace_dir, expected)
                        .await
                        .map_err(git_error)?;
                    invalidate_workspace_files_cache(&workspace_dir);
                }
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

    fn landing_target(&self, thread_id: &str) -> OllieResult<(Option<SshBinding>, Workspace)> {
        let thread = self.store.get_thread(thread_id)?;
        let project_id = thread.project_id.as_deref().ok_or_else(|| {
            OllieError::InvalidInput("standalone chat does not use a Git worktree".into())
        })?;
        let project = self.store.get_project(project_id)?;
        isolated_path(&thread)?;
        let ws = remote::workspace(&project, &thread);
        Ok((project.ssh, ws))
    }

    pub async fn preview_land_worktree(
        &self,
        thread_id: &str,
        target_branch: &str,
    ) -> OllieResult<LandingPreview> {
        let (ssh, ws) = self.landing_target(thread_id)?;
        if let Some(ssh) = ssh {
            let action = Action::PreviewLanding {
                target_branch: target_branch.into(),
            };
            return match self.remote_worktree(&ssh, ws, action).await? {
                Reply::Preview(plan)
                    if plan.diff.thread_id == thread_id && plan.target_branch == target_branch =>
                {
                    Ok(plan)
                }
                _ => Err(invalid_reply()),
            };
        }
        let wt = ws.worktree_path.ok_or_else(missing_checkout)?;
        ollie_workspace::preview_land_worktree(ws.repo_root, wt, thread_id, target_branch)
            .await
            .map_err(git_error)
    }

    pub async fn landing_file_patch(
        &self,
        thread_id: &str,
        base_ref: &str,
        head_ref: &str,
        path: &str,
        old_path: Option<&str>,
    ) -> OllieResult<String> {
        let (ssh, ws) = self.landing_target(thread_id)?;
        if let Some(ssh) = ssh {
            let action = Action::LandingPatch {
                base_ref: base_ref.into(),
                head_ref: head_ref.into(),
                path: path.into(),
                old_path: old_path.map(str::to_owned),
            };
            return match self.remote_worktree(&ssh, ws, action).await? {
                Reply::Patch(text) => Ok(text),
                _ => Err(invalid_reply()),
            };
        }
        ollie_workspace::landing_file_patch(
            Path::new(&ws.repo_root),
            thread_id,
            base_ref,
            head_ref,
            path,
            old_path,
        )
        .await
        .map_err(git_error)
    }

    pub async fn land_worktree(
        &self,
        thread_id: &str,
        request: &LandingRequest,
    ) -> OllieResult<LandWorktreeResult> {
        let mut lease = self.scheduler.exclusive(thread_id)?;
        let (ssh, ws) = self.landing_target(thread_id)?;
        let wt = ws.worktree_path.as_deref().ok_or_else(missing_checkout)?;
        let result = if let Some(ssh) = ssh {
            self.ensure_ssh_writable(&ssh, thread_id).await?;
            lease.lock_remote(&ssh.identity, wt)?;
            lease.lock_remote(&ssh.identity, &ws.repo_root)?;
            lease.check()?;
            let action = Action::Land(request.clone());
            match self.remote_worktree(&ssh, ws, action).await? {
                Reply::Landed(result)
                    if result.thread_id == thread_id
                        && result.target_branch == request.target_branch
                        && result.files_changed as usize == request.selected_paths.len()
                        && matches!(result.merged_commit.len(), 40 | 64)
                        && result.merged_commit.bytes().all(|c| c.is_ascii_hexdigit()) =>
                {
                    result
                }
                _ => return Err(invalid_reply()),
            }
        } else {
            let repo = Path::new(&ws.repo_root);
            let wt = Path::new(wt);
            lease.lock_workspace(wt)?;
            lease.lock_workspace(repo)?;
            let result = ws_land_worktree(repo, wt, thread_id, request)
                .await
                .map_err(git_error)?;
            invalidate_workspace_files_cache(repo);
            invalidate_workspace_files_cache(wt);
            result
        };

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

    /// Export only the worktree bound to this local thread. The caller cannot
    /// choose a file to overwrite or supply paths to a different repository.
    pub async fn export_thread_patch(&self, thread_id: &str) -> OllieResult<Option<PathBuf>> {
        let mut lease = self.scheduler.exclusive(thread_id)?;
        self.require_local_thread(thread_id)?;
        let thread = self.store.get_thread(thread_id)?;
        let (Some(id), Some(dir)) = (&thread.project_id, &thread.worktree_path) else {
            return Err(OllieError::InvalidInput(
                "No isolated worktree to export".into(),
            ));
        };
        let project = self.store.get_project(id)?;
        let root = Path::new(dir);
        lease.lock_workspace(root)?;
        validate_worktree(
            &project.repo_root_path,
            root,
            &WorktreeEngine::thread_branch(thread_id),
        )
        .await
        .map_err(git_error)?;
        let base = project
            .default_branch
            .ok_or_else(|| OllieError::Git("Missing project base branch".into()))?;
        let folder = self.paths.root().join("recovered").join("patches");
        fs::create_dir_all(&folder)?;
        let patch = tempfile::NamedTempFile::new_in(&folder)?;
        ollie_workspace::git::write_worktree_patch(root, &base, patch.reopen()?)
            .await
            .map_err(git_error)?;
        if patch.as_file().metadata()?.len() == 0 {
            return Ok(None);
        }
        patch.as_file().sync_all()?;
        let name = format!(
            "{}-{}.patch",
            sanitize_path_segment(thread_id),
            new_id("change")
        );
        let path = folder.join(name);
        patch.persist_noclobber(&path).map_err(|e| e.error)?;
        Ok(Some(path))
    }

    // The optional repository identifies a linked checkout that needs Git
    // validation before opening a new resource.
    fn workbench_location(
        &self,
        thread_id: Option<&str>,
        project_id: Option<&str>,
    ) -> OllieResult<(PathBuf, Option<String>)> {
        let project_id = project_id
            .filter(|id| !id.is_empty())
            .ok_or_else(|| OllieError::InvalidInput("Select a local project".into()))?;
        let project = self.store.get_project(project_id)?;
        if project.ssh.is_some() {
            return Err(OllieError::PermissionDenied(
                "Local workbench tools cannot access an SSH project".into(),
            ));
        }
        if let Some(id) = thread_id {
            let thread = self.store.get_thread(id)?;
            if thread.project_id.as_deref() != Some(project_id) {
                return Err(OllieError::PermissionDenied(
                    "Conversation does not belong to the selected project".into(),
                ));
            }
            let path = bound_workspace(&project, &thread)?.ok_or_else(missing_checkout)?;
            if thread.worktree_path.is_some() {
                isolated_path(&thread)?;
                return Ok((path, Some(project.repo_root_path)));
            }
            return Ok((path, None));
        }
        Ok((PathBuf::from(project.repo_root_path), None))
    }

    /// Compare an existing process's launch directory with the current binding
    /// without starting Git on keystrokes or task polls. Never use this to open
    /// new resources, which require full checkout validation below.
    pub fn workbench_binding(
        &self,
        thread_id: Option<&str>,
        project_id: &str,
    ) -> OllieResult<PathBuf> {
        let (dir, _) = self.workbench_location(thread_id, Some(project_id))?;
        Ok(dir.canonicalize()?)
    }

    /// Workbench IPC takes stored identifiers only. An explicit thread can never
    /// silently fall back to the primary checkout after a stale or invalid binding.
    pub async fn workbench_root(
        &self,
        thread_id: Option<&str>,
        project_id: Option<&str>,
    ) -> OllieResult<PathBuf> {
        let (dir, repo) = self.workbench_location(thread_id, project_id)?;
        if let (Some(repo), Some(id)) = (repo, thread_id) {
            validate_worktree(&repo, &dir, &WorktreeEngine::thread_branch(id))
                .await
                .map_err(git_error)?;
        }
        let path = tokio::fs::canonicalize(dir).await?;
        if !path.is_dir() {
            return Err(OllieError::InvalidInput(
                "Project directory is unavailable".into(),
            ));
        }
        Ok(path)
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
            .map_err(|e| {
                OllieError::Io(std::io::Error::other(format!(
                    "workspace file listing join error: {e}"
                )))
            })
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
}

fn get_or_load_workspace_files(root: &Path, ttl: Duration) -> Arc<Vec<(String, String)>> {
    let key = canonical_workspace_key(root);
    let now = Instant::now();
    {
        let mut cache = workspace_files_cache().lock();
        if let Some(entry) = cache.iter_mut().find(|entry| entry.canonical_root == key) {
            if now.saturating_duration_since(entry.fetched_at) < ttl {
                entry.last_used = now;
                return Arc::clone(&entry.files);
            }
        }
    }

    let mut raw = git_ls_files(root).unwrap_or_else(|| walk_local_files(root, 4, 2500));
    raw.sort();
    raw.dedup();
    let files = Arc::new(
        raw.into_iter()
            .map(|path| {
                let lower = path.to_lowercase();
                (path, lower)
            })
            .collect::<Vec<_>>(),
    );

    let inserted_at = Instant::now();
    let mut cache = workspace_files_cache().lock();
    cache.retain(|entry| {
        entry.canonical_root != key && inserted_at.saturating_duration_since(entry.fetched_at) < ttl
    });
    while cache.len() >= WORKSPACE_FILES_CACHE_MAX_ENTRIES {
        if let Some((evict_idx, _)) = cache
            .iter()
            .enumerate()
            .min_by_key(|(_, entry)| entry.last_used)
        {
            cache.swap_remove(evict_idx);
        } else {
            break;
        }
    }
    cache.push(WorkspaceFilesCacheEntry {
        canonical_root: key,
        files: Arc::clone(&files),
        fetched_at: inserted_at,
        last_used: inserted_at,
    });
    files
}

fn collect_workspace_files(root: &Path, query: &str, limit: usize) -> Vec<String> {
    collect_workspace_files_with_ttl(root, query, limit, WORKSPACE_FILES_CACHE_TTL)
}

fn collect_workspace_files_with_ttl(
    root: &Path,
    query: &str,
    limit: usize,
    ttl: Duration,
) -> Vec<String> {
    let files = get_or_load_workspace_files(root, ttl);

    if query.is_empty() {
        return files.iter().take(limit).map(|(p, _)| p.clone()).collect();
    }

    let mut scored: Vec<(i32, usize, &str)> = Vec::new();
    for (path, lower) in files.iter() {
        let basename = lower.rsplit('/').next().unwrap_or(lower.as_str());
        let score = if basename.starts_with(query) {
            0
        } else if basename.contains(query) {
            1
        } else if lower.contains(query) {
            2
        } else if is_subsequence(query, lower) {
            3
        } else {
            continue;
        };
        scored.push((score, path.len(), path.as_str()));
    }
    scored.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(b.2))
    });
    scored
        .into_iter()
        .take(limit)
        .map(|(_, _, p)| p.to_owned())
        .collect()
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn git_ls_files(root: &Path) -> Option<Vec<String>> {
    let mut cmd = std::process::Command::new("git");
    for var in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
    ] {
        cmd.env_remove(var);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .arg("-C")
        .arg(root)
        .args([
            "-c",
            "core.quotepath=false",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
        ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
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

#[cfg(test)]
mod workspace_files_cache_tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn workspace_files_cache_hits_invalidates_scores_and_bounds_entries() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("README.md"), "# Ollie\n").unwrap();
        std::fs::write(root.join("src/App.tsx"), "export {};\n").unwrap();
        std::fs::write(root.join("src/my_readme_helper.ts"), "export {};\n").unwrap();

        invalidate_workspace_files_cache(root);

        let initial = collect_workspace_files(root, "", 40);
        assert_eq!(
            initial,
            vec!["README.md", "src/App.tsx", "src/my_readme_helper.ts"]
        );

        // Scoring uses pre-lowercased paths: basename prefix ("README.md") beats
        // basename substring ("my_readme_helper.ts").
        let scored = collect_workspace_files(root, "read", 40);
        assert_eq!(scored, vec!["README.md", "src/my_readme_helper.ts"]);

        // Creating a new file within the TTL serves the cached list without rescanning.
        std::fs::write(root.join("src/AddedLater.ts"), "export {};\n").unwrap();
        let cached = collect_workspace_files(root, "addedlater", 40);
        assert!(
            cached.is_empty(),
            "expected cache hit before invalidation, got {cached:?}"
        );

        // Explicit invalidation forces a fresh scan on the next lookup.
        invalidate_workspace_files_cache(root);
        let refreshed = collect_workspace_files(root, "addedlater", 40);
        assert_eq!(refreshed, vec!["src/AddedLater.ts"]);

        // TTL expiry refreshes automatically.
        std::fs::write(root.join("src/AfterExpiry.ts"), "export {};\n").unwrap();
        let expired = collect_workspace_files_with_ttl(root, "afterexpiry", 40, Duration::ZERO);
        assert_eq!(expired, vec!["src/AfterExpiry.ts"]);

        // Bounded LRU eviction keeps at most WORKSPACE_FILES_CACHE_MAX_ENTRIES entries.
        let extra_dirs: Vec<TempDir> = (0..(WORKSPACE_FILES_CACHE_MAX_ENTRIES + 4))
            .map(|i| {
                let d = TempDir::new().unwrap();
                std::fs::write(d.path().join(format!("file_{i}.txt")), "x").unwrap();
                let listed = collect_workspace_files(d.path(), "", 10);
                assert_eq!(listed, vec![format!("file_{i}.txt")]);
                d
            })
            .collect();
        let cache_len = workspace_files_cache().lock().len();
        assert!(
            cache_len <= WORKSPACE_FILES_CACHE_MAX_ENTRIES,
            "cache exceeded max entries: {cache_len}"
        );
        for d in &extra_dirs {
            invalidate_workspace_files_cache(d.path());
        }
        invalidate_workspace_files_cache(root);
    }
}

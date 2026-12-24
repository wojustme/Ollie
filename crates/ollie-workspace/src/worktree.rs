//! Cross-platform Git worktree lifecycle management for Ollie Desktop threads.

use crate::git::{
    current_branch, current_head_sha, detect_default_branch, is_git_repo, local_branch_exists,
    rev_exists, run_git, run_git_allow_failure,
};
use crate::WorkspaceResult;
use ollie_core::WorktreePolicy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tracing::{debug, warn};

/// Prefix applied to all Ollie-managed worktree branches.
pub const OLLIE_BRANCH_PREFIX: &str = "ollie/";

/// Resolved workspace ready for agent execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedWorkspace {
    pub workspace_path: PathBuf,
    pub is_isolated: bool,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
}

/// Parsed entry from `git worktree list --porcelain`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeInfo {
    pub path: PathBuf,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub is_bare: bool,
    pub is_detached: bool,
    pub is_prunable: bool,
}

/// Summary of orphaned worktree garbage collection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeGcReport {
    pub removed_worktrees: Vec<PathBuf>,
    pub deleted_branches: Vec<String>,
    pub pruned: bool,
}

/// Stateless cross-platform Git worktree engine.
#[derive(Debug, Default, Clone, Copy)]
pub struct WorktreeEngine;

impl WorktreeEngine {
    pub fn new() -> Self {
        Self
    }

    /// Prepare a workspace for a thread according to the project's `WorktreePolicy`.
    ///
    /// - Returns `repo_root` directly (`is_isolated = false`) for `WorktreePolicy::SharedInPlace`,
    ///   non-Git directories, or Git repositories with an unborn `HEAD` (zero commits).
    /// - For `WorktreePolicy::IsolatedWorktree` on a Git repo with commits, creates (or reuses
    ///   idempotently) branch `ollie/<short_id>` at `<worktrees_base_dir>/<project_slug>/<short_id>`.
    pub async fn ensure_thread_worktree(
        repo_root: impl AsRef<Path>,
        worktrees_base_dir: impl AsRef<Path>,
        project_id: &str,
        thread_id: &str,
        policy: WorktreePolicy,
        base_branch: Option<&str>,
    ) -> WorkspaceResult<PreparedWorkspace> {
        let repo_root = repo_root.as_ref();
        let worktrees_base_dir = worktrees_base_dir.as_ref();

        if policy == WorktreePolicy::SharedInPlace || !is_git_repo(repo_root).await {
            let branch = if is_git_repo(repo_root).await {
                current_branch(repo_root).await?
            } else {
                None
            };
            return Ok(PreparedWorkspace {
                workspace_path: repo_root.to_path_buf(),
                is_isolated: false,
                branch,
                base_branch: base_branch.map(ToString::to_string),
            });
        }

        // Unborn HEAD (no commits yet) cannot spawn a linked worktree; gracefully fall back in-place.
        if current_head_sha(repo_root).await?.is_none() {
            debug!(
                repo = %repo_root.display(),
                thread_id,
                "repository has unborn HEAD; falling back to in-place workspace"
            );
            let branch = current_branch(repo_root).await?;
            return Ok(PreparedWorkspace {
                workspace_path: repo_root.to_path_buf(),
                is_isolated: false,
                branch,
                base_branch: base_branch.map(ToString::to_string),
            });
        }

        let project_slug = safe_slug(project_id, 32, "project");
        let short_id = safe_slug(thread_id, 16, "thread");
        let branch_name = format!("{OLLIE_BRANCH_PREFIX}{short_id}");
        let worktree_path = worktrees_base_dir.join(&project_slug).join(&short_id);

        let resolved_base = resolve_base_branch(repo_root, base_branch).await?;

        // Check existing registered worktrees for idempotent reuse.
        let existing = Self::list_worktrees(repo_root).await?;
        let target_norm = normalize_path(&worktree_path);

        for wt in &existing {
            let wt_norm = normalize_path(&wt.path);
            let same_path = wt_norm == target_norm;
            let same_branch = wt.branch.as_deref() == Some(branch_name.as_str());
            if (same_path || same_branch) && !wt.is_prunable && is_git_repo(&wt.path).await {
                let actual_branch = wt
                    .branch
                    .clone()
                    .or(current_branch(&wt.path).await?)
                    .or_else(|| Some(branch_name.clone()));
                return Ok(PreparedWorkspace {
                    workspace_path: wt.path.clone(),
                    is_isolated: true,
                    branch: actual_branch,
                    base_branch: resolved_base,
                });
            }
        }

        // Prune stale worktree admin metadata before creating a new one.
        let _ = run_git_allow_failure(repo_root, &["worktree", "prune"]).await;

        // Clean up a leftover broken directory at the target path if it is not a valid worktree.
        if worktree_path.exists() {
            let dot_git = worktree_path.join(".git");
            let is_empty = std::fs::read_dir(&worktree_path)
                .map(|mut d| d.next().is_none())
                .unwrap_or(false);
            if is_empty || dot_git.is_file() {
                let _ = tokio::fs::remove_dir_all(&worktree_path).await;
            }
        }

        if let Some(parent) = worktree_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let wt_path_str = worktree_path.to_string_lossy().into_owned();
        if local_branch_exists(repo_root, &branch_name).await? {
            run_git(repo_root, &["worktree", "add", &wt_path_str, &branch_name]).await?;
        } else {
            let start_point = resolved_base.as_deref().unwrap_or("HEAD");
            run_git(
                repo_root,
                &[
                    "worktree",
                    "add",
                    "-b",
                    &branch_name,
                    &wt_path_str,
                    start_point,
                ],
            )
            .await?;
        }

        Ok(PreparedWorkspace {
            workspace_path: worktree_path,
            is_isolated: true,
            branch: Some(branch_name),
            base_branch: resolved_base,
        })
    }

    /// Cleanly remove a thread's isolated worktree, prune worktree metadata,
    /// and delete its temporary `ollie/*` branch if safe.
    pub async fn remove_thread_worktree(
        repo_root: impl AsRef<Path>,
        worktree_path: impl AsRef<Path>,
        worktree_branch: Option<&str>,
    ) -> WorkspaceResult<()> {
        let repo_root = repo_root.as_ref();
        let worktree_path = worktree_path.as_ref();

        if !is_git_repo(repo_root).await {
            return Ok(());
        }

        // Never delete the main repository root itself.
        if normalize_path(repo_root) == normalize_path(worktree_path) {
            warn!(
                repo = %repo_root.display(),
                "refusing to remove main repository root as a thread worktree"
            );
            return Ok(());
        }

        let wt_str = worktree_path.to_string_lossy().into_owned();
        let rm_out =
            run_git_allow_failure(repo_root, &["worktree", "remove", "--force", &wt_str]).await?;
        if !rm_out.success {
            debug!(
                path = %worktree_path.display(),
                stderr = %rm_out.stderr.trim(),
                "git worktree remove returned non-zero; falling back to directory cleanup + prune"
            );
            if worktree_path.exists() {
                if let Err(err) = tokio::fs::remove_dir_all(worktree_path).await {
                    warn!(
                        path = %worktree_path.display(),
                        error = %err,
                        "failed to remove leftover worktree directory"
                    );
                }
            }
        }

        let _ = run_git_allow_failure(repo_root, &["worktree", "prune"]).await;

        if let Some(branch) = worktree_branch {
            if branch.starts_with(OLLIE_BRANCH_PREFIX)
                && local_branch_exists(repo_root, branch).await?
            {
                let active_wt = Self::list_worktrees(repo_root).await?;
                let still_checked_out = active_wt
                    .iter()
                    .any(|w| w.branch.as_deref() == Some(branch));
                if !still_checked_out {
                    let _ = run_git_allow_failure(repo_root, &["branch", "-D", branch]).await;
                }
            }
        }

        Ok(())
    }

    /// Prune stale worktrees and clean up orphaned Ollie-managed worktrees and `ollie/*` branches
    /// that are not present in `active_paths`.
    pub async fn gc_orphaned_worktrees(
        repo_root: impl AsRef<Path>,
        active_paths: &[PathBuf],
    ) -> WorkspaceResult<WorktreeGcReport> {
        let repo_root = repo_root.as_ref();
        let mut report = WorktreeGcReport::default();

        if !is_git_repo(repo_root).await {
            return Ok(report);
        }

        let prune_out = run_git_allow_failure(repo_root, &["worktree", "prune"]).await?;
        report.pruned = prune_out.success;

        let main_norm = normalize_path(repo_root);
        let active_set: HashSet<PathBuf> = active_paths.iter().map(|p| normalize_path(p)).collect();

        let worktrees = Self::list_worktrees(repo_root).await?;
        for wt in worktrees {
            let wt_norm = normalize_path(&wt.path);
            if wt_norm == main_norm {
                continue;
            }
            let is_ollie_branch = wt
                .branch
                .as_deref()
                .is_some_and(|b| b.starts_with(OLLIE_BRANCH_PREFIX));
            if !is_ollie_branch {
                continue;
            }
            if active_set.contains(&wt_norm) {
                continue;
            }

            Self::remove_thread_worktree(repo_root, &wt.path, wt.branch.as_deref()).await?;
            report.removed_worktrees.push(wt.path);
            if let Some(branch) = wt.branch {
                report.deleted_branches.push(branch);
            }
        }

        // Also delete any dangling `refs/heads/ollie/*` branches not attached to any remaining worktree.
        let remaining = Self::list_worktrees(repo_root).await?;
        let checked_out_branches: HashSet<String> = remaining
            .into_iter()
            .filter_map(|w| w.branch)
            .collect();

        let refs_out = run_git_allow_failure(
            repo_root,
            &[
                "for-each-ref",
                "--format=%(refname:short)",
                "refs/heads/ollie",
            ],
        )
        .await?;

        if refs_out.success {
            for line in refs_out.stdout.lines() {
                let branch = line.trim();
                if branch.is_empty()
                    || !branch.starts_with(OLLIE_BRANCH_PREFIX)
                    || checked_out_branches.contains(branch)
                {
                    continue;
                }
                let del = run_git_allow_failure(repo_root, &["branch", "-D", branch]).await?;
                if del.success && !report.deleted_branches.iter().any(|b| b == branch) {
                    report.deleted_branches.push(branch.to_string());
                }
            }
        }

        let _ = run_git_allow_failure(repo_root, &["worktree", "prune"]).await;
        Ok(report)
    }

    /// List all worktrees registered on `repo_root` by parsing `git worktree list --porcelain`.
    pub async fn list_worktrees(repo_root: impl AsRef<Path>) -> WorkspaceResult<Vec<WorktreeInfo>> {
        let repo_root = repo_root.as_ref();
        if !is_git_repo(repo_root).await {
            return Ok(Vec::new());
        }
        let out = run_git(repo_root, &["worktree", "list", "--porcelain"]).await?;
        Ok(parse_worktree_porcelain(&out.stdout))
    }
}

async fn resolve_base_branch(
    repo_root: &Path,
    requested: Option<&str>,
) -> WorkspaceResult<Option<String>> {
    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if rev_exists(repo_root, req).await? {
            return Ok(Some(req.to_string()));
        }
    }
    if let Some(default_branch) = detect_default_branch(repo_root).await? {
        if rev_exists(repo_root, &default_branch).await? {
            return Ok(Some(default_branch));
        }
    }
    current_branch(repo_root).await
}

/// Produce a deterministic, collision-resistant, cross-platform filesystem & git-ref safe slug.
pub(crate) fn safe_slug(raw: &str, max_len: usize, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }

    let is_already_clean = trimmed.len() <= max_len
        && !trimmed.starts_with('.')
        && !trimmed.ends_with('.')
        && !trimmed.contains("..")
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');

    if is_already_clean {
        return trimmed.to_ascii_lowercase();
    }

    let mut prefix = String::new();
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() {
            prefix.push(ch.to_ascii_lowercase());
        } else if (ch == '-' || ch == '_') && !prefix.ends_with('-') && !prefix.is_empty() {
            prefix.push('-');
        }
        if prefix.len() >= max_len.saturating_sub(9).max(4) {
            break;
        }
    }
    let prefix = prefix.trim_matches('-');
    let hash = hex::encode(Sha256::digest(trimmed.as_bytes()));
    let short_hash = &hash[..8];

    if prefix.is_empty() {
        format!("{fallback}-{short_hash}")
    } else {
        format!("{prefix}-{short_hash}")
    }
}

/// Canonicalize when the path exists so symlinks (e.g., macOS `/var` -> `/private/var`) match.
pub(crate) fn normalize_path(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return strip_windows_verbatim(canon);
    }
    if let Some(parent) = path.parent() {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            if let Some(name) = path.file_name() {
                return strip_windows_verbatim(canon_parent.join(name));
            }
        }
    }
    path.to_path_buf()
}

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn parse_worktree_porcelain(output: &str) -> Vec<WorktreeInfo> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeInfo> = None;

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            continue;
        }

        if let Some(path_str) = line.strip_prefix("worktree ") {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            current = Some(WorktreeInfo {
                path: PathBuf::from(path_str),
                head: None,
                branch: None,
                is_bare: false,
                is_detached: false,
                is_prunable: false,
            });
        } else if let Some(entry) = current.as_mut() {
            if let Some(head) = line.strip_prefix("HEAD ") {
                entry.head = Some(head.to_string());
            } else if let Some(branch_ref) = line.strip_prefix("branch ") {
                let short = branch_ref
                    .strip_prefix("refs/heads/")
                    .unwrap_or(branch_ref)
                    .to_string();
                entry.branch = Some(short);
            } else if line == "bare" {
                entry.is_bare = true;
            } else if line == "detached" {
                entry.is_detached = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                entry.is_prunable = true;
            }
        }
    }

    if let Some(entry) = current {
        entries.push(entry);
    }

    entries
}

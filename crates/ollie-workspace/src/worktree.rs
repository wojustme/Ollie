//! Cross-platform Git worktree lifecycle management for Ollie Desktop threads.

use crate::git::{
    current_branch, current_head_sha, detect_default_branch, is_git_repo, local_branch_exists,
    rev_exists, run_git, run_git_allow_failure, run_git_readonly,
};
use crate::{WorkspaceError, WorkspaceResult};
use ollie_core::WorktreePolicy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tracing::{debug, warn};

/// Prefix applied to all Ollie-managed worktree branches.
pub const OLLIE_BRANCH_PREFIX: &str = "ollie/";

/// Verify a linked worktree before any write. An old path might have been
/// replaced by a different repository or checked out onto another branch.
pub async fn validate_worktree(
    repo_root: impl AsRef<Path>,
    workspace_dir: impl AsRef<Path>,
    branch: &str,
) -> WorkspaceResult<()> {
    let root = repo_root.as_ref();
    let dir = workspace_dir.as_ref();
    let target = normalize_path(dir);
    let git_info = run_git(
        dir,
        &[
            "rev-parse",
            "--git-common-dir",
            "--show-toplevel",
            "--abbrev-ref",
            "HEAD",
        ],
    )
    .await?;
    let mut info = git_info.stdout.lines();
    // Older Git (including 2.20) lacks --path-format. Each --git-common-dir
    // result may be absolute or relative to its own command's working directory.
    let common = info.next().map(|path| normalize_path(&dir.join(path)));
    let top = info.next().map(Path::new).map(normalize_path);
    let checked_out = info.next();
    let repo_info = run_git(root, &["rev-parse", "--git-common-dir"]).await?;
    let expected = normalize_path(&root.join(repo_info.stdout.trim_end_matches(['\n', '\r'])));
    if common.as_ref() != Some(&expected)
        || top.as_ref() != Some(&target)
        || checked_out != Some(branch)
        || !branch.starts_with(OLLIE_BRANCH_PREFIX)
        || normalize_path(root) == target
        || !dir.join(".git").is_file()
        || !WorktreeEngine::list_worktrees(root)
            .await?
            .iter()
            .any(|wt| {
                !wt.is_prunable
                    && wt.branch.as_deref() == Some(branch)
                    && normalize_path(&wt.path) == target
            })
    {
        return Err(WorkspaceError::Other(format!(
            "Expected linked worktree for {branch} at {}. No files were changed.",
            dir.display()
        )));
    }
    Ok(())
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorktreeStatus {
    pub dirty: bool,
    pub unmerged: bool,
}

// A retained checkout outlives its SQLite row. Keep this marker outside the
// worktree so it never appears in diffs, commits or the user's Git configuration.
fn retained_marker(path: &Path) -> WorkspaceResult<PathBuf> {
    let name = path
        .file_name()
        .ok_or_else(|| WorkspaceError::Other("Missing worktree name".into()))?;
    Ok(path.with_file_name(format!(".retained-{}", name.to_string_lossy())))
}

/// Stateless cross-platform Git worktree engine.
#[derive(Debug, Default, Clone, Copy)]
pub struct WorktreeEngine;

impl WorktreeEngine {
    pub fn thread_branch(thread_id: &str) -> String {
        format!(
            "{OLLIE_BRANCH_PREFIX}{}",
            safe_slug(thread_id, 16, "thread")
        )
    }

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
        let branch_name = Self::thread_branch(thread_id);
        let worktree_path = worktrees_base_dir.join(&project_slug).join(&short_id);

        let resolved_base = resolve_base_branch(repo_root, base_branch).await?;

        // Check existing registered worktrees for idempotent reuse.
        let existing = Self::list_worktrees(repo_root).await?;
        let target_norm = normalize_path(&worktree_path);

        for wt in &existing {
            let wt_norm = normalize_path(&wt.path);
            let same_path = wt_norm == target_norm;
            let same_branch = wt.branch.as_deref() == Some(branch_name.as_str());
            if (same_path || same_branch) && !wt.is_prunable {
                if !same_path || !same_branch || !wt.path.join(".git").is_file() {
                    return Err(WorkspaceError::Other(format!(
                        "Worktree registration mismatch for {branch_name} at {}",
                        wt.path.display()
                    )));
                }
                validate_worktree(repo_root, &wt.path, &branch_name).await?;
                return Ok(PreparedWorkspace {
                    workspace_path: wt.path.clone(),
                    is_isolated: true,
                    branch: wt.branch.clone(),
                    base_branch: resolved_base,
                });
            }
        }

        // Prune stale worktree admin metadata before creating a new one.
        let _ = run_git_allow_failure(repo_root, &["worktree", "prune"]).await;

        // Let Git reject a non-empty unregistered path; it might contain edits.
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

    /// Save an explicit keep decision for GC. Only write under Ollie's own
    /// worktrees directory, even if the stored path has since been replaced.
    pub fn retain_thread_worktree(
        worktrees_base_dir: &Path,
        project_id: &str,
        thread_id: &str,
    ) -> WorkspaceResult<()> {
        let project_dir = worktrees_base_dir.join(safe_slug(project_id, 32, "project"));
        if !project_dir.try_exists()? {
            return Ok(());
        }
        if normalize_path(&project_dir).parent()
            != Some(normalize_path(worktrees_base_dir).as_path())
        {
            return Err(WorkspaceError::Other(
                "Unexpected worktree directory".into(),
            ));
        }
        let marker = retained_marker(&project_dir.join(safe_slug(thread_id, 16, "thread")))?;
        match std::fs::File::create_new(marker) {
            Ok(_) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    /// Include ignored files (e.g. local configuration) and submodule changes.
    /// A missing target branch or inaccessible checkout is never treated as safe.
    pub async fn inspect_thread_worktree(
        repo_root: &Path,
        worktree_path: &Path,
        branch: &str,
        default_branch: Option<&str>,
    ) -> WorkspaceResult<WorktreeStatus> {
        validate_worktree(repo_root, worktree_path, branch).await?;
        let lock_path =
            run_git_readonly(worktree_path, &["rev-parse", "--git-path", "locked"]).await?;
        if retained_marker(worktree_path)?.try_exists()?
            || worktree_path
                .join(lock_path.stdout.trim_end_matches(['\r', '\n']))
                .try_exists()?
        {
            return Err(WorkspaceError::Other(
                "Worktree is locked or retained".into(),
            ));
        }
        let target = match default_branch {
            Some(branch) => branch.to_owned(),
            None => detect_default_branch(repo_root).await?.ok_or_else(|| {
                WorkspaceError::InvalidReference("Cannot determine default branch".into())
            })?,
        };
        if target.starts_with(OLLIE_BRANCH_PREFIX) {
            return Err(WorkspaceError::InvalidReference(target));
        }
        // Both status and non-force worktree removal can miss local edits
        // hidden by assume-unchanged (lowercase tags) or skip-worktree (S).
        // Do not clear these user-owned flags to inspect the checkout.
        let tracked = run_git_readonly(worktree_path, &["ls-files", "-v", "-z"]).await?;
        if tracked.stdout_bytes.split(|b| *b == 0).any(|entry| {
            entry
                .first()
                .is_some_and(|tag| *tag == b'S' || tag.is_ascii_lowercase())
        }) {
            return Err(WorkspaceError::Other(
                "Cannot verify local edits hidden by Git index flags".into(),
            ));
        }
        let status = run_git_readonly(
            worktree_path,
            &[
                "status",
                "--porcelain",
                "--untracked-files=normal",
                "--ignored",
                "--ignore-submodules=none",
            ],
        )
        .await?;
        let base = format!("refs/heads/{target}");
        let head = format!("refs/heads/{branch}");
        let merged =
            run_git_allow_failure(repo_root, &["merge-base", "--is-ancestor", &head, &base])
                .await?;
        if !matches!(merged.status_code, Some(0 | 1)) {
            return Err(WorkspaceError::InvalidReference(base));
        }
        Ok(WorktreeStatus {
            dirty: !status.stdout_bytes.is_empty() || !status.stderr.is_empty(),
            unmerged: !merged.success,
        })
    }

    /// Never force removal, even when a prior preview showed a clean worktree.
    pub async fn remove_thread_worktree(
        repo_root: impl AsRef<Path>,
        worktree_path: impl AsRef<Path>,
        worktree_branch: Option<&str>,
    ) -> WorkspaceResult<()> {
        Self::remove_thread_worktree_against(repo_root, worktree_path, worktree_branch, None).await
    }

    /// Recheck against the same project branch used by the deletion preview.
    /// Orphan cleanup has no project record and uses repository detection.
    pub async fn remove_thread_worktree_against(
        repo_root: impl AsRef<Path>,
        worktree_path: impl AsRef<Path>,
        worktree_branch: Option<&str>,
        default_branch: Option<&str>,
    ) -> WorkspaceResult<()> {
        let repo_root = repo_root.as_ref();
        let worktree_path = worktree_path.as_ref();
        let branch = worktree_branch.unwrap_or_default();
        let status =
            Self::inspect_thread_worktree(repo_root, worktree_path, branch, default_branch).await?;
        if status.dirty || status.unmerged {
            return Err(WorkspaceError::Other(format!(
                "Worktree has local files or unmerged commits. Keep {}.",
                worktree_path.display()
            )));
        }
        run_git(
            repo_root,
            &["worktree", "remove", &worktree_path.to_string_lossy()],
        )
        .await?;
        // Git does a final merged check and protects branches in other worktrees.
        let result = run_git_allow_failure(repo_root, &["branch", "-d", branch]).await?;
        if !result.success {
            warn!(branch, "Keeping branch because Git declined safe deletion");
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

            if let Err(err) =
                Self::remove_thread_worktree(repo_root, &wt.path, wt.branch.as_deref()).await
            {
                debug!(error = %err, "Keeping protected or unverifiable worktree");
                continue;
            }
            report.removed_worktrees.push(wt.path);
            if let Some(branch) = wt.branch {
                if !local_branch_exists(repo_root, &branch).await? {
                    report.deleted_branches.push(branch);
                }
            }
        }

        // An unattached branch has no checkout to inspect or retention marker
        // to consult. Never infer that it can be deleted from its prefix alone.
        let _ = run_git_allow_failure(repo_root, &["worktree", "prune"]).await;
        Ok(report)
    }

    /// List all worktrees registered on `repo_root` by parsing `git worktree list --porcelain`.
    pub async fn list_worktrees(repo_root: impl AsRef<Path>) -> WorkspaceResult<Vec<WorktreeInfo>> {
        let repo_root = repo_root.as_ref();
        if !is_git_repo(repo_root).await {
            return Ok(Vec::new());
        }
        match run_git(repo_root, &["worktree", "list", "--porcelain", "-z"]).await {
            Ok(out) => Ok(parse_worktree_porcelain(&out.stdout, '\0')),
            // Git 2.20 reports a usage error for -z. Preserve NUL-delimited
            // paths on newer Git and never mask other failures (e.g. access).
            Err(WorkspaceError::GitCommandFailed {
                exit_code: Some(129),
                ..
            }) => {
                let out = run_git(
                    repo_root,
                    &[
                        "-c",
                        "core.quotepath=false",
                        "worktree",
                        "list",
                        "--porcelain",
                    ],
                )
                .await?;
                Ok(parse_worktree_porcelain(&out.stdout, '\n'))
            }
            Err(err) => Err(err),
        }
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

fn parse_worktree_porcelain(output: &str, separator: char) -> Vec<WorktreeInfo> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeInfo> = None;

    for line in output.split(separator) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_worktree_list_keeps_paths_and_branch_bindings() {
        let listing = "worktree /home/dev/项目 repo\nHEAD abc\nbranch refs/heads/main\n\n\
                       worktree /home/dev/linked repo\nHEAD def\nbranch refs/heads/ollie/thread\n\n";
        let legacy = parse_worktree_porcelain(listing, '\n');
        let modern = parse_worktree_porcelain(&listing.replace('\n', "\0"), '\0');
        assert_eq!(legacy, modern);
        assert_eq!(legacy.len(), 2);
        assert_eq!(legacy[0].path, Path::new("/home/dev/项目 repo"));
        assert_eq!(legacy[1].branch.as_deref(), Some("ollie/thread"));
    }

    #[test]
    fn nul_worktree_list_keeps_embedded_line_breaks() {
        let listing = "worktree /tmp/a\nworktree b\0HEAD abc\0branch refs/heads/main\0\0";
        let trees = parse_worktree_porcelain(listing, '\0');
        assert_eq!(trees.len(), 1);
        assert_eq!(trees[0].path, Path::new("/tmp/a\nworktree b"));
    }
}

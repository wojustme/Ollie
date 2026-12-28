//! Zero-copy Git hidden-ref snapshot, unified diff, revert, and worktree landing engine.
//!
//! Snapshots reuse a private `GIT_INDEX_FILE` per worktree to stage the
//! entire working tree (including untracked non-ignored files) and record a commit under
//! `refs/ollie/threads/<thread_id>/turns/<seq>/{pre,post}` without ever touching the
//! repository's real `.git/index`, staged files, or `HEAD`.

pub use crate::diff::{
    compute_diff, compute_diff_view, DiffView, MAX_FILE_PATCH_BYTES, MAX_FILE_PATCH_LINES,
    MAX_PATCH_LINE_BYTES, MAX_RAW_DIFF_BYTES,
};
use crate::git::{
    is_git_repo, probe_worktree, run_git, run_git_allow_failure, run_git_with_env,
    run_git_with_options, GitRunOptions,
};
use crate::index::SnapshotIndex;
pub use crate::landing::{land_worktree, landing_file_patch, preview_land_worktree};
use crate::recovery::{changes, resolve_tree, FileRecovery, RecoveryTrees};
use crate::worktree::safe_slug;
use crate::{WorkspaceError, WorkspaceResult};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::path::Path;

/// Turn snapshot boundary phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotPhase {
    Pre,
    Post,
}

impl SnapshotPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pre => "pre",
            Self::Post => "post",
        }
    }
}

/// Build the canonical hidden Git reference name for a thread turn snapshot.
pub fn snapshot_ref_name(thread_id: &str, turn_seq: i64, phase: SnapshotPhase) -> String {
    snapshot_ref_for(thread_id, turn_seq, phase, None)
}

/// Replacements reuse the visible sequence number but own a distinct pair of
/// refs. A cancelled preparation must never change a live turn's diff.
pub fn snapshot_ref_for(
    thread_id: &str,
    turn_seq: i64,
    phase: SnapshotPhase,
    edit: Option<&str>,
) -> String {
    let tid = safe_slug(thread_id, 48, "thread");
    let version = edit
        .map(|id| format!("edits/{}/", safe_slug(id, 48, "turn")))
        .unwrap_or_default();
    format!(
        "refs/ollie/threads/{tid}/turns/{turn_seq}/{version}{}",
        phase.as_str()
    )
}

fn thread_snapshots_prefix(thread_id: &str) -> String {
    let tid = safe_slug(thread_id, 48, "thread");
    format!("refs/ollie/threads/{tid}")
}

/// Capture a zero-copy hidden-ref snapshot of `workspace_dir` without modifying `.git/index` or `HEAD`.
///
/// Returns `Ok(None)` if `workspace_dir` is not a Git repository.
/// Returns `Ok(Some(ref_name))` on success.
pub async fn capture_snapshot(
    workspace_dir: impl AsRef<Path>,
    thread_id: &str,
    turn_seq: i64,
    phase: SnapshotPhase,
) -> WorkspaceResult<Option<String>> {
    capture_snapshot_for(workspace_dir, thread_id, turn_seq, phase, None).await
}

pub async fn capture_snapshot_for(
    workspace_dir: impl AsRef<Path>,
    thread_id: &str,
    turn_seq: i64,
    phase: SnapshotPhase,
    edit: Option<&str>,
) -> WorkspaceResult<Option<String>> {
    let workspace_dir = workspace_dir.as_ref();
    let Some(info) = probe_worktree(workspace_dir, false).await? else {
        return Ok(None);
    };

    let index = SnapshotIndex::acquire_in_git_dir(workspace_dir, &info.git_dir).await?;
    let tree_sha = index.write_tree().await?;
    let ref_name = snapshot_ref_for(thread_id, turn_seq, phase, edit);
    let message = format!(
        "ollie snapshot thread={thread_id} turn={turn_seq} phase={}",
        phase.as_str()
    );

    let commit_sha = commit_tree_with_parent(
        workspace_dir,
        &tree_sha,
        info.head_commit.as_deref(),
        &message,
    )
    .await?;
    let mut args = vec!["update-ref", "--no-deref", &ref_name, &commit_sha];
    if edit.is_some() {
        // Empty expected old value requests create-only semantics.
        args.push("");
    }
    run_git(workspace_dir, &args).await?;
    Ok(Some(ref_name))
}

/// Called only for a fresh edit ID whose database transaction did not publish
/// it. Check for a post snapshot in the same Git transaction as the deletion.
pub async fn discard_edit_pre(
    root: &Path,
    thread_id: &str,
    seq: i64,
    edit: &str,
) -> WorkspaceResult<()> {
    let pre = snapshot_ref_for(thread_id, seq, SnapshotPhase::Pre, Some(edit));
    let post = snapshot_ref_for(thread_id, seq, SnapshotPhase::Post, Some(edit));
    let commands = format!("verify {post}\ndelete {pre}\n");
    run_git_with_options(
        Some(root),
        &["update-ref", "--no-deref", "--stdin"],
        GitRunOptions {
            stdin_bytes: Some(commands.as_bytes()),
            ..GitRunOptions::default()
        },
    )
    .await?;
    Ok(())
}

pub(crate) async fn commit_tree_with_parent(
    workspace_dir: &Path,
    tree_sha: &str,
    parent_sha: Option<&str>,
    message: &str,
) -> WorkspaceResult<String> {
    let commit_envs = vec![
        ("GIT_AUTHOR_NAME", OsString::from("Ollie Snapshot")),
        ("GIT_AUTHOR_EMAIL", OsString::from("snapshot@ollie.local")),
        ("GIT_COMMITTER_NAME", OsString::from("Ollie Snapshot")),
        (
            "GIT_COMMITTER_EMAIL",
            OsString::from("snapshot@ollie.local"),
        ),
    ];

    let commit_out = if let Some(parent) = parent_sha {
        run_git_with_env(
            workspace_dir,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit-tree",
                tree_sha,
                "-p",
                parent,
                "-m",
                message,
            ],
            &commit_envs,
            false,
            false,
        )
        .await?
    } else {
        run_git_with_env(
            workspace_dir,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit-tree",
                tree_sha,
                "-m",
                message,
            ],
            &commit_envs,
            false,
            false,
        )
        .await?
    };

    Ok(commit_out.stdout.trim().to_string())
}

/// Restore tracked and non-ignored files with the private index. The real
/// index, including partial staging and conflicts, is never reset.
pub async fn revert_to_snapshot(
    workspace_dir: impl AsRef<Path>,
    snapshot_ref: &str,
) -> WorkspaceResult<()> {
    revert_to_snapshot_checked(workspace_dir, snapshot_ref, None).await
}

/// On SSH, require a known starting tree as well as a known destination.
/// Verify the snapshot under the same index guard as the two-tree checkout.
pub async fn revert_to_snapshot_checked(
    workspace_dir: impl AsRef<Path>,
    snapshot_ref: &str,
    expected_current: Option<&str>,
) -> WorkspaceResult<()> {
    recover_files(
        workspace_dir.as_ref(),
        snapshot_ref,
        expected_current,
        true,
        RecoveryMode::Internal,
    )
    .await
    .map(|_| ())
}

enum RecoveryMode<'a> {
    Preview,
    Apply(&'a RecoveryTrees),
    // For internal operations such as creating an isolated fork.
    Internal,
}

/// Omitting the reviewed trees always produces a read-only preview.
pub async fn review_recovery(
    root: &Path,
    snapshot_ref: &str,
    latest: Option<&str>,
    strict: bool,
    reviewed: Option<&RecoveryTrees>,
) -> WorkspaceResult<FileRecovery> {
    let mode = reviewed.map_or(RecoveryMode::Preview, RecoveryMode::Apply);
    recover_files(root, snapshot_ref, latest, strict, mode).await
}

async fn recover_files(
    root: &Path,
    snapshot_ref: &str,
    latest: Option<&str>,
    strict: bool,
    mode: RecoveryMode<'_>,
) -> WorkspaceResult<FileRecovery> {
    let info = probe_worktree(root, true)
        .await?
        .ok_or_else(|| WorkspaceError::NotAGitRepo(root.into()))?;
    let top = info
        .top_level
        .ok_or_else(|| WorkspaceError::NotAGitRepo(root.into()))?;
    if top.canonicalize()? != root.canonicalize()? {
        return Err(WorkspaceError::Other(
            "Revert requires the exact Git worktree root".into(),
        ));
    }
    let index = SnapshotIndex::acquire_in_git_dir(root, &info.git_dir).await?;
    let target_tree = resolve_tree(root, snapshot_ref).await?;
    let before = index.write_tree().await?;
    let latest_tree = match latest {
        Some(reference) if reference.starts_with("refs/ollie/threads/") => {
            match resolve_tree(root, reference).await {
                Ok(tree) => Some(tree),
                // Rescue commits outlive individual conversations and their
                // hidden refs. Their own tree and the current tree are pinned.
                Err(WorkspaceError::InvalidReference(_))
                    if snapshot_ref.starts_with("refs/ollie/rescue/") =>
                {
                    None
                }
                Err(err) => return Err(err),
            }
        }
        Some(reference) => return Err(WorkspaceError::InvalidReference(reference.into())),
        None => None,
    };
    let target = target_tree.as_str();
    let trees = RecoveryTrees {
        current: before.clone(),
        target: target_tree.clone(),
        latest: latest_tree.clone(),
        head: info.head_commit.clone(),
    };
    let mut result = FileRecovery {
        trees,
        changes: vec![],
        since_latest: vec![],
    };
    match mode {
        RecoveryMode::Preview => {
            result.changes = changes(&index, &before, target).await?;
            if let Some(last) = &latest_tree {
                result.since_latest = changes(&index, last, &before).await?;
            }
            return Ok(result);
        }
        RecoveryMode::Apply(stamp) if stamp != &result.trees => {
            return Err(WorkspaceError::Other(
                "Recovery preview expired. Review the updated files.".into(),
            ));
        }
        _ => {}
    }
    if before == target {
        return Ok(result);
    }
    if strict && latest_tree.is_some_and(|current| current != before) {
        return Err(WorkspaceError::Other(
            "The remote worktree has edits outside the latest snapshot. Save them before reverting.".into(),
        ));
    }

    // read-tree may silently replace an ignored path with a tracked one.
    // All paths outside the complete private index are protected, including
    // ignored directories and symlinks. Keep the checks byte-exact.
    let changes = index
        .run(&[
            "diff",
            "--raw",
            "--no-renames",
            "--no-ext-diff",
            "-z",
            &before,
            target,
            "--",
        ])
        .await?;
    let others = index
        .run(&["ls-files", "--others", "--directory", "-z"])
        .await?;
    let protected: std::collections::BTreeSet<&[u8]> = others
        .stdout_bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| s.strip_suffix(b"/").unwrap_or(s))
        .collect();
    let mut entries = changes.stdout_bytes.split(|&b| b == 0);
    while let Some(meta) = entries.next().filter(|s| !s.is_empty()) {
        let path = entries
            .next()
            .ok_or_else(|| WorkspaceError::Other("Incomplete revert plan".into()))?;
        let gitlink = meta.starts_with(b":160000 ") || meta.get(8..14) == Some(b"160000");
        let mut prefix = path.to_vec();
        prefix.push(b'/');
        let conflicts = protected.contains(path)
            || path
                .iter()
                .enumerate()
                .any(|(i, b)| *b == b'/' && protected.contains(&path[..i]))
            || protected
                .range(prefix.as_slice()..)
                .next()
                .is_some_and(|s| s.starts_with(&prefix));
        if gitlink || conflicts {
            return Err(WorkspaceError::Other(format!(
                "Revert would affect a nested repository or ignored path: {}",
                String::from_utf8_lossy(path)
            )));
        }
    }

    // Two-tree checkout handles file/directory changes and will refuse local
    // edits made after we captured the rescue tree. Never force the checkout.
    index
        .run(&[
            "read-tree",
            "--no-sparse-checkout",
            "-n",
            "-m",
            "-u",
            &before,
            target,
        ])
        .await?;
    let commit = commit_tree_with_parent(
        root,
        &before,
        info.head_commit.as_deref(),
        &format!("Ollie rescue before reverting to {snapshot_ref}"),
    )
    .await?;
    let rescue = format!("refs/ollie/rescue/{commit}");
    run_git(root, &["update-ref", "--no-deref", &rescue, &commit]).await?;
    tracing::info!(%rescue, "Saved pre-revert Git tree");
    let restore = async {
        index
            .run(&[
                "read-tree",
                "--no-sparse-checkout",
                "-m",
                "-u",
                &before,
                target,
            ])
            .await?;
        if index.write_tree().await? != target {
            return Err(WorkspaceError::Other(
                "Reverted tree differs from the requested snapshot".into(),
            ));
        }
        Ok(())
    }
    .await;
    restore
        .map(|_| result)
        .map_err(|err| WorkspaceError::Other(format!("{err}. Pre-revert files saved at {rescue}")))
}

/// Pin a fork's own snapshot pair. Both local and SSH checkouts start at the
/// original commit and restore the writer's files as uncommitted changes.
pub async fn fork_snapshot_worktree(
    root: &Path,
    worktrees_dir: &Path,
    project_id: &str,
    parent: &str,
    child: &str,
    seq: i64,
) -> WorkspaceResult<crate::PreparedWorkspace> {
    fork_snapshot_worktree_for(root, worktrees_dir, project_id, parent, child, seq, None).await
}

pub async fn fork_snapshot_worktree_for(
    root: &Path,
    worktrees_dir: &Path,
    project_id: &str,
    parent: &str,
    child: &str,
    seq: i64,
    edit: Option<&str>,
) -> WorkspaceResult<crate::PreparedWorkspace> {
    use crate::{current_head_sha, validate_worktree, WorktreeEngine};

    let branch = WorktreeEngine::thread_branch(child);
    if seq < 1 || crate::git::local_branch_exists(root, &branch).await? {
        return Err(WorkspaceError::Other(
            "Invalid or existing fork target".into(),
        ));
    }
    let pre = snapshot_ref_for(parent, seq, SnapshotPhase::Pre, edit);
    let post = snapshot_ref_for(parent, seq, SnapshotPhase::Post, edit);
    let resolve = |rev: String| async move {
        run_git(root, &["rev-parse", "--verify", &rev])
            .await
            .map(|out| out.stdout.trim().to_string())
    };
    let pre_id = resolve(format!("{pre}^{{commit}}")).await?;
    let post_id = resolve(format!("{post}^{{commit}}")).await?;
    let base = resolve(format!("{post_id}^1")).await?;
    let prepared = WorktreeEngine::ensure_thread_worktree(
        root,
        worktrees_dir,
        project_id,
        child,
        ollie_core::WorktreePolicy::IsolatedWorktree,
        Some(&base),
    )
    .await?;
    let path = &prepared.workspace_path;
    if !prepared.is_isolated
        || !path
            .canonicalize()?
            .starts_with(worktrees_dir.canonicalize()?)
    {
        return Err(WorkspaceError::Other("Cannot create isolated fork".into()));
    }
    validate_worktree(root, path, &branch).await?;
    if current_head_sha(path).await?.as_ref() != Some(&base)
        || !run_git(path, &["status", "--porcelain"])
            .await?
            .stdout
            .is_empty()
    {
        return Err(WorkspaceError::Other(
            "Unexpected state in the new worktree".into(),
        ));
    }
    let child_pre = snapshot_ref_name(child, seq, SnapshotPhase::Pre);
    let child_post = snapshot_ref_name(child, seq, SnapshotPhase::Post);
    let script = format!("create {child_pre} {pre_id}\ncreate {child_post} {post_id}\n");
    run_git_with_options(
        Some(root),
        &["update-ref", "--no-deref", "--stdin"],
        GitRunOptions {
            stdin_bytes: Some(script.as_bytes()),
            ..Default::default()
        },
    )
    .await?;
    revert_to_snapshot(path, &child_post).await?;
    Ok(prepared)
}

/// Delete all hidden snapshot references under `refs/ollie/threads/<thread_id>/*`.
///
/// Returns the number of snapshot refs removed.
pub async fn delete_thread_snapshots(
    repo_root: impl AsRef<Path>,
    thread_id: &str,
) -> WorkspaceResult<usize> {
    let repo_root = repo_root.as_ref();
    if !is_git_repo(repo_root).await {
        return Ok(0);
    }

    let prefix = thread_snapshots_prefix(thread_id);
    let list_out =
        run_git_allow_failure(repo_root, &["for-each-ref", "--format=%(refname)", &prefix]).await?;

    if !list_out.success {
        return Ok(0);
    }

    let refs: Vec<&str> = list_out
        .stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    if refs.is_empty() {
        return Ok(0);
    }

    let mut stdin_script = String::new();
    for r in &refs {
        stdin_script.push_str("delete ");
        stdin_script.push_str(r);
        stdin_script.push('\n');
    }

    run_git_with_options(
        Some(repo_root),
        &["update-ref", "--no-deref", "--stdin"],
        GitRunOptions {
            stdin_bytes: Some(stdin_script.as_bytes()),
            ..GitRunOptions::default()
        },
    )
    .await?;

    Ok(refs.len())
}

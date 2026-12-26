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
    current_branch, current_head_sha, detect_default_branch, fallback_identity_envs, is_git_repo,
    local_branch_exists, probe_worktree, run_git, run_git_allow_failure, run_git_with_env,
    run_git_with_options, GitRunOptions,
};
use crate::index::SnapshotIndex;
use crate::worktree::{safe_slug, validate_worktree};
use crate::{WorkspaceError, WorkspaceResult};
use ollie_core::LandWorktreeResult;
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
    let tid = safe_slug(thread_id, 48, "thread");
    format!(
        "refs/ollie/threads/{tid}/turns/{turn_seq}/{}",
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
    let workspace_dir = workspace_dir.as_ref();
    let Some(info) = probe_worktree(workspace_dir, false).await? else {
        return Ok(None);
    };

    let index = SnapshotIndex::acquire_in_git_dir(workspace_dir, &info.git_dir).await?;
    let tree_sha = index.write_tree().await?;
    let ref_name = snapshot_ref_name(thread_id, turn_seq, phase);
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
    run_git(
        workspace_dir,
        &["update-ref", "--no-deref", &ref_name, &commit_sha],
    )
    .await?;
    Ok(Some(ref_name))
}

async fn commit_tree_with_parent(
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
    let root = workspace_dir.as_ref();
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
    if !(snapshot_ref.starts_with("refs/ollie/threads/")
        || snapshot_ref.starts_with("refs/ollie/rescue/"))
        || !run_git_allow_failure(root, &["check-ref-format", snapshot_ref])
            .await?
            .success
    {
        return Err(WorkspaceError::InvalidReference(snapshot_ref.into()));
    }
    let index = SnapshotIndex::acquire_in_git_dir(root, &info.git_dir).await?;
    let rev = format!("{snapshot_ref}^{{tree}}");
    let out = run_git_allow_failure(root, &["rev-parse", "--verify", "--quiet", &rev]).await?;
    if !out.success {
        return Err(WorkspaceError::InvalidReference(snapshot_ref.into()));
    }
    let target = out.stdout.trim();
    let before = index.write_tree().await?;
    if before == target {
        return Ok(());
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
        .map_err(|err| WorkspaceError::Other(format!("{err}. Pre-revert files saved at {rescue}")))
}

/// Commit pending worktree changes (if any) and land them cleanly into `target_branch` in `repo_root`.
///
/// - Fast-forwards when possible; otherwise performs a clean merge.
/// - On conflict, aborts the merge cleanly and returns `WorkspaceError::MergeConflict`.
pub async fn land_worktree(
    repo_root: impl AsRef<Path>,
    worktree_dir: impl AsRef<Path>,
    thread_id: &str,
    target_branch: Option<&str>,
    commit_message: Option<&str>,
) -> WorkspaceResult<LandWorktreeResult> {
    let repo_root = repo_root.as_ref();
    let worktree_dir = worktree_dir.as_ref();

    if !is_git_repo(repo_root).await {
        return Err(WorkspaceError::NotAGitRepo(repo_root.to_path_buf()));
    }
    if !is_git_repo(worktree_dir).await {
        return Err(WorkspaceError::NotAGitRepo(worktree_dir.to_path_buf()));
    }

    let expected = crate::WorktreeEngine::thread_branch(thread_id);
    validate_worktree(repo_root, worktree_dir, &expected).await?;
    let resolved_target = match target_branch.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => b.to_string(),
        None => detect_default_branch(repo_root)
            .await?
            .or(current_branch(repo_root).await?)
            .ok_or_else(|| {
                WorkspaceError::InvalidReference(
                    "unable to determine target branch for landing".to_string(),
                )
            })?,
    };

    if !local_branch_exists(repo_root, &resolved_target).await? {
        return Err(WorkspaceError::InvalidReference(format!(
            "target branch '{resolved_target}' does not exist"
        )));
    }

    let target_ref = format!("refs/heads/{resolved_target}");
    let target_before_sha = run_git(repo_root, &["rev-parse", "--verify", &target_ref])
        .await?
        .stdout
        .trim()
        .to_string();

    let message = commit_message
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("Ollie: land thread {thread_id}"));

    // Step 1: Commit any pending changes in the worktree.
    let status_out = run_git(worktree_dir, &["status", "--porcelain"]).await?;
    if !status_out.stdout.trim().is_empty() {
        run_git(worktree_dir, &["add", "-A"]).await?;
        let has_staged = !run_git_allow_failure(worktree_dir, &["diff", "--cached", "--quiet"])
            .await?
            .success;
        if has_staged {
            let id_envs = fallback_identity_envs(worktree_dir).await;
            run_git_with_env(
                worktree_dir,
                &["-c", "commit.gpgsign=false", "commit", "-m", &message],
                &id_envs,
                false,
                false,
            )
            .await?;
        }
    }

    let source_sha = current_head_sha(worktree_dir).await?.ok_or_else(|| {
        WorkspaceError::InvalidReference("worktree has no commits to land".to_string())
    })?;

    let root_branch = current_branch(repo_root).await?;
    // Already up-to-date?
    if source_sha == target_before_sha {
        return Ok(LandWorktreeResult {
            thread_id: thread_id.to_string(),
            target_branch: resolved_target,
            merged_commit: target_before_sha,
            files_changed: 0,
        });
    }

    let is_ff = run_git_allow_failure(
        repo_root,
        &[
            "merge-base",
            "--is-ancestor",
            &target_before_sha,
            &source_sha,
        ],
    )
    .await?
    .success;

    let merged_commit = if root_branch.as_deref() == Some(resolved_target.as_str()) {
        // Target branch is checked out in repo_root: merge directly in repo_root so its working tree stays in sync.
        if is_ff {
            run_git(
                repo_root,
                &[
                    "-c",
                    "commit.gpgsign=false",
                    "merge",
                    "--ff-only",
                    &source_sha,
                ],
            )
            .await?;
        } else {
            let id_envs = fallback_identity_envs(repo_root).await;
            let merge_out = run_git_with_env(
                repo_root,
                &[
                    "-c",
                    "commit.gpgsign=false",
                    "merge",
                    "--no-edit",
                    "-m",
                    &message,
                    &source_sha,
                ],
                &id_envs,
                false,
                true,
            )
            .await?;

            if !merge_out.success {
                let conflict_files =
                    run_git_allow_failure(repo_root, &["diff", "--name-only", "--diff-filter=U"])
                        .await
                        .map(|o| o.stdout.trim().to_string())
                        .unwrap_or_default();

                // Always abort the failed merge so repo_root is never left in a conflicted state.
                let _ = run_git_allow_failure(repo_root, &["merge", "--abort"]).await;

                let details = if !conflict_files.is_empty() {
                    format!("conflicting files:\n{conflict_files}")
                } else {
                    let combined =
                        format!("{}\n{}", merge_out.stdout.trim(), merge_out.stderr.trim());
                    combined.trim().to_string()
                };

                return Err(WorkspaceError::MergeConflict {
                    target_branch: resolved_target,
                    details,
                });
            }
        }

        run_git(repo_root, &["rev-parse", "--verify", &target_ref])
            .await?
            .stdout
            .trim()
            .to_string()
    } else if is_ff {
        // Target branch is NOT checked out in repo_root and can fast-forward cleanly via update-ref.
        run_git(
            repo_root,
            &["update-ref", &target_ref, &source_sha, &target_before_sha],
        )
        .await?;
        source_sha.clone()
    } else {
        // Target branch is NOT checked out in repo_root and has diverged:
        // perform an in-memory 3-way merge using `git merge-tree --write-tree`.
        let mt_out = run_git_allow_failure(
            repo_root,
            &[
                "merge-tree",
                "--write-tree",
                &target_before_sha,
                &source_sha,
            ],
        )
        .await?;

        if !mt_out.success {
            let details = format!("{}\n{}", mt_out.stdout.trim(), mt_out.stderr.trim())
                .trim()
                .to_string();
            return Err(WorkspaceError::MergeConflict {
                target_branch: resolved_target,
                details,
            });
        }

        let merged_tree = mt_out
            .stdout
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                WorkspaceError::Other("git merge-tree returned no tree OID".to_string())
            })?
            .to_string();

        let id_envs = fallback_identity_envs(repo_root).await;
        let commit_out = run_git_with_env(
            repo_root,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit-tree",
                &merged_tree,
                "-p",
                &target_before_sha,
                "-p",
                &source_sha,
                "-m",
                &message,
            ],
            &id_envs,
            false,
            false,
        )
        .await?;
        let new_commit = commit_out.stdout.trim().to_string();

        run_git(
            repo_root,
            &["update-ref", &target_ref, &new_commit, &target_before_sha],
        )
        .await?;
        new_commit
    };

    let files_changed = count_changed_files(repo_root, &target_before_sha, &merged_commit).await?;

    Ok(LandWorktreeResult {
        thread_id: thread_id.to_string(),
        target_branch: resolved_target,
        merged_commit,
        files_changed,
    })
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

async fn count_changed_files(
    repo_root: &Path,
    from_sha: &str,
    to_sha: &str,
) -> WorkspaceResult<u32> {
    if from_sha == to_sha {
        return Ok(0);
    }
    let out = run_git_allow_failure(
        repo_root,
        &[
            "-c",
            "core.quotepath=false",
            "diff",
            "--name-only",
            "-z",
            from_sha,
            to_sha,
        ],
    )
    .await?;
    if !out.success {
        return Ok(0);
    }
    let count = parse_nul_paths(&out.stdout_bytes).len();
    Ok(u32::try_from(count).unwrap_or(u32::MAX))
}

fn parse_nul_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|chunk| !chunk.is_empty())
        .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
        .collect()
}

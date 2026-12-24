//! Zero-copy Git hidden-ref snapshot, unified diff, revert, and worktree landing engine.
//!
//! Snapshots use an ephemeral `GIT_INDEX_FILE` inside a `tempfile::TempDir` to stage the
//! entire working tree (including untracked non-ignored files) and record a commit under
//! `refs/ollie/threads/<thread_id>/turns/<seq>/{pre,post}` without ever touching the
//! repository's real `.git/index`, staged files, or `HEAD`.

use crate::git::{
    current_branch, current_head_sha, detect_default_branch, env_kv, fallback_identity_envs,
    is_git_repo, local_branch_exists, rev_exists, run_git, run_git_allow_failure,
    run_git_with_env, run_git_with_options, GitRunOptions,
};
use crate::worktree::{normalize_path, safe_slug};
use crate::{WorkspaceError, WorkspaceResult};
use ollie_core::{DiffFileEntry, DiffFileStatus, LandWorktreeResult, WorktreeDiffResponse};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

/// Git's built-in empty tree object SHA-1 (used when diffing an unborn repository).
const EMPTY_TREE_SHA: &str = "4b825dc642cb6eb9a060e54bf8d69288f1b904eb";

/// Cap per-file patch size to keep UI rendering at 60fps on giant generated/minified files.
pub const MAX_FILE_PATCH_BYTES: usize = 128 * 1024;
/// Cap per-file patch line count.
pub const MAX_FILE_PATCH_LINES: usize = 1_500;
/// Cap individual line length (protects against huge single-line minified bundles).
pub const MAX_PATCH_LINE_BYTES: usize = 2_000;
/// Cap total `raw_diff` string size.
pub const MAX_RAW_DIFF_BYTES: usize = 512 * 1024;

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

/// Write a Git tree object representing the full working tree (tracked + untracked non-ignored)
/// using a temporary `GIT_INDEX_FILE` so the user's real `.git/index` is never modified.
async fn write_ephemeral_working_tree(workspace_dir: &Path) -> WorkspaceResult<String> {
    let tmp_dir = tempfile::tempdir()?;
    let tmp_index = tmp_dir.path().join("index");
    let envs = vec![env_kv("GIT_INDEX_FILE", &tmp_index)];

    run_git_with_env(workspace_dir, &["add", "-A"], &envs, false, false).await?;
    let tree_out = run_git_with_env(workspace_dir, &["write-tree"], &envs, false, false).await?;
    let tree_sha = tree_out.stdout.trim().to_string();
    if tree_sha.is_empty() {
        return Ok(EMPTY_TREE_SHA.to_string());
    }
    Ok(tree_sha)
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
    if !is_git_repo(workspace_dir).await {
        return Ok(None);
    }

    let tree_sha = write_ephemeral_working_tree(workspace_dir).await?;
    let ref_name = snapshot_ref_name(thread_id, turn_seq, phase);
    let message = format!(
        "ollie snapshot thread={thread_id} turn={turn_seq} phase={}",
        phase.as_str()
    );

    let parent_sha = current_head_sha(workspace_dir).await?;
    let commit_envs = vec![
        ("GIT_AUTHOR_NAME", OsString::from("Ollie Snapshot")),
        ("GIT_AUTHOR_EMAIL", OsString::from("snapshot@ollie.local")),
        ("GIT_COMMITTER_NAME", OsString::from("Ollie Snapshot")),
        ("GIT_COMMITTER_EMAIL", OsString::from("snapshot@ollie.local")),
    ];

    let commit_out = if let Some(ref parent) = parent_sha {
        run_git_with_env(
            workspace_dir,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit-tree",
                &tree_sha,
                "-p",
                parent,
                "-m",
                &message,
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
                &tree_sha,
                "-m",
                &message,
            ],
            &commit_envs,
            false,
            false,
        )
        .await?
    };

    let commit_sha = commit_out.stdout.trim().to_string();
    run_git(workspace_dir, &["update-ref", &ref_name, &commit_sha]).await?;

    Ok(Some(ref_name))
}

/// Compute a structured unified diff between two references or against the live working tree.
///
/// - When both `base_ref` and `head_ref` are provided (e.g., `pre_snapshot_ref` and
///   `post_snapshot_ref`), diffs those exact commits/trees.
/// - When `head_ref` is `None`, snapshots the live working tree into an ephemeral tree object
///   (including untracked non-ignored files, without touching `.git/index`) and diffs against
///   `base_ref` (or `HEAD`, or the empty tree if `HEAD` is unborn).
pub async fn compute_diff(
    workspace_dir: impl AsRef<Path>,
    thread_id: &str,
    base_ref: Option<&str>,
    head_ref: Option<&str>,
) -> WorkspaceResult<WorktreeDiffResponse> {
    let workspace_dir = workspace_dir.as_ref();
    if !is_git_repo(workspace_dir).await {
        return Ok(WorktreeDiffResponse {
            thread_id: thread_id.to_string(),
            base_ref: base_ref.unwrap_or_default().to_string(),
            head_ref: head_ref.unwrap_or("WORKING_TREE").to_string(),
            files: Vec::new(),
            raw_diff: String::new(),
            total_additions: 0,
            total_deletions: 0,
        });
    }

    let (base_obj, base_label) = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => {
            if !rev_exists(workspace_dir, r).await? {
                return Err(WorkspaceError::InvalidReference(r.to_string()));
            }
            (r.to_string(), r.to_string())
        }
        None => match current_head_sha(workspace_dir).await? {
            Some(_) => ("HEAD".to_string(), "HEAD".to_string()),
            None => (EMPTY_TREE_SHA.to_string(), "EMPTY".to_string()),
        },
    };

    let (head_obj, head_label) = match head_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => {
            if !rev_exists(workspace_dir, r).await? {
                return Err(WorkspaceError::InvalidReference(r.to_string()));
            }
            (r.to_string(), r.to_string())
        }
        None => {
            let tree_sha = write_ephemeral_working_tree(workspace_dir).await?;
            (tree_sha, "WORKING_TREE".to_string())
        }
    };

    // 1. Authoritative file list & status (NUL-delimited, handles spaces & UTF-8 cleanly).
    let name_status_out = run_git_with_options(
        Some(workspace_dir),
        &[
            "-c",
            "core.quotepath=false",
            "diff",
            "--name-status",
            "-M",
            "-z",
            &base_obj,
            &head_obj,
        ],
        GitRunOptions {
            optional_locks_zero: true,
            ..GitRunOptions::default()
        },
    )
    .await?;

    let status_entries = parse_name_status_nul(&name_status_out.stdout_bytes);

    // 2. Unified diff patches.
    let diff_out = run_git_with_options(
        Some(workspace_dir),
        &[
            "-c",
            "core.quotepath=false",
            "diff",
            "-M",
            "--no-color",
            "--no-ext-diff",
            "--unified=3",
            &base_obj,
            &head_obj,
        ],
        GitRunOptions {
            optional_locks_zero: true,
            ..GitRunOptions::default()
        },
    )
    .await?;

    let (files, raw_diff, total_additions, total_deletions) =
        parse_unified_diff(&diff_out.stdout, &status_entries);

    Ok(WorktreeDiffResponse {
        thread_id: thread_id.to_string(),
        base_ref: base_label,
        head_ref: head_label,
        files,
        raw_diff,
        total_additions,
        total_deletions,
    })
}

/// Restore `workspace_dir` to the exact tree recorded in `snapshot_ref`.
///
/// Restores modified/deleted files and removes newly created non-ignored untracked files
/// without touching `.git` or moving `HEAD`.
pub async fn revert_to_snapshot(
    workspace_dir: impl AsRef<Path>,
    snapshot_ref: &str,
) -> WorkspaceResult<()> {
    let workspace_dir = workspace_dir.as_ref();
    if !is_git_repo(workspace_dir).await {
        return Err(WorkspaceError::NotAGitRepo(workspace_dir.to_path_buf()));
    }

    let tree_rev = format!("{snapshot_ref}^{{tree}}");
    let tree_out = run_git_allow_failure(
        workspace_dir,
        &["rev-parse", "--verify", "--quiet", &tree_rev],
    )
    .await?;
    if !tree_out.success {
        return Err(WorkspaceError::InvalidReference(snapshot_ref.to_string()));
    }
    let target_tree_sha = tree_out.stdout.trim().to_string();

    let tmp_dir = tempfile::tempdir()?;
    let current_index = tmp_dir.path().join("current.index");
    let target_index = tmp_dir.path().join("target.index");

    // 1. Collect all currently present non-ignored files in the working tree.
    let cur_envs = vec![env_kv("GIT_INDEX_FILE", &current_index)];
    run_git_with_env(workspace_dir, &["add", "-A"], &cur_envs, false, false).await?;
    let cur_ls = run_git_with_env(
        workspace_dir,
        &["-c", "core.quotepath=false", "ls-files", "-z"],
        &cur_envs,
        false,
        false,
    )
    .await?;
    let current_files = parse_nul_paths(&cur_ls.stdout_bytes);

    // 2. Read the target snapshot tree into a fresh temporary index.
    let tgt_envs = vec![env_kv("GIT_INDEX_FILE", &target_index)];
    run_git_with_env(
        workspace_dir,
        &["read-tree", &target_tree_sha],
        &tgt_envs,
        false,
        false,
    )
    .await?;
    let tgt_ls = run_git_with_env(
        workspace_dir,
        &["-c", "core.quotepath=false", "ls-files", "-z"],
        &tgt_envs,
        false,
        false,
    )
    .await?;
    let target_files: HashSet<String> = parse_nul_paths(&tgt_ls.stdout_bytes).into_iter().collect();

    // 3. Remove any files present now that did not exist in the target snapshot,
    //    pruning newly emptied directories without ever touching `.git`.
    for rel in &current_files {
        if target_files.contains(rel) {
            continue;
        }
        if let Some(abs) = safe_join_relative(workspace_dir, rel) {
            if abs.exists() || abs.symlink_metadata().is_ok() {
                if abs.is_dir() && !abs.is_symlink() {
                    let _ = tokio::fs::remove_dir_all(&abs).await;
                } else {
                    let _ = tokio::fs::remove_file(&abs).await;
                }
                prune_empty_parents(&abs, workspace_dir).await;
            }
        }
    }

    // 4. Materialize all files from the target snapshot index into the working tree.
    if !target_files.is_empty() {
        run_git_with_env(
            workspace_dir,
            &["checkout-index", "-a", "-f"],
            &tgt_envs,
            false,
            false,
        )
        .await?;
    }

    // 5. Reset the real index to match HEAD (if HEAD exists) so no phantom staged files linger
    //    from the reverted turn while leaving HEAD untouched.
    if current_head_sha(workspace_dir).await?.is_some() {
        let _ = run_git_allow_failure(workspace_dir, &["reset", "--mixed", "--quiet", "HEAD"]).await;
    }

    Ok(())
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

    // If working directly in-place on the target branch, the commit already landed on target_branch.
    let same_dir = normalize_path(repo_root) == normalize_path(worktree_dir);
    let root_branch = current_branch(repo_root).await?;
    if same_dir && root_branch.as_deref() == Some(resolved_target.as_str()) {
        let files_changed = count_changed_files(repo_root, &target_before_sha, &source_sha).await?;
        return Ok(LandWorktreeResult {
            thread_id: thread_id.to_string(),
            target_branch: resolved_target,
            merged_commit: source_sha,
            files_changed,
        });
    }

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
        &["merge-base", "--is-ancestor", &target_before_sha, &source_sha],
    )
    .await?
    .success;

    let merged_commit = if root_branch.as_deref() == Some(resolved_target.as_str()) {
        // Target branch is checked out in repo_root: merge directly in repo_root so its working tree stays in sync.
        if is_ff {
            run_git(
                repo_root,
                &["-c", "commit.gpgsign=false", "merge", "--ff-only", &source_sha],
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
                let conflict_files = run_git_allow_failure(
                    repo_root,
                    &["diff", "--name-only", "--diff-filter=U"],
                )
                .await
                .map(|o| o.stdout.trim().to_string())
                .unwrap_or_default();

                // Always abort the failed merge so repo_root is never left in a conflicted state.
                let _ = run_git_allow_failure(repo_root, &["merge", "--abort"]).await;

                let details = if !conflict_files.is_empty() {
                    format!("conflicting files:\n{conflict_files}")
                } else {
                    let combined = format!("{}\n{}", merge_out.stdout.trim(), merge_out.stderr.trim());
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
            &["merge-tree", "--write-tree", &target_before_sha, &source_sha],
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

    let files_changed =
        count_changed_files(repo_root, &target_before_sha, &merged_commit).await?;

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
    let list_out = run_git_allow_failure(
        repo_root,
        &["for-each-ref", "--format=%(refname)", &prefix],
    )
    .await?;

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
        &["update-ref", "--stdin"],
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
        &["-c", "core.quotepath=false", "diff", "--name-only", "-z", from_sha, to_sha],
    )
    .await?;
    if !out.success {
        return Ok(0);
    }
    let count = parse_nul_paths(&out.stdout_bytes).len();
    Ok(u32::try_from(count).unwrap_or(u32::MAX))
}

#[derive(Debug, Clone)]
struct NameStatusItem {
    status: DiffFileStatus,
    path: String,
    old_path: Option<String>,
}

fn parse_name_status_nul(bytes: &[u8]) -> Vec<NameStatusItem> {
    let tokens: Vec<String> = bytes
        .split(|&b| b == 0)
        .filter(|chunk| !chunk.is_empty())
        .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
        .collect();

    let mut items = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let code = &tokens[i];
        let first = code.chars().next().unwrap_or('M');
        match first {
            'R' | 'C' => {
                if i + 2 < tokens.len() {
                    let old_path = tokens[i + 1].clone();
                    let new_path = tokens[i + 2].clone();
                    items.push(NameStatusItem {
                        status: if first == 'R' {
                            DiffFileStatus::Renamed
                        } else {
                            DiffFileStatus::Added
                        },
                        path: new_path,
                        old_path: if first == 'R' { Some(old_path) } else { None },
                    });
                    i += 3;
                } else {
                    break;
                }
            }
            'A' => {
                if i + 1 < tokens.len() {
                    items.push(NameStatusItem {
                        status: DiffFileStatus::Added,
                        path: tokens[i + 1].clone(),
                        old_path: None,
                    });
                    i += 2;
                } else {
                    break;
                }
            }
            'D' => {
                if i + 1 < tokens.len() {
                    items.push(NameStatusItem {
                        status: DiffFileStatus::Deleted,
                        path: tokens[i + 1].clone(),
                        old_path: None,
                    });
                    i += 2;
                } else {
                    break;
                }
            }
            _ => {
                if i + 1 < tokens.len() {
                    items.push(NameStatusItem {
                        status: DiffFileStatus::Modified,
                        path: tokens[i + 1].clone(),
                        old_path: None,
                    });
                    i += 2;
                } else {
                    break;
                }
            }
        }
    }

    items
}

fn parse_unified_diff(
    raw_stdout: &str,
    status_items: &[NameStatusItem],
) -> (Vec<DiffFileEntry>, String, u32, u32) {
    let blocks = split_diff_blocks(raw_stdout);

    // Map each parsed block by its primary path for fast lookup.
    let mut parsed_blocks: Vec<ParsedBlock> = blocks.into_iter().map(parse_single_block).collect();
    let mut by_path: HashMap<String, usize> = HashMap::new();
    for (idx, b) in parsed_blocks.iter().enumerate() {
        if !b.path.is_empty() {
            by_path.insert(b.path.clone(), idx);
        }
    }

    let mut used = vec![false; parsed_blocks.len()];
    let mut files = Vec::new();
    let mut total_additions: u32 = 0;
    let mut total_deletions: u32 = 0;

    if !status_items.is_empty() {
        for (pos, item) in status_items.iter().enumerate() {
            let block_idx = by_path
                .get(&item.path)
                .copied()
                .filter(|&i| !used[i])
                .or_else(|| {
                    if pos < parsed_blocks.len() && !used[pos] {
                        Some(pos)
                    } else {
                        None
                    }
                });

            if let Some(idx) = block_idx {
                used[idx] = true;
                let block = &mut parsed_blocks[idx];
                total_additions = total_additions.saturating_add(block.additions);
                total_deletions = total_deletions.saturating_add(block.deletions);
                files.push(DiffFileEntry {
                    path: item.path.clone(),
                    old_path: item.old_path.clone(),
                    status: item.status,
                    additions: block.additions,
                    deletions: block.deletions,
                    patch: std::mem::take(&mut block.patch),
                });
            } else {
                files.push(DiffFileEntry {
                    path: item.path.clone(),
                    old_path: item.old_path.clone(),
                    status: item.status,
                    additions: 0,
                    deletions: 0,
                    patch: String::new(),
                });
            }
        }
    } else {
        for block in parsed_blocks {
            total_additions = total_additions.saturating_add(block.additions);
            total_deletions = total_deletions.saturating_add(block.deletions);
            files.push(DiffFileEntry {
                path: block.path,
                old_path: block.old_path,
                status: block.status,
                additions: block.additions,
                deletions: block.deletions,
                patch: block.patch,
            });
        }
    }

    // Build capped raw_diff for 60fps UI safety.
    let raw_diff = build_capped_raw_diff(&files);

    (files, raw_diff, total_additions, total_deletions)
}

fn split_diff_blocks(raw: &str) -> Vec<&str> {
    let mut starts = Vec::new();
    let bytes = raw.as_bytes();
    let needle = b"diff --git ";

    if bytes.starts_with(needle) {
        starts.push(0);
    }
    let mut search_from = 0;
    while let Some(pos) = raw[search_from..].find("\ndiff --git ") {
        let abs = search_from + pos + 1;
        starts.push(abs);
        search_from = abs + needle.len();
    }

    let mut blocks = Vec::with_capacity(starts.len());
    for (i, &start) in starts.iter().enumerate() {
        let end = starts.get(i + 1).copied().unwrap_or(raw.len());
        blocks.push(&raw[start..end]);
    }
    blocks
}

struct ParsedBlock {
    path: String,
    old_path: Option<String>,
    status: DiffFileStatus,
    additions: u32,
    deletions: u32,
    patch: String,
}

fn parse_single_block(block: &str) -> ParsedBlock {
    let mut status = DiffFileStatus::Modified;
    let mut old_path: Option<String> = None;
    let mut path = String::new();
    let mut rename_from: Option<String> = None;
    let mut rename_to: Option<String> = None;
    let mut additions: u32 = 0;
    let mut deletions: u32 = 0;
    let mut in_hunk = false;
    let mut is_binary = false;

    let mut patch = String::new();
    let mut patch_lines: usize = 0;
    let mut truncated = false;

    for raw_line in block.lines() {
        let line = raw_line.trim_end_matches('\r');

        if !in_hunk {
            if line.starts_with("new file mode ") {
                status = DiffFileStatus::Added;
            } else if line.starts_with("deleted file mode ") {
                status = DiffFileStatus::Deleted;
            } else if let Some(from) = line.strip_prefix("rename from ") {
                status = DiffFileStatus::Renamed;
                rename_from = Some(unquote_git_path(from));
            } else if let Some(to) = line.strip_prefix("rename to ") {
                status = DiffFileStatus::Renamed;
                rename_to = Some(unquote_git_path(to));
            } else if let Some(p) = line.strip_prefix("+++ ") {
                let cleaned = strip_diff_header_path(p);
                if cleaned != "/dev/null" && !cleaned.is_empty() {
                    path = cleaned;
                }
            } else if let Some(p) = line.strip_prefix("--- ") {
                let cleaned = strip_diff_header_path(p);
                if cleaned != "/dev/null" && !cleaned.is_empty() && path.is_empty() {
                    path = cleaned;
                }
            } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
                is_binary = true;
            } else if line.starts_with("@@ ") {
                in_hunk = true;
            }
        } else if line.starts_with("@@ ") {
            // Next hunk header
        } else if line.starts_with('+') {
            additions = additions.saturating_add(1);
        } else if line.starts_with('-') {
            deletions = deletions.saturating_add(1);
        }

        if !truncated {
            let safe_line = cap_line(line, MAX_PATCH_LINE_BYTES);
            let needed = safe_line.len() + usize::from(!patch.is_empty());
            if patch_lines >= MAX_FILE_PATCH_LINES || patch.len() + needed > MAX_FILE_PATCH_BYTES {
                truncated = true;
                patch.push_str("\n... [diff truncated for performance]");
            } else {
                if !patch.is_empty() {
                    patch.push('\n');
                }
                patch.push_str(&safe_line);
                patch_lines += 1;
            }
        }
    }

    if let (Some(from), Some(to)) = (rename_from, rename_to) {
        old_path = Some(from);
        path = to;
    }

    if path.is_empty() {
        if let Some(first_line) = block.lines().next() {
            if let Some((_, b_path)) = parse_diff_git_header(first_line) {
                path = b_path;
            }
        }
    }

    if is_binary {
        additions = 0;
        deletions = 0;
    }

    ParsedBlock {
        path,
        old_path,
        status,
        additions,
        deletions,
        patch,
    }
}

fn build_capped_raw_diff(files: &[DiffFileEntry]) -> String {
    let mut out = String::new();
    for file in files {
        if file.patch.is_empty() {
            continue;
        }
        let sep_len = usize::from(!out.is_empty());
        if out.len() + sep_len + file.patch.len() > MAX_RAW_DIFF_BYTES {
            let remaining = MAX_RAW_DIFF_BYTES.saturating_sub(out.len() + sep_len);
            if remaining > 64 {
                if !out.is_empty() {
                    out.push('\n');
                }
                let cut = floor_char_boundary(&file.patch, remaining);
                out.push_str(&file.patch[..cut]);
            }
            out.push_str("\n... [total diff truncated for performance]");
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&file.patch);
    }
    out
}

fn cap_line(line: &str, max_bytes: usize) -> String {
    if line.len() <= max_bytes {
        return line.to_string();
    }
    let cut = floor_char_boundary(line, max_bytes);
    format!("{}... [line truncated]", &line[..cut])
}

fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn strip_diff_header_path(raw: &str) -> String {
    // Git appends a trailing tab when paths contain spaces.
    let trimmed = raw.trim_end_matches('\t');
    let unquoted = unquote_git_path(trimmed);
    if let Some(rest) = unquoted.strip_prefix("a/").or_else(|| unquoted.strip_prefix("b/")) {
        rest.to_string()
    } else {
        unquoted
    }
}

fn parse_diff_git_header(line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix("diff --git ")?;
    if let Some(idx) = rest.find(" b/") {
        let a = rest[..idx].strip_prefix("a/").unwrap_or(&rest[..idx]);
        let b = &rest[idx + 3..];
        return Some((unquote_git_path(a), unquote_git_path(b)));
    }
    None
}

fn unquote_git_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some('\\') => out.push('\\'),
                    Some('"') => out.push('"'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        out
    } else {
        trimmed.to_string()
    }
}

fn parse_nul_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|chunk| !chunk.is_empty())
        .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
        .collect()
}

fn safe_join_relative(root: &Path, git_rel_path: &str) -> Option<PathBuf> {
    let mut joined = root.to_path_buf();
    for segment in git_rel_path.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || segment == ".git" {
            return None;
        }
        let seg_path = Path::new(segment);
        if seg_path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        {
            return None;
        }
        joined.push(segment);
    }
    Some(joined)
}

async fn prune_empty_parents(file_path: &Path, stop_at: &Path) {
    let stop_norm = normalize_path(stop_at);
    let mut current = file_path.parent();
    while let Some(dir) = current {
        if normalize_path(dir) == stop_norm {
            break;
        }
        if dir.file_name().is_some_and(|n| n == ".git") {
            break;
        }
        let is_empty = std::fs::read_dir(dir)
            .map(|mut d| d.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            break;
        }
        if tokio::fs::remove_dir(dir).await.is_err() {
            break;
        }
        current = dir.parent();
    }
}

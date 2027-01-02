//! Preview and land the *result* of a merge. A turn's diff never determines
//! what is committed. Preview writes only temporary indexes and Git objects.
use crate::git::{
    current_branch, current_head_sha, fallback_identity_envs, local_branch_exists, probe_worktree,
    run_git, run_git_allow_failure, run_git_with_env, run_git_with_options, GitRunOptions,
};
use crate::index::is_object_id;
use crate::snapshot::commit_tree_with_parent;
use crate::{
    compute_diff_view, validate_worktree, DiffView, WorkspaceError, WorkspaceResult, WorktreeEngine,
};
use ollie_core::{LandWorktreeResult, LandingPreview, LandingRequest};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;

fn stale() -> WorkspaceError {
    WorkspaceError::Other("Landing preview is stale. Refresh and review the changes again.".into())
}

/// Seed from the real index so tracked-but-ignored files, staged additions and
/// Git's own index settings match the behavior of a subsequent git add -A.
pub(crate) async fn staged_worktree_tree(root: &Path) -> WorkspaceResult<(String, String)> {
    let info = probe_worktree(root, false)
        .await?
        .ok_or_else(|| WorkspaceError::NotAGitRepo(root.into()))?;
    let tmp = tempfile::tempdir_in(&info.git_dir)?;
    let copy = tmp.path().join("index");
    match tokio::fs::copy(info.git_dir.join("index"), &copy).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    let env = [("GIT_INDEX_FILE", copy.into_os_string())];
    let write_tree = || async {
        run_git_with_env(root, &["write-tree"], &env, false, false)
            .await
            .map(|out| out.stdout.trim().to_owned())
    };
    // Refuse unresolved index entries before add could silently "resolve" them.
    let index = write_tree().await?;
    run_git_with_env(root, &["add", "-A"], &env, false, false).await?;
    Ok((index, write_tree().await?))
}

async fn target_state(repo: &Path, branch: &str) -> WorkspaceResult<(String, bool)> {
    if !local_branch_exists(repo, branch).await? {
        return Err(WorkspaceError::InvalidReference(format!(
            "target branch '{branch}' does not exist"
        )));
    }
    let checked_out = current_branch(repo).await?.as_deref() == Some(branch);
    if !checked_out
        && WorktreeEngine::list_worktrees(repo)
            .await?
            .iter()
            .any(|wt| wt.branch.as_deref() == Some(branch))
    {
        return Err(WorkspaceError::Other(format!(
            "Target branch '{branch}' is checked out in another worktree"
        )));
    }
    let id = run_git(
        repo,
        &["rev-parse", "--verify", &format!("refs/heads/{branch}")],
    )
    .await?;
    Ok((id.stdout.trim().into(), checked_out))
}

struct Plan {
    preview: LandingPreview,
    source_head: String,
    source_tree: String,
    fast_forward: bool,
    checked_out: bool,
}

/// A pending file may have three different versions (HEAD, index, and
/// disk). A whole-tree add would silently replace the user's staged copy.
/// Detect overlaps byte-for-byte, including renames, deletes and non-UTF8.
async fn staged_overlap(
    root: &Path,
    head: &str,
    index: &str,
    working: &str,
) -> WorkspaceResult<bool> {
    if index == head || index == working {
        return Ok(false);
    }
    let args = [
        "diff",
        "--ignore-submodules=none",
        "--no-renames",
        "--name-only",
        "-z",
    ];
    let staged = run_git(root, &[args.as_slice(), &[head, index, "--"]].concat()).await?;
    let remaining = run_git(root, &[args.as_slice(), &[index, working, "--"]].concat()).await?;
    let paths = staged
        .stdout_bytes
        .split(|b| *b == 0)
        .collect::<HashSet<_>>();
    Ok(remaining
        .stdout_bytes
        .split(|b| *b == 0)
        .any(|path| !path.is_empty() && paths.contains(path)))
}

async fn prepare(
    repo: &Path,
    worktree: &Path,
    thread: &str,
    branch: &str,
) -> WorkspaceResult<Plan> {
    let expected = WorktreeEngine::thread_branch(thread);
    validate_worktree(repo, worktree, &expected).await?;
    let (target, checked_out) = target_state(repo, branch).await?;
    let source_head = current_head_sha(worktree).await?.ok_or_else(stale)?;
    let (index, source_tree) = staged_worktree_tree(worktree).await?;
    let head_tree = run_git(worktree, &["rev-parse", &format!("{source_head}^{{tree}}")]).await?;
    let has_uncommitted = head_tree.stdout.trim() != source_tree;
    let preserve_source =
        staged_overlap(worktree, head_tree.stdout.trim(), &index, &source_tree).await?;
    let fast_forward = run_git_allow_failure(
        repo,
        &["merge-base", "--is-ancestor", &target, &source_head],
    )
    .await?
    .success;
    let merged = if fast_forward {
        source_tree.clone()
    } else {
        let source = if has_uncommitted {
            commit_tree_with_parent(
                worktree,
                &source_tree,
                Some(&source_head),
                "Ollie landing preview",
            )
            .await?
        } else {
            source_head.clone()
        };
        let out =
            run_git_allow_failure(repo, &["merge-tree", "--write-tree", &target, &source]).await?;
        if !out.success {
            let details = format!("{}\n{}", out.stdout.trim(), out.stderr.trim())
                .trim()
                .to_string();
            return Err(WorkspaceError::MergeConflict {
                target_branch: branch.into(),
                details,
            });
        }
        out.stdout
            .lines()
            .next()
            .filter(|s| is_object_id(s))
            .ok_or_else(stale)?
            .to_string()
    };
    let diff = compute_diff_view(
        repo,
        thread,
        Some(&target),
        Some(&merged),
        DiffView::Preview {
            preferred_path: None,
        },
    )
    .await?;
    // Exclude the temporary commit ID (its timestamp changes). Both parents,
    // source index, actual disk contents and resulting tree are bound instead.
    let mut digest = Sha256::new();
    digest.update(format!(
        "{thread}\0{branch}\0{target}\0{checked_out}\0{source_head}\0{index}\0{source_tree}\0{merged}"
    ));
    // Check results refer to positions in this exact list. Also bind order
    // and rename pairing, which can change with Git's diff configuration.
    for file in &diff.files {
        digest.update([0]);
        digest.update(file.path.as_bytes());
        digest.update([0]);
        digest.update(file.old_path.as_deref().unwrap_or_default().as_bytes());
    }
    let revision = hex::encode(digest.finalize());
    Ok(Plan {
        preview: LandingPreview {
            target_branch: branch.into(),
            revision,
            has_uncommitted,
            preserve_source,
            diff,
        },
        source_head,
        source_tree,
        fast_forward,
        checked_out,
    })
}

pub async fn preview_land_worktree(
    repo: impl AsRef<Path>,
    worktree: impl AsRef<Path>,
    thread: &str,
    branch: &str,
) -> WorkspaceResult<LandingPreview> {
    Ok(prepare(repo.as_ref(), worktree.as_ref(), thread, branch)
        .await?
        .preview)
}

/// Resolve exactly the two immutable trees shown in the modal. Never use a
/// moving branch ref or repeat the merge when switching between files.
pub async fn landing_file_patch(
    repo: &Path,
    thread: &str,
    base: &str,
    head: &str,
    path: &str,
    old_path: Option<&str>,
) -> WorkspaceResult<String> {
    if !is_object_id(base) || !is_object_id(head) {
        return Err(stale());
    }
    let mut diff = compute_diff_view(
        repo,
        thread,
        Some(base),
        Some(head),
        DiffView::File {
            path,
            old_path,
            head_ref: None,
        },
    )
    .await?;
    Ok(diff.files.pop().ok_or_else(stale)?.patch)
}

/// Apply only chosen paths to the target tree, never marking the entire
/// source history merged. Renames always include both sides.
async fn selected_tree(
    repo: &Path,
    preview: &LandingPreview,
    selected: &HashSet<&str>,
) -> WorkspaceResult<String> {
    let diff = &preview.diff;
    let mut paths = HashSet::new();
    for file in &diff.files {
        if selected.contains(file.path.as_str()) {
            paths.insert(file.path.as_str());
            if let Some(old) = file.old_path.as_deref() {
                paths.insert(old);
            }
        }
    }
    let mut input = Vec::new();
    for path in &paths {
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }
    let tmp = tempfile::tempdir()?;
    let env = [("GIT_INDEX_FILE", tmp.path().join("index").into_os_string())];
    run_git_with_env(repo, &["read-tree", &diff.base_ref], &env, false, false).await?;
    run_git_with_options(
        Some(repo),
        &[
            "--literal-pathspecs",
            "restore",
            "--staged",
            &format!("--source={}", diff.head_ref),
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        GitRunOptions {
            envs: &env,
            stdin_bytes: Some(&input),
            ..Default::default()
        },
    )
    .await?;
    let out = run_git_with_env(repo, &["write-tree"], &env, false, false).await?;
    let tree = out.stdout.trim();
    // A literal path can also be a directory. Reject file/directory swaps
    // that would silently bring along additional, unchecked descendants.
    let changed = run_git(
        repo,
        &[
            "diff",
            "--ignore-submodules=none",
            "--name-only",
            "--no-renames",
            "-z",
            &diff.base_ref,
            tree,
            "--",
        ],
    )
    .await?;
    for name in changed
        .stdout_bytes
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
    {
        if !std::str::from_utf8(name).is_ok_and(|p| paths.remove(p)) {
            return Err(WorkspaceError::Other(
                "Selection includes dependent paths. Review and select all related files.".into(),
            ));
        }
    }
    if !paths.is_empty() {
        return Err(stale());
    }
    Ok(tree.into())
}

fn validate_selection<'a>(
    preview: &LandingPreview,
    request: &'a LandingRequest,
) -> WorkspaceResult<(HashSet<&'a str>, bool)> {
    let diff = &preview.diff;
    let selected: HashSet<_> = request.selected_paths.iter().map(String::as_str).collect();
    if request.revision != preview.revision
        || selected.is_empty()
        || selected.len() != request.selected_paths.len()
        || diff
            .files
            .iter()
            .filter(|f| selected.contains(f.path.as_str()))
            .count()
            != selected.len()
    {
        return Err(stale());
    }
    let full = selected.len() == diff.files.len() && !preview.preserve_source;
    Ok((selected, full))
}

/// A disposable detached checkout. The temporary repository borrows Git
/// objects only. Its refs, index and configuration belong to this check,
/// and dropping it can never leave a registration in the real repository.
pub struct LandingCheckout {
    root: tempfile::TempDir,
    pub tree: String,
    pub selected_indices: Vec<usize>,
}

impl LandingCheckout {
    pub fn path(&self) -> &Path {
        self.root.path()
    }

    pub fn close(self) -> std::io::Result<()> {
        self.root.close()
    }
}

pub async fn prepare_landing_check(
    repo: &Path,
    worktree: &Path,
    thread: &str,
    request: &LandingRequest,
) -> WorkspaceResult<LandingCheckout> {
    let plan = prepare(repo, worktree, thread, &request.target_branch).await?;
    let (selected, full) = validate_selection(&plan.preview, request)?;
    let diff = &plan.preview.diff;
    let tree = if full {
        diff.head_ref.clone()
    } else {
        selected_tree(repo, &plan.preview, &selected).await?
    };
    let selected_indices = diff
        .files
        .iter()
        .enumerate()
        .filter_map(|(i, item)| selected.contains(item.path.as_str()).then_some(i))
        .collect();

    let objects = run_git(
        repo,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ],
    )
    .await?;
    let objects = std::str::from_utf8(&objects.stdout_bytes)
        .ok()
        .and_then(|line| line.strip_suffix('\n'))
        .filter(|line| !line.contains(['\n', '\r']) && Path::new(line).is_absolute())
        .ok_or_else(|| WorkspaceError::Other("Invalid Git object directory".into()))?;
    let root = tempfile::Builder::new().prefix("ollie-check-").tempdir()?;
    let format = if tree.len() == 64 { "sha256" } else { "sha1" };
    run_git(
        root.path(),
        &["init", "--template=", &format!("--object-format={format}")],
    )
    .await?;
    tokio::fs::write(
        root.path().join(".git/objects/info/alternates"),
        format!("{objects}\n"),
    )
    .await?;
    let commit = commit_tree_with_parent(
        root.path(),
        &tree,
        Some(&diff.base_ref),
        "Ollie landing check",
    )
    .await?;
    run_git(
        root.path(),
        &[
            "-c",
            "core.hooksPath=.git/no-hooks",
            "checkout",
            "--detach",
            &commit,
        ],
    )
    .await?;
    Ok(LandingCheckout {
        root,
        tree,
        selected_indices,
    })
}

/// Rebuild the plan under the engine's source and destination leases, validate
/// all choices before modifying either branch, and apply only the approved tree.
pub async fn land_worktree(
    repo: impl AsRef<Path>,
    worktree: impl AsRef<Path>,
    thread: &str,
    request: &LandingRequest,
) -> WorkspaceResult<LandWorktreeResult> {
    let repo = repo.as_ref();
    let worktree = worktree.as_ref();
    let branch = request.target_branch.as_str();
    let plan = prepare(repo, worktree, thread, branch).await?;
    let diff = &plan.preview.diff;
    let (selected, full) = validate_selection(&plan.preview, request)?;
    let message = request
        .commit_message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("Ollie: land thread {thread}"));
    let id_envs = fallback_identity_envs(repo).await;

    let mut source = plan.source_head;
    if full && plan.preview.has_uncommitted {
        run_git(worktree, &["add", "-A"]).await?;
        let staged = run_git(worktree, &["write-tree"]).await?;
        if staged.stdout.trim() != plan.source_tree
            || current_head_sha(worktree).await?.as_ref() != Some(&source)
        {
            return Err(stale());
        }
        run_git_with_env(
            worktree,
            &["-c", "commit.gpgsign=false", "commit", "-m", &message],
            &id_envs,
            false,
            false,
        )
        .await?;
        // Git hooks may have modified the commit. Do not move the target if
        // its tree or parent differs from what the user approved.
        let out = run_git(worktree, &["log", "-1", "--format=%H %T %P"]).await?;
        let fields: Vec<_> = out.stdout.split_whitespace().collect();
        if fields.len() != 3 || fields[1] != plan.source_tree || fields[2] != source {
            return Err(stale());
        }
        source = fields[0].to_owned();
    }

    let commit = if full && plan.fast_forward {
        source
    } else {
        let tree = if full {
            diff.head_ref.clone()
        } else {
            selected_tree(repo, &plan.preview, &selected).await?
        };
        let mut args = vec![
            "-c",
            "commit.gpgsign=false",
            "commit-tree",
            &tree,
            "-p",
            &diff.base_ref,
        ];
        if full {
            args.extend(["-p", &source]);
        }
        args.extend(["-m", &message]);
        run_git_with_env(repo, &args, &id_envs, false, false)
            .await?
            .stdout
            .trim()
            .into()
    };
    let (current, checked_out) = target_state(repo, branch).await?;
    if current != diff.base_ref || checked_out != plan.checked_out {
        return Err(stale());
    }
    if checked_out {
        // Only fast-forward to the precomputed result. A fresh implicit
        // three-way merge could incorporate changes absent from the preview.
        run_git(
            repo,
            &["merge", "--ff-only", "--no-overwrite-ignore", &commit],
        )
        .await?;
    } else {
        run_git(
            repo,
            &[
                "update-ref",
                &format!("refs/heads/{branch}"),
                &commit,
                &current,
            ],
        )
        .await?;
    }
    Ok(LandWorktreeResult {
        thread_id: thread.into(),
        target_branch: branch.into(),
        merged_commit: commit,
        files_changed: selected.len() as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn staged_worktree_tree_succeeds_on_unborn_repo_without_git_index() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        run_git(root, &["init", "--template="]).await.unwrap();
        let git_index = root.join(".git").join("index");
        assert!(!git_index.exists(), "fresh git init should not have .git/index");

        tokio::fs::write(root.join("hello.txt"), "world\n")
            .await
            .unwrap();

        let (index_tree, worktree_tree) = staged_worktree_tree(root).await.unwrap();
        assert!(is_object_id(&index_tree));
        assert!(is_object_id(&worktree_tree));
        assert_ne!(index_tree, worktree_tree);
        assert!(
            !git_index.exists(),
            "staging into temp index must not create .git/index"
        );
    }
}

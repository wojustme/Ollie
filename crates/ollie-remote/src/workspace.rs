//! Filesystem and Git operations are confined to the SSH endpoint.
use crate::Result;
use ollie_core::{WorktreeDiffResponse, WorktreePolicy};
use ollie_remote::{Directories, Directory, Prepared, Repository, View, Workspace};
use ollie_workspace::{
    compute_diff_view, current_head_sha, detect_default_branch, repo_top_level, run_git_readonly,
    validate_worktree, DiffView, SnapshotPhase, WorkspaceError, WorktreeEngine,
};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};

pub fn home() -> Result<PathBuf> {
    Ok(dirs::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or("No home directory")?
        .canonicalize()?)
}

fn path_text(path: &Path) -> Result<String> {
    let text = path.to_str().ok_or("Path is not UTF-8")?;
    if text.chars().any(char::is_control) {
        return Err("Control characters in path".into());
    }
    Ok(text.to_owned())
}

fn directory(path: &str) -> Result<PathBuf> {
    let path = match path {
        "" | "~" => home()?,
        _ if path.starts_with("~/") => home()?.join(&path[2..]),
        _ => PathBuf::from(path),
    };
    if !path.is_absolute() {
        return Err("Expected an absolute remote path".into());
    }
    let path = path.canonicalize()?;
    if !path.is_dir() {
        return Err("Not a directory".into());
    }
    Ok(path)
}

pub fn list(path: &str) -> Result<Directories> {
    let root = directory(path)?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in root.read_dir()? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with('.') || name.chars().any(char::is_control) || !entry.path().is_dir() {
            continue;
        }
        if entries.len() == 500 {
            truncated = true;
            break;
        }
        // The marker is only a hint in the picker. Inspect validates through Git.
        entries.push(Directory {
            name,
            is_git: entry.path().join(".git").exists(),
        });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Directories {
        path: path_text(&root)?,
        entries,
        truncated,
    })
}

async fn repository(path: &str) -> Result<PathBuf> {
    let root = directory(path)?;
    let top = repo_top_level(&root)
        .await?
        .ok_or("Select a Git repository")?;
    if root != top.canonicalize()? {
        return Err("Select the root of a Git repository".into());
    }
    if current_head_sha(&root).await?.is_none() {
        return Err("A remote Git repository needs at least one commit".into());
    }
    Ok(root)
}

pub async fn inspect(path: &str) -> Result<Repository> {
    let root = repository(path).await?;
    let default_branch = detect_default_branch(&root).await?;
    Ok(Repository {
        path: path_text(&root)?,
        default_branch,
    })
}

pub fn valid_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Invalid remote workspace identifier".into());
    }
    Ok(())
}

/// State files may contain private conversation output. Create directories as
/// the current user only, and reject symlinks in the state/worktree hierarchy.
pub fn private_dir(name: &str) -> Result<PathBuf> {
    let root = home()?;
    let dir = root.join(".ollie").join(name);
    let mut opts = fs::DirBuilder::new();
    opts.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        opts.mode(0o700);
    }
    opts.create(&dir)?;
    if dir.canonicalize()? != dir {
        return Err("Refusing symlink in remote Ollie data path".into());
    }
    Ok(dir)
}

pub fn lock_workspace(workspace: &Workspace) -> Result<File> {
    valid_id(&workspace.thread_id)?;
    let path = private_dir("remote/locks")?.join(format!("{}.lock", workspace.thread_id));
    if path.is_symlink() {
        return Err("Refusing symlink at remote workspace lock".into());
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    lock.try_lock()
        .map_err(|_| "Another turn is using this remote worktree")?;
    Ok(lock)
}

fn validate(workspace: &Workspace) -> Result<()> {
    valid_id(&workspace.thread_id)?;
    valid_id(&workspace.project_id)?;
    if workspace.snapshot_edits.len() > 2 {
        return Err("Too many snapshot versions".into());
    }
    for (&seq, edit) in &workspace.snapshot_edits {
        check_seq(seq)?;
        valid_id(edit)?;
        if edit.len() > 48 || edit.bytes().any(|b| b.is_ascii_uppercase()) {
            return Err("Invalid edit identifier".into());
        }
    }
    if workspace
        .default_branch
        .as_deref()
        .is_some_and(|b| b.starts_with('-') || b.chars().any(char::is_control))
    {
        return Err("Invalid default branch".into());
    }
    if !Path::new(&workspace.repo_root).is_absolute()
        || directory(&workspace.repo_root)? != Path::new(&workspace.repo_root)
    {
        return Err("Remote repository path changed".into());
    }
    Ok(())
}

pub async fn bound(workspace: &Workspace) -> Result<PathBuf> {
    validate(workspace)?;
    let path = workspace
        .worktree_path
        .as_deref()
        .ok_or("Remote worktree is missing")?;
    let root = directory(path)?;
    if root != Path::new(path) || !root.starts_with(private_dir("worktrees")?) {
        return Err("Unexpected remote worktree path".into());
    }
    let branch = WorktreeEngine::thread_branch(&workspace.thread_id);
    validate_worktree(&workspace.repo_root, &root, &branch).await?;
    Ok(root)
}

pub fn check_seq(seq: i64) -> Result<()> {
    if seq < 1 {
        return Err("Invalid turn sequence".into());
    }
    Ok(())
}

pub async fn prepare(mut workspace: Workspace, seq: i64) -> Result<Prepared> {
    check_seq(seq)?;
    validate(&workspace)?;
    let _lock = lock_workspace(&workspace)?;
    if workspace.worktree_path.is_none() {
        if seq != 1 {
            return Err("Missing existing remote worktree".into());
        }
        let root = repository(&workspace.repo_root).await?;
        let prepared = WorktreeEngine::ensure_thread_worktree(
            root,
            private_dir("worktrees")?,
            &workspace.project_id,
            &workspace.thread_id,
            WorktreePolicy::IsolatedWorktree,
            workspace.default_branch.as_deref(),
        )
        .await?;
        if !prepared.is_isolated {
            return Err("Cannot create isolated remote worktree".into());
        }
        workspace.worktree_path = Some(path_text(&prepared.workspace_path)?);
    }
    let root = bound(&workspace).await?;
    let thread = &workspace.thread_id;
    let edit = workspace.snapshot_edits.get(&seq).map(String::as_str);
    let pre_snapshot_ref = ollie_workspace::snapshot::capture_snapshot_for(
        &root,
        thread,
        seq,
        SnapshotPhase::Pre,
        edit,
    )
    .await?
    .ok_or("Cannot save pre-turn Git snapshot")?;
    Ok(Prepared {
        worktree_path: path_text(&root)?,
        worktree_branch: WorktreeEngine::thread_branch(thread),
        pre_snapshot_ref,
    })
}

pub async fn check_pre(root: &Path, workspace: &Workspace, seq: i64) -> Result<()> {
    check_seq(seq)?;
    let pre = workspace.snapshot_ref(seq, SnapshotPhase::Pre);
    run_git_readonly(root, &["rev-parse", "--verify", "--end-of-options", &pre]).await?;
    Ok(())
}

pub async fn diff(
    workspace: Workspace,
    seq: Option<i64>,
    view: View,
) -> Result<WorktreeDiffResponse> {
    let root = bound(&workspace).await?;
    let thread = &workspace.thread_id;
    let view = match &view {
        View::Full => DiffView::Full,
        View::Count { after_turn_seq } => DiffView::Count {
            after_turn_seq: *after_turn_seq,
        },
        View::Summary => DiffView::Summary,
        View::Preview { preferred_path } => DiffView::Preview {
            preferred_path: preferred_path.as_deref(),
        },
        View::SummaryWithOptions {
            preview,
            include_stats,
            head_ref,
        } => DiffView::SummaryWithOptions {
            preview: preview.as_ref().map(|p| p.as_deref()),
            include_stats: *include_stats,
            head_ref: head_ref.as_deref(),
        },
        View::File {
            path,
            old_path,
            head_ref,
        } => DiffView::File {
            path,
            old_path: old_path.as_deref(),
            head_ref: head_ref.as_deref(),
        },
    };
    if let Some(seq) = seq {
        check_seq(seq)?;
        let before = workspace.snapshot_ref(seq, SnapshotPhase::Pre);
        let after = workspace.snapshot_ref(seq, SnapshotPhase::Post);
        return Ok(compute_diff_view(&root, thread, Some(&before), Some(&after), view).await?);
    }
    let head = match view {
        DiffView::Count {
            after_turn_seq: Some(seq),
        } => {
            check_seq(seq)?;
            Some(workspace.snapshot_ref(seq, SnapshotPhase::Post))
        }
        _ => None,
    };
    // A missing branch (e.g. a detached HEAD checkout) uses the first
    // immutable pre-turn snapshot, never an empty or unrelated tree.
    let first = workspace.snapshot_ref(1, SnapshotPhase::Pre);
    let base = workspace.default_branch.as_deref().unwrap_or(&first);
    match compute_diff_view(&root, thread, Some(base), head.as_deref(), view).await {
        Err(WorkspaceError::InvalidReference(missing)) if missing == base && base != first => {
            Ok(compute_diff_view(&root, thread, Some(&first), head.as_deref(), view).await?)
        }
        other => Ok(other?),
    }
}

/// Keep endpoint-side locks across all Git steps of a mutation, even if the
/// desktop drops its connection and immediately opens another channel.
pub async fn operate(
    workspace: Workspace,
    action: ollie_remote::WorktreeAction,
) -> Result<ollie_remote::WorktreeReply> {
    use ollie_remote::{WorktreeAction as Action, WorktreeReply as Reply};
    use ollie_workspace::snapshot::{fork_snapshot_worktree_for, revert_to_snapshot_checked};

    let _lease = match &action {
        Action::PreviewLanding { .. } | Action::LandingPatch { .. } => None,
        _ => Some(lock_workspace(&workspace)?),
    };
    let worktree = bound(&workspace).await?;
    let repo = repository(&workspace.repo_root).await?;
    let thread = &workspace.thread_id;
    Ok(match action {
        Action::ListRescues => {
            Reply::Rescues(ollie_workspace::recovery::list_rescues(&worktree).await?)
        }
        Action::ReviewRecovery(request) => Reply::Recovery(Box::new(
            workspace.review_recovery(&worktree, &request, true).await?,
        )),
        Action::DiscardEditPre { seq } => {
            let id = workspace
                .snapshot_edits
                .get(&seq)
                .ok_or("Missing edit ID")?;
            if crate::turns::marker(id)?.try_exists()? {
                return Err("Cannot discard a dispatched edit".into());
            }
            ollie_workspace::snapshot::discard_edit_pre(&worktree, thread, seq, id).await?;
            Reply::DiscardedEditPre
        }
        Action::Revert {
            turn_seq,
            latest_writer,
            latest_phase,
        } => {
            check_seq(latest_writer)?;
            if turn_seq < 0 || turn_seq > latest_writer {
                return Err("Invalid remote revert point".into());
            }
            let phase = if turn_seq == 0 {
                SnapshotPhase::Pre
            } else {
                SnapshotPhase::Post
            };
            let target = workspace.snapshot_ref(turn_seq.max(1), phase);
            let current = workspace.snapshot_ref(latest_writer, latest_phase);
            revert_to_snapshot_checked(&worktree, &target, Some(&current)).await?;
            Reply::Reverted { turn_seq }
        }
        Action::Fork {
            child_id,
            writer_seq,
        } => {
            check_seq(writer_seq)?;
            valid_id(&child_id)?;
            let mut child = Workspace {
                thread_id: child_id.clone(),
                worktree_path: None,
                snapshot_edits: Default::default(),
                ..workspace.clone()
            };
            let _child_lease = lock_workspace(&child)?;
            let prepared = fork_snapshot_worktree_for(
                &repo,
                &private_dir("worktrees")?,
                &workspace.project_id,
                thread,
                &child_id,
                writer_seq,
                workspace
                    .snapshot_edits
                    .get(&writer_seq)
                    .map(String::as_str),
            )
            .await?;
            child.worktree_path = Some(path_text(&prepared.workspace_path)?);
            Reply::Forked {
                child_id,
                worktree_path: path_text(&bound(&child).await?)?,
            }
        }
        Action::PreviewLanding { target_branch } => Reply::Preview(
            ollie_workspace::preview_land_worktree(&repo, &worktree, thread, &target_branch)
                .await?,
        ),
        Action::LandingPatch {
            base_ref,
            head_ref,
            path,
            old_path,
        } => Reply::Patch(
            ollie_workspace::landing_file_patch(
                &repo,
                thread,
                &base_ref,
                &head_ref,
                &path,
                old_path.as_deref(),
            )
            .await?,
        ),
        Action::Land(request) => {
            // A second project or desktop can point at the same destination.
            // The directory lock covers all helpers targeting this repository.
            let destination = File::open(&repo)?;
            destination
                .try_lock()
                .map_err(|_| "Another operation is using the destination repository")?;
            Reply::Landed(ollie_workspace::land_worktree(&repo, &worktree, thread, &request).await?)
        }
    })
}

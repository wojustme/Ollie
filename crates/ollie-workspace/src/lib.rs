//! Cross-platform Git worktree and hidden-ref snapshot engine for Ollie Desktop.

mod diff;
pub mod files;
pub mod git;
mod index;
mod landing;
pub mod recovery;
pub mod snapshot;
pub mod worktree;

use std::path::PathBuf;
use thiserror::Error;

/// Unified error type for `ollie-workspace` operations.
#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("git command failed (`git {args}`, exit {exit_code:?}): {stderr}")]
    GitCommandFailed {
        args: String,
        exit_code: Option<i32>,
        stderr: String,
    },

    #[error("path is not a git repository: {0}")]
    NotAGitRepo(PathBuf),

    #[error("invalid git reference: {0}")]
    InvalidReference(String),

    #[error("merge conflict while landing into branch '{target_branch}': {details}")]
    MergeConflict {
        target_branch: String,
        details: String,
    },

    #[error("{0}")]
    Other(String),
}

/// Convenient result alias for `ollie-workspace`.
pub type WorkspaceResult<T> = Result<T, WorkspaceError>;

pub use git::{
    create_pull_request, current_branch, current_head_sha, detect_default_branch, git_version,
    is_git_repo, list_branches, push_branch, repo_top_level, run_git, run_git_allow_failure,
    run_git_readonly, GitBranchesInfo, GitOutput, GitPushResult, PullRequestResult,
};
pub use landing::{prepare_landing_check, LandingCheckout};
pub use snapshot::{
    capture_snapshot, compute_diff, compute_diff_view, delete_thread_snapshots, land_worktree,
    landing_file_patch, preview_land_worktree,
    revert_to_snapshot, snapshot_ref_name, DiffView, SnapshotPhase, MAX_FILE_PATCH_BYTES,
    MAX_FILE_PATCH_LINES, MAX_PATCH_LINE_BYTES, MAX_RAW_DIFF_BYTES,
};
pub use worktree::{
    validate_worktree, PreparedWorkspace, WorktreeEngine, WorktreeGcReport, WorktreeInfo,
    OLLIE_BRANCH_PREFIX,
};

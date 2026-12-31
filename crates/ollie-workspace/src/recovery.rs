//! Resolve only immutable Ollie destinations. Preview and checkout use the
//! same private index, including untracked, non-ignored files.
use crate::index::{is_object_id, SnapshotIndex};
use crate::{repo_top_level, run_git, run_git_allow_failure, WorkspaceError, WorkspaceResult};
use serde::{Deserialize, Serialize};
use std::path::Path;

const RESCUE_PREFIX: &str = "refs/ollie/rescue/";

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryTrees {
    pub current: String,
    pub target: String,
    pub latest: Option<String>,
    pub head: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryChange {
    pub status: String,
    pub path: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRecovery {
    pub trees: RecoveryTrees,
    pub changes: Vec<RecoveryChange>,
    pub since_latest: Vec<RecoveryChange>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rescue {
    pub commit: String,
    pub created_at: i64,
    pub destination: String,
}

pub fn rescue_ref(commit: &str) -> WorkspaceResult<String> {
    if !is_object_id(commit) {
        return Err(WorkspaceError::InvalidReference(commit.into()));
    }
    Ok(format!("{RESCUE_PREFIX}{commit}"))
}

pub async fn list_rescues(root: &Path) -> WorkspaceResult<Vec<Rescue>> {
    let top = repo_top_level(root)
        .await?
        .ok_or_else(|| WorkspaceError::NotAGitRepo(root.into()))?;
    if top.canonicalize()? != root.canonicalize()? {
        return Err(WorkspaceError::Other(
            "Recovery requires the exact Git worktree root".into(),
        ));
    }
    matching_rescues(root, RESCUE_PREFIX).await
}

async fn matching_rescues(root: &Path, pattern: &str) -> WorkspaceResult<Vec<Rescue>> {
    let refs = run_git(
        root,
        &[
            "for-each-ref",
            "--sort=-creatordate",
            "--format=%(refname)%00%(objectname)%00%(creatordate:unix)%00%(subject)",
            pattern,
        ],
    )
    .await?;
    Ok(refs
        .stdout
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(4, '\0');
            let name = fields.next()?;
            let commit = fields.next()?;
            if name != rescue_ref(commit).ok()? {
                return None;
            }
            let created_at = fields.next()?.parse().ok()?;
            let destination = fields
                .next()?
                .strip_prefix("Ollie rescue before reverting to ")?;
            Some(Rescue {
                commit: commit.into(),
                created_at,
                destination: destination.into(),
            })
        })
        .collect())
}

pub(crate) async fn resolve_tree(root: &Path, reference: &str) -> WorkspaceResult<String> {
    let invalid = || WorkspaceError::InvalidReference(reference.into());
    if let Some(id) = reference.strip_prefix(RESCUE_PREFIX) {
        // A ref can be retargeted outside Ollie. Never silently follow a
        // different commit from the one the user selected.
        rescue_ref(id)?;
        if !matching_rescues(root, reference)
            .await?
            .iter()
            .any(|r| r.commit == id)
        {
            return Err(invalid());
        }
        return Ok(
            run_git(root, &["rev-parse", "--verify", &format!("{id}^{{tree}}")])
                .await?
                .stdout
                .trim()
                .into(),
        );
    }
    if !reference.starts_with("refs/ollie/threads/")
        || !run_git_allow_failure(root, &["check-ref-format", reference])
            .await?
            .success
    {
        return Err(invalid());
    }
    let out = run_git_allow_failure(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{reference}^{{tree}}"),
        ],
    )
    .await?;
    if !out.success {
        return Err(invalid());
    }
    Ok(out.stdout.trim().into())
}

pub(crate) async fn changes(
    index: &SnapshotIndex<'_>,
    from: &str,
    to: &str,
) -> WorkspaceResult<Vec<RecoveryChange>> {
    if from == to {
        return Ok(Vec::new());
    }
    let diff = index
        .run(&[
            "diff",
            "--name-status",
            "--no-renames",
            "--no-ext-diff",
            "-z",
            from,
            to,
            "--",
        ])
        .await?;
    // Do not present a lossy or incomplete list and then authorize checkout.
    let bytes = std::str::from_utf8(&diff.stdout_bytes)
        .map_err(|_| WorkspaceError::Other("Cannot preview a non-UTF-8 Git path".into()))?;
    let mut parts = bytes.split_terminator('\0');
    let mut result = Vec::new();
    while let Some(status) = parts.next() {
        let path = parts
            .next()
            .ok_or_else(|| WorkspaceError::Other("Incomplete Git recovery preview".into()))?;
        result.push(RecoveryChange {
            status: status.into(),
            path: path.into(),
        });
    }
    Ok(result)
}

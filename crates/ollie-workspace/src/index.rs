//! Cache the stat data of our snapshot index in the worktree's own Git directory.
//! Git owns the lifetime of that directory, including for linked worktrees.

use crate::git::{env_kv, run_git_readonly, run_git_with_options, GitOutput, GitRunOptions};
use crate::{WorkspaceError, WorkspaceResult};
use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The guard spans the whole add/write-tree or rollback, unlike Git's individual
/// lockfiles. The OS drops it even when an Ollie process exits unexpectedly.
pub(crate) struct SnapshotIndex<'a> {
    pub(crate) root: &'a Path,
    path: PathBuf,
    _guard: File,
}

impl<'a> SnapshotIndex<'a> {
    pub(crate) async fn acquire(root: &'a Path) -> WorkspaceResult<Self> {
        let out = run_git_readonly(root, &["rev-parse", "--absolute-git-dir"]).await?;
        let dir = Path::new(out.stdout.trim_end_matches(['\r', '\n']));
        Self::acquire_in_git_dir(root, dir).await
    }

    pub(crate) async fn acquire_in_git_dir(root: &'a Path, dir: &Path) -> WorkspaceResult<Self> {
        if !dir.is_absolute() || !dir.is_dir() {
            return Err(WorkspaceError::NotAGitRepo(root.to_path_buf()));
        }
        let path = dir.join("ollie-snapshot.index");
        let lock = dir.join("ollie-snapshot.guard");
        if path.is_symlink() || lock.is_symlink() {
            return Err(WorkspaceError::Other(
                "Refusing symlink at private Git index or guard".into(),
            ));
        }
        let guard = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        let start = Instant::now();
        loop {
            match guard.try_lock() {
                Ok(()) => break,
                Err(TryLockError::WouldBlock) if start.elapsed() < Duration::from_secs(30) => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => {
                    return Err(WorkspaceError::Other(format!(
                        "Cannot lock snapshot index: {e}"
                    )))
                }
            }
        }
        Ok(Self {
            root,
            path,
            _guard: guard,
        })
    }

    pub(crate) async fn run(&self, args: &[&str]) -> WorkspaceResult<GitOutput> {
        self.run_with_options(args, GitRunOptions::default()).await
    }

    async fn run_with_options(
        &self,
        args: &[&str],
        options: GitRunOptions<'_>,
    ) -> WorkspaceResult<GitOutput> {
        let envs = [env_kv("GIT_INDEX_FILE", &self.path)];
        // External index helpers may assume they own the user's index.
        let mut argv = vec![
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.splitIndex=false",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "core.sparseCheckout=false",
            "-c",
            "core.ignoreStat=false",
            "-c",
            "submodule.recurse=false",
        ];
        argv.extend_from_slice(args);
        run_git_with_options(
            Some(self.root),
            &argv,
            GitRunOptions {
                envs: &envs,
                ..options
            },
        )
        .await
    }

    async fn refresh(&self) -> WorkspaceResult<String> {
        // Git ignores only *untracked* paths. Compare the ignored paths in both
        // indexes, since ignore rules, forced additions and untracking can all
        // change between snapshots. Blob IDs may differ because of partial staging.
        let args = &[
            "ls-files",
            "-ci",
            "--exclude-standard",
            "--stage",
            "-z",
            "--full-name",
            "--",
            ":/",
        ];
        let (tracked, cached) = tokio::try_join!(
            run_git_readonly(self.root, args),
            self.run_with_options(
                args,
                GitRunOptions {
                    optional_locks_zero: true,
                    ..Default::default()
                }
            ),
        )?;
        if index_paths(&tracked.stdout_bytes).ne(index_paths(&cached.stdout_bytes)) {
            if self.path.exists() {
                tokio::fs::remove_file(&self.path).await?;
            }
            if !tracked.stdout_bytes.is_empty() {
                // Seed exact entries without carrying over assume-unchanged or
                // skip-worktree flags. Never force-add a path that could now be
                // a directory containing unrelated ignored files.
                self.run_with_options(
                    &["update-index", "-z", "--index-info"],
                    GitRunOptions {
                        stdin_bytes: Some(&tracked.stdout_bytes),
                        ..Default::default()
                    },
                )
                .await?;
            }
        }
        self.run(&["add", "-A"]).await?;
        let out = self.run(&["write-tree"]).await?;
        let oid = out.stdout.trim();
        if !is_object_id(oid) {
            return Err(WorkspaceError::Other("Invalid Git snapshot tree ID".into()));
        }
        Ok(oid.into())
    }

    pub(crate) async fn write_tree(&self) -> WorkspaceResult<String> {
        let had_cache = self.path.exists();
        match self.refresh().await {
            // Recover once from a corrupt index or an unreachable pruned blob.
            // Delete only our own cache, never the user's index or a Git lock.
            Err(WorkspaceError::GitCommandFailed { .. }) if had_cache && self.path.exists() => {
                tokio::fs::remove_file(&self.path).await?;
                self.refresh().await
            }
            result => result,
        }
    }
}

// ls-files --stage -z emits "<mode> <oid> <stage>\t<path>\0". Paths may
// contain additional tabs, newlines and non-UTF8 bytes.
fn index_paths(entries: &[u8]) -> impl Iterator<Item = &[u8]> {
    entries
        .split(|&b| b == 0)
        .filter_map(|entry| entry.splitn(2, |&b| b == b'\t').nth(1))
}

pub(crate) fn is_object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(crate) async fn working_tree(root: &Path) -> WorkspaceResult<String> {
    SnapshotIndex::acquire(root).await?.write_tree().await
}

pub(crate) async fn working_tree_in_git_dir(
    root: &Path,
    git_dir: &Path,
) -> WorkspaceResult<String> {
    SnapshotIndex::acquire_in_git_dir(root, git_dir)
        .await?
        .write_tree()
        .await
}

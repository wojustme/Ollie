//! Cross-platform async Git command runner and repository inspection helpers.
//!
//! All commands invoke `git` with explicit argv (zero shell interpolation),
//! suppress interactive credential prompts (`GIT_TERMINAL_PROMPT=0`), force
//! `LC_ALL=C` for deterministic parsing, and apply `CREATE_NO_WINDOW` on
//! Windows so subprocesses never flash a console window.

use crate::index::is_object_id;
use crate::{WorkspaceError, WorkspaceResult};
use serde::{Deserialize, Serialize};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Captured output of a Git subprocess invocation.
#[derive(Debug, Clone)]
pub struct GitOutput {
    pub success: bool,
    pub status_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_bytes: Vec<u8>,
}

/// Options controlling how a Git command is executed.
#[derive(Debug, Default)]
pub struct GitRunOptions<'a> {
    pub envs: &'a [(&'a str, OsString)],
    pub optional_locks_zero: bool,
    pub allow_failure: bool,
    pub stdin_bytes: Option<&'a [u8]>,
}

fn build_git_command(cwd: Option<&Path>, args: &[&str], opts: &GitRunOptions<'_>) -> Command {
    let mut cmd = Command::new("git");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    // An SSH helper can abandon a Git operation on timeout. Never leave that
    // child running after its caller releases the workspace lock.
    cmd.args(args).kill_on_drop(true);
    // A desktop client launched from a shell may inherit another repository's
    // environment. Always resolve Git state from the requested working tree.
    for var in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
    ] {
        cmd.env_remove(var);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("GCM_INTERACTIVE", "never");
    cmd.env("LC_ALL", "C");
    if opts.optional_locks_zero {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    for (k, v) in opts.envs {
        cmd.env(k, v);
    }

    if opts.stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

/// Limit patch bytes in the pipe, before materializing a potentially enormous
/// stdout string. Drain errors concurrently so warnings can't block the child.
pub(crate) async fn read_patch(
    cwd: &Path,
    args: &[&str],
    limit: usize,
) -> WorkspaceResult<(String, bool)> {
    let opts = GitRunOptions {
        optional_locks_zero: true,
        ..GitRunOptions::default()
    };
    let mut child = build_git_command(Some(cwd), args, &opts).spawn()?;
    let stdout = child.stdout.take().expect("Git stdout is piped");
    let mut stderr = child.stderr.take().expect("Git stderr is piped");
    let mut bytes = Vec::new();
    let mut errors = Vec::new();
    let drain = async {
        let mut buffer = [0u8; 8192];
        loop {
            let read = stderr.read(&mut buffer).await?;
            if read == 0 {
                return Ok::<_, std::io::Error>(());
            }
            if errors.len() < 16384 {
                errors.extend_from_slice(&buffer[..read]);
            }
        }
    };
    let read = async {
        stdout
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .await?;
        if bytes.len() > limit {
            let _ = child.start_kill();
        }
        child.wait().await
    };
    let (status, ()) = tokio::try_join!(read, drain)?;
    let truncated = bytes.len() > limit;
    if !status.success() && !truncated {
        return Err(WorkspaceError::GitCommandFailed {
            args: args.join(" "),
            exit_code: status.code(),
            stderr: String::from_utf8_lossy(&errors).trim().to_owned(),
        });
    }
    bytes.truncate(limit);
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}

/// Export the net worktree changes since branching off the target. Write directly
/// to a private temporary file so the UI patch limits and UTF-8 conversion do not
/// affect recovery of large or binary files.
pub async fn write_worktree_patch(
    root: &Path,
    base_branch: &str,
    file: std::fs::File,
) -> WorkspaceResult<()> {
    let base_ref = format!("refs/heads/{base_branch}");
    let base = run_git_readonly(root, &["merge-base", &base_ref, "HEAD"]).await?;
    let (_, tree) = crate::landing::staged_worktree_tree(root).await?;
    let args = [
        "diff",
        "--ignore-submodules=none",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--binary",
        "--full-index",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base.stdout.trim(),
        &tree,
        "--",
    ];
    let output = build_git_command(Some(root), &args, &GitRunOptions::default())
        .stdout(Stdio::from(file))
        .spawn()?
        .wait_with_output()
        .await?;
    if !output.status.success() {
        return Err(WorkspaceError::GitCommandFailed {
            args: args.join(" "),
            exit_code: output.status.code(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().into(),
        });
    }
    Ok(())
}

/// Execute `git` with explicit arguments and custom options.
pub async fn run_git_with_options(
    cwd: Option<&Path>,
    args: &[&str],
    opts: GitRunOptions<'_>,
) -> WorkspaceResult<GitOutput> {
    let mut cmd = build_git_command(cwd, args, &opts);

    let output = if let Some(input) = opts.stdin_bytes {
        let mut child = cmd.spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(input).await?;
            stdin.shutdown().await?;
        }
        child.wait_with_output().await?
    } else {
        cmd.output().await?
    };

    let stdout_bytes = output.stdout;
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let status_code = output.status.code();
    let success = output.status.success();

    if !success && !opts.allow_failure {
        return Err(WorkspaceError::GitCommandFailed {
            args: args.join(" "),
            exit_code: status_code,
            stderr: stderr.trim().to_string(),
        });
    }

    Ok(GitOutput {
        success,
        status_code,
        stdout,
        stderr,
        stdout_bytes,
    })
}

/// Execute `git` in `cwd` with explicit argv; returns an error on non-zero exit.
pub async fn run_git(cwd: impl AsRef<Path>, args: &[&str]) -> WorkspaceResult<GitOutput> {
    run_git_with_options(Some(cwd.as_ref()), args, GitRunOptions::default()).await
}

/// Execute a read-only `git` command in `cwd` with `GIT_OPTIONAL_LOCKS=0`.
pub async fn run_git_readonly(cwd: impl AsRef<Path>, args: &[&str]) -> WorkspaceResult<GitOutput> {
    run_git_with_options(
        Some(cwd.as_ref()),
        args,
        GitRunOptions {
            optional_locks_zero: true,
            ..GitRunOptions::default()
        },
    )
    .await
}

/// Execute `git` in `cwd`, returning `Ok(GitOutput)` even if the exit status is non-zero.
pub async fn run_git_allow_failure(
    cwd: impl AsRef<Path>,
    args: &[&str],
) -> WorkspaceResult<GitOutput> {
    run_git_with_options(
        Some(cwd.as_ref()),
        args,
        GitRunOptions {
            optional_locks_zero: true,
            allow_failure: true,
            ..GitRunOptions::default()
        },
    )
    .await
}

/// Execute `git` with extra environment variables (e.g., `GIT_INDEX_FILE`).
pub async fn run_git_with_env(
    cwd: impl AsRef<Path>,
    args: &[&str],
    envs: &[(&str, OsString)],
    optional_locks_zero: bool,
    allow_failure: bool,
) -> WorkspaceResult<GitOutput> {
    run_git_with_options(
        Some(cwd.as_ref()),
        args,
        GitRunOptions {
            envs,
            optional_locks_zero,
            allow_failure,
            stdin_bytes: None,
        },
    )
    .await
}

/// Return `true` if `path` exists and resides inside a Git working tree.
pub async fn is_git_repo(path: impl AsRef<Path>) -> bool {
    let path = path.as_ref();
    if !path.exists() {
        return false;
    }
    match run_git_allow_failure(path, &["rev-parse", "--is-inside-work-tree"]).await {
        Ok(out) => out.success && out.stdout.trim() == "true",
        Err(_) => false,
    }
}

/// The working-tree ID used for local validation results and landing previews.
/// Operate on a copy of the index so checks never stage anything or create refs.
/// Decline to certify sparse/hidden files or submodule contents, which Git's
/// normal add/write-tree pair may not actually see.
pub async fn current_workspace_tree(root: &Path) -> WorkspaceResult<Option<String>> {
    if !root.join(".git").exists() {
        return Ok(None);
    }
    let tracked = run_git_readonly(root, &["ls-files", "-v", "--stage", "-z"]).await?;
    if tracked.stdout_bytes.split(|b| *b == 0).any(|line| {
        !line.is_empty() && (!line.starts_with(b"H ") || line.starts_with(b"H 160000 "))
    }) {
        return Ok(None);
    }
    let (_, tree) = crate::landing::staged_worktree_tree(root).await?;
    Ok(Some(tree))
}

/// Return the top-level working tree directory for `path`, or `None` if not a Git repo.
pub async fn repo_top_level(path: impl AsRef<Path>) -> WorkspaceResult<Option<PathBuf>> {
    let path = path.as_ref();
    if !path.exists() {
        return Ok(None);
    }
    let out = run_git_allow_failure(path, &["rev-parse", "--show-toplevel"]).await?;
    if !out.success {
        return Ok(None);
    }
    let trimmed = out.stdout.trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(PathBuf::from(trimmed)))
    }
}

/// Combined worktree metadata resolved from a single `git rev-parse` invocation.
#[derive(Debug, Clone)]
pub(crate) struct WorktreeGitInfo {
    pub(crate) git_dir: PathBuf,
    pub(crate) top_level: Option<PathBuf>,
    pub(crate) head_commit: Option<String>,
}

/// Probe whether `path` is inside a Git working tree while resolving its absolute Git dir,
/// optional top-level directory, and optional `HEAD` commit SHA in one `git rev-parse` call.
///
/// Returns `Ok(None)` if `path` does not exist or is not inside a Git working tree.
pub(crate) async fn probe_worktree(
    path: &Path,
    include_top_level: bool,
) -> WorkspaceResult<Option<WorktreeGitInfo>> {
    if !path.exists() {
        return Ok(None);
    }

    let args: &[&str] = if include_top_level {
        &[
            "rev-parse",
            "--is-inside-work-tree",
            "--show-toplevel",
            "--absolute-git-dir",
            "HEAD^{commit}",
        ]
    } else {
        &[
            "rev-parse",
            "--is-inside-work-tree",
            "--absolute-git-dir",
            "HEAD^{commit}",
        ]
    };

    let out = run_git_allow_failure(path, args).await?;
    let mut lines: Vec<&str> = out
        .stdout
        .lines()
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    if lines.first().copied() != Some("true") {
        return Ok(None);
    }

    if include_top_level {
        if out.success && lines.len() == 4 && is_object_id(lines[3]) {
            let top = PathBuf::from(lines[1]);
            let git_dir = PathBuf::from(lines[2]);
            if top.is_dir() && git_dir.is_absolute() && git_dir.is_dir() {
                return Ok(Some(WorktreeGitInfo {
                    git_dir,
                    top_level: Some(top),
                    head_commit: Some(lines[3].to_string()),
                }));
            }
        } else if !out.success {
            if lines.last().copied() == Some("HEAD^{commit}") {
                lines.pop();
            }
            if lines.len() == 3 {
                let top = PathBuf::from(lines[1]);
                let git_dir = PathBuf::from(lines[2]);
                if top.is_dir() && git_dir.is_absolute() && git_dir.is_dir() {
                    return Ok(Some(WorktreeGitInfo {
                        git_dir,
                        top_level: Some(top),
                        head_commit: None,
                    }));
                }
            }
        }
    } else if out.success && lines.len() == 3 && is_object_id(lines[2]) {
        let git_dir = PathBuf::from(lines[1]);
        if git_dir.is_absolute() && git_dir.is_dir() {
            return Ok(Some(WorktreeGitInfo {
                git_dir,
                top_level: None,
                head_commit: Some(lines[2].to_string()),
            }));
        }
    } else if !out.success {
        if lines.last().copied() == Some("HEAD^{commit}") {
            lines.pop();
        }
        if lines.len() == 2 {
            let git_dir = PathBuf::from(lines[1]);
            if git_dir.is_absolute() && git_dir.is_dir() {
                return Ok(Some(WorktreeGitInfo {
                    git_dir,
                    top_level: None,
                    head_commit: None,
                }));
            }
        }
    }

    // Fallback for exotic paths (e.g., containing embedded newlines).
    let git_dir_out = run_git_readonly(path, &["rev-parse", "--absolute-git-dir"]).await?;
    let git_dir = PathBuf::from(git_dir_out.stdout.trim_end_matches(['\r', '\n']));
    if !git_dir.is_absolute() || !git_dir.is_dir() {
        return Err(WorkspaceError::NotAGitRepo(path.to_path_buf()));
    }
    let top_level = if include_top_level {
        repo_top_level(path).await?
    } else {
        None
    };
    let head_out =
        run_git_allow_failure(path, &["rev-parse", "--verify", "--quiet", "HEAD"]).await?;
    let head_commit = if head_out.success {
        let sha = head_out.stdout.trim();
        is_object_id(sha).then(|| sha.to_string())
    } else {
        None
    };
    Ok(Some(WorktreeGitInfo {
        git_dir,
        top_level,
        head_commit,
    }))
}

/// Return the currently checked-out branch name (if not detached and in a git repo).
pub async fn current_branch(repo_root: impl AsRef<Path>) -> WorkspaceResult<Option<String>> {
    let repo_root = repo_root.as_ref();
    if !repo_root.exists() {
        return Ok(None);
    }
    let out = run_git_allow_failure(
        repo_root,
        &[
            "rev-parse",
            "--is-inside-work-tree",
            "--symbolic-full-name",
            "HEAD",
        ],
    )
    .await?;
    let mut lines = out.stdout.lines().map(|l| l.trim_end_matches('\r'));
    if lines.next() != Some("true") {
        return Ok(None);
    }
    if out.success {
        if let Some(sym) = lines.next() {
            if let Some(short) = sym.strip_prefix("refs/heads/") {
                if !short.is_empty() {
                    return Ok(Some(short.to_string()));
                }
            }
        }
        return Ok(None);
    }
    // Unborn HEAD: rev-parse fails on HEAD even though symbolic-ref succeeds.
    let sym =
        run_git_allow_failure(repo_root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await?;
    if sym.success {
        let name = sym.stdout.trim();
        if !name.is_empty() {
            return Ok(Some(name.to_string()));
        }
    }
    Ok(None)
}

/// Detect the repository's default branch (e.g., `main` or `master`).
///
/// Resolution order:
/// 1. `refs/remotes/origin/HEAD`
/// 2. Local `main` branch
/// 3. Local `master` branch
/// 4. Current symbolic `HEAD` branch (works even on an unborn repository)
/// 5. First local branch under `refs/heads`
pub async fn detect_default_branch(repo_root: impl AsRef<Path>) -> WorkspaceResult<Option<String>> {
    let repo_root = repo_root.as_ref();
    if !is_git_repo(repo_root).await {
        return Ok(None);
    }

    // 1. Check origin/HEAD symbolic ref
    let origin_head = run_git_allow_failure(
        repo_root,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    )
    .await?;
    if origin_head.success {
        let trimmed = origin_head.stdout.trim();
        if let Some(stripped) = trimmed.strip_prefix("origin/") {
            if !stripped.is_empty() {
                return Ok(Some(stripped.to_string()));
            }
        } else if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }

    // 2. Prefer local `main` then `master`
    for candidate in ["main", "master"] {
        let ref_path = format!("refs/heads/{candidate}");
        let check =
            run_git_allow_failure(repo_root, &["show-ref", "--verify", "--quiet", &ref_path])
                .await?;
        if check.success {
            return Ok(Some(candidate.to_string()));
        }
    }

    // 3. Current symbolic HEAD (handles unborn HEAD or custom default branch like `develop`)
    let sym =
        run_git_allow_failure(repo_root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await?;
    if sym.success {
        let name = sym.stdout.trim();
        if !name.is_empty() {
            return Ok(Some(name.to_string()));
        }
    }

    // 4. First local branch in refs/heads
    let refs = run_git_allow_failure(
        repo_root,
        &[
            "for-each-ref",
            "--count=1",
            "--format=%(refname:short)",
            "refs/heads",
        ],
    )
    .await?;
    if refs.success {
        let first = refs.stdout.trim();
        if !first.is_empty() {
            return Ok(Some(first.to_string()));
        }
    }

    Ok(None)
}

/// Return the commit SHA pointed to by `HEAD`, or `None` if not a Git repo or `HEAD` is unborn.
pub async fn current_head_sha(repo_root: impl AsRef<Path>) -> WorkspaceResult<Option<String>> {
    let repo_root = repo_root.as_ref();
    if !repo_root.exists() {
        return Ok(None);
    }
    let out = run_git_allow_failure(
        repo_root,
        &["rev-parse", "--is-inside-work-tree", "HEAD^{commit}"],
    )
    .await?;
    if !out.success {
        return Ok(None);
    }
    let mut lines = out.stdout.lines().map(|l| l.trim_end_matches('\r'));
    if lines.next() != Some("true") {
        return Ok(None);
    }
    let Some(sha) = lines.next() else {
        return Ok(None);
    };
    if lines.next().is_none() && is_object_id(sha) {
        return Ok(Some(sha.to_string()));
    }
    Ok(None)
}

/// Return the installed Git version string (e.g., `"git version 2.47.0"`).
pub async fn git_version() -> WorkspaceResult<String> {
    let out = run_git_with_options(
        None,
        &["--version"],
        GitRunOptions {
            optional_locks_zero: true,
            ..GitRunOptions::default()
        },
    )
    .await?;
    Ok(out.stdout.trim().to_string())
}

/// Check whether a Git ref or revision resolves to a valid object.
pub(crate) async fn rev_exists(repo_root: &Path, rev: &str) -> WorkspaceResult<bool> {
    let out = run_git_allow_failure(repo_root, &["rev-parse", "--verify", "--quiet", rev]).await?;
    Ok(out.success)
}

/// Check whether a local branch `refs/heads/<branch>` exists.
pub(crate) async fn local_branch_exists(repo_root: &Path, branch: &str) -> WorkspaceResult<bool> {
    let ref_name = format!("refs/heads/{branch}");
    let out =
        run_git_allow_failure(repo_root, &["show-ref", "--verify", "--quiet", &ref_name]).await?;
    Ok(out.success)
}

/// Return fallback author/committer environment variables only if Git has no configured user identity.
pub(crate) async fn fallback_identity_envs(repo_root: &Path) -> Vec<(&'static str, OsString)> {
    let mut envs = Vec::new();
    let has_name = run_git_allow_failure(repo_root, &["config", "--get", "user.name"])
        .await
        .map(|o| o.success && !o.stdout.trim().is_empty())
        .unwrap_or(false);
    let has_email = run_git_allow_failure(repo_root, &["config", "--get", "user.email"])
        .await
        .map(|o| o.success && !o.stdout.trim().is_empty())
        .unwrap_or(false);

    if !has_name {
        envs.push(("GIT_AUTHOR_NAME", OsString::from("Ollie")));
        envs.push(("GIT_COMMITTER_NAME", OsString::from("Ollie")));
    }
    if !has_email {
        envs.push(("GIT_AUTHOR_EMAIL", OsString::from("ollie@local")));
        envs.push(("GIT_COMMITTER_EMAIL", OsString::from("ollie@local")));
    }
    envs
}

/// Helper to construct an owned env tuple from any `AsRef<OsStr>`.
pub(crate) fn env_kv(key: &'static str, val: impl AsRef<OsStr>) -> (&'static str, OsString) {
    (key, val.as_ref().to_os_string())
}

/// Local branch and remote listing for a Git repository.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchesInfo {
    pub current: Option<String>,
    pub branches: Vec<String>,
    pub remotes: Vec<String>,
}

/// Result of pushing a local branch to a Git remote.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitPushResult {
    pub remote: String,
    pub branch: String,
    pub summary: String,
}

/// Result of creating a Pull Request via `gh`.
#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestResult {
    pub url: String,
    pub head_branch: String,
    pub base_branch: String,
}

fn validate_ref_arg(value: &str, label: &str) -> WorkspaceResult<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 256
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(WorkspaceError::InvalidReference(format!(
            "Invalid {label}: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

/// List local branches (excluding internal `ollie/*` worktree branches unless checked out),
/// the currently checked-out branch, and configured Git remotes.
pub async fn list_branches(repo_root: &Path) -> WorkspaceResult<GitBranchesInfo> {
    let current = current_branch(repo_root).await.ok().flatten();
    let refs_out = run_git_readonly(
        repo_root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads",
        ],
    )
    .await?;
    let mut branches: Vec<String> = refs_out
        .stdout
        .lines()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(ToString::to_string)
        .collect();
    if let Some(ref cur) = current {
        if let Some(pos) = branches.iter().position(|b| b == cur) {
            if pos > 0 {
                let item = branches.remove(pos);
                branches.insert(0, item);
            }
        }
    }
    let remotes_out = run_git_allow_failure(repo_root, &["remote"]).await?;
    let remotes: Vec<String> = if remotes_out.success {
        remotes_out
            .stdout
            .lines()
            .map(str::trim)
            .filter(|r| !r.is_empty())
            .map(ToString::to_string)
            .collect()
    } else {
        Vec::new()
    };
    Ok(GitBranchesInfo {
        current,
        branches,
        remotes,
    })
}

/// Push a local branch to the specified remote without `--force`.
pub async fn push_branch(
    repo_root: &Path,
    branch: &str,
    remote: &str,
) -> WorkspaceResult<GitPushResult> {
    let branch = validate_ref_arg(branch, "branch")?;
    let remote = validate_ref_arg(remote, "remote")?;
    let check = run_git_allow_failure(repo_root, &["check-ref-format", "--branch", &branch]).await?;
    if !check.success {
        return Err(WorkspaceError::InvalidReference(format!(
            "Invalid branch name: {branch}"
        )));
    }
    if !local_branch_exists(repo_root, &branch).await? {
        return Err(WorkspaceError::InvalidReference(format!(
            "Local branch '{branch}' does not exist"
        )));
    }
    let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
    let out = run_git(repo_root, &["push", "-u", "--", &remote, &refspec]).await?;
    let summary = [out.stdout.trim(), out.stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(GitPushResult {
        remote,
        branch,
        summary,
    })
}

/// Create a Pull Request using the GitHub CLI (`gh pr create`).
pub async fn create_pull_request(
    repo_root: &Path,
    head_branch: &str,
    base_branch: &str,
    title: &str,
    body: &str,
    enriched_path: Option<&str>,
) -> WorkspaceResult<PullRequestResult> {
    let head = validate_ref_arg(head_branch, "head branch")?;
    let base = validate_ref_arg(base_branch, "base branch")?;
    let title = title.trim();
    if title.is_empty() || title.len() > 256 || title.chars().any(char::is_control) {
        return Err(WorkspaceError::Other("Invalid PR title".into()));
    }
    if body.len() > 32_768 {
        return Err(WorkspaceError::Other("PR description is too long".into()));
    }

    let mut cmd = Command::new("gh");
    cmd.current_dir(repo_root)
        .args([
            "pr",
            "create",
            "--head",
            &head,
            "--base",
            &base,
            "--title",
            title,
            "--body",
            body,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true);
    if let Some(path) = enriched_path {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            WorkspaceError::Other(
                "未找到 GitHub CLI (`gh`)，请先安装并执行 `gh auth login`。 / GitHub CLI (`gh`) not found. Install `gh` and run `gh auth login`."
                    .into(),
            )
        } else {
            WorkspaceError::Io(err)
        }
    })?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(WorkspaceError::Other(format!(
            "gh pr create failed: {detail}"
        )));
    }
    let url = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| line.starts_with("https://") || line.starts_with("http://"))
        .unwrap_or(stdout.as_str())
        .to_string();
    Ok(PullRequestResult {
        url,
        head_branch: head,
        base_branch: base,
    })
}

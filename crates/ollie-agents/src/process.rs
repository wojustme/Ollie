//! Cross-platform async child process spawning, executable resolution, and clean termination.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use thiserror::Error;
use tokio::process::{Child, Command};

/// Windows `CREATE_NO_WINDOW` process creation flag to prevent flashing console windows.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Errors returned when resolving or spawning CLI child processes.
#[derive(Debug, Error)]
pub enum ProcessError {
    #[error("empty command specification")]
    EmptyCommand,
    #[error("executable '{0}' not found in PATH")]
    NotFound(String),
    #[error("failed to spawn '{binary}': {source}")]
    SpawnFailed {
        binary: String,
        #[source]
        source: std::io::Error,
    },
}

/// Resolves a CLI executable cross-platform using the supplied sanitized environment's `PATH`.
///
/// On Windows, `which::which_in` automatically handles `.exe`, `.cmd`, `.bat`, and `PATHEXT`.
pub fn resolve_executable(
    binary: &str,
    env: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> Result<PathBuf, ProcessError> {
    let trimmed = binary.trim();
    if trimmed.is_empty() {
        return Err(ProcessError::EmptyCommand);
    }

    let as_path = Path::new(trimmed);
    if as_path.is_absolute() || trimmed.contains('/') || trimmed.contains('\\') {
        if as_path.is_file() {
            return Ok(as_path.to_path_buf());
        }
        #[cfg(windows)]
        {
            for ext in [".exe", ".cmd", ".bat"] {
                let candidate = PathBuf::from(format!("{trimmed}{ext}"));
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
        return Err(ProcessError::NotFound(trimmed.to_string()));
    }

    let path_val = env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.as_str());

    let fallback_cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let search_cwd = cwd.unwrap_or(&fallback_cwd);

    which::which_in(trimmed, path_val, search_cwd)
        .map_err(|_| ProcessError::NotFound(trimmed.to_string()))
}

/// Spawns a CLI child process with piped stdio, sanitized environment, and no-window flags on Windows.
pub fn spawn_agent_process(
    binary: &str,
    args: &[String],
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Result<Child, ProcessError> {
    let resolved = resolve_executable(binary, env, Some(cwd))?;
    let mut cmd = build_command(&resolved, args, Some(cwd), env);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    cmd.spawn().map_err(|source| ProcessError::SpawnFailed {
        binary: binary.to_string(),
        source,
    })
}

/// Spawns a short-lived diagnostic probe process (e.g. `<cli> --version`) with null stdin.
pub fn spawn_probe_process(
    resolved_binary: &Path,
    args: &[&str],
    env: &BTreeMap<String, String>,
) -> Result<Child, ProcessError> {
    let arg_vec: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let mut cmd = build_command(resolved_binary, &arg_vec, None, env);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    cmd.spawn().map_err(|source| ProcessError::SpawnFailed {
        binary: resolved_binary.display().to_string(),
        source,
    })
}

fn build_command(
    resolved_binary: &Path,
    args: &[String],
    cwd: Option<&Path>,
    env: &BTreeMap<String, String>,
) -> Command {
    let mut cmd = Command::new(resolved_binary);
    cmd.args(args);
    cmd.env_clear();
    cmd.envs(env);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

/// Gracefully or forcibly terminates a child process (and its Unix process group) without hanging.
pub async fn terminate_child(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }

    // Drop stdin handle if still present to signal EOF first.
    let _ = child.stdin.take();

    #[cfg(unix)]
    {
        use rustix::process::{kill_process_group, Pid, Signal};
        if let Some(pid) = child
            .id()
            .filter(|id| *id > 1)
            .and_then(|id| Pid::from_raw(id as i32))
        {
            // Give the process group a brief window to flush state on SIGTERM before SIGKILL.
            let _ = kill_process_group(pid, Signal::TERM);
            if tokio::time::timeout(Duration::from_millis(400), child.wait())
                .await
                .is_ok()
            {
                let _ = kill_process_group(pid, Signal::KILL);
                return;
            }
            let _ = kill_process_group(pid, Signal::KILL);
        }
    }

    #[cfg(windows)]
    {
        if let Some(pid) = child.id().filter(|id| *id > 0) {
            let mut cmd = Command::new("taskkill");
            cmd.args(["/T", "/F", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            let _ = tokio::time::timeout(Duration::from_secs(2), cmd.status()).await;
        }
    }

    // Issue kill signal and wait briefly for exit.
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
}

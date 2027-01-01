//! Non-interactive local commands. The caller authorizes the complete command.
//! The initial directory is pinned, but a shell runs as the desktop user and
//! can leave that directory. Process groups are for cleanup, not sandboxing.
use super::{allowed, Call, CancellationToken, INVALID, MAX_RESULT, TRUNCATED, UNAVAILABLE};
use ollie_core::TOOL_RUN_COMMAND;
use ollie_workspace::files::{pin_directory, PinnedDirectory};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
};

#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows;

const MAX_COMMAND: usize = 8192;
const DEFAULT_TIMEOUT: u64 = 30_000;
const MAX_TIMEOUT: u64 = 120_000;
const CANCELLED: &str = "Cancelled";
const SHELL: &str = if cfg!(windows) {
    "Windows PowerShell"
} else {
    "/bin/sh"
};

pub(super) fn definitions() -> Value {
    json!([{"type":"function","function":{
        "name":TOOL_RUN_COMMAND,
        "description":format!("Run a non-interactive {SHELL} command for the user's task. Use a project-relative cwd (default root), no background processes. Returns exit status and bounded stdout/stderr. Do not access secrets or run outside the project."),
        "parameters":{"type":"object","properties":{
            "command":{"type":"string","minLength":1,"maxLength":MAX_COMMAND},
            "cwd":{"type":"string"},
            "timeoutMs":{"type":"integer","minimum":1,"maximum":MAX_TIMEOUT,"default":DEFAULT_TIMEOUT}
        },"required":["command"],"additionalProperties":false}
    }}])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Args {
    command: String,
    #[serde(default)]
    cwd: String,
    timeout_ms: Option<u64>,
}

pub(super) struct Shell {
    root: PathBuf,
    directory: PinnedDirectory,
    args: Args,
}

pub(super) fn prepare(root: &Path, call: &Call) -> Result<Shell, String> {
    if call.name != TOOL_RUN_COMMAND || !call.arguments.trim_start().starts_with('{') {
        return Err(INVALID.into());
    }
    let mut args: Args = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
    if args.command.trim().is_empty()
        || args.command.len() > MAX_COMMAND
        || args.command.chars().any(|c| {
            (c.is_control() && !matches!(c, '\t' | '\n'))
                || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        || args
            .timeout_ms
            .is_some_and(|ms| !(1..=MAX_TIMEOUT).contains(&ms))
    {
        return Err(INVALID.into());
    }
    if args.cwd == "." {
        args.cwd.clear();
    }
    if !args.cwd.is_empty() && !args.cwd.split('/').all(allowed) {
        return Err(UNAVAILABLE.into());
    }
    let directory = pin_directory(root, &args.cwd).map_err(|_| UNAVAILABLE)?;
    Ok(Shell {
        root: root.to_owned(),
        directory,
        args,
    })
}

impl Shell {
    pub(super) fn command(&self) -> &str {
        &self.args.command
    }

    pub(super) fn cwd(&self) -> &str {
        if self.args.cwd.is_empty() {
            "."
        } else {
            &self.args.cwd
        }
    }

    pub(super) fn timeout_ms(&self) -> u64 {
        self.args.timeout_ms.unwrap_or(DEFAULT_TIMEOUT)
    }

    pub(super) async fn run(self, cancel: &CancellationToken) -> Result<(String, bool), String> {
        if cancel.is_cancelled() {
            return Err(CANCELLED.into());
        }
        let timeout = self.timeout_ms();
        let current = pin_directory(&self.root, &self.args.cwd).map_err(|_| UNAVAILABLE)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // Refuse a different directory swapped in during interactive approval.
            let before = self
                .directory
                .handle()
                .metadata()
                .map_err(|_| UNAVAILABLE)?;
            let after = current.handle().metadata().map_err(|_| UNAVAILABLE)?;
            if (before.dev(), before.ino()) != (after.dev(), after.ino()) {
                return Err(UNAVAILABLE.into());
            }
        }
        if cancel.is_cancelled() {
            return Err(CANCELLED.into());
        }
        #[cfg(unix)]
        let (mut child, group) = spawn(&self, current)?;
        #[cfg(windows)]
        let (mut child, group) = windows::spawn(&self, current)?;
        // On Windows the original pinned directory chain prevents renames
        // throughout approval, revalidation and process creation.
        drop(self.directory);
        let out = child.stdout.take().ok_or("Missing command stdout.")?;
        let err = child.stderr.take().ok_or("Missing command stderr.")?;
        let mut stdout = Capture::default();
        let mut stderr = Capture::default();
        let wait = async move {
            #[cfg(windows)]
            windows::submit(&mut child, &self.args.command).await?;
            let status = child.wait().await?;
            // Close inherited pipes from surviving background jobs. The same
            // guard drops when Stop/sign-out aborts the entire turn future.
            drop(group);
            Ok::<_, io::Error>(status)
        };
        let run = async {
            let (status, _, _) = tokio::try_join!(wait, stdout.read(out), stderr.read(err))?;
            Ok::<_, io::Error>(status)
        };
        let (mut result, success) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(CANCELLED.into()),
            _ = tokio::time::sleep(Duration::from_millis(timeout)) =>
                (format!("Timed out after {timeout} ms."), false),
            status = run => {
                let status = status.map_err(|_| "Could not collect command output.")?;
                let summary = match status.code() {
                    Some(code) => format!("Exit code: {code}"),
                    None => format!("Command terminated ({status})"),
                };
                (summary, status.success())
            }
        };
        stdout.append(&mut result, "stdout");
        stderr.append(&mut result, "stderr");
        Ok((result, success))
    }
}

fn command(shell: &Path) -> Command {
    let mut cmd = Command::new(shell);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
    // No provider secrets, agent sessions, shell startup variables or proxy
    // credentials from the parent. Keep only process basics and tool lookup.
    // Finder's PATH often lacks common build tools. Reuse the desktop's
    // search locations without implicitly trusting the project directory.
    let path = ollie_agents::enrich_path(std::env::var("PATH").ok().as_deref());
    if let Ok(absolute) =
        std::env::join_paths(std::env::split_paths(&path).filter(|p| p.is_absolute()))
    {
        cmd.env("PATH", absolute);
    }
    for key in [
        "HOME",
        "USER",
        "LOGNAME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SystemRoot",
        "WINDIR",
        "PATHEXT",
        "ComSpec",
        "ProgramFiles",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    #[cfg(windows)]
    if let Some(cache) = std::env::var_os("PSModuleAnalysisCachePath") {
        // Falling back from the configured cache to the default location can
        // stall PowerShell 5.1 command discovery on hosted Windows images.
        // Preserve only this data cache, not PSModulePath or startup hooks.
        cmd.env("PSModuleAnalysisCachePath", cache);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("TERM", "dumb");
    cmd
}

#[cfg(unix)]
struct Group(rustix::process::Pid);

#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        use rustix::process::{kill_process_group, Signal};
        let _ = kill_process_group(self.0, Signal::KILL);
    }
}

#[cfg(unix)]
fn spawn(shell: &Shell, dir: PinnedDirectory) -> Result<(Child, Group), String> {
    let mut cmd = command(Path::new("/bin/sh"));
    cmd.args(["-c", "--", shell.command()]).process_group(0);
    // SAFETY: fchdir is async-signal-safe. The captured descriptor lives
    // through fork and closes automatically on exec. No allocation or lookup.
    unsafe {
        cmd.pre_exec(move || rustix::process::fchdir(dir.handle()).map_err(io::Error::from));
    }
    let child = cmd.spawn().map_err(|_| "Could not start the shell.")?;
    let id = child
        .id()
        .filter(|id| *id > 1)
        .and_then(|id| rustix::process::Pid::from_raw(id as i32))
        .ok_or("Could not identify the command process group.")?;
    Ok((child, Group(id)))
}

// Drain both pipes to EOF even after reaching the capture budget. Keep the
// beginning and end of each stream so final compiler errors remain visible.
#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Capture {
    const LIMIT: usize = MAX_RESULT / 2 - 128;

    async fn read(&mut self, mut reader: impl AsyncRead + Unpin) -> io::Result<()> {
        let mut buf = [0; 4096];
        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                return Ok(());
            }
            self.bytes.extend_from_slice(&buf[..n]);
            if self.bytes.len() > Self::LIMIT {
                self.truncated = true;
                self.bytes
                    .drain(Self::LIMIT / 2..self.bytes.len() - Self::LIMIT / 2);
            }
        }
    }

    fn append(&self, output: &mut String, label: &str) {
        if self.bytes.is_empty() {
            return;
        }
        output.push_str(&format!("\n{label}:\n"));
        let text = String::from_utf8_lossy(&self.bytes);
        // Replacement characters for non-UTF-8 bytes can expand the string.
        if self.truncated || text.len() > Self::LIMIT {
            output.push_str(&text[..text.floor_char_boundary(Self::LIMIT / 2)]);
            output.push_str(TRUNCATED);
            output.push('\n');
            output.push_str(&text[text.ceil_char_boundary(text.len() - Self::LIMIT / 2)..]);
        } else {
            output.push_str(&text);
        }
    }
}

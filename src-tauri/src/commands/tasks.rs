//! Explicit local commands for the workbench. Only the desktop main window
//! can start a task. Its working directory always comes from the engine.
use ollie_core::IpcError;
use super::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::LandingRequest;
use ollie_workspace::LandingCheckout;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{State, WebviewWindow};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

const PREVIEW_BYTES: usize = 128 * 1024;
const LOG_BYTES: usize = 1024 * 1024;
const MAX_HISTORY: usize = 48;
const MAX_PER_SCOPE: usize = 10;
const MAX_RUNNING: usize = 8;
const MAX_PORTS: usize = 16;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskKind {
    Test,
    Lint,
    Build,
    Server,
    Setup,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Running,
    Stopping,
    Passed,
    Failed,
    Cancelled,
}

impl Status {
    fn active(self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchTask {
    #[serde(flatten)]
    info: TaskInfo,
    stale: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLog {
    task_id: String,
    start: u64,
    cursor: u64,
    log: String,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[cfg_attr(feature = "bindings", ts(optional_fields = nullable))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCheck {
    kind: TaskKind,
    name: Option<String>,
    command: String,
    landing: Option<LandingRequest>,
}

impl ProjectCheck {
    fn validate(&self) -> Result<(), IpcError> {
        if !matches!(self.kind, TaskKind::Test | TaskKind::Lint | TaskKind::Build)
            || self.command.trim().is_empty()
            || self.command.len() > 8192
            || self.command.contains(['\0', '\n', '\r'])
            || self.name.as_deref().is_some_and(|name| {
                self.kind != TaskKind::Test
                    || name.trim().is_empty()
                    || name.len() > 128
                    || name.chars().any(char::is_control)
            })
        {
            return Err(IpcError::invalid_input("Invalid project check"));
        }
        Ok(())
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LandingCheck {
    target_branch: String,
    revision: String,
    file_count: usize,
    selected_indices: Vec<usize>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskInfo {
    task_id: String,
    kind: TaskKind,
    command: String,
    cwd: PathBuf,
    status: Status,
    exit_code: Option<i32>,
    started_at: u64,
    finished_at: Option<u64>,
    log_cursor: u64,
    ports: Vec<u16>,
    revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    check_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    landing: Option<LandingCheck>,
}

#[derive(Default)]
pub struct TaskRunner {
    pool: Mutex<Pool>,
}

#[derive(Default)]
struct Pool {
    closed: bool,
    tasks: VecDeque<Managed>,
}

struct Managed {
    project_id: String,
    thread_id: Option<String>,
    state: Shared,
}

type Shared = Arc<Mutex<Run>>;

struct Run {
    // A check may execute in a disposable checkout. Its owner and access
    // rights always follow the original, engine-resolved workbench binding.
    binding: PathBuf,
    task: TaskInfo,
    // A bounded ring keeps verbose builds from copying the full log on
    // every write. Lists never copy this buffer.
    log: VecDeque<u8>,
    pid: Option<u32>,
    origins: BTreeMap<u16, String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Managed {
    fn matches(&self, project: &str, thread: Option<&str>) -> bool {
        self.project_id == project && self.thread_id.as_deref() == thread
    }

    // Deleting a project includes all its conversations. Access to the
    // project folder itself still requires an exact, threadless match.
    fn removed_by(&self, project: Option<&str>, thread: Option<&str>) -> bool {
        project == Some(self.project_id.as_str())
            || (thread.is_some() && self.thread_id.as_deref() == thread)
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ActiveTask {
    project_id: String,
    thread_id: Option<String>,
    task_id: String,
    kind: TaskKind,
    cwd: PathBuf,
    stopping: bool,
    ports: Vec<u16>,
    check_name: Option<String>,
    landing_target: Option<String>,
}

impl TaskRunner {
    pub(super) fn active_tasks(&self) -> Vec<ActiveTask> {
        self.pool
            .lock()
            .tasks
            .iter()
            .filter_map(|entry| {
                let run = entry.state.lock();
                let task = &run.task;
                task.status.active().then(|| ActiveTask {
                    project_id: entry.project_id.clone(),
                    thread_id: entry.thread_id.clone(),
                    task_id: task.task_id.clone(),
                    kind: task.kind,
                    cwd: task.cwd.clone(),
                    stopping: task.status == Status::Stopping,
                    ports: task.ports.clone(),
                    check_name: task.check_name.clone(),
                    landing_target: task.landing.as_ref().map(|check| check.target_branch.clone()),
                })
            })
            .collect()
    }

    pub fn busy(&self, project_id: Option<&str>, thread_id: Option<&str>) -> bool {
        self.pool.lock().tasks.iter().any(|entry| {
            entry.removed_by(project_id, thread_id) && entry.state.lock().task.status.active()
        })
    }

    pub fn forget_scope(&self, project_id: Option<&str>, thread_id: Option<&str>) {
        self.pool.lock().tasks.retain(|entry| {
            !entry.removed_by(project_id, thread_id) || entry.state.lock().task.status.active()
        });
    }

    pub fn shutdown(&self) {
        let mut pool = self.pool.lock();
        pool.closed = true;
        for entry in &pool.tasks {
            let _ = entry.state.lock().stop();
        }
    }

    /// Tauri exits the runtime after the final Exit callback. Give stopped
    /// checks time to reap their children and remove temporary build output.
    pub async fn drain_checkouts(&self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if !self.pool.lock().tasks.iter().any(|entry| {
                    let run = entry.state.lock();
                    run.task.landing.is_some() && run.task.status.active()
                }) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
    }

    fn list(&self, project: &str, thread: Option<&str>, root: Option<&Path>) -> Vec<WorkbenchTask> {
        self.pool
            .lock()
            .tasks
            .iter()
            .filter(|task| task.matches(project, thread))
            .filter_map(|entry| {
                let run = entry.state.lock();
                let stale = Some(run.binding.as_path()) != root;
                // Older jobs may still block deletion. Expose their stop handles,
                // never their logs or check results in the new workspace.
                (!stale || run.task.status.active()).then(|| WorkbenchTask {
                    stale,
                    info: run.task.clone(),
                })
            })
            .collect()
    }

    fn find(&self, project: &str, thread: Option<&str>, id: &str) -> Result<Shared, IpcError> {
        self.pool
            .lock()
            .tasks
            .iter()
            .find(|entry| entry.matches(project, thread) && entry.state.lock().task.task_id == id)
            .map(|entry| entry.state.clone())
            .ok_or_else(|| "Unknown workbench task".into())
    }

    fn read_log(
        &self,
        project: &str,
        thread: Option<&str>,
        id: &str,
        root: &Path,
        cursor: Option<u64>,
    ) -> Result<TaskLog, IpcError> {
        let state = self.find(project, thread, id)?;
        let run = state.lock();
        if run.binding != root {
            return Err(IpcError::invalid_input("Workspace changed. Reload the task list."));
        }
        Ok(run.read_log(cursor))
    }

    async fn start(
        &self,
        root: PathBuf,
        project: String,
        thread: Option<String>,
        kind: TaskKind,
        command: String,
    ) -> Result<WorkbenchTask, IpcError> {
        self.launch(
            root,
            project,
            thread,
            ProjectCheck {
                kind,
                command,
                name: None,
                landing: None,
            },
            None,
        )
        .await
    }

    async fn launch(
        &self,
        binding: PathBuf,
        project: String,
        thread: Option<String>,
        check: ProjectCheck,
        mut checkout: Option<LandingCheckout>,
    ) -> Result<WorkbenchTask, IpcError> {
        let ProjectCheck {
            kind,
            command,
            name,
            landing,
        } = check;
        let (root, landing) = match (landing, checkout.as_mut()) {
            (None, None) => (binding.clone(), None),
            (Some(request), Some(dir)) => (
                dir.path().to_owned(),
                Some(LandingCheck {
                    target_branch: request.target_branch,
                    revision: request.revision,
                    file_count: request.selected_paths.len(),
                    selected_indices: std::mem::take(&mut dir.selected_indices),
                }),
            ),
            _ => return Err(IpcError::invalid_input("Missing landing checkout or request")),
        };
        if command.trim().is_empty() || command.len() > 8192 || command.contains('\0') {
            return Err(IpcError::invalid_input("Enter a valid command (up to 8192 bytes)"));
        }
        let revision = match kind {
            TaskKind::Server | TaskKind::Setup => None,
            _ => revision(&root).await,
        };
        if checkout
            .as_ref()
            .is_some_and(|dir| revision.as_ref() != Some(&dir.tree))
        {
            return Err(IpcError::invalid_input("Unable to verify the temporary Git tree"));
        }
        let mut pool = self.pool.lock();
        if pool.closed {
            return Err(IpcError::invalid_input("Workbench is closing"));
        }
        let mut running = 0;
        for entry in &pool.tasks {
            let current = entry.state.lock();
            if current.task.status.active() {
                running += 1;
                let duplicate = current.binding == binding
                    && current.task.kind == kind
                    && (matches!(kind, TaskKind::Setup | TaskKind::Lint | TaskKind::Build)
                        || current.task.command == command);
                if duplicate {
                    return Err(IpcError::invalid_input("A task of this kind is already running in this workspace"));
                }
            }
        }
        if running >= MAX_RUNNING {
            return Err(IpcError::invalid_input("Stop a running task before starting another"));
        }

        let child = shell(&root, &command).spawn().map_err(IpcError::internal)?;
        let task = TaskInfo {
            task_id: ollie_core::new_id("job"),
            kind,
            command,
            cwd: root,
            status: Status::Running,
            exit_code: None,
            started_at: now_ms(),
            finished_at: None,
            log_cursor: 0,
            ports: Vec::new(),
            revision,
            check_name: name,
            landing,
        };
        let state = Arc::new(Mutex::new(Run {
            binding,
            task: task.clone(),
            log: VecDeque::new(),
            pid: child.id(),
            origins: BTreeMap::new(),
        }));
        pool.tasks.push_front(Managed {
            project_id: project.clone(),
            thread_id: thread.clone(),
            state: state.clone(),
        });
        // Do not evict active jobs, even when a long-running server is older
        // than all saved checks. Drop only finished records from this process.
        let mut total = pool
            .tasks
            .iter()
            .filter(|t| t.state.lock().task.status.active())
            .count();
        let mut same_scope = pool
            .tasks
            .iter()
            .filter(|t| {
                t.matches(&project, thread.as_deref()) && t.state.lock().task.status.active()
            })
            .count();
        pool.tasks.retain(|entry| {
            if entry.state.lock().task.status.active() {
                return true;
            }
            if entry.matches(&project, thread.as_deref()) {
                same_scope += 1;
                if same_scope > MAX_PER_SCOPE {
                    return false;
                }
            }
            total += 1;
            total <= MAX_HISTORY
        });
        #[cfg(target_os = "macos")]
        if kind == TaskKind::Server {
            tokio::spawn(watch_listeners(Arc::downgrade(&state)));
        }
        tokio::spawn(supervise(child, state, checkout));
        Ok(WorkbenchTask {
            info: task,
            stale: false,
        })
    }
}

impl Drop for TaskRunner {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Run {
    fn tail(&self, bytes: usize) -> String {
        let mut start = self.log.len().saturating_sub(bytes);
        // A ring wrap or a smaller requested window can split a codepoint.
        while self.log.get(start).is_some_and(|ch| ch & 0xc0 == 0x80) {
            start += 1;
        }
        String::from_utf8(self.log.range(start..).copied().collect())
            .expect("only valid UTF-8 is appended")
    }

    // Cursors count sanitized UTF-8 bytes since launch. A gap in the returned
    // range tells the client to replace its tail after a large burst or wrap.
    fn read_log(&self, after: Option<u64>) -> TaskLog {
        let cursor = self.task.log_cursor;
        let bytes = match after {
            None => LOG_BYTES, // explicitly requested scrollback
            Some(start) if start <= cursor => (cursor - start).min(PREVIEW_BYTES as u64) as usize,
            Some(_) => PREVIEW_BYTES,
        };
        let log = self.tail(bytes);
        TaskLog {
            task_id: self.task.task_id.clone(),
            start: cursor - log.len() as u64,
            cursor,
            log,
        }
    }

    fn stop(&mut self) -> Result<(), IpcError> {
        if self.task.status == Status::Running {
            if let Some(pid) = self.pid {
                terminate_group(pid).map_err(IpcError::internal)?;
                self.task.status = Status::Stopping;
                self.task.ports.clear();
            }
        }
        Ok(())
    }

    fn append(&mut self, text: &str) {
        if self.task.kind == TaskKind::Server && self.origins.len() < MAX_PORTS {
            // URLs are often split across writes. Re-scan the prior tail only.
            let mut recent = self.tail(128);
            recent.push_str(text);
            // If the last token ends in digits it may be an unfinished port
            // number. Wait for a delimiter before treating it as a URL.
            for (port, origin) in recent
                .split_inclusive(char::is_whitespace)
                .filter(|word| !word.as_bytes().last().is_some_and(u8::is_ascii_digit))
                .filter_map(|word| local_origin(word.trim_end()))
            {
                self.origins.insert(port, origin);
                // On macOS expose only ports actually owned by this group.
                #[cfg(not(target_os = "macos"))]
                if !self.task.ports.contains(&port) {
                    self.task.ports.push(port);
                }
                if self.origins.len() >= MAX_PORTS {
                    break;
                }
            }
        }
        self.task.log_cursor += text.len() as u64;
        let trim = (self.log.len() + text.len()).saturating_sub(LOG_BYTES);
        if trim > 0 {
            self.log.drain(..trim.min(self.log.len()));
        }
        self.log
            .extend(&text.as_bytes()[text.len().saturating_sub(LOG_BYTES)..]);
    }

    fn origin(&self, port: u16) -> Result<String, IpcError> {
        if self.task.status == Status::Running
            && self.pid.is_some()
            && self.task.ports.contains(&port)
        {
            if let Some(url) = self.origins.get(&port) {
                return Ok(url.clone());
            }
            return Ok(format!("http://localhost:{port}/"));
        }
        Err(IpcError::invalid_input("No running server advertised this local port"))
    }
}

// Never hand log text to a URL opener. Rebuild a loopback-only origin from
// known schemes, host literals and a bounded, nonzero decimal port.
fn local_origin(word: &str) -> Option<(u16, String)> {
    let word = word.trim_matches(['(', ')', '"', '\'', ',', ';']);
    let (scheme, address) = match word.split_once("://") {
        Some(("https", addr)) => ("https", addr),
        Some(("http", addr)) => ("http", addr),
        Some(_) => return None,
        None => ("http", word),
    };
    let (host, port) = address.split(['/', '?', '#']).next()?.rsplit_once(':')?;
    let host = match host {
        "localhost" | "127.0.0.1" | "[::1]" => host,
        "0.0.0.0" | "[::]" => "localhost",
        _ => return None,
    };
    if !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port.parse().ok()?;
    (port > 0).then(|| (port, format!("{scheme}://{host}:{port}/")))
}

// Logs need not contain a URL (e.g. buffered Python), and a project may
// mention unrelated hosts. Query only this task's process group, once per
// interval independent of webview polling. Never open a logged path or query.
#[cfg(target_os = "macos")]
async fn refresh_listeners(state: &Shared) -> Result<(), IpcError> {
    let pid = {
        let run = state.lock();
        if run.task.kind != TaskKind::Server || run.task.status != Status::Running {
            return Err(IpcError::invalid_input("Server is not running"));
        }
        run.pid.ok_or("Server has exited")?
    };
    let output = tokio::time::timeout(
        Duration::from_secs(2),
        Command::new("/usr/sbin/lsof")
            .args([
                "-nP",
                "-a",
                "-g",
                &pid.to_string(),
                "-iTCP",
                "-sTCP:LISTEN",
                "-Ftn",
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Local port detection timed out".to_owned())?
    .map_err(IpcError::internal)?;
    let mut run = state.lock();
    if run.pid != Some(pid) || run.task.status != Status::Running {
        return Err(IpcError::invalid_input("Server has exited"));
    }
    run.task.ports.clear();
    // lsof exits 1 when the listener set is empty.
    if !output.status.success() && output.status.code() != Some(1) {
        return Err(IpcError::invalid_input("Could not inspect local server ports"));
    }
    let mut wildcard = "127.0.0.1";
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        match line {
            "tIPv4" => wildcard = "127.0.0.1",
            "tIPv6" => wildcard = "[::1]",
            _ => {}
        }
        let Some((host, number)) = line.strip_prefix('n').and_then(|v| v.rsplit_once(':')) else {
            continue;
        };
        let host = match host {
            "*" => wildcard,
            "127.0.0.1" | "0.0.0.0" => "127.0.0.1",
            "[::1]" | "[::]" => "[::1]",
            _ => continue,
        };
        let Ok(port) = number.parse::<u16>() else {
            continue;
        };
        if port == 0 || run.task.ports.contains(&port) {
            continue;
        }
        let scheme = match run.origins.get(&port) {
            Some(url) if url.starts_with("https://") => "https",
            _ => "http",
        };
        run.origins
            .insert(port, format!("{scheme}://{host}:{port}/"));
        run.task.ports.push(port);
        if run.task.ports.len() == MAX_PORTS {
            break;
        }
    }
    run.task.ports.sort_unstable();
    Ok(())
}

#[cfg(target_os = "macos")]
async fn watch_listeners(task: std::sync::Weak<Mutex<Run>>) {
    tokio::time::sleep(Duration::from_millis(500)).await;
    while let Some(state) = task.upgrade() {
        if state.lock().task.status != Status::Running {
            break;
        }
        let _ = refresh_listeners(&state).await;
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

fn command_path() -> String {
    let inherited = std::env::var("PATH").ok();
    #[cfg(target_os = "macos")]
    {
        // Finder usually supplies only /usr/bin:/bin:/usr/sbin:/sbin.
        // Respect explicit PATH entries, then prefer rustup shims over a
        // separate Homebrew compiler so rust-toolchain.toml is honored.
        let mut dirs: Vec<_> =
            std::env::split_paths(inherited.as_deref().unwrap_or("/usr/bin:/bin")).collect();
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            dirs.push(home.join(".cargo/bin"));
            dirs.push(home.join(".local/bin/node/bin"));
        }
        dirs.push(PathBuf::from("/opt/homebrew/opt/rustup/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/rustup/bin"));
        if let Ok(path) = std::env::join_paths(dirs) {
            return ollie_agents::enrich_path(path.to_str());
        }
    }
    ollie_agents::enrich_path(inherited.as_deref())
}

fn shell(root: &Path, command: &str) -> Command {
    #[cfg(windows)]
    let mut cmd = {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/s", "/c"])
            .raw_arg(format!("\"{command}\""))
            .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    };
    #[cfg(unix)]
    let mut cmd = {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", command]).process_group(0);
        cmd
    };
    // The desktop may have been started from a different Git repository.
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
    cmd.current_dir(root)
        .env("PATH", command_path())
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}

#[cfg(unix)]
fn terminate_group(pid: u32) -> std::io::Result<()> {
    use rustix::process::{getpgrp, kill_process_group, Pid, Signal};
    let group = i32::try_from(pid)
        .ok()
        .and_then(Pid::from_raw)
        .filter(|id| *id != Pid::INIT && *id != getpgrp())
        .ok_or_else(|| std::io::Error::other("Invalid child process group"))?;
    match kill_process_group(group, Signal::KILL) {
        Ok(()) | Err(rustix::io::Errno::SRCH) => Ok(()),
        Err(err) => Err(err.into()),
    }
}

#[cfg(windows)]
fn terminate_group(pid: u32) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    let status = std::process::Command::new("taskkill.exe")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(0x0800_0000)
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other("Failed to stop workbench task"))
    }
}

// A pipe can split a multi-byte codepoint or a color control sequence at any
// byte. Decode incrementally without retaining unbounded lines.
async fn capture(mut pipe: impl AsyncRead + Unpin, state: Shared) {
    let mut buf = [0_u8; 8192];
    let mut pending = Vec::new();
    enum Output {
        Text,
        Escape,
        Csi,
        Osc,
        OscEscape,
    }
    let mut mode = Output::Text;
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        for &b in &buf[..n] {
            // Suppress color, terminal titles, hyperlinks and their hidden
            // targets. Preserve the human-readable text around them.
            mode = match (mode, b) {
                (Output::Osc, 0x1b) => Output::OscEscape,
                (Output::OscEscape, b'\\') | (Output::Osc, 7) => Output::Text,
                (Output::OscEscape | Output::Osc, _) => Output::Osc,
                (_, 0x1b) => Output::Escape,
                (Output::Escape, b'[') => Output::Csi,
                (Output::Escape, b']') => Output::Osc,
                (Output::Escape, _) | (Output::Csi, 0x40..=0x7e) => Output::Text,
                (Output::Csi, _) => Output::Csi,
                (Output::Text, _) => {
                    if b >= 32 || matches!(b, b'\n' | b'\r' | b'\t') {
                        pending.push(b);
                    }
                    Output::Text
                }
            };
        }
        let mut complete = pending.len();
        let mut at = 0;
        while let Err(error) = std::str::from_utf8(&pending[at..]) {
            at += error.valid_up_to();
            let Some(invalid) = error.error_len() else {
                complete = at;
                break;
            };
            at += invalid;
        }
        if complete > 0 {
            state
                .lock()
                .append(&String::from_utf8_lossy(&pending[..complete]));
            pending.drain(..complete);
        }
    }
    if !pending.is_empty() {
        state.lock().append(&String::from_utf8_lossy(&pending));
    }
}

async fn supervise(mut child: Child, state: Shared, checkout: Option<LandingCheckout>) {
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let pipes = async {
        tokio::join!(
            capture(stdout, state.clone()),
            capture(stderr, state.clone())
        );
    };
    tokio::pin!(pipes);
    let (result, drain) = tokio::select! {
        result = child.wait() => (result, true),
        _ = &mut pipes => (child.wait().await, false),
    };
    // A background grandchild may still hold an output pipe. Clean the
    // process group and allow a short drain before presenting final status.
    let verify = {
        let mut run = state.lock();
        run.task.ports.clear();
        #[cfg(unix)]
        if let Some(pid) = run.pid.take() {
            if run.task.status != Status::Stopping {
                let _ = terminate_group(pid);
            }
        }
        #[cfg(windows)]
        {
            run.pid = None;
        }
        if run.task.status == Status::Stopping {
            None
        } else {
            run.task.revision.as_ref().map(|_| run.task.cwd.clone())
        }
    };
    if drain {
        let _ = tokio::time::timeout(Duration::from_secs(1), pipes).await;
    }
    let end_revision = match verify {
        Some(root) => revision(&root).await,
        None => None,
    };
    // Keep the disposable tree alive through process group shutdown, pipe
    // draining and final verification. Remove build output off the async pool.
    if let Some(checkout) = checkout {
        let removed = tokio::task::spawn_blocking(move || checkout.close()).await;
        if !matches!(removed, Ok(Ok(()))) {
            let mut run = state.lock();
            let path = run.task.cwd.display().to_string();
            run.append(&format!("\nFailed to remove temporary checkout: {path}\n"));
            run.task.revision = None;
        }
    }
    let mut run = state.lock();
    if run.task.revision != end_revision {
        run.task.revision = None;
    }
    run.task.finished_at = Some(now_ms());
    run.task.exit_code = result.as_ref().ok().and_then(|status| status.code());
    run.task.status = match result {
        _ if run.task.status == Status::Stopping => Status::Cancelled,
        Ok(status) if status.success() => Status::Passed,
        Ok(_) => Status::Failed,
        Err(e) => {
            run.append(&format!("\n{e}\n"));
            Status::Failed
        }
    };
}

async fn revision(root: &Path) -> Option<String> {
    // A blocked filter or very large tree must not leave a task stuck
    // in Running. Unknown revisions are never certified for landing.
    tokio::time::timeout(
        Duration::from_secs(10),
        ollie_workspace::git::current_workspace_tree(root),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten()
}

pub(super) fn main_window(window: &WebviewWindow) -> Result<(), IpcError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(IpcError::permission_denied("Only the main window can access workbench tasks"))
    }
}

#[tauri::command]
pub async fn start_workbench_task(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    runner: State<'_, TaskRunner>,
    thread_id: Option<String>,
    project_id: String,
    kind: TaskKind,
    command: String,
) -> Result<WorkbenchTask, IpcError> {
    main_window(&window)?;
    let _guard = super::WORKBENCH_LIFECYCLE.read().await;
    let root = engine
        .workbench_root(thread_id.as_deref(), Some(&project_id))
        .await
        .map_err(err_to_ipc)?;
    runner
        .start(root, project_id, thread_id, kind, command)
        .await
}

#[tauri::command]
pub async fn start_project_check(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    runner: State<'_, TaskRunner>,
    project_id: String,
    thread_id: Option<String>,
    check: ProjectCheck,
) -> Result<WorkbenchTask, IpcError> {
    main_window(&window)?;
    check.validate()?;
    let _guard = super::WORKBENCH_LIFECYCLE.read().await;
    let (root, checkout) = if let Some(request) = &check.landing {
        let thread = thread_id
            .as_deref()
            .ok_or("Select a local isolated worktree")?;
        let (root, checkout) = engine
            .prepare_landing_check(&project_id, thread, request)
            .await
            .map_err(err_to_ipc)?;
        (root, Some(checkout))
    } else {
        let root = engine
            .workbench_root(thread_id.as_deref(), Some(&project_id))
            .await
            .map_err(err_to_ipc)?;
        (root, None)
    };
    runner
        .launch(root, project_id, thread_id, check, checkout)
        .await
}

#[tauri::command]
pub async fn list_workbench_tasks(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    runner: State<'_, TaskRunner>,
    thread_id: Option<String>,
    project_id: String,
) -> Result<Vec<WorkbenchTask>, IpcError> {
    main_window(&window)?;
    let root = engine
        .workbench_binding(thread_id.as_deref(), &project_id)
        .ok();
    Ok(runner.list(&project_id, thread_id.as_deref(), root.as_deref()))
}

#[tauri::command]
pub async fn read_workbench_log(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    runner: State<'_, TaskRunner>,
    project_id: String,
    thread_id: Option<String>,
    task_id: String,
    cursor: Option<u64>,
) -> Result<TaskLog, IpcError> {
    main_window(&window)?;
    let root = engine
        .workbench_binding(thread_id.as_deref(), &project_id)
        .map_err(err_to_ipc)?;
    runner.read_log(&project_id, thread_id.as_deref(), &task_id, &root, cursor)
}

#[tauri::command]
pub async fn stop_workbench_task(
    window: WebviewWindow,
    runner: State<'_, TaskRunner>,
    project_id: String,
    thread_id: Option<String>,
    task_id: String,
) -> Result<(), IpcError> {
    main_window(&window)?;
    let state = runner.find(&project_id, thread_id.as_deref(), &task_id)?;
    let pid = {
        let mut run = state.lock();
        if run.task.status != Status::Running {
            return Ok(());
        }
        let Some(pid) = run.pid else {
            return Ok(());
        };
        run.task.status = Status::Stopping;
        run.task.ports.clear();
        pid
    };
    let res = tokio::task::spawn_blocking(move || terminate_group(pid))
        .await
        .map_err(IpcError::internal)?;
    if let Err(err) = res {
        let mut run = state.lock();
        if run.task.status == Status::Stopping && run.pid == Some(pid) {
            run.task.status = Status::Running;
        }
        return Err(IpcError::internal(err));
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_revision(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: Option<String>,
    project_id: String,
) -> Result<Option<String>, IpcError> {
    main_window(&window)?;
    let _guard = super::WORKBENCH_LIFECYCLE.read().await;
    let root = engine
        .workbench_root(thread_id.as_deref(), Some(&project_id))
        .await
        .map_err(err_to_ipc)?;
    Ok(revision(&root).await)
}

#[tauri::command]
pub async fn open_workbench_port(
    window: WebviewWindow,
    engine: State<'_, Arc<OllieEngine>>,
    runner: State<'_, TaskRunner>,
    project_id: String,
    thread_id: Option<String>,
    task_id: String,
    port: u16,
) -> Result<(), IpcError> {
    main_window(&window)?;
    let state = runner.find(&project_id, thread_id.as_deref(), &task_id)?;
    let root = engine
        .workbench_binding(thread_id.as_deref(), &project_id)
        .map_err(err_to_ipc)?;
    if state.lock().task.cwd != root {
        return Err(IpcError::invalid_input("Workspace changed. Start a new server."));
    }
    #[cfg(target_os = "macos")]
    refresh_listeners(&state).await?;
    let url = state.lock().origin(port)?;
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(windows)]
    let mut cmd = {
        let mut cmd = Command::new("rundll32.exe");
        cmd.arg("url.dll,FileProtocolHandler")
            .creation_flags(0x0800_0000);
        cmd
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let mut cmd = Command::new("xdg-open");
    if cmd
        .arg(url)
        .status()
        .await
        .map_err(IpcError::internal)?
        .success()
    {
        Ok(())
    } else {
        Err(IpcError::invalid_input("Failed to open local preview"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{sleep, timeout};

    #[test]
    fn preview_links_are_loopback_origins_only() {
        for (word, expected) in [
            (
                "http://localhost:5173/abc?q=ignored#anchor",
                "http://localhost:5173/",
            ),
            ("(https://[::1]:443/)", "https://[::1]:443/"),
            ("127.0.0.1:9000", "http://127.0.0.1:9000/"),
            ("0.0.0.0:80", "http://localhost:80/"),
        ] {
            assert_eq!(local_origin(word).unwrap().1, expected);
        }
        for word in [
            "file://localhost:3000/",
            "http://localhost:12000@evil.example:443",
            "https://localhost.evil.example:443",
            "localhost:0",
            "[::1]:99999",
            "localhost:+80",
            "example.com:8080",
        ] {
            assert!(local_origin(word).is_none(), "{word}");
        }
    }

    fn sample_run() -> Run {
        Run {
            binding: PathBuf::new(),
            task: TaskInfo {
                task_id: "test".into(),
                kind: TaskKind::Server,
                command: "test".into(),
                cwd: PathBuf::new(),
                status: Status::Running,
                exit_code: None,
                started_at: 0,
                finished_at: None,
                log_cursor: 0,
                ports: vec![],
                revision: None,
                check_name: None,
                landing: None,
            },
            log: VecDeque::new(),
            pid: None,
            origins: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn logs_survive_byte_boundaries_and_have_distinct_preview_and_read_limits() {
        use tokio::io::AsyncWriteExt;
        let state = Arc::new(Mutex::new(sample_run()));
        let (mut writer, reader) = tokio::io::duplex(1);
        let send = async move {
            writer.write_all("\x1b[32m正常\x1b[0m\n\x1b]8;;https://localhost:9000/\x1b\\文档\x1b]8;;\x07\nhttps://localhost:5100/\n".as_bytes()).await.unwrap();
        };
        tokio::join!(send, capture(reader, state.clone()));
        let mut run = state.lock();
        assert_eq!(run.tail(LOG_BYTES), "正常\n文档\nhttps://localhost:5100/\n");
        assert_eq!(run.origins[&5100], "https://localhost:5100/");
        assert_eq!(run.origins.len(), 1, "partial port numbers must be ignored");
        assert!(!run.origins.contains_key(&9000));
        run.append(&"汉字".repeat(PREVIEW_BYTES / 5));
        let preview = run.read_log(Some(0));
        assert!(preview.start > 0 && preview.log.len() <= PREVIEW_BYTES);
        assert_eq!(run.read_log(None).start, 0);
        run.append(&"🙂".repeat(LOG_BYTES / 4 + 1));
        run.append("end");
        let long = run.read_log(None);
        assert!(long.start > 0 && long.log.len() <= LOG_BYTES);
        assert!(!long.log.contains('�'));
        assert!(long.log.ends_with("🙂end"));
    }

    #[test]
    fn log_reads_return_only_new_utf8_bytes_and_signal_gaps_after_a_burst() {
        let mut run = sample_run();
        run.append("A中文");
        let first = run.read_log(Some(0));
        assert_eq!(first.start, 0);
        assert_eq!(first.cursor, 7);
        assert_eq!(run.read_log(Some(2)).log, "文");
        assert_eq!(run.read_log(Some(u64::MAX)).log, first.log);
        run.append("🙂\n");
        let next = run.read_log(Some(first.cursor));
        assert_eq!(next.log, "🙂\n");
        assert_eq!(next.start, first.cursor);
        assert_eq!(next.cursor, first.cursor + 5);
        let unchanged = run.read_log(Some(next.cursor));
        assert_eq!(
            (unchanged.start, unchanged.cursor),
            (next.cursor, next.cursor)
        );
        assert!(unchanged.log.is_empty());

        run.append(&"文".repeat(LOG_BYTES));
        let tail = run.read_log(Some(next.cursor));
        assert!(tail.start > next.cursor);
        assert_eq!(tail.cursor, next.cursor + 3 * LOG_BYTES as u64);
        assert_eq!(tail.log, "文".repeat(PREVIEW_BYTES / 3));
        assert_eq!(tail.start + tail.log.len() as u64, tail.cursor);
        let full = run.read_log(None);
        assert_eq!(full.log, "文".repeat(LOG_BYTES / 3));
        assert_eq!(full.cursor, tail.cursor);
        run.append("done");
        assert_eq!(run.read_log(Some(tail.cursor)).log, "done");
    }

    async fn launch(runner: &TaskRunner, dir: &Path, kind: TaskKind, cmd: &str) -> Shared {
        let task = runner
            .start(
                dir.to_path_buf(),
                "project".into(),
                Some("thread".into()),
                kind,
                cmd.into(),
            )
            .await
            .unwrap();
        runner
            .find("project", Some("thread"), &task.info.task_id)
            .unwrap()
    }

    async fn wait(state: &Shared) -> TaskInfo {
        timeout(Duration::from_secs(12), async {
            loop {
                if !state.lock().task.status.active() {
                    return state.lock().task.clone();
                }
                sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("task should exit")
    }

    #[test]
    fn project_checks_accept_only_single_line_commands_and_named_tests() {
        let mut check = ProjectCheck {
            name: Some("接口测试".into()),
            kind: TaskKind::Test,
            command: "cargo test".into(),
            landing: None,
        };
        assert!(check.validate().is_ok());
        for name in ["", "   ", "x\nx", &"汉".repeat(43)] {
            check.name = Some(name.into());
            assert!(check.validate().is_err());
        }
        check.name = None;
        for kind in [TaskKind::Setup, TaskKind::Server] {
            check.kind = kind;
            assert!(check.validate().is_err());
        }
        check.kind = TaskKind::Lint;
        for command in ["", "one\r\ntwo", "nul\0", &"a".repeat(8193)] {
            check.command = command.into();
            assert!(check.validate().is_err());
        }
    }

    #[tokio::test]
    async fn landing_tasks_check_the_private_tree_but_keep_original_log_binding_and_clean_up() {
        use ollie_workspace::{
            prepare_landing_check, preview_land_worktree, run_git, WorktreeEngine,
        };
        let project = tempfile::tempdir().unwrap();
        let repo = project.path();
        let base = tempfile::tempdir().unwrap();
        run_git(repo, &["init", "-b", "main"]).await.unwrap();
        run_git(
            repo,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@local",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "--allow-empty",
                "-m",
                "base",
            ],
        )
        .await
        .unwrap();
        let ws = WorktreeEngine::ensure_thread_worktree(
            repo,
            base.path(),
            "project",
            "thread",
            ollie_core::WorktreePolicy::IsolatedWorktree,
            Some("main"),
        )
        .await
        .unwrap();
        let wt = ws.workspace_path;
        std::fs::write(wt.join("chosen"), "selected").unwrap();
        std::fs::write(wt.join("other"), "omit").unwrap();
        let preview = preview_land_worktree(repo, &wt, "thread", "main")
            .await
            .unwrap();
        let runner = TaskRunner::default();
        for (command, status, verified) in [
            ("git ls-files", Status::Passed, true),
            ("echo changed > chosen", Status::Passed, false),
            ("exit 7", Status::Failed, true),
            #[cfg(unix)]
            ("sleep 30", Status::Cancelled, false),
        ] {
            let request = LandingRequest {
                target_branch: "main".into(),
                revision: preview.revision.clone(),
                selected_paths: vec!["chosen".into()],
                commit_message: None,
            };
            let check = prepare_landing_check(repo, &wt, "thread", &request)
                .await
                .unwrap();
            let dir = check.path().to_path_buf();
            let expected = check.tree.clone();
            let task = runner
                .launch(
                    wt.clone(),
                    "project".into(),
                    Some("thread".into()),
                    ProjectCheck {
                        kind: TaskKind::Test,
                        name: Some("unit".into()),
                        command: command.into(),
                        landing: Some(request),
                    },
                    Some(check),
                )
                .await
                .unwrap();
            let id = &task.info.task_id;
            let thread = Some("thread");
            if status == Status::Cancelled {
                assert!(runner.busy(None, thread));
                assert!(!runner.list("project", thread, Some(&wt))[0].stale);
                assert!(runner.list("project", thread, Some(&dir))[0].stale);
                runner.shutdown();
                runner.drain_checkouts().await;
                assert!(!runner.busy(None, thread));
            }
            let result = wait(&runner.find("project", thread, id).unwrap()).await;
            assert_eq!(result.status, status);
            assert_eq!(result.revision, verified.then_some(expected));
            assert_eq!(result.check_name.as_deref(), Some("unit"));
            assert_eq!(result.landing.unwrap().selected_indices, vec![0]);
            assert!(!dir.exists());
            assert_eq!(
                std::fs::read_to_string(wt.join("chosen")).unwrap(),
                "selected"
            );
            assert!(!repo.join("chosen").exists());
            assert!(runner.list("project", thread, Some(&dir)).is_empty());
            assert_eq!(
                runner.list("project", thread, Some(&wt))[0].info.task_id,
                *id
            );
            assert!(runner.read_log("project", thread, id, &dir, None).is_err());
            let log = runner.read_log("project", thread, id, &wt, None).unwrap();
            if command == "git ls-files" {
                assert_eq!(log.log.trim(), "chosen");
            }
        }
    }

    #[tokio::test]
    async fn task_polling_is_metadata_only_and_log_reads_follow_the_active_directory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let runner = TaskRunner::default();
        let job = launch(&runner, root, TaskKind::Setup, "echo final").await;
        let task = wait(&job).await;
        let id = &task.task_id;
        let thread = Some("thread");
        let rows = runner.list("project", thread, Some(root));
        let json = serde_json::to_value(&rows[0]).unwrap();
        assert!(json.get("log").is_none());
        assert_eq!(json["logCursor"], task.log_cursor);
        let tail = runner
            .read_log("project", thread, id, root, Some(0))
            .unwrap();
        assert_eq!(tail.task_id, *id);
        assert_eq!(tail.cursor, task.log_cursor);
        assert!(tail.log.contains("final"));
        assert!(runner.read_log("project", None, id, root, Some(0)).is_err());
        assert!(runner
            .read_log("project", thread, id, &root.join("other"), None)
            .is_err());
    }

    #[tokio::test]
    async fn task_access_and_deletion_respect_project_and_conversation_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let runner = TaskRunner::default();
        let mut ids = Vec::new();
        for (project, thread) in [
            ("p", None),
            ("p", Some("a")),
            ("p", Some("b")),
            ("other", None),
        ] {
            let task = runner
                .start(
                    dir.path().into(),
                    project.into(),
                    thread.map(String::from),
                    TaskKind::Setup,
                    "echo sample".into(),
                )
                .await
                .unwrap();
            let id = task.info.task_id;
            let run = runner.find(project, thread, &id).unwrap();
            wait(&run).await;
            assert!(run.lock().read_log(None).log.contains("sample"));
            ids.push(id);
        }
        assert!(runner.find("other", Some("a"), &ids[1]).is_err());
        assert!(runner.find("p", Some("b"), &ids[1]).is_err());
        assert!(runner.find("p", None, &ids[1]).is_err());
        assert!(runner.find("p", Some("a"), &ids[0]).is_err());

        runner.forget_scope(None, Some("a"));
        assert!(runner.find("p", Some("a"), &ids[1]).is_err());
        assert!(runner.list("p", Some("a"), Some(dir.path())).is_empty());
        assert!(runner.find("p", None, &ids[0]).is_ok());
        assert!(runner.find("p", Some("b"), &ids[2]).is_ok());

        runner.forget_scope(Some("p"), None);
        assert!(runner.find("p", None, &ids[0]).is_err());
        assert!(runner.find("p", Some("b"), &ids[2]).is_err());
        assert!(runner.find("other", None, &ids[3]).is_ok());
    }

    #[tokio::test]
    async fn checks_preserve_the_index_and_do_not_certify_a_changed_tree() {
        use ollie_workspace::run_git;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        run_git(root, &["init", "-q"]).await.unwrap();
        std::fs::write(root.join("source.txt"), "initial").unwrap();
        run_git(root, &["add", "source.txt"]).await.unwrap();
        std::fs::write(root.join("source.txt"), "partial").unwrap();
        let original = revision(root).await.expect("private tree");
        let runner = TaskRunner::default();
        let test = launch(
            &runner,
            root,
            TaskKind::Test,
            "echo tested && echo failure >&2 && exit 7",
        )
        .await;
        let result = wait(&test).await;
        assert_eq!(result.status, Status::Failed);
        assert_eq!(result.exit_code, Some(7));
        let log = test.lock().read_log(None).log;
        assert!(log.contains("tested") && log.contains("failure"));
        assert_eq!(result.revision, Some(original));
        let build = launch(&runner, root, TaskKind::Build, "echo newer > source.txt").await;
        let result = wait(&build).await;
        assert_eq!(result.status, Status::Passed);
        assert!(result.revision.is_none());
        assert_eq!(
            run_git(root, &["show", ":source.txt"])
                .await
                .unwrap()
                .stdout,
            "initial"
        );
        assert!(runner.list("project", None, Some(root)).is_empty());
        assert!(runner.list("other", Some("thread"), Some(root)).is_empty());
        let history = runner.list("project", Some("thread"), Some(root));
        assert_eq!(history.len(), 2);
        assert_eq!(history[1].info.log_cursor, log.len() as u64);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn old_directory_jobs_are_stop_only_while_waiting_and_after_rebinding() {
        let shared = tempfile::tempdir().unwrap();
        let linked = tempfile::tempdir().unwrap();
        let runner = TaskRunner::default();
        let server = launch(&runner, shared.path(), TaskKind::Server, "sleep 60").await;
        let old = wait(&launch(&runner, shared.path(), TaskKind::Setup, "echo old").await).await;
        let active = runner.active_tasks();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].project_id, "project");
        assert_eq!(active[0].thread_id.as_deref(), Some("thread"));
        assert_eq!(active[0].task_id, server.lock().task.task_id);
        let payload = serde_json::to_value(active).unwrap();
        assert!(payload[0].get("log").is_none());
        assert!(payload[0].get("command").is_none());
        let list = |root: Option<&Path>| runner.list("project", Some("thread"), root);
        assert_eq!(list(Some(shared.path())).len(), 2);
        for root in [None, Some(linked.path())] {
            let entries = list(root);
            assert_eq!(entries.len(), 1);
            assert!(entries[0].stale);
            assert_ne!(entries[0].info.task_id, old.task_id);
        }
        let new = wait(&launch(&runner, linked.path(), TaskKind::Setup, "echo new").await).await;
        let entries = list(Some(linked.path()));
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].info.task_id, new.task_id);
        assert!(!entries[0].stale);
        runner
            .find("project", Some("thread"), &entries[1].info.task_id)
            .unwrap()
            .lock()
            .stop()
            .unwrap();
        assert_eq!(wait(&server).await.status, Status::Cancelled);
        assert!(runner.active_tasks().is_empty());
        assert_eq!(list(Some(linked.path())).len(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn history_preserves_active_tasks_and_shutdown_releases_all_scopes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let runner = TaskRunner::default();
        let server = launch(&runner, root, TaskKind::Server, "sleep 60").await;
        let start = || {
            runner.start(
                root.into(),
                "project".into(),
                None,
                TaskKind::Server,
                "sleep 60".into(),
            )
        };
        assert!(start().await.is_err());
        for _ in 0..=MAX_PER_SCOPE {
            wait(&launch(&runner, root, TaskKind::Setup, "true").await).await;
        }
        assert_eq!(
            runner.list("project", Some("thread"), Some(root)).len(),
            MAX_PER_SCOPE
        );
        assert!(runner.busy(Some("project"), None));
        assert!(runner.busy(None, Some("thread")));
        assert!(!runner.busy(None, Some("other")));
        runner.shutdown();
        assert_eq!(wait(&server).await.status, Status::Cancelled);
        assert!(!runner.busy(Some("project"), None));
        assert!(start().await.is_err());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn discovers_only_this_servers_listener_and_stop_kills_its_child() {
        let dir = tempfile::tempdir().unwrap();
        let runner = TaskRunner::default();
        let other = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let unrelated = other.local_addr().unwrap().port();
        // The shell deliberately advertises an unrelated port. The real
        // listener is silent and is a grandchild of Ollie.
        let command = format!("echo http://localhost:{unrelated}/; /usr/bin/python3 -c 'import socket,time; s=socket.socket(); s.bind((\"127.0.0.1\",0)); s.listen(); time.sleep(60)' & wait");
        let server = launch(&runner, dir.path(), TaskKind::Server, &command).await;
        let port = timeout(Duration::from_secs(10), async {
            loop {
                if let Some(port) = server.lock().task.ports.first().copied() {
                    return port;
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("server should advertise its own listener");
        assert_ne!(port, unrelated);
        refresh_listeners(&server).await.unwrap();
        assert!(server.lock().origin(unrelated).is_err());
        assert_eq!(
            server.lock().origin(port).unwrap(),
            format!("http://127.0.0.1:{port}/")
        );
        server.lock().stop().unwrap();
        assert!(server.lock().origin(port).is_err());
        assert_eq!(wait(&server).await.status, Status::Cancelled);
        timeout(Duration::from_secs(3), async {
            while std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("port must be released");
    }
}

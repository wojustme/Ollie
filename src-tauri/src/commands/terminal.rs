//! Local PTYs live independently of the React view. Only the main webview can
//! start one, and its initial cwd always comes from the stored workspace.
use ollie_core::IpcError;
use crate::engine::OllieEngine;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use parking_lot::Mutex;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{State, WebviewWindow};
use tokio::sync::Notify;

const HISTORY: usize = 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const MAX_TABS: usize = 24;

fn check_window(window: &WebviewWindow) -> Result<(), IpcError> {
    if window.label() != "main" {
        return Err(IpcError::permission_denied("The terminal is only available in the main window"));
    }
    Ok(())
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 1000),
        rows: rows.clamp(1, 500),
        ..Default::default()
    }
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    id: String,
    cwd: PathBuf,
    shell: String,
    exit_code: Option<u32>,
    stale: bool,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalData {
    data: String,
    cursor: u64,
    truncated: bool,
    exit_code: Option<u32>,
}

#[derive(Default)]
struct Buffer {
    bytes: VecDeque<u8>,
    end: u64,
    eof: bool,
    exit: Option<u32>,
}

impl Buffer {
    fn append(&mut self, chunk: &[u8]) {
        self.end += chunk.len() as u64;
        let keep = HISTORY.saturating_sub(chunk.len());
        self.bytes.drain(..self.bytes.len().saturating_sub(keep));
        self.bytes
            .extend(&chunk[chunk.len().saturating_sub(HISTORY)..]);
    }

    fn read(&self, cursor: u64) -> TerminalData {
        let first = self.end - self.bytes.len() as u64;
        let start = cursor.clamp(first, self.end);
        let at = (start - first) as usize;
        let len = (self.bytes.len() - at).min(CHUNK);
        let bytes: Vec<u8> = self.bytes.range(at..at + len).copied().collect();
        let next = start + len as u64;
        TerminalData {
            // Preserve arbitrary byte boundaries. Xterm's streaming UTF-8
            // decoder can receive partial characters across separate reads.
            data: STANDARD.encode(bytes),
            cursor: next,
            truncated: cursor != start,
            exit_code: self.exit.filter(|_| self.eof && next == self.end),
        }
    }
}

#[derive(Default)]
struct Stream {
    buffer: Mutex<Buffer>,
    changed: Notify,
}

struct Session {
    project: String,
    thread: Option<String>,
    info: TerminalInfo,
    checked_binding: AtomicUsize,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    stream: Arc<Stream>,
}

impl Session {
    fn matches(&self, project: &str, thread: Option<&str>) -> bool {
        self.project == project && self.thread.as_deref() == thread
    }

    fn removed_by(&self, project: Option<&str>, thread: Option<&str>) -> bool {
        project == Some(self.project.as_str())
            || (thread.is_some() && self.thread.as_deref() == thread)
    }

    fn spawn(
        project: String,
        thread: Option<String>,
        root: &Path,
        dimensions: PtySize,
        mut command: CommandBuilder,
    ) -> Result<Arc<Self>, IpcError> {
        // portable-pty falls back to HOME for nonexistent directories.
        if !root.is_absolute() || !root.is_dir() {
            return Err(IpcError::invalid_input("Terminal workspace no longer exists"));
        }
        command.cwd(root);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        command.env("TERM_PROGRAM", "Ollie");
        let shell = command.get_shell();
        let info = TerminalInfo {
            id: ollie_core::new_id("pty"),
            shell: Path::new(&shell)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            cwd: root.to_path_buf(),
            exit_code: None,
            stale: false,
        };
        let pair = native_pty_system()
            .openpty(dimensions)
            .map_err(IpcError::internal)?;
        let mut reader = pair.master.try_clone_reader().map_err(IpcError::internal)?;
        let writer = pair.master.take_writer().map_err(IpcError::internal)?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(IpcError::internal)?;
        drop(pair.slave);
        let stream = Arc::new(Stream::default());
        let session = Arc::new(Self {
            project,
            thread,
            info,
            checked_binding: AtomicUsize::new(usize::MAX),
            master: Mutex::new(pair.master),
            child: Mutex::new(child),
            writer: Mutex::new(writer),
            stream: stream.clone(),
        });

        // Always drain the PTY, even while another tab is active.
        std::thread::Builder::new()
            .name("ollie-pty".into())
            .spawn(move || {
                let mut data = [0u8; 16384];
                loop {
                    match reader.read(&mut data) {
                        Ok(0) => break,
                        Ok(n) => {
                            stream.buffer.lock().append(&data[..n]);
                            stream.changed.notify_waiters();
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                stream.buffer.lock().eof = true;
                stream.changed.notify_waiters();
            })
            .map_err(IpcError::internal)?;

        // Reap detached shells too. Do not hold the child mutex in wait()
        // while a close command or application shutdown needs to signal it.
        let weak = Arc::downgrade(&session);
        std::thread::Builder::new()
            .name("ollie-pty-exit".into())
            .spawn(move || {
                while let Some(tab) = weak.upgrade() {
                    if tab.finished() {
                        break;
                    }
                    drop(tab);
                    std::thread::sleep(Duration::from_millis(150));
                }
            })
            .map_err(IpcError::internal)?;
        Ok(session)
    }

    fn finished(&self) -> bool {
        let mut child = self.child.lock();
        let mut buf = self.stream.buffer.lock();
        if buf.exit.is_none() {
            if let Ok(Some(status)) = child.try_wait() {
                buf.exit = Some(status.exit_code());
                self.stream.changed.notify_waiters();
            }
        }
        buf.exit.is_some()
    }

    fn info(&self) -> TerminalInfo {
        TerminalInfo {
            exit_code: self.stream.buffer.lock().exit,
            ..self.info.clone()
        }
    }

    fn write(&self, data: &[u8]) -> Result<(), IpcError> {
        if data.len() > CHUNK || self.finished() {
            return Err(IpcError::invalid_input("Terminal closed or input too large"));
        }
        let mut writer = self.writer.lock();
        writer
            .write_all(data)
            .and_then(|_| writer.flush())
            .map_err(IpcError::internal)
    }

    fn stop(&self) {
        let mut child = self.child.lock();
        if self.stream.buffer.lock().exit.is_some() {
            return;
        }
        #[cfg(unix)]
        {
            use rustix::process::{getpgrp, kill_process_group, Pid, Signal};
            // Interactive shells usually place the foreground job in a
            // separate group. Signal only the foreground group of this PTY.
            if let Some(group) = self
                .master
                .lock()
                .process_group_leader()
                .and_then(Pid::from_raw)
            {
                if group != getpgrp()
                    && Some(group.as_raw_nonzero().get() as u32) != child.process_id()
                {
                    let _ = kill_process_group(group, Signal::HUP);
                }
            }
        }
        let status = child.try_wait().ok().flatten().or_else(|| {
            child.kill().ok()?;
            child.wait().ok()
        });
        self.stream.buffer.lock().exit = Some(status.map_or(1, |s| s.exit_code()));
        self.stream.changed.notify_waiters();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Default)]
struct Registry {
    tabs: Vec<Arc<Session>>,
    closed: bool,
}

#[derive(Default, Clone)]
pub struct TerminalState {
    registry: Arc<Mutex<Registry>>,
    binding_revision: Arc<AtomicUsize>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ActiveTerminal {
    project_id: String,
    thread_id: Option<String>,
    id: String,
    cwd: PathBuf,
    shell: String,
}

impl TerminalState {
    pub(super) fn active_terminals(&self) -> Vec<ActiveTerminal> {
        let tabs = self.registry.lock().tabs.clone();
        tabs.iter()
            .filter(|tab| !tab.finished())
            .map(|tab| ActiveTerminal {
                project_id: tab.project.clone(),
                thread_id: tab.thread.clone(),
                id: tab.info.id.clone(),
                cwd: tab.info.cwd.clone(),
                shell: tab.info.shell.clone(),
            })
            .collect()
    }

    // The host invalidates cached comparisons before publishing project or
    // thread changes. The common path needs no DB, filesystem, or Git access.
    pub(crate) fn invalidate_bindings(&self) {
        self.binding_revision.fetch_add(1, Ordering::Release);
    }

    fn write(
        &self,
        tab: &Session,
        data: &[u8],
        root: impl Fn() -> Option<PathBuf>,
    ) -> Result<(), IpcError> {
        loop {
            let revision = self.binding_revision.load(Ordering::Acquire);
            if tab.checked_binding.load(Ordering::Acquire) == revision {
                break;
            }
            if root().as_deref() != Some(tab.info.cwd.as_path()) {
                return Err(
                    "工作目录已变化，请新建终端。 / Workspace changed. Open a new terminal.".into(),
                );
            }
            // If the binding changed during resolution the next iteration
            // will recheck before allowing this input through.
            tab.checked_binding.store(revision, Ordering::Release);
        }
        tab.write(data)
    }

    pub fn busy(&self, project_id: Option<&str>, thread_id: Option<&str>) -> bool {
        self.registry
            .lock()
            .tabs
            .iter()
            .any(|tab| tab.removed_by(project_id, thread_id) && !tab.finished())
    }

    pub fn forget_scope(&self, project_id: Option<&str>, thread_id: Option<&str>) {
        self.registry
            .lock()
            .tabs
            .retain(|tab| !tab.removed_by(project_id, thread_id) || !tab.finished());
    }

    pub fn shutdown(&self) {
        let tabs = {
            let mut registry = self.registry.lock();
            registry.closed = true;
            std::mem::take(&mut registry.tabs)
        };
        for tab in tabs {
            tab.stop();
        }
    }

    fn get(&self, project: &str, thread: Option<&str>, id: &str) -> Result<Arc<Session>, IpcError> {
        self.registry
            .lock()
            .tabs
            .iter()
            .find(|tab| tab.info.id == id && tab.matches(project, thread))
            .cloned()
            .ok_or_else(|| "Unknown terminal".into())
    }

    fn list(&self, project: &str, thread: Option<&str>, root: Option<&Path>) -> Vec<TerminalInfo> {
        self.registry
            .lock()
            .tabs
            .iter()
            .filter(|t| t.matches(project, thread))
            .map(|t| TerminalInfo {
                stale: Some(t.info.cwd.as_path()) != root,
                ..t.info()
            })
            .collect()
    }

    fn start(
        &self,
        project: String,
        thread: Option<String>,
        root: &Path,
        dimensions: PtySize,
        command: CommandBuilder,
    ) -> Result<TerminalInfo, IpcError> {
        let mut registry = self.registry.lock();
        if registry.closed {
            return Err(IpcError::invalid_input("Application shutting down"));
        }
        if registry.tabs.len() >= MAX_TABS {
            if let Some(i) = registry.tabs.iter().position(|t| t.finished()) {
                registry.tabs.remove(i);
            } else {
                return Err(IpcError::invalid_input("最多同时打开 24 个终端。 / Close a terminal to open another."));
            }
        }
        let tab = Session::spawn(project, thread, root, dimensions, command)?;
        let info = tab.info();
        registry.tabs.push(tab);
        Ok(info)
    }

    fn close(&self, project: &str, thread: Option<&str>, id: &str) -> Result<(), IpcError> {
        // Keep it registered until the child has been stopped. In particular,
        // deletion must not see an idle workspace while a shell is shutting down.
        let session = self.get(project, thread, id)?;
        session.stop();
        self.registry
            .lock()
            .tabs
            .retain(|t| !Arc::ptr_eq(t, &session));
        Ok(())
    }
}

#[tauri::command]
pub async fn list_terminals(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
    thread_id: Option<String>,
) -> Result<Vec<TerminalInfo>, IpcError> {
    check_window(&window)?;
    // Keep old tabs visible and closable even while the new checkout is unavailable.
    let root = engine
        .workbench_binding(thread_id.as_deref(), &project_id)
        .ok();
    Ok(state.list(&project_id, thread_id.as_deref(), root.as_deref()))
}

#[tauri::command]
pub async fn open_terminal(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
    thread_id: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, IpcError> {
    check_window(&window)?;
    let _guard = super::WORKBENCH_LIFECYCLE.read().await;
    let dir = engine
        .workbench_root(thread_id.as_deref(), Some(&project_id))
        .await
        .map_err(super::err_to_ipc)?;
    let registry = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        registry.start(
            project_id,
            thread_id,
            &dir,
            size(cols, rows),
            CommandBuilder::new_default_prog(),
        )
    })
    .await
    .map_err(IpcError::internal)?
}

#[tauri::command]
pub async fn read_terminal(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    project_id: String,
    thread_id: Option<String>,
    id: String,
    cursor: u64,
) -> Result<TerminalData, IpcError> {
    check_window(&window)?;
    let tab = state.get(&project_id, thread_id.as_deref(), &id)?;
    let stream = &tab.stream;
    let changed = stream.changed.notified();
    tokio::pin!(changed);
    // Register with Notify BEFORE checking buffer state so concurrent PTY writes
    // between unlock and await can never lose a wakeup.
    changed.as_mut().enable();
    let wait = {
        let buf = stream.buffer.lock();
        buf.end == cursor && !(buf.eof && buf.exit.is_some())
    };
    if wait {
        let _ = tokio::time::timeout(Duration::from_secs(2), changed).await;
    }
    let result = stream.buffer.lock().read(cursor);
    Ok(result)
}

#[tauri::command]
pub async fn write_terminal(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    engine: State<'_, Arc<OllieEngine>>,
    project_id: String,
    thread_id: Option<String>,
    id: String,
    data: String,
) -> Result<(), IpcError> {
    check_window(&window)?;
    if data.len() > CHUNK.div_ceil(3) * 4 {
        return Err(IpcError::invalid_input("Terminal input too large"));
    }
    let tab = state.get(&project_id, thread_id.as_deref(), &id)?;
    // Xterm sends both UTF-8 text and raw bytes for legacy mouse reports.
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| "Invalid terminal input")?;
    let engine = Arc::clone(engine.inner());
    let registry = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        registry.write(&tab, &bytes, || {
            engine
                .workbench_binding(thread_id.as_deref(), &project_id)
                .ok()
        })
    })
    .await
    .map_err(IpcError::internal)?
}

#[tauri::command]
pub fn resize_terminal(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    project_id: String,
    thread_id: Option<String>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), IpcError> {
    check_window(&window)?;
    let tab = state.get(&project_id, thread_id.as_deref(), &id)?;
    let result = tab
        .master
        .lock()
        .resize(size(cols, rows))
        .map_err(IpcError::internal);
    result
}

#[tauri::command]
pub async fn close_terminal(
    window: WebviewWindow,
    state: State<'_, TerminalState>,
    project_id: String,
    thread_id: Option<String>,
    id: String,
) -> Result<(), IpcError> {
    check_window(&window)?;
    let registry = state.inner().clone();
    tokio::task::spawn_blocking(move || registry.close(&project_id, thread_id.as_deref(), &id))
        .await
        .map_err(IpcError::internal)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_bounds_history_preserves_split_unicode_and_drains_before_exit() {
        let mut buffer = Buffer::default();
        buffer.append(&vec![b'x'; HISTORY - 1]);
        buffer.append("界".as_bytes());
        let last = buffer.read((HISTORY - 1) as u64);
        assert_eq!(STANDARD.decode(last.data).unwrap(), "界".as_bytes());
        buffer.append(&vec![b'z'; CHUNK + 6]);
        buffer.exit = Some(3);
        buffer.eof = true;
        assert_eq!(buffer.bytes.len(), HISTORY);
        let first = buffer.read(0);
        assert!(first.truncated);
        assert!(first.exit_code.is_none());
        assert_eq!(STANDARD.decode(first.data).unwrap().len(), CHUNK);
        assert_eq!(buffer.read(buffer.end - 1).exit_code, Some(3));
        assert!(buffer.read(u64::MAX).truncated);
    }

    #[test]
    fn terminal_changing_cursor_does_not_corrupt_multibyte_output() {
        let mut buffer = Buffer::default();
        let mut output = vec![b'#'; CHUNK - 1];
        output.extend_from_slice("终端".as_bytes());
        buffer.append(&output);
        buffer.exit = Some(0);
        let first = buffer.read(0);
        let tail = buffer.read(first.cursor);
        assert!(!first.truncated);
        assert_eq!(first.cursor, CHUNK as u64);
        let mut bytes = STANDARD.decode(first.data).unwrap();
        assert!(std::str::from_utf8(&bytes).is_err());
        bytes.extend(STANDARD.decode(tail.data).unwrap());
        assert_eq!(bytes, output);
        assert_eq!(tail.exit_code, None);
        buffer.eof = true;
        assert_eq!(buffer.read(tail.cursor).exit_code, Some(0));
    }

    #[test]
    fn terminal_missing_worktree_never_falls_back_to_home() {
        let state = TerminalState::default();
        let dir = tempfile::tempdir().unwrap();
        assert!(state
            .start(
                "p".into(),
                None,
                &dir.path().join("missing"),
                size(0, 0),
                CommandBuilder::new_default_prog()
            )
            .is_err());
        assert!(state.list("p", None, None).is_empty());
        assert!(!state.busy(Some("p"), None));
    }

    #[cfg(unix)]
    #[test]
    fn terminal_history_is_forgotten_only_under_the_deleted_scope() {
        let state = TerminalState::default();
        let dir = tempfile::tempdir().unwrap();
        let start = |project: &str, thread: Option<&str>| {
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", "exit 0"]);
            let tab = state
                .start(
                    project.into(),
                    thread.map(String::from),
                    dir.path(),
                    size(80, 32),
                    cmd,
                )
                .unwrap();
            let session = state.get(project, thread, &tab.id).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(6);
            while !session.finished() {
                assert!(std::time::Instant::now() < deadline, "PTY did not exit");
                std::thread::sleep(Duration::from_millis(20));
            }
            tab.id
        };
        let folder = start("p", None);
        let first = start("p", Some("a"));
        let second = start("p", Some("b"));
        let other = start("other", None);

        state.forget_scope(None, Some("a"));
        assert!(state.get("p", Some("a"), &first).is_err());
        assert!(state.list("p", Some("a"), None).is_empty());
        assert!(state.get("p", Some("b"), &second).is_ok());
        assert!(state.get("p", None, &folder).is_ok());

        state.forget_scope(Some("p"), None);
        assert!(state.get("p", Some("b"), &second).is_err());
        assert!(state.get("p", None, &folder).is_err());
        assert!(state.get("other", None, &other).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn terminal_rebinding_rejects_stale_input_and_keeps_the_old_tab_closable() {
        let state = TerminalState::default();
        let shared = tempfile::tempdir().unwrap();
        let linked = tempfile::tempdir().unwrap();
        let shared = shared.path().canonicalize().unwrap();
        let linked = linked.path().canonicalize().unwrap();
        let start = |root: &Path| {
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.env_remove("ENV");
            state
                .start("p".into(), Some("t".into()), root, size(80, 32), cmd)
                .unwrap()
        };
        let old = start(&shared);
        let original = state.get("p", Some("t"), &old.id).unwrap();
        assert!(!state.list("p", Some("t"), Some(&shared))[0].stale);
        state
            .write(&original, b" ", || Some(shared.clone()))
            .unwrap();
        state
            .write(&original, b" ", || panic!("cached keystroke"))
            .unwrap();
        // The isolated worktree initially has no binding, then becomes available.
        for root in [None, Some(linked.as_path())] {
            state.invalidate_bindings();
            let tabs = state.list("p", Some("t"), root);
            assert_eq!(tabs.len(), 1);
            assert_eq!(tabs[0].cwd, shared);
            assert!(tabs[0].stale);
            assert!(state
                .write(&original, b"exit 1\r", || root.map(Path::to_path_buf))
                .is_err());
        }
        let current = start(&linked);
        let tabs = state.list("p", Some("t"), Some(&linked));
        assert_eq!(tabs.len(), 2);
        assert!(tabs[0].stale);
        assert!(!tabs[1].stale);
        assert_eq!(tabs[1].cwd, linked);
        state.close("p", Some("t"), &old.id).unwrap();
        assert!(original.finished());
        assert_eq!(state.list("p", Some("t"), Some(&linked))[0].id, current.id);
        let session = state.get("p", Some("t"), &current.id).unwrap();
        state
            .write(&session, b"pwd; exit 0\r", || Some(linked.clone()))
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        loop {
            assert!(std::time::Instant::now() < deadline, "PTY did not exit");
            let read = session.stream.buffer.lock().read(0);
            if read.exit_code.is_some() {
                let output = STANDARD.decode(read.data).unwrap();
                assert!(String::from_utf8_lossy(&output).contains(linked.to_str().unwrap()));
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(unix)]
    #[test]
    fn terminal_scopes_real_ttys_and_releases_workspace_on_exit_or_shutdown() {
        let state = TerminalState::default();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let start = |id: &str| {
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.env_remove("ENV");
            cmd.env_remove("BASH_ENV");
            state.start("p".into(), Some(id.into()), &root, size(80, 32), cmd)
        };
        let first = start("a").unwrap();
        let second = start("b").unwrap();
        let active = state.active_terminals();
        assert_eq!(active.len(), 2);
        let a = active.iter().find(|tab| tab.id == first.id).unwrap();
        assert_eq!(a.project_id, "p");
        assert_eq!(a.thread_id.as_deref(), Some("a"));
        assert_eq!(a.cwd, root);
        assert!(serde_json::to_value(a).unwrap().get("data").is_none());
        assert!(state.busy(Some("p"), None));
        assert!(!state.busy(Some("other"), None));
        assert!(state.busy(None, Some("a")));
        assert!(!state.busy(None, None));
        assert_eq!(state.list("p", Some("a"), Some(&root))[0].id, first.id);
        assert_eq!(state.list("p", Some("b"), Some(&root))[0].id, second.id);
        assert!(state.list("p", None, None).is_empty());
        assert!(state.get("p", Some("b"), &first.id).is_err());
        assert!(state.get("p", None, &first.id).is_err());
        assert!(state.close("other", Some("b"), &second.id).is_err());
        assert!(state.close("p", Some("a"), &second.id).is_err());
        let tab = state.get("p", Some("a"), &first.id).unwrap();
        assert!(tab.write(&vec![b'!'; CHUNK + 1]).is_err());
        tab.master.lock().resize(size(87, 36)).unwrap();
        tab.write(b"test -t 0 && test -t 1 && pwd && stty size; exit 7\r")
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        let read = loop {
            assert!(std::time::Instant::now() < deadline, "PTY did not exit");
            let read = tab.stream.buffer.lock().read(0);
            if read.exit_code.is_some() {
                break read;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(read.exit_code, Some(7));
        let active = state.active_terminals();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, second.id);
        let output = String::from_utf8_lossy(&STANDARD.decode(read.data).unwrap()).into_owned();
        assert!(output.contains(root.to_str().unwrap()), "{output}");
        assert!(output.contains("36 87"), "{output}");
        assert!(!state.busy(None, Some("a")));
        assert!(state.busy(None, Some("b")));
        state.close("p", Some("a"), &first.id).unwrap();
        assert!(state.get("p", Some("a"), &first.id).is_err());
        let extra = start("b").unwrap();
        assert_eq!(state.list("p", Some("b"), Some(&root)).len(), 2);
        let closed = state.get("p", Some("b"), &extra.id).unwrap();
        state.close("p", Some("b"), &extra.id).unwrap();
        assert!(closed.finished());
        assert!(closed.write(b"stale").is_err());
        assert_eq!(state.list("p", Some("b"), Some(&root)).len(), 1);
        let remaining = state.get("p", Some("b"), &second.id).unwrap();
        state.shutdown();
        assert!(remaining.finished());
        assert!(state.get("p", Some("b"), &second.id).is_err());
        assert!(start("c").is_err());
    }
}

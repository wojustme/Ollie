//! Local private IPC bridges sharing host-managed browser CDP and desktop Computer-Use
//! coordinators with Ollie's stdio MCP child processes.
//!
//! - [`BrowserBridge`]: shares a single user-approved Chrome CDP connection per mode.
//! - [`ComputerBridge`]: connects `--computer-bridge <addr>` relays to Ollie's host
//!   `ComputerCoordinator` using a `{"token":"...","cwd":"..."}` handshake so warm-pool
//!   CLI signatures remain invariant while per-thread desktop scopes resolve dynamically.

use crate::{
    BrowserToolSuite, ComputerToolSuite, PrototypeToolSuite, StdioMcpServer, ToolRegistry,
};
use ollie_browser::{BrowserConfig, BrowserManager, CdpClient};
use ollie_core::AgentExecutionMode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::sync::{watch, Notify};

/// Environment variable carrying the capability token for [`BrowserBridge`].
pub const BROWSER_BRIDGE_SESSION_ENV: &str = "OLLIE_BROWSER_BRIDGE_SESSION";

/// Environment variable pointing to a `0600` credential file carrying the capability token for [`BrowserBridge`].
pub const BROWSER_BRIDGE_TOKEN_FILE_ENV: &str = "OLLIE_BROWSER_BRIDGE_TOKEN_FILE";

/// Environment variable carrying the per-mode capability token for [`ComputerBridge`].
pub const COMPUTER_BRIDGE_SESSION_ENV: &str = "OLLIE_COMPUTER_BRIDGE_SESSION";

/// Environment variable pointing to a `0600` credential file carrying the capability token for [`ComputerBridge`].
pub const COMPUTER_BRIDGE_TOKEN_FILE_ENV: &str = "OLLIE_COMPUTER_BRIDGE_TOKEN_FILE";

/// Environment variable carrying the capability token for [`PrototypeBridge`].
pub const PROTOTYPE_BRIDGE_SESSION_ENV: &str = "OLLIE_PROTOTYPE_BRIDGE_SESSION";

/// Environment variable pointing to a `0600` credential file carrying the capability token for [`PrototypeBridge`].
pub const PROTOTYPE_BRIDGE_TOKEN_FILE_ENV: &str = "OLLIE_PROTOTYPE_BRIDGE_TOKEN_FILE";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_HANDSHAKE_BYTES: usize = 16 * 1024;
/// Maximum allowed length of a single newline-delimited JSON-RPC frame (64 MiB).
pub const MAX_MCP_LINE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize)]
struct ComputerHandshake {
    token: String,
    #[serde(default)]
    cwd: Option<String>,
}

/// Write a bridge authentication token to `path` with strict owner-only (`0600`) permissions on Unix.
pub fn write_bridge_token_file(path: &Path, token: &str) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, token.as_bytes())
    }
}

fn read_bridge_token_from_file(path: &Path) -> io::Result<String> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Bridge token file must be a regular non-symlink file",
        ));
    }
    if meta.len() as usize > MAX_HANDSHAKE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Bridge token file exceeds maximum size",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o077) != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Bridge token file permissions must be restricted to owner (0600)",
            ));
        }
    }
    let raw = std::fs::read_to_string(path)?;
    let token = raw.trim().to_string();
    if token.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Bridge token file is empty",
        ));
    }
    Ok(token)
}

fn read_bridge_token(
    file_env: &str,
    legacy_env: &str,
    missing_msg: &'static str,
) -> io::Result<String> {
    if let Ok(path_str) = std::env::var(file_env) {
        let trimmed = path_str.trim();
        if !trimmed.is_empty() {
            return read_bridge_token_from_file(Path::new(trimmed));
        }
    }
    std::env::var(legacy_env)
        .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, missing_msg))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) async fn read_line_limited<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos + 1 > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Line exceeds maximum size ({max_bytes} bytes)"),
                ));
            }
            buf.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if buf.len() + len > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Line exceeds maximum size ({max_bytes} bytes)"),
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    while matches!(buf.last(), Some(b'\n' | b'\r')) {
        buf.pop();
    }
    let line = String::from_utf8(buf)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Line is not valid UTF-8"))?;
    Ok(Some(line))
}

pub struct BrowserBridge {
    address: String,
    session: String,
    // Dropping the last sender stops accepting clients and cancels existing sessions.
    _lifetime: watch::Sender<()>,
    #[cfg(unix)]
    _directory: tempfile::TempDir,
}

impl BrowserBridge {
    pub fn start(
        config: BrowserConfig,
        client: CdpClient,
        mode: AgentExecutionMode,
    ) -> io::Result<Self> {
        #[cfg(unix)]
        let (directory, address, listener) = {
            use std::os::unix::fs::PermissionsExt;
            // macOS TMPDIR can exceed the Unix socket path limit.
            let directory = tempfile::Builder::new()
                .prefix("ollie-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in("/tmp")?;
            let path = directory.path().join("mcp");
            let listener = tokio::net::UnixListener::bind(&path)?;
            (directory, path.to_string_lossy().into_owned(), listener)
        };
        #[cfg(windows)]
        let address = format!(r"\\.\pipe\{}", ollie_core::new_id("ollie"));
        #[cfg(windows)]
        let mut listener = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&address)?;

        let session = ollie_core::new_id("mcp");
        let expected = session.clone();
        let (lifetime, mut stop) = watch::channel(());
        #[cfg(windows)]
        let pipe = address.clone();
        tokio::spawn(async move {
            loop {
                #[cfg(unix)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = listener.accept() => match result {
                        Ok((stream, _)) => stream,
                        Err(_) => break,
                    },
                };
                #[cfg(windows)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = listener.connect() => {
                        if result.is_err() { break; }
                        let Ok(next) = tokio::net::windows::named_pipe::ServerOptions::new()
                            .reject_remote_clients(true)
                            .create(&pipe) else { break };
                        std::mem::replace(&mut listener, next)
                    },
                };
                let manager = BrowserManager::from_shared_client(config.clone(), client.clone());
                tokio::spawn(serve_browser(stream, manager, mode, expected.clone(), stop.clone()));
            }
        });
        Ok(Self {
            address,
            session,
            _lifetime: lifetime,
            #[cfg(unix)]
            _directory: directory,
        })
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn session_token(&self) -> &str {
        &self.session
    }

    pub fn relay_env(&self) -> (String, String) {
        (BROWSER_BRIDGE_SESSION_ENV.into(), self.session.clone())
    }
}

/// Private per-mode IPC bridge for Ollie's built-in `ollie_computer` MCP suite.
///
/// Reused across all threads and turns running under the same [`AgentExecutionMode`] so CLI
/// warm-pool signatures remain invariant when per-thread target scopes change.
pub struct ComputerBridge {
    address: String,
    session: String,
    // Dropping the last sender stops accepting clients and terminates active relay sessions.
    _lifetime: watch::Sender<()>,
    #[cfg(unix)]
    _directory: tempfile::TempDir,
}

impl ComputerBridge {
    /// Start a private local bridge listener for `mode`, invoking `suite_factory(cwd)` for each
    /// authenticated `--computer-bridge` client connection.
    pub fn start<F>(mode: AgentExecutionMode, suite_factory: F) -> io::Result<Self>
    where
        F: Fn(Option<PathBuf>) -> ComputerToolSuite + Send + Sync + 'static,
    {
        #[cfg(unix)]
        let (directory, address, listener) = {
            use std::os::unix::fs::PermissionsExt;
            // macOS TMPDIR can exceed the Unix socket path limit.
            let directory = tempfile::Builder::new()
                .prefix("ollie-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in("/tmp")?;
            let path = directory.path().join("mcp");
            let listener = tokio::net::UnixListener::bind(&path)?;
            (directory, path.to_string_lossy().into_owned(), listener)
        };
        #[cfg(windows)]
        let address = format!(r"\\.\pipe\{}", ollie_core::new_id("ollie"));
        #[cfg(windows)]
        let mut listener = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&address)?;

        let session = ollie_core::new_id("mcp");
        let expected = session.clone();
        let factory: Arc<dyn Fn(Option<PathBuf>) -> ComputerToolSuite + Send + Sync> =
            Arc::new(suite_factory);
        let (lifetime, mut stop) = watch::channel(());
        #[cfg(windows)]
        let pipe = address.clone();

        tokio::spawn(async move {
            loop {
                #[cfg(unix)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = listener.accept() => match result {
                        Ok((stream, _)) => stream,
                        Err(_) => break,
                    },
                };
                #[cfg(windows)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = listener.connect() => {
                        if result.is_err() { break; }
                        let Ok(next) = tokio::net::windows::named_pipe::ServerOptions::new()
                            .reject_remote_clients(true)
                            .create(&pipe) else { break };
                        std::mem::replace(&mut listener, next)
                    },
                };
                tokio::spawn(serve_computer(
                    stream,
                    Arc::clone(&factory),
                    mode,
                    expected.clone(),
                    stop.clone(),
                ));
            }
        });

        Ok(Self {
            address,
            session,
            _lifetime: lifetime,
            #[cfg(unix)]
            _directory: directory,
        })
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn session_token(&self) -> &str {
        &self.session
    }

    pub fn relay_env(&self) -> (String, String) {
        (COMPUTER_BRIDGE_SESSION_ENV.into(), self.session.clone())
    }
}

/// Private host IPC bridge for Ollie's built-in `ollie_prototype` MCP suite.
///
/// Reused across all local CLI sessions and modes so warm-pool MCP signatures remain invariant
/// while active `(thread_id, turn_id)` ownership resolves dynamically from the client `cwd`.
pub struct PrototypeBridge {
    address: String,
    session: String,
    _lifetime: watch::Sender<()>,
    #[cfg(unix)]
    _directory: tempfile::TempDir,
}

impl PrototypeBridge {
    pub fn start<F>(suite_factory: F) -> io::Result<Self>
    where
        F: Fn(Option<PathBuf>) -> PrototypeToolSuite + Send + Sync + 'static,
    {
        #[cfg(unix)]
        let (directory, address, listener) = {
            use std::os::unix::fs::PermissionsExt;
            let directory = tempfile::Builder::new()
                .prefix("ollie-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in("/tmp")?;
            let path = directory.path().join("mcp");
            let listener = tokio::net::UnixListener::bind(&path)?;
            (directory, path.to_string_lossy().into_owned(), listener)
        };
        #[cfg(windows)]
        let address = format!(r"\\.\pipe\{}", ollie_core::new_id("ollie"));
        #[cfg(windows)]
        let mut listener = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&address)?;

        let session = ollie_core::new_id("mcp");
        let expected = session.clone();
        let factory: Arc<dyn Fn(Option<PathBuf>) -> PrototypeToolSuite + Send + Sync> =
            Arc::new(suite_factory);
        let (lifetime, mut stop) = watch::channel(());
        #[cfg(windows)]
        let pipe = address.clone();

        tokio::spawn(async move {
            loop {
                #[cfg(unix)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = listener.accept() => match result {
                        Ok((stream, _)) => stream,
                        Err(_) => break,
                    },
                };
                #[cfg(windows)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    result = listener.connect() => {
                        if result.is_err() { break; }
                        let Ok(next) = tokio::net::windows::named_pipe::ServerOptions::new()
                            .reject_remote_clients(true)
                            .create(&pipe) else { break };
                        std::mem::replace(&mut listener, next)
                    },
                };
                tokio::spawn(serve_prototype(
                    stream,
                    Arc::clone(&factory),
                    expected.clone(),
                    stop.clone(),
                ));
            }
        });

        Ok(Self {
            address,
            session,
            _lifetime: lifetime,
            #[cfg(unix)]
            _directory: directory,
        })
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn session_token(&self) -> &str {
        &self.session
    }

    pub fn relay_env(&self) -> (String, String) {
        (PROTOTYPE_BRIDGE_SESSION_ENV.into(), self.session.clone())
    }
}

async fn serve_browser(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    manager: BrowserManager,
    mode: AgentExecutionMode,
    expected: String,
    stop: watch::Receiver<()>,
) {
    // A local pipe name alone is insufficient. Each mode and selection gets
    // a separate short-lived capability, never a Chrome debugging credential.
    let mut provided = vec![0; expected.len()];
    let auth = tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.read_exact(&mut provided));
    if !matches!(auth.await, Ok(Ok(_))) || !constant_time_eq(&provided, expected.as_bytes()) {
        return;
    }
    let manager = Arc::new(manager);
    let mut registry = ToolRegistry::new();
    registry.register_suite(Box::new(BrowserToolSuite::new(manager.clone())));
    let server = StdioMcpServer::new("ollie-mcp", env!("CARGO_PKG_VERSION"), registry, mode);
    let (reader, writer) = tokio::io::split(stream);
    let _ = server
        .serve_io_until(BufReader::new(reader), writer, stop)
        .await;
    let _ = manager.close_browser().await;
}

async fn serve_computer(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    factory: Arc<dyn Fn(Option<PathBuf>) -> ComputerToolSuite + Send + Sync>,
    mode: AgentExecutionMode,
    expected: String,
    stop: watch::Receiver<()>,
) {
    let (reader, writer) = tokio::io::split(stream);
    let mut buf_reader = BufReader::new(reader);

    let handshake_line = match tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        read_line_limited(&mut buf_reader, MAX_HANDSHAKE_BYTES),
    )
    .await
    {
        Ok(Ok(Some(line))) => line,
        _ => return,
    };

    let Ok(handshake) = serde_json::from_str::<ComputerHandshake>(handshake_line.trim()) else {
        return;
    };
    if !constant_time_eq(handshake.token.as_bytes(), expected.as_bytes()) {
        return;
    }

    let cwd = handshake
        .cwd
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let suite = (factory)(cwd);
    let mut registry = ToolRegistry::new();
    registry.register_suite(Box::new(suite));
    let server = StdioMcpServer::new("ollie-mcp", env!("CARGO_PKG_VERSION"), registry, mode);

    let _ = server.serve_io_until(buf_reader, writer, stop).await;
}

async fn serve_prototype(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    factory: Arc<dyn Fn(Option<PathBuf>) -> PrototypeToolSuite + Send + Sync>,
    expected: String,
    stop: watch::Receiver<()>,
) {
    let (reader, writer) = tokio::io::split(stream);
    let mut buf_reader = BufReader::new(reader);

    let handshake_line = match tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        read_line_limited(&mut buf_reader, MAX_HANDSHAKE_BYTES),
    )
    .await
    {
        Ok(Ok(Some(line))) => line,
        _ => return,
    };

    let Ok(handshake) = serde_json::from_str::<ComputerHandshake>(handshake_line.trim()) else {
        return;
    };
    if !constant_time_eq(handshake.token.as_bytes(), expected.as_bytes()) {
        return;
    }

    let cwd = handshake
        .cwd
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let suite = (factory)(cwd);
    let mut registry = ToolRegistry::new();
    registry.register_suite(Box::new(suite));
    // All 4 prototype tools are conversation-sandbox operations allowed across every mode,
    // while write blocking during implementation turns is enforced dynamically by the host.
    let server = StdioMcpServer::new(
        "ollie-mcp",
        env!("CARGO_PKG_VERSION"),
        registry,
        AgentExecutionMode::Supervised,
    );

    let _ = server.serve_io_until(buf_reader, writer, stop).await;
}

#[cfg(unix)]
pub(crate) async fn connect(address: &str) -> io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(address).await
}

#[cfg(windows)]
pub(crate) async fn connect(
    address: &str,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    if !address.starts_with(r"\\.\pipe\ollie_") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid local pipe",
        ));
    }
    for _ in 0..100 {
        match ClientOptions::new().open(address) {
            Err(err) if err.raw_os_error() == Some(231) => {
                // ERROR_PIPE_BUSY during simultaneous agent starts.
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            result => return result,
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "Local IPC pipe busy",
    ))
}

async fn relay_stream_lines<SI, SO, PR, PW>(
    stdin: SI,
    mut stdout: SO,
    pipe_reader: PR,
    mut pipe_writer: PW,
) -> io::Result<()>
where
    SI: AsyncRead + Unpin,
    SO: AsyncWrite + Unpin,
    PR: AsyncRead + Unpin,
    PW: AsyncWrite + Unpin,
{
    let pending_ids = Arc::new(StdMutex::new(HashSet::<String>::new()));
    let pending_notify = Arc::new(Notify::new());

    let pending_for_in = Arc::clone(&pending_ids);
    let notify_for_in = Arc::clone(&pending_notify);
    let stdin_to_pipe = async move {
        let mut requests = BufReader::new(stdin);
        while let Some(request) = read_line_limited(&mut requests, MAX_MCP_LINE_BYTES).await? {
            let trimmed = request.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
                if let Some(method) = obj.get("method").and_then(Value::as_str) {
                    if method == "notifications/cancelled" {
                        if let Some(cancel_id) = obj.get("params").and_then(|p| p.get("requestId"))
                        {
                            if let Ok(key) = serde_json::to_string(cancel_id) {
                                pending_for_in.lock().unwrap().remove(&key);
                                notify_for_in.notify_waiters();
                            }
                        }
                    } else if let Some(id) = obj.get("id") {
                        if let Ok(key) = serde_json::to_string(id) {
                            pending_for_in.lock().unwrap().insert(key);
                        }
                    }
                }
            }
            pipe_writer.write_all(trimmed.as_bytes()).await?;
            pipe_writer.write_all(b"\n").await?;
            pipe_writer.flush().await?;
        }
        // Gracefully signal EOF on Unix sockets; on Windows named pipes (no half-close)
        // keep waiting until all tracked in-flight responses have been forwarded.
        let _ = pipe_writer.shutdown().await;
        loop {
            let notified = notify_for_in.notified();
            if pending_for_in.lock().unwrap().is_empty() {
                break;
            }
            notified.await;
        }
        Ok::<(), io::Error>(())
    };

    let pending_for_out = Arc::clone(&pending_ids);
    let notify_for_out = Arc::clone(&pending_notify);
    let pipe_to_stdout = async move {
        let mut replies = BufReader::new(pipe_reader);
        while let Some(reply) = read_line_limited(&mut replies, MAX_MCP_LINE_BYTES).await? {
            let trimmed = reply.trim();
            if trimmed.is_empty() {
                continue;
            }
            stdout.write_all(trimmed.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
                if let Some(id) = obj.get("id") {
                    if let Ok(key) = serde_json::to_string(id) {
                        pending_for_out.lock().unwrap().remove(&key);
                        notify_for_out.notify_waiters();
                    }
                }
            }
        }
        Ok::<(), io::Error>(())
    };

    tokio::select! {
        res = stdin_to_pipe => res,
        res = pipe_to_stdout => res,
    }
}

async fn relay_stdio_lines(
    reader: impl AsyncRead + Unpin,
    writer: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    relay_stream_lines(tokio::io::stdin(), tokio::io::stdout(), reader, writer).await
}

async fn relay_browser(address: &str) -> io::Result<()> {
    let session = read_bridge_token(
        BROWSER_BRIDGE_TOKEN_FILE_ENV,
        BROWSER_BRIDGE_SESSION_ENV,
        "Missing browser session",
    )?;
    let (reader, mut writer) = tokio::io::split(connect(address).await?);
    writer.write_all(session.as_bytes()).await?;
    writer.flush().await?;
    relay_stdio_lines(reader, writer).await
}

async fn relay_computer(address: &str) -> io::Result<()> {
    relay_cwd_handshake(
        address,
        COMPUTER_BRIDGE_TOKEN_FILE_ENV,
        COMPUTER_BRIDGE_SESSION_ENV,
        "Missing computer bridge session",
    )
    .await
}

async fn relay_prototype(address: &str) -> io::Result<()> {
    relay_cwd_handshake(
        address,
        PROTOTYPE_BRIDGE_TOKEN_FILE_ENV,
        PROTOTYPE_BRIDGE_SESSION_ENV,
        "Missing prototype bridge session",
    )
    .await
}

async fn relay_cwd_handshake(
    address: &str,
    file_env_var: &str,
    legacy_env_var: &str,
    missing_msg: &'static str,
) -> io::Result<()> {
    let token = read_bridge_token(file_env_var, legacy_env_var, missing_msg)?;
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    let handshake = ComputerHandshake { token, cwd };
    let mut line = serde_json::to_vec(&handshake)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    line.push(b'\n');

    let (reader, mut writer) = tokio::io::split(connect(address).await?);
    writer.write_all(&line).await?;
    writer.flush().await?;
    relay_stdio_lines(reader, writer).await
}

pub(crate) fn run_stdio_relay(address: &str) -> i32 {
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|runtime| {
            let result = runtime.block_on(relay_browser(address));
            // Stdin may still be blocked after a desktop-initiated disconnect.
            runtime.shutdown_background();
            result
        });
    match result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("ollie-mcp: Chrome session unavailable: {err}");
            1
        }
    }
}

pub(crate) fn run_computer_stdio_relay(address: &str) -> i32 {
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|runtime| {
            let result = runtime.block_on(relay_computer(address));
            // Stdin may still be blocked after a desktop-initiated disconnect.
            runtime.shutdown_background();
            result
        });
    match result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("ollie-mcp: Computer-Use session unavailable: {err}");
            1
        }
    }
}

pub(crate) fn run_prototype_stdio_relay(address: &str) -> i32 {
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|runtime| {
            let result = runtime.block_on(relay_prototype(address));
            runtime.shutdown_background();
            result
        });
    match result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("ollie-mcp: Prototype session unavailable: {err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suites::{ComputerToolContext, DefaultComputerLeaseProvider};
    use ollie_computer::{ComputerConfig, ComputerManager, ComputerScope, MockPlatformBackend};
    use serde_json::{json, Value};
    use std::sync::Mutex;
    use tempfile::TempDir;

    #[tokio::test]
    async fn computer_bridge_validates_token_forwards_cwd_and_serves_mcp_requests() {
        let tmp = TempDir::new().unwrap();
        let manager = Arc::new(ComputerManager::with_backend(
            ComputerConfig::new(tmp.path().join("screenshots")),
            Arc::new(MockPlatformBackend::default()),
        ));
        let observed_cwds: Arc<Mutex<Vec<Option<PathBuf>>>> = Arc::new(Mutex::new(Vec::new()));
        let observed_for_factory = Arc::clone(&observed_cwds);
        let mgr_for_factory = Arc::clone(&manager);

        let bridge = ComputerBridge::start(AgentExecutionMode::Plan, move |cwd| {
            observed_for_factory.lock().unwrap().push(cwd.clone());
            let session_id = cwd
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "none".to_string());
            let provider = Arc::new(DefaultComputerLeaseProvider::new(
                session_id,
                ComputerScope::FullDesktop,
            ));
            ComputerToolSuite::with_provider(Arc::clone(&mgr_for_factory), provider)
        })
        .unwrap();

        let (env_key, token) = bridge.relay_env();
        assert_eq!(env_key, COMPUTER_BRIDGE_SESSION_ENV);

        // 1. Invalid token is rejected promptly and never invokes factory
        {
            let stream = connect(bridge.address()).await.unwrap();
            let (reader, mut writer) = tokio::io::split(stream);
            let bad = serde_json::to_string(&json!({
                "token": "wrong-token",
                "cwd": "/tmp/fake-workspace"
            }))
            .unwrap();
            writer.write_all(bad.as_bytes()).await.unwrap();
            writer.write_all(b"\n").await.unwrap();
            writer.flush().await.unwrap();

            let mut lines = BufReader::new(reader).lines();
            let reply = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
                .await
                .expect("bad token should close connection quickly")
                .unwrap();
            assert!(reply.is_none(), "expected EOF on bad token, got {reply:?}");
            assert!(observed_cwds.lock().unwrap().is_empty());
        }

        // 2. Valid token + cwd invokes factory with cwd and enforces Plan mode
        {
            let stream = connect(bridge.address()).await.unwrap();
            let (reader, mut writer) = tokio::io::split(stream);
            let good = serde_json::to_string(&json!({
                "token": token,
                "cwd": "/Users/test/worktrees/demo"
            }))
            .unwrap();
            writer.write_all(good.as_bytes()).await.unwrap();
            writer.write_all(b"\n").await.unwrap();

            let mut lines = BufReader::new(reader).lines();

            // Send tools/list
            writer
                .write_all(br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
                .await
                .unwrap();
            writer.write_all(b"\n").await.unwrap();
            writer.flush().await.unwrap();
            let list_raw = lines.next_line().await.unwrap().unwrap();
            let list_val: Value = serde_json::from_str(&list_raw).unwrap();
            assert_eq!(
                list_val["result"]["tools"].as_array().unwrap().len(),
                crate::COMPUTER_TOOL_COUNT
            );

            // Interactive tool denied in Plan mode
            writer
                .write_all(br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ollie_tool_computer_click","arguments":{"x":10,"y":10}}}"#)
                .await
                .unwrap();
            writer.write_all(b"\n").await.unwrap();
            writer.flush().await.unwrap();
            let click_raw = lines.next_line().await.unwrap().unwrap();
            let click_val: Value = serde_json::from_str(&click_raw).unwrap();
            assert_eq!(click_val["result"]["isError"], true);
            assert!(click_val["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Denied in Plan mode"));

            let cwds = observed_cwds.lock().unwrap().clone();
            assert_eq!(cwds, vec![Some(PathBuf::from("/Users/test/worktrees/demo"))]);
        }

        // Keep ComputerToolContext used without warning
        let _ctx = ComputerToolContext {
            session_id: "s".into(),
            scope: ComputerScope::FullDesktop,
            cancel: None,
        };
    }

    #[tokio::test]
    async fn prototype_bridge_validates_token_forwards_cwd_and_serves_all_four_tools() {
        use crate::suites::PrototypeProvider;
        use ollie_core::{PatchPrototype, PrototypeRevision, PrototypeSummary, PublishPrototype};

        struct FakePrototypeProvider {
            saved: Arc<Mutex<Vec<PrototypeRevision>>>,
        }

        #[async_trait::async_trait]
        impl PrototypeProvider for FakePrototypeProvider {
            async fn list(&self) -> Result<Vec<PrototypeSummary>, String> {
                Ok(self.saved.lock().unwrap().iter().map(|r| r.summary.clone()).collect())
            }
            async fn read(&self, prototype_id: &str, version: u32) -> Result<PrototypeRevision, String> {
                self.saved
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|r| r.summary.prototype_id == prototype_id && r.summary.version == version)
                    .cloned()
                    .ok_or_else(|| "not found".to_string())
            }
            async fn publish(&self, input: PublishPrototype) -> Result<PrototypeSummary, String> {
                let mut guard = self.saved.lock().unwrap();
                let version = guard.len() as u32 + 1;
                let summary = PrototypeSummary {
                    thread_id: "thr_demo".into(),
                    prototype_id: input.prototype_id.unwrap_or_else(|| "proto_1".into()),
                    version,
                    turn_id: "turn_1".into(),
                    title: input.title,
                    restored_from: None,
                    created_at: "2027-01-01T00:00:00.000Z".into(),
                };
                guard.push(PrototypeRevision {
                    summary: summary.clone(),
                    html: input.html,
                });
                Ok(summary)
            }
            async fn patch(&self, input: PatchPrototype) -> Result<PrototypeSummary, String> {
                let mut guard = self.saved.lock().unwrap();
                let base = guard
                    .iter()
                    .find(|r| {
                        r.summary.prototype_id == input.prototype_id
                            && r.summary.version == input.base_version
                    })
                    .cloned()
                    .ok_or_else(|| "missing base".to_string())?;
                let mut html = base.html;
                for edit in input.edits {
                    html = html.replacen(&edit.old_text, &edit.new_text, 1);
                }
                let summary = PrototypeSummary {
                    version: input.base_version + 1,
                    title: input.title.unwrap_or(base.summary.title),
                    ..base.summary
                };
                guard.push(PrototypeRevision {
                    summary: summary.clone(),
                    html,
                });
                Ok(summary)
            }
        }

        let observed_cwds: Arc<Mutex<Vec<Option<PathBuf>>>> = Arc::new(Mutex::new(Vec::new()));
        let saved: Arc<Mutex<Vec<PrototypeRevision>>> = Arc::new(Mutex::new(Vec::new()));
        let cwds_for_factory = Arc::clone(&observed_cwds);
        let saved_for_factory = Arc::clone(&saved);

        let bridge = PrototypeBridge::start(move |cwd| {
            cwds_for_factory.lock().unwrap().push(cwd);
            PrototypeToolSuite::new(Arc::new(FakePrototypeProvider {
                saved: Arc::clone(&saved_for_factory),
            }))
        })
        .unwrap();

        let (env_key, token) = bridge.relay_env();
        assert_eq!(env_key, PROTOTYPE_BRIDGE_SESSION_ENV);

        // 1. Bad token is rejected immediately
        {
            let stream = connect(bridge.address()).await.unwrap();
            let (reader, mut writer) = tokio::io::split(stream);
            writer
                .write_all(b"{\"token\":\"wrong\",\"cwd\":\"/tmp/x\"}\n")
                .await
                .unwrap();
            writer.flush().await.unwrap();
            let mut lines = BufReader::new(reader).lines();
            let reply = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
                .await
                .unwrap()
                .unwrap();
            assert!(reply.is_none());
        }

        // 2. Valid handshake exposes all 4 tools and supports publish -> patch -> read slice -> list
        {
            let stream = connect(bridge.address()).await.unwrap();
            let (reader, mut writer) = tokio::io::split(stream);
            let good = serde_json::to_string(&json!({
                "token": token,
                "cwd": "/Users/test/repo"
            }))
            .unwrap();
            writer.write_all(good.as_bytes()).await.unwrap();
            writer.write_all(b"\n").await.unwrap();

            let mut lines = BufReader::new(reader).lines();

            let send = |id: u32, method: &str, params: Value| {
                let mut s = serde_json::to_string(&json!({
                    "jsonrpc": "2.0", "id": id, "method": method, "params": params
                }))
                .unwrap();
                s.push('\n');
                s
            };

            writer.write_all(send(1, "tools/list", json!({})).as_bytes()).await.unwrap();
            writer.flush().await.unwrap();
            let list_val: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(
                list_val["result"]["tools"].as_array().unwrap().len(),
                crate::PROTOTYPE_TOOL_COUNT
            );

            writer
                .write_all(
                    send(
                        2,
                        "tools/call",
                        json!({
                            "name": "ollie_tool_publish_prototype",
                            "arguments": {
                                "title": "Login Demo",
                                "html": "<!doctype html>\n<html><body><button>Sign in</button></body></html>"
                            }
                        }),
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            writer.flush().await.unwrap();
            let pub_val: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_ne!(pub_val["result"]["isError"], true);
            assert!(pub_val["result"]["content"][0]["text"].as_str().unwrap().contains("\"version\":1"));

            writer
                .write_all(
                    send(
                        3,
                        "tools/call",
                        json!({
                            "name": "ollie_tool_patch_prototype",
                            "arguments": {
                                "prototypeId": "proto_1",
                                "baseVersion": 1,
                                "edits": [{ "oldText": "Sign in", "newText": "Continue" }]
                            }
                        }),
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            writer.flush().await.unwrap();
            let patch_val: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_ne!(patch_val["result"]["isError"], true);
            assert!(patch_val["result"]["content"][0]["text"].as_str().unwrap().contains("\"version\":2"));

            writer
                .write_all(
                    send(
                        4,
                        "tools/call",
                        json!({
                            "name": "ollie_tool_read_prototype",
                            "arguments": {
                                "prototypeId": "proto_1",
                                "version": 2,
                                "search": "Continue"
                            }
                        }),
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            writer.flush().await.unwrap();
            let read_val: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_ne!(read_val["result"]["isError"], true);
            assert!(read_val["result"]["content"][0]["text"].as_str().unwrap().contains("Continue"));

            assert_eq!(
                observed_cwds.lock().unwrap().as_slice(),
                &[Some(PathBuf::from("/Users/test/repo"))]
            );
        }
    }

    #[test]
    fn bridge_token_file_enforces_0600_permissions_and_rejects_symlinks() {
        let tmp = TempDir::new().unwrap();
        let token_path = tmp.path().join("bridge.token");
        write_bridge_token_file(&token_path, "mcp_secret_token").unwrap();
        assert_eq!(
            read_bridge_token_from_file(&token_path).unwrap(),
            "mcp_secret_token"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // World-readable token file must be rejected
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_bridge_token_from_file(&token_path).is_err());

            // Restore 0600 and ensure symlinks are rejected
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
            let link_path = tmp.path().join("bridge.link");
            std::os::unix::fs::symlink(&token_path, &link_path).unwrap();
            assert!(read_bridge_token_from_file(&link_path).is_err());
        }
    }

    #[tokio::test]
    async fn relay_stream_lines_forwards_ping_concurrently_without_lockstep_blocking() {
        let (mut client_stdin_w, relay_stdin_r) = tokio::io::duplex(64 * 1024);
        let (relay_stdout_w, client_stdout_r) = tokio::io::duplex(64 * 1024);
        let (relay_pipe_w, server_pipe_r) = tokio::io::duplex(64 * 1024);
        let (mut server_pipe_w, relay_pipe_r) = tokio::io::duplex(64 * 1024);

        let relay = tokio::spawn(async move {
            relay_stream_lines(relay_stdin_r, relay_stdout_w, relay_pipe_r, relay_pipe_w)
                .await
                .unwrap();
        });

        let server = tokio::spawn(async move {
            let mut lines = BufReader::new(server_pipe_r);
            // Receive slow tool call id=1 but do NOT reply yet
            let first = read_line_limited(&mut lines, MAX_MCP_LINE_BYTES)
                .await
                .unwrap()
                .unwrap();
            assert!(first.contains("\"id\":1"));
            // Receive ping id=2 WHILE id=1 is still unanswered -> must arrive promptly!
            let second = tokio::time::timeout(
                Duration::from_secs(2),
                read_line_limited(&mut lines, MAX_MCP_LINE_BYTES),
            )
            .await
            .expect("relay must forward ping without waiting for previous reply")
            .unwrap()
            .unwrap();
            assert!(second.contains("\"id\":2"));
            // Reply to ping first, then slow call
            server_pipe_w
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}\n")
                .await
                .unwrap();
            server_pipe_w
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n")
                .await
                .unwrap();
            server_pipe_w.flush().await.unwrap();
        });

        client_stdin_w
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\"}\n")
            .await
            .unwrap();
        client_stdin_w
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n")
            .await
            .unwrap();
        client_stdin_w.shutdown().await.unwrap();
        drop(client_stdin_w);

        let mut out_lines = BufReader::new(client_stdout_r).lines();
        let r1: Value = serde_json::from_str(&out_lines.next_line().await.unwrap().unwrap()).unwrap();
        let r2: Value = serde_json::from_str(&out_lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(r1["id"], 2);
        assert_eq!(r2["id"], 1);

        server.await.unwrap();
        relay.await.unwrap();
    }

    #[tokio::test]
    async fn read_line_limited_rejects_oversized_frames() {
        let data = format!("{}\n", "a".repeat(256));
        let mut cursor = BufReader::new(data.as_bytes());
        let err = read_line_limited(&mut cursor, 128).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }
}

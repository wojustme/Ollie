//! Share a single Chrome-approved CDP connection with Ollie's stdio MCP children.
//! Each local endpoint is bound to a mode and initial target by the engine. Children
//! can only call the normal MCP registry, never the underlying CDP transport.

use crate::{BrowserToolSuite, StdioMcpServer, ToolRegistry};
use ollie_browser::{BrowserConfig, BrowserManager, CdpClient};
use ollie_core::AgentExecutionMode;
use std::io;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::watch;

const SESSION_ENV: &str = "OLLIE_BROWSER_BRIDGE_SESSION";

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
                tokio::spawn(serve(stream, manager, mode, expected.clone(), stop.clone()));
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

    pub fn relay_env(&self) -> (String, String) {
        (SESSION_ENV.into(), self.session.clone())
    }
}

async fn serve(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    manager: BrowserManager,
    mode: AgentExecutionMode,
    expected: String,
    mut stop: watch::Receiver<()>,
) {
    // A local pipe name alone is insufficient. Each mode and selection gets
    // a separate short-lived capability, never a Chrome debugging credential.
    let mut provided = vec![0; expected.len()];
    let auth = tokio::time::timeout(Duration::from_secs(3), stream.read_exact(&mut provided));
    if !matches!(auth.await, Ok(Ok(_))) || provided != expected.as_bytes() {
        return;
    }
    let manager = Arc::new(manager);
    let mut registry = ToolRegistry::new();
    registry.register_suite(Box::new(BrowserToolSuite::new(manager.clone())));
    let server = StdioMcpServer::new("ollie-mcp", env!("CARGO_PKG_VERSION"), registry, mode);
    let (reader, mut writer) = tokio::io::split(stream);
    let mut requests = BufReader::new(reader).lines();
    let serve_requests = async {
        while let Some(request) = requests.next_line().await? {
            if let Some(response) = server.handle_line(&request).await {
                writer.write_all(&serde_json::to_vec(&response)?).await?;
            }
            // A blank line acknowledges notifications only on the private pipe.
            writer.write_all(b"\n").await?;
            writer.flush().await?;
        }
        Ok::<(), io::Error>(())
    };
    tokio::select! {
        biased;
        _ = stop.changed() => (),
        _ = serve_requests => (),
    }
    let _ = manager.close_browser().await;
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
        "Local browser pipe busy",
    ))
}

async fn relay(address: &str) -> io::Result<()> {
    let session = std::env::var(SESSION_ENV)
        .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "Missing browser session"))?;
    let (reader, mut writer) = tokio::io::split(connect(address).await?);
    writer.write_all(session.as_bytes()).await?;
    let mut replies = BufReader::new(reader).lines();
    let mut requests = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    // Wait for each response before accepting EOF, including on Windows where
    // named pipes do not support half-closing the stdin direction.
    loop {
        let request = tokio::select! {
            _ = replies.next_line() => break, // session disconnected
            line = requests.next_line() => line?,
        };
        let Some(request) = request else { break };
        if request.trim().is_empty() {
            continue;
        }
        writer.write_all(request.as_bytes()).await?;
        writer.write_all(b"\n").await?;
        let Some(reply) = replies.next_line().await? else {
            break;
        };
        if !reply.is_empty() {
            stdout.write_all(reply.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

pub(crate) fn run_stdio_relay(address: &str) -> i32 {
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|runtime| {
            let result = runtime.block_on(relay(address));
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

//! One authenticated CONNECT listener per SSH turn. TLS remains end to end
//! between the remote Codex process and its service.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ollie_core::{OllieError, OllieResult};
use std::{
    io,
    net::{IpAddr, Ipv4Addr},
    sync::{
        atomic::{AtomicUsize, Ordering::Relaxed},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{lookup_host, TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

const MAX_CONNECTIONS: usize = 32;
const MAX_HEADER: u64 = 16 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const DESTINATIONS: &[&str] = &[
    "chatgpt.com:443",
    "api.openai.com:443",
    "auth.openai.com:443",
    "auth0.openai.com:443",
    "ws.chatgpt.com:443",
    "ab.chatgpt.com:443",
];

pub(super) struct CodexProxy {
    port: u16,
    password: String,
    server: JoinHandle<()>,
    stats: Arc<Stats>,
}

#[derive(Default)]
struct Stats {
    connected: AtomicUsize,
    unauthenticated: AtomicUsize,
    rejected: AtomicUsize,
    unavailable: AtomicUsize,
}

impl CodexProxy {
    pub(super) async fn start(upstream: Option<u16>) -> OllieResult<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        if let Some(p) = upstream {
            if p == 0 || p == port {
                return Err(OllieError::InvalidInput("Invalid local proxy port".into()));
            }
            // Fail before dispatch instead of waiting through Codex retries
            // when the desktop proxy is stopped or its port has changed.
            let probe = TcpStream::connect((Ipv4Addr::LOCALHOST, p));
            if !matches!(timeout(Duration::from_secs(3), probe).await, Ok(Ok(_))) {
                return Err(OllieError::Config(format!(
                    "Cannot connect to the local HTTP proxy at 127.0.0.1:{p}. Check the proxy and its port in SSH project settings."
                )));
            }
        }
        let password = uuid::Uuid::new_v4().simple().to_string();
        let token: Arc<str> = STANDARD.encode(format!("ollie:{password}")).into();
        let stats = Arc::new(Stats::default());
        let counters = stats.clone();
        let server = tokio::spawn(async move {
            // Dropping the set aborts every tunnel, including idle clients.
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                        let Ok((socket, _)) = accepted else { break };
                        connections.spawn(serve(socket, token.clone(), upstream, counters.clone()));
                    }
                    _ = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        });
        Ok(Self {
            port,
            password,
            server,
            stats,
        })
    }

    pub(super) fn port(&self) -> u16 {
        self.port
    }

    pub(super) fn password(&self) -> &str {
        &self.password
    }

    pub(super) fn diagnostics(&self) -> String {
        format!(
            "connected={}, auth_failed={}, rejected={}, upstream_failed={}",
            self.stats.connected.load(Relaxed),
            self.stats.unauthenticated.load(Relaxed),
            self.stats.rejected.load(Relaxed),
            self.stats.unavailable.load(Relaxed)
        )
    }
}

impl Drop for CodexProxy {
    fn drop(&mut self) {
        self.server.abort();
        tracing::debug!("SSH Codex proxy stopped: {}", self.diagnostics());
        #[cfg(test)]
        eprintln!("Codex SSH proxy {}", self.diagnostics());
    }
}

type Stream = BufReader<TcpStream>;

// Keep bytes read ahead (e.g. a pipelined ClientHello) in the buffered stream.
async fn read_head(stream: &mut Stream) -> io::Result<String> {
    let mut bounded = stream.take(MAX_HEADER);
    let mut head = String::new();
    loop {
        let n = bounded.read_line(&mut head).await?;
        if n == 0 || !head.ends_with("\r\n") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if n == 2 {
            return Ok(head);
        }
    }
}

const FORBIDDEN: &str = "403 Forbidden";
const AUTH_REQUIRED: &str =
    "407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"Ollie\"";

fn destination(head: &str, token: &str) -> Result<&'static str, &'static str> {
    let mut lines = head.split("\r\n");
    let mut request = lines.next().unwrap_or_default().split(' ');
    if request.next() != Some("CONNECT") {
        return Err(FORBIDDEN);
    }
    let address = request.next().ok_or(FORBIDDEN)?;
    let target = DESTINATIONS
        .iter()
        .copied()
        .find(|t| t.eq_ignore_ascii_case(address))
        .ok_or(FORBIDDEN)?;
    if !matches!(request.next(), Some("HTTP/1.0" | "HTTP/1.1")) || request.next().is_some() {
        return Err(FORBIDDEN);
    }
    let mut authorized = false;
    for line in lines.take_while(|s| !s.is_empty()) {
        let (name, value) = line.split_once(':').ok_or(FORBIDDEN)?;
        if name.eq_ignore_ascii_case("Proxy-Authorization") {
            let (scheme, supplied) = value.trim().split_once(' ').ok_or(AUTH_REQUIRED)?;
            if authorized || !scheme.eq_ignore_ascii_case("Basic") || supplied != token {
                return Err(AUTH_REQUIRED);
            }
            authorized = true;
        }
    }
    if !authorized {
        return Err(AUTH_REQUIRED);
    }
    // Always use the canonical string. Never pass client headers, proxy
    // credentials or a user-controlled Host field to an upstream proxy.
    Ok(target)
}

// Resolve once and connect to the approved addresses. A hosts-file override
// or split DNS must not turn an allowed name into a route to the local LAN.
fn public_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let [first, second, ..] = v4.octets();
            first != 0
                && first < 224
                && !v4.is_loopback()
                && !v4.is_private()
                && !v4.is_link_local()
                && !v4.is_documentation()
                && !(first == 100 && (64..=127).contains(&second))
                && !(first == 198 && matches!(second, 18 | 19))
        }
        IpAddr::V6(v6) => (0x2000..=0x3fff).contains(&v6.segments()[0]),
    }
}

async fn connect(target: &str, upstream: Option<u16>) -> io::Result<Stream> {
    if let Some(port) = upstream {
        let mut peer = BufReader::new(TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?);
        let request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n");
        peer.write_all(request.as_bytes()).await?;
        let reply = read_head(&mut peer).await?;
        let mut status = reply
            .lines()
            .next()
            .unwrap_or_default()
            .split_ascii_whitespace();
        if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) || status.next() != Some("200") {
            return Err(io::ErrorKind::ConnectionRefused.into());
        }
        return Ok(peer);
    }
    let addresses: Vec<_> = lookup_host(target)
        .await?
        .filter(|a| public_address(a.ip()))
        .collect();
    Ok(BufReader::new(
        TcpStream::connect(addresses.as_slice()).await?,
    ))
}

async fn serve(
    socket: TcpStream,
    token: Arc<str>,
    upstream: Option<u16>,
    stats: Arc<Stats>,
) -> io::Result<()> {
    let mut client = BufReader::new(socket);
    let handshake = async {
        let head = read_head(&mut client).await.map_err(|_| FORBIDDEN)?;
        let target = destination(&head, &token)?;
        connect(target, upstream)
            .await
            .map_err(|_| "502 Bad Gateway")
    };
    let mut peer = match timeout(HANDSHAKE_TIMEOUT, handshake)
        .await
        .unwrap_or(Err("504 Gateway Timeout"))
    {
        Ok(peer) => peer,
        Err(status) => {
            let (counter, reason) = match status {
                AUTH_REQUIRED => (&stats.unauthenticated, "authentication failed"),
                FORBIDDEN => (&stats.rejected, "destination or request rejected"),
                _ => (&stats.unavailable, "upstream unavailable or timed out"),
            };
            if counter.fetch_add(1, Relaxed) == 0 {
                tracing::warn!(reason, "SSH Codex proxy handshake failed");
            }
            let reply =
                format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            return client.write_all(reply.as_bytes()).await;
        }
    };
    client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await?;
    stats.connected.fetch_add(1, Relaxed);
    copy_bidirectional(&mut client, &mut peer).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_untrusted_targets_and_ambiguous_auth() {
        for request in [
            "GET / HTTP/1.1",
            "CONNECT chatgpt.com:80 HTTP/1.1",
            "CONNECT chatgpt.com:443@host HTTP/1.1",
            "CONNECT chatgpt.com.invalid:443 HTTP/1.1",
            "CONNECT unknown.openai.com:443 HTTP/1.1",
            "CONNECT 127.0.0.1:443 HTTP/1.1",
            "CONNECT [::1]:443 HTTP/1.1",
        ] {
            let head = format!("{request}\r\nProxy-Authorization: Basic token\r\n\r\n");
            assert_eq!(destination(&head, "token"), Err(FORBIDDEN));
        }
        let head = "CONNECT CHATGPT.com:443 HTTP/1.1\r\nproxy-authorization: basic token\r\n";
        assert_eq!(destination(head, "token"), Ok("chatgpt.com:443"));
        assert_eq!(destination(head, "wrong"), Err(AUTH_REQUIRED));
        assert_eq!(
            destination(
                &format!("{head}Proxy-Authorization: Basic token\r\n"),
                "token"
            ),
            Err(AUTH_REQUIRED)
        );
        for address in [
            "127.0.0.1",
            "192.168.0.1",
            "10.20.0.1",
            "169.254.169.254",
            "::1",
            "::ffff:127.0.0.1",
            "fd00::1",
        ] {
            assert!(!public_address(address.parse().unwrap()));
        }
    }

    async fn client(proxy: &CodexProxy, auth: bool) -> Stream {
        let mut stream = BufReader::new(
            TcpStream::connect((Ipv4Addr::LOCALHOST, proxy.port()))
                .await
                .unwrap(),
        );
        stream
            .write_all(b"CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n")
            .await
            .unwrap();
        if auth {
            let token = STANDARD.encode(format!("ollie:{}", proxy.password()));
            stream
                .write_all(format!("Proxy-Authorization: Basic {token}\r\n").as_bytes())
                .await
                .unwrap();
        }
        stream.write_all(b"\r\n").await.unwrap();
        stream
    }

    async fn proxy_with_upstream() -> (CodexProxy, TcpListener) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let proxy = CodexProxy::start(Some(listener.local_addr().unwrap().port()))
            .await
            .unwrap();
        let (mut probe, _) = listener.accept().await.unwrap();
        assert_eq!(probe.read(&mut [0]).await.unwrap(), 0);
        (proxy, listener)
    }

    #[tokio::test]
    async fn proxy_copies_bytes_without_exposing_headers_and_drop_closes_tunnels() {
        timeout(Duration::from_secs(5), async {
            let (proxy, listener) = proxy_with_upstream().await;
            let mut unauthorized = client(&proxy, false).await;
            assert!(read_head(&mut unauthorized)
                .await
                .unwrap()
                .starts_with("HTTP/1.1 407 "));
            let mut accepted = client(&proxy, true).await;
            accepted.write_all(b"hello").await.unwrap();
            let mut remote = BufReader::new(listener.accept().await.unwrap().0);
            assert_eq!(
                read_head(&mut remote).await.unwrap(),
                "CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n"
            );
            remote
                .write_all(b"HTTP/1.1 200 OK\r\n\r\nworld")
                .await
                .unwrap();
            assert_eq!(
                read_head(&mut accepted).await.unwrap(),
                "HTTP/1.1 200 Connection Established\r\n\r\n"
            );
            let mut buf = [0; 5];
            accepted.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"world");
            remote.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"hello");
            assert!(proxy.diagnostics().contains("connected=1, auth_failed=1"));
            drop(proxy);
            assert_eq!(remote.read(&mut buf).await.unwrap(), 0);
            assert_eq!(accepted.read(&mut buf).await.unwrap(), 0);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn upstream_error_never_falls_back_to_direct_connection() {
        timeout(Duration::from_secs(5), async {
            let (proxy, listener) = proxy_with_upstream().await;
            let mut client = client(&proxy, true).await;
            let mut remote = BufReader::new(listener.accept().await.unwrap().0);
            read_head(&mut remote).await.unwrap();
            remote
                .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                .await
                .unwrap();
            assert!(read_head(&mut client)
                .await
                .unwrap()
                .starts_with("HTTP/1.1 502 "));
            assert!(proxy.diagnostics().contains("upstream_failed=1"));
        })
        .await
        .unwrap();
    }
}

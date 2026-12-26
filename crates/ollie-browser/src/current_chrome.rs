//! Discover a running Google Chrome without starting a browser or opening a CDP session.

use crate::{ws::http_get_json, BrowserError, BrowserResult};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::process::Command;

const DEFAULT_PORT: u16 = 9222;
const BROWSER_PATH: &str = "/devtools/browser";

/// Locate Chrome's browser-level WebSocket on loopback. The caller must still
/// connect and check the result of Target.getTargets (Chrome may ask for consent).
pub async fn discover_current_chrome() -> BrowserResult<String> {
    // macOS may prompt for access to another app's data. Prefer a verified
    // listener when the standard approval-only endpoint is already available.
    #[cfg(target_os = "macos")]
    if let Some(endpoint) = probe(DEFAULT_PORT, None).await {
        return Ok(endpoint);
    }
    let active = read_active_port().await;
    if let Some((port, path)) = active.as_deref().and_then(parse_active_port) {
        if let Some(endpoint) = probe(port, Some(path)).await {
            return Ok(endpoint);
        }
        if port == DEFAULT_PORT {
            return Err(not_available());
        }
    }

    #[cfg(target_os = "macos")]
    return Err(not_available());

    #[cfg(not(target_os = "macos"))]
    probe(DEFAULT_PORT, None).await.ok_or_else(not_available)
}

fn not_available() -> BrowserError {
    BrowserError::WebSocket(
        "No running Chrome with remote debugging found. Open chrome://inspect/#remote-debugging in Chrome, enable remote debugging and retry."
            .into(),
    )
}

fn chrome_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    return Some(dirs::home_dir()?.join("Library/Application Support/Google/Chrome"));

    #[cfg(windows)]
    return Some(dirs::data_local_dir()?.join("Google/Chrome/User Data"));

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let config = std::env::var_os("CHROME_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(dirs::config_dir)?;
        Some(config.join("google-chrome"))
    }
}

async fn read_active_port() -> Option<String> {
    let file = chrome_data_dir()?.join("DevToolsActivePort");
    let metadata = tokio::fs::symlink_metadata(&file).await.ok()?;
    if !metadata.is_file() || metadata.len() > 256 {
        return None;
    }
    tokio::fs::read_to_string(file).await.ok()
}

fn parse_active_port(data: &str) -> Option<(u16, &str)> {
    let mut lines = data.lines();
    let port: u16 = lines.next()?.parse().ok()?;
    let path = lines.next()?;
    (port >= 1024 && lines.next().is_none() && browser_path(path)).then_some((port, path))
}

fn browser_path(path: &str) -> bool {
    path == BROWSER_PATH
        || path.strip_prefix("/devtools/browser/").is_some_and(|id| {
            id.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

async fn probe(port: u16, active_path: Option<&str>) -> Option<String> {
    let owner = chrome_listener(port).await;
    if owner == Some(false) {
        return None;
    }
    let version = http_get_json("127.0.0.1", port, "/json/version", Duration::from_secs(1)).await;
    resolve_endpoint(port, active_path, owner == Some(true), version)
}

fn resolve_endpoint(
    port: u16,
    active_path: Option<&str>,
    verified_owner: bool,
    version: BrowserResult<serde_json::Value>,
) -> Option<String> {
    let origin = format!("ws://127.0.0.1:{port}");
    match version {
        Ok(info) => {
            info.get("Browser")?.as_str()?.strip_prefix("Chrome/")?;
            // Do not follow a different host or port advertised by a local service.
            let ws = info.get("webSocketDebuggerUrl")?.as_str()?;
            let path = ws
                .strip_prefix(&origin)
                .or_else(|| ws.strip_prefix(&format!("ws://localhost:{port}")))?;
            browser_path(path).then(|| format!("{origin}{path}"))
        }
        // Chrome's approval-only mode disables HTTP discovery. It accepts
        // /devtools/browser without a GUID and prompts on the WebSocket upgrade.
        // A 404 from an arbitrary server on 9222 is insufficient evidence.
        Err(BrowserError::HttpStatus { status: 404, .. }) => {
            let path = active_path.or(verified_owner.then_some(BROWSER_PATH))?;
            Some(format!("{origin}{path}"))
        }
        _ => None,
    }
}

/// Some(false) means another application owns this listener. None means
/// process inspection is unavailable and we need Chrome-specific metadata.
async fn chrome_listener(port: u16) -> Option<bool> {
    #[cfg(not(windows))]
    let mut command = {
        let lsof = if cfg!(target_os = "macos") {
            "/usr/sbin/lsof"
        } else {
            "/usr/bin/lsof"
        };
        let mut cmd = Command::new(lsof);
        cmd.args([
            "-nP",
            "+c",
            "0",
            "-a",
            &format!("-iTCP@127.0.0.1:{port}"),
            "-sTCP:LISTEN",
            "-Fc",
        ]);
        cmd
    };
    #[cfg(windows)]
    let mut command = {
        let system = PathBuf::from(std::env::var_os("SystemRoot")?);
        let mut cmd = Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
        cmd.creation_flags(crate::discovery::CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!(
                "$ErrorActionPreference='Stop'; Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort {port} -State Listen | ForEach-Object {{ (Get-Process -Id $_.OwningProcess).ProcessName }}"
            ));
        cmd
    };
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    let output = tokio::time::timeout(Duration::from_secs(3), command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = std::str::from_utf8(&output.stdout).ok()?;
    #[cfg(not(windows))]
    let mut names = text.lines().filter_map(|line| line.strip_prefix('c'));
    #[cfg(windows)]
    let mut names = text.lines();
    let name = names.next()?;
    Some(names.next().is_none() && matches!(name, "Google Chrome" | "chrome" | "google-chrome"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_only_local_browser_targets_from_chrome_metadata() {
        assert_eq!(
            parse_active_port("51989\r\n/devtools/browser/ee6a-451e\r\n"),
            Some((51989, "/devtools/browser/ee6a-451e"))
        );
        for invalid in [
            "0\n/devtools/browser",
            "65536\n/devtools/browser",
            "9222\n/devtools/page/123",
            "9222\nws://remote.test:9222/devtools/browser",
            "9222\n/devtools/browser/../page",
            "9222\n/devtools/browser\nextra",
            "9222\n/devtools/browser?foo",
        ] {
            assert_eq!(parse_active_port(invalid), None, "{invalid:?}");
        }
    }

    #[tokio::test]
    async fn approval_mode_needs_a_verified_listener_or_the_active_port_file() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            assert!(stream.read(&mut request).await.unwrap() > 0);
            stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        });
        let reply = http_get_json("127.0.0.1", port, "/json/version", Duration::from_secs(2)).await;
        server.await.unwrap();
        assert!(matches!(
            reply,
            Err(BrowserError::HttpStatus { status: 404, .. })
        ));
        let denied = || {
            Err(BrowserError::HttpStatus {
                path: "/json/version".into(),
                status: 404,
            })
        };
        assert_eq!(resolve_endpoint(9222, None, false, denied()), None);
        assert_eq!(
            resolve_endpoint(9222, None, true, denied()).as_deref(),
            Some("ws://127.0.0.1:9222/devtools/browser")
        );
        assert_eq!(
            resolve_endpoint(52345, Some("/devtools/browser/xyz"), false, denied()).as_deref(),
            Some("ws://127.0.0.1:52345/devtools/browser/xyz")
        );
        let absent = Err(BrowserError::Http("Connection refused".into()));
        assert_eq!(
            resolve_endpoint(9222, Some(BROWSER_PATH), true, absent),
            None
        );
    }

    #[test]
    fn classic_debugging_never_follows_redirects_to_other_servers_or_pages() {
        let endpoint = |product: &str, ws: &str| {
            let reply = json!({"Browser": product, "webSocketDebuggerUrl": ws});
            resolve_endpoint(9222, None, false, Ok(reply))
        };
        let local = "ws://127.0.0.1:9222/devtools/browser/abc";
        assert_eq!(endpoint("Chrome/150", local).as_deref(), Some(local));
        assert_eq!(endpoint("Firefox/150", local), None);
        for ws in [
            "ws://remote.test:9222/devtools/browser/abc",
            "ws://127.0.0.1:9223/devtools/browser/abc",
            "ws://127.0.0.1:9222@remote.test/devtools/browser/abc",
            "ws://127.0.0.1:9222/devtools/page/abc",
        ] {
            assert_eq!(endpoint("Chrome/150", ws), None);
        }
    }
}

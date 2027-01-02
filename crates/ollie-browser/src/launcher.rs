//! Managed Chromium browser lifecycle, persistent endpoint state, and status probing.

use crate::cdp::CdpClient;
use crate::discovery::{discover_browser, discover_custom_browser, resolve_custom_binary};
use crate::error::{BrowserError, BrowserResult};
use crate::ws::http_get_json;
use parking_lot::Mutex as SyncMutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::net::{IpAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;
use tracing::{debug, info, warn};
use url::Url;
use uuid::Uuid;

const ENDPOINT_STATE_FILE: &str = "endpoint.json";
const LAUNCH_LOCK_FILE: &str = ".launch.lock";
const LAUNCH_LOCK_STALE_SECS: u64 = 30;
const LAUNCH_READY_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_POLL_TIMEOUT: Duration = Duration::from_secs(4);
const BROWSER_DEVTOOLS_PATH: &str = "/devtools/browser";

fn browser_dir_mutex(browser_dir: &Path) -> Arc<AsyncMutex<()>> {
    static LOCKS: OnceLock<SyncMutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| SyncMutex::new(HashMap::new()));
    let mut guard = map.lock();
    let key = browser_dir.to_path_buf();
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(AsyncMutex::new(()))))
}

struct LaunchLockFileGuard {
    path: PathBuf,
}

impl Drop for LaunchLockFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

async fn acquire_launch_lockfile(browser_dir: &Path) -> Option<LaunchLockFileGuard> {
    if fs::create_dir_all(browser_dir).is_err() {
        return None;
    }
    let lock_path = browser_dir.join(LAUNCH_LOCK_FILE);
    let deadline = Instant::now() + LAUNCH_READY_TIMEOUT;
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&lock_path) {
            Ok(mut file) => {
                use std::io::Write;
                let _ = writeln!(file, "{}", std::process::id());
                return Some(LaunchLockFileGuard { path: lock_path });
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                // Recover from crashed process leaving a stale lockfile behind.
                if let Ok(meta) = fs::symlink_metadata(&lock_path) {
                    let stale = meta
                        .modified()
                        .ok()
                        .and_then(|m| SystemTime::now().duration_since(m).ok())
                        .is_some_and(|age| age > Duration::from_secs(LAUNCH_LOCK_STALE_SECS));
                    if stale {
                        let _ = fs::remove_file(&lock_path);
                        continue;
                    }
                }
                if Instant::now() >= deadline {
                    return None;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(_) => return None,
        }
    }
}

/// Configuration controlling how `ollie-browser` discovers, launches, or attaches to a browser.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserConfig {
    pub browser_dir: PathBuf,
    pub profile_dir: PathBuf,
    pub screenshots_dir: PathBuf,
    pub headless: bool,
    pub binary_path: Option<PathBuf>,
    pub cdp_endpoint: Option<String>,
    /// Exact initial Chrome target for an external connection. Never fall back to a
    /// different tab when a selected target disappears.
    #[serde(default)]
    pub preferred_target_id: Option<String>,
    /// When true and no explicit `preferred_target_id` is pinned, automatically
    /// create a fresh tab via `Target.createTarget` instead of reusing an existing tab.
    #[serde(default)]
    pub auto_create_tab: bool,
    pub viewport_width: u32,
    pub viewport_height: u32,
}

impl BrowserConfig {
    /// Construct a default configuration anchored at `browser_dir` (e.g. `~/.ollie/browser`).
    pub fn from_browser_dir(browser_dir: impl Into<PathBuf>) -> Self {
        let browser_dir = browser_dir.into();
        Self {
            profile_dir: browser_dir.join("profile"),
            screenshots_dir: browser_dir.join("screenshots"),
            browser_dir,
            headless: false,
            binary_path: None,
            cdp_endpoint: None,
            preferred_target_id: None,
            auto_create_tab: false,
            viewport_width: 1280,
            viewport_height: 800,
        }
    }

    /// Path to the persisted managed endpoint metadata (`<browser_dir>/endpoint.json`).
    pub fn endpoint_state_path(&self) -> PathBuf {
        endpoint_state_path(&self.browser_dir)
    }

    pub(crate) fn external_endpoint(&self) -> Option<&str> {
        self.cdp_endpoint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub(crate) fn external_target_id(&self) -> Option<&str> {
        self.external_endpoint()?;
        self.preferred_target_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

/// Persisted state describing a currently managed Ollie Chromium instance (`endpoint.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserEndpointState {
    pub ws_url: String,
    pub port: u16,
    pub pid: Option<u32>,
    pub headless: bool,
    pub binary_path: Option<String>,
}

/// Diagnostic runtime status returned by [`probe_browser_status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRuntimeStatus {
    pub installed: bool,
    pub browser_name: Option<String>,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub managed_running: bool,
    pub managed_headless: Option<bool>,
    pub active_endpoint: Option<String>,
    pub profile_dir: String,
    pub error: Option<String>,
}

/// Return the path to `endpoint.json` inside `browser_dir`.
pub fn endpoint_state_path(browser_dir: &Path) -> PathBuf {
    browser_dir.join(ENDPOINT_STATE_FILE)
}

/// Read persisted [`BrowserEndpointState`] if present and valid JSON.
pub fn read_endpoint_state(browser_dir: &Path) -> Option<BrowserEndpointState> {
    let path = endpoint_state_path(browser_dir);
    let data = fs::read_to_string(path).ok()?;
    serde_json::from_str(&data).ok()
}

/// Atomically persist [`BrowserEndpointState`] to `<browser_dir>/endpoint.json`.
pub fn write_endpoint_state_atomic(
    browser_dir: &Path,
    state: &BrowserEndpointState,
) -> BrowserResult<()> {
    fs::create_dir_all(browser_dir)?;
    let target = endpoint_state_path(browser_dir);
    let tmp = browser_dir.join(format!(".endpoint.{}.tmp", Uuid::new_v4()));
    let content = serde_json::to_vec_pretty(state)?;

    fs::write(&tmp, &content)?;
    if let Err(err) = fs::rename(&tmp, &target) {
        // Fallback for platforms/filesystems where renaming over an existing target can fail.
        let _ = fs::remove_file(&target);
        if let Err(retry_err) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(BrowserError::Io(retry_err));
        }
        debug!(%err, "Recovered atomic endpoint.json rename after removing prior file");
    }
    Ok(())
}

/// Remove `<browser_dir>/endpoint.json` if it exists.
pub fn remove_endpoint_state(browser_dir: &Path) -> BrowserResult<()> {
    let path = endpoint_state_path(browser_dir);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(BrowserError::Io(err)),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if bare.eq_ignore_ascii_case("localhost") {
        return true;
    }
    bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn is_valid_browser_devtools_path(path: &str) -> bool {
    path == BROWSER_DEVTOOLS_PATH
        || path
            .strip_prefix("/devtools/browser/")
            .is_some_and(|id| {
                !id.is_empty()
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
}

fn loopback_hosts_compatible(expected_host: &str, advertised_host: &str) -> bool {
    let a = expected_host.trim_start_matches('[').trim_end_matches(']');
    let b = advertised_host.trim_start_matches('[').trim_end_matches(']');
    if !is_loopback_host(a) || !is_loopback_host(b) {
        return false;
    }
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    let is_v4_or_local = |h: &str| {
        h.eq_ignore_ascii_case("localhost")
            || h.parse::<IpAddr>().is_ok_and(|ip| ip.is_ipv4() && ip.is_loopback())
    };
    let is_v6_or_local = |h: &str| {
        h.eq_ignore_ascii_case("localhost")
            || h.parse::<IpAddr>().is_ok_and(|ip| ip.is_ipv6() && ip.is_loopback())
    };
    (is_v4_or_local(a) && is_v4_or_local(b)) || (is_v6_or_local(a) && is_v6_or_local(b))
}

fn validate_loopback_ws_url(
    raw_ws: &str,
    expected_host_port: Option<(&str, u16)>,
) -> BrowserResult<String> {
    let parsed = Url::parse(raw_ws).map_err(|err| BrowserError::InvalidUrl {
        url: raw_ws.to_string(),
        reason: err.to_string(),
    })?;
    if parsed.scheme() != "ws" {
        return Err(BrowserError::InvalidUrl {
            url: raw_ws.to_string(),
            reason: format!(
                "Unsupported CDP WebSocket scheme '{}'; only loopback ws:// is allowed",
                parsed.scheme()
            ),
        });
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(BrowserError::InvalidUrl {
            url: raw_ws.to_string(),
            reason: "Credentials are not allowed in CDP WebSocket URLs".into(),
        });
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(BrowserError::InvalidUrl {
            url: raw_ws.to_string(),
            reason: "Query parameters and fragments are not allowed in CDP WebSocket URLs".into(),
        });
    }
    let ws_host = parsed
        .host_str()
        .ok_or_else(|| BrowserError::InvalidUrl {
            url: raw_ws.to_string(),
            reason: "Missing host".into(),
        })?
        .trim_start_matches('[')
        .trim_end_matches(']');
    if !is_loopback_host(ws_host) {
        return Err(BrowserError::InvalidUrl {
            url: raw_ws.to_string(),
            reason: format!(
                "CDP endpoint host '{ws_host}' must be a loopback address (127.0.0.1, ::1, or localhost)"
            ),
        });
    }
    if !is_valid_browser_devtools_path(parsed.path()) {
        return Err(BrowserError::InvalidUrl {
            url: raw_ws.to_string(),
            reason: format!(
                "CDP WebSocket path '{}' must target /devtools/browser",
                parsed.path()
            ),
        });
    }

    if let Some((expected_host, expected_port)) = expected_host_port {
        let ws_port = parsed.port_or_known_default().unwrap_or(80);
        if ws_port != expected_port {
            return Err(BrowserError::InvalidUrl {
                url: raw_ws.to_string(),
                reason: format!(
                    "CDP webSocketDebuggerUrl port {ws_port} does not match probed port {expected_port}"
                ),
            });
        }
        if !loopback_hosts_compatible(expected_host, ws_host) {
            return Err(BrowserError::InvalidUrl {
                url: raw_ws.to_string(),
                reason: format!(
                    "CDP webSocketDebuggerUrl host '{ws_host}' does not match probed loopback host '{expected_host}'"
                ),
            });
        }
        let host_fmt = if expected_host.contains(':') {
            format!("[{expected_host}]")
        } else {
            expected_host.to_string()
        };
        return Ok(format!("ws://{host_fmt}:{expected_port}{}", parsed.path()));
    }

    Ok(parsed.to_string())
}

/// Resolve a user-configured loopback CDP endpoint (`ws://...`, `http://...`, or `host:port`)
/// to a validated loopback `ws://.../devtools/browser...` URL.
pub async fn resolve_cdp_ws_url(endpoint: &str, timeout: Duration) -> BrowserResult<String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return Err(BrowserError::InvalidUrl {
            url: endpoint.to_string(),
            reason: "CDP endpoint is empty".into(),
        });
    }

    if trimmed.starts_with("ws://") {
        return validate_loopback_ws_url(trimmed, None);
    }

    if trimmed.starts_with("wss://") {
        return Err(BrowserError::InvalidUrl {
            url: trimmed.to_string(),
            reason: "Secure wss:// CDP endpoints are not supported; use local ws:// or http://"
                .into(),
        });
    }

    let normalized_http = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };

    let parsed = Url::parse(&normalized_http).map_err(|err| BrowserError::InvalidUrl {
        url: trimmed.to_string(),
        reason: err.to_string(),
    })?;
    if parsed.scheme() != "http" {
        return Err(BrowserError::InvalidUrl {
            url: trimmed.to_string(),
            reason: format!(
                "Unsupported CDP HTTP endpoint scheme '{}'; use http:// or ws://",
                parsed.scheme()
            ),
        });
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(BrowserError::InvalidUrl {
            url: trimmed.to_string(),
            reason: "Credentials are not allowed in CDP HTTP endpoints".into(),
        });
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| BrowserError::InvalidUrl {
            url: trimmed.to_string(),
            reason: "Missing host".into(),
        })?
        .trim_start_matches('[')
        .trim_end_matches(']');
    if !is_loopback_host(host) {
        return Err(BrowserError::InvalidUrl {
            url: trimmed.to_string(),
            reason: format!(
                "CDP endpoint host '{host}' must be a loopback address (127.0.0.1, ::1, or localhost)"
            ),
        });
    }
    let port = parsed.port().unwrap_or(9222);

    let json = http_get_json(host, port, "/json/version", timeout).await?;
    let ws_url = json
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            BrowserError::Http(format!(
                "CDP endpoint http://{host}:{port}/json/version did not return webSocketDebuggerUrl"
            ))
        })?;

    validate_loopback_ws_url(ws_url, Some((host, port)))
}

/// Probe whether a persisted managed browser endpoint is still alive and serving the exact same browser session.
pub async fn probe_endpoint_alive(state: &BrowserEndpointState, timeout: Duration) -> Option<String> {
    let json = http_get_json("127.0.0.1", state.port, "/json/version", timeout)
        .await
        .ok()?;
    let live_ws = json.get("webSocketDebuggerUrl")?.as_str()?;
    if live_ws == state.ws_url {
        Some(live_ws.to_string())
    } else {
        debug!(
            expected = %state.ws_url,
            actual = %live_ws,
            port = state.port,
            "Different browser instance detected on saved port; ignoring stale endpoint.json"
        );
        None
    }
}

/// Non-intrusively probe browser installation status and whether a managed browser is currently running.
pub async fn probe_browser_status(config: &BrowserConfig) -> BrowserRuntimeStatus {
    let custom_binary = config
        .binary_path
        .clone()
        .filter(|p| !p.as_os_str().is_empty());

    let (discovered, discovery_error) = tokio::task::spawn_blocking(move || {
        if let Some(custom) = custom_binary {
            match discover_custom_browser(&custom) {
                Some(found) => (Some(found), None),
                None => (
                    None,
                    Some(format!(
                        "Configured browser binary not found: {}",
                        custom.display()
                    )),
                ),
            }
        } else {
            (discover_browser(None), None)
        }
    })
    .await
    .unwrap_or((None, Some("Browser discovery task failed".to_string())));

    let mut status = BrowserRuntimeStatus {
        installed: discovered.is_some(),
        browser_name: discovered.as_ref().map(|b| b.name.clone()),
        binary_path: discovered
            .as_ref()
            .map(|b| b.binary_path.display().to_string()),
        version: discovered.and_then(|b| b.version),
        managed_running: false,
        managed_headless: None,
        active_endpoint: None,
        profile_dir: config.profile_dir.display().to_string(),
        error: discovery_error,
    };

    if let Some(external_ep) = config.external_endpoint() {
        if external_ep.starts_with("extension://") {
            return status;
        }
        match resolve_cdp_ws_url(external_ep, Duration::from_secs(2)).await {
            Ok(ws_url) => {
                status.active_endpoint = Some(ws_url);
            }
            Err(err) => {
                if status.error.is_none() {
                    status.error = Some(format!("External CDP endpoint unreachable: {err}"));
                }
            }
        }
        return status;
    }

    if let Some(state) = read_endpoint_state(&config.browser_dir) {
        if let Some(ws_url) = probe_endpoint_alive(&state, Duration::from_millis(800)).await {
            status.managed_running = true;
            status.managed_headless = Some(state.headless);
            status.active_endpoint = Some(ws_url);
        } else {
            let _ = remove_endpoint_state(&config.browser_dir);
        }
    }

    status
}

/// Close the currently managed browser via CDP `Browser.close` (if alive) and remove `endpoint.json`.
///
/// If Chromium does not exit after `Browser.close` within the grace window, falls back to
/// terminating `state.pid` before removing `endpoint.json`.
/// Returns `Ok(true)` if an active managed browser was closed, or `Ok(false)` if none was running.
pub async fn close_managed_browser(browser_dir: &Path) -> BrowserResult<bool> {
    let dir_lock = browser_dir_mutex(browser_dir);
    let _guard = dir_lock.lock().await;
    close_managed_browser_unlocked(browser_dir).await
}

async fn close_managed_browser_unlocked(browser_dir: &Path) -> BrowserResult<bool> {
    let Some(state) = read_endpoint_state(browser_dir) else {
        return Ok(false);
    };

    let Some(ws_url) = probe_endpoint_alive(&state, Duration::from_millis(800)).await else {
        let _ = remove_endpoint_state(browser_dir);
        return Ok(false);
    };

    info!(port = state.port, headless = state.headless, "Closing managed Ollie browser");

    if let Ok(client) = CdpClient::connect_with_timeout(&ws_url, Duration::from_secs(3)).await {
        let _ = client
            .send_with_timeout("Browser.close", json!({}), None, Duration::from_secs(3))
            .await;
        client.close().await;
    }

    // Wait briefly for the Chromium process to release its debugging port & profile lock.
    let deadline = Instant::now() + SHUTDOWN_POLL_TIMEOUT;
    let mut exited = false;
    while Instant::now() < deadline {
        if probe_endpoint_alive(&state, Duration::from_millis(250))
            .await
            .is_none()
        {
            exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    if !exited {
        if let Some(pid) = state.pid {
            warn!(
                pid,
                port = state.port,
                "Managed Chromium did not exit after Browser.close; terminating process"
            );
            terminate_managed_pid(&state, pid).await;
        }
    }

    remove_endpoint_state(browser_dir)?;
    Ok(true)
}

async fn terminate_managed_pid(state: &BrowserEndpointState, pid: u32) {
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    #[cfg(unix)]
    {
        let kill_bin = if Path::new("/bin/kill").exists() {
            "/bin/kill"
        } else {
            "kill"
        };
        let _ = Command::new(kill_bin)
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;

        let grace = Instant::now() + Duration::from_millis(600);
        while Instant::now() < grace {
            if probe_endpoint_alive(state, Duration::from_millis(150))
                .await
                .is_none()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        let _ = Command::new(kill_bin)
            .args(["-KILL", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    #[cfg(windows)]
    {
        let _ = state;
        let mut cmd = Command::new("taskkill");
        cmd.creation_flags(crate::discovery::CREATE_NO_WINDOW)
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.status().await;
    }
}

/// Close the managed browser ONLY if it is running in `headless == true` mode.
///
/// Headed user windows are intentionally preserved across turns and app shutdowns.
pub async fn shutdown_if_headless(browser_dir: &Path) -> BrowserResult<bool> {
    let Some(state) = read_endpoint_state(browser_dir) else {
        return Ok(false);
    };
    if !state.headless {
        return Ok(false);
    }
    close_managed_browser(browser_dir).await
}

/// Return a live CDP WebSocket URL for `config`, reusing an existing compatible managed browser
/// or launching a new managed browser instance as needed.
///
/// Serialized per `browser_dir` (in-process async mutex + best-effort cross-process lockfile)
/// to prevent concurrent cold launch races.
pub async fn ensure_browser_ws_url(config: &BrowserConfig) -> BrowserResult<String> {
    if let Some(external_ep) = config.external_endpoint() {
        return resolve_cdp_ws_url(external_ep, Duration::from_secs(5)).await;
    }

    let dir_lock = browser_dir_mutex(&config.browser_dir);
    let _in_proc_guard = dir_lock.lock().await;
    let _file_guard = acquire_launch_lockfile(&config.browser_dir).await;

    if let Some(state) = read_endpoint_state(&config.browser_dir) {
        if let Some(ws_url) = probe_endpoint_alive(&state, Duration::from_millis(1000)).await {
            if state.headless == config.headless {
                debug!(
                    port = state.port,
                    headless = state.headless,
                    "Reusing existing managed browser instance"
                );
                return Ok(ws_url);
            }
            info!(
                old_headless = state.headless,
                new_headless = config.headless,
                "Managed browser headless mode changed; restarting browser cleanly"
            );
            let _ = close_managed_browser_unlocked(&config.browser_dir).await;
        } else {
            let _ = remove_endpoint_state(&config.browser_dir);
        }
    }

    launch_managed_browser(config).await
}

async fn launch_managed_browser(config: &BrowserConfig) -> BrowserResult<String> {
    let binary_path = resolve_launch_binary(config).await?;

    fs::create_dir_all(&config.browser_dir)?;
    fs::create_dir_all(&config.profile_dir)?;
    fs::create_dir_all(&config.screenshots_dir)?;

    let port = pick_free_loopback_port()?;
    let width = config.viewport_width.max(320);
    let height = config.viewport_height.max(240);

    let mut args = vec![
        format!("--remote-debugging-port={port}"),
        format!("--user-data-dir={}", config.profile_dir.display()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        format!("--window-size={width},{height}"),
    ];
    if config.headless {
        args.push("--headless=new".to_string());
    }
    args.push("about:blank".to_string());

    info!(
        binary = %binary_path.display(),
        port,
        headless = config.headless,
        profile = %config.profile_dir.display(),
        "Launching managed browser"
    );

    let mut cmd = Command::new(&binary_path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false);

    #[cfg(windows)]
    cmd.creation_flags(crate::discovery::CREATE_NO_WINDOW);

    // Put the managed browser in its own process group on Unix so headed windows survive
    // when an agent CLI terminates a short-lived `mcp-stdio` child process.
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd.spawn().map_err(|err| {
        BrowserError::LaunchFailed(format!(
            "Failed spawning '{}': {err}",
            binary_path.display()
        ))
    })?;
    let pid = child.id();

    let deadline = Instant::now() + LAUNCH_READY_TIMEOUT;
    let ws_url = loop {
        if let Ok(json) =
            http_get_json("127.0.0.1", port, "/json/version", Duration::from_millis(400)).await
        {
            if let Some(url) = json
                .get("webSocketDebuggerUrl")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                break url.to_string();
            }
        }

        if let Ok(Some(exit_status)) = child.try_wait() {
            return Err(BrowserError::LaunchFailed(format!(
                "Browser process exited prematurely with status {exit_status} before CDP became ready"
            )));
        }

        if Instant::now() >= deadline {
            warn!(port, "Timed out waiting for managed browser CDP endpoint");
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(BrowserError::Timeout {
                context: format!(
                    "Waiting for managed browser CDP endpoint on 127.0.0.1:{port}"
                ),
                timeout_ms: LAUNCH_READY_TIMEOUT.as_millis() as u64,
            });
        }

        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    let state = BrowserEndpointState {
        ws_url: ws_url.clone(),
        port,
        pid,
        headless: config.headless,
        binary_path: Some(binary_path.display().to_string()),
    };
    if let Err(err) = write_endpoint_state_atomic(&config.browser_dir, &state) {
        warn!(%err, port, "Failed to persist endpoint.json; terminating managed browser");
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err(err);
    }

    // Reap the managed browser child process in the background when it exits so it
    // never remains a Unix zombie while the parent process stays alive.
    tokio::spawn(async move {
        let _ = child.wait().await;
    });

    Ok(ws_url)
}

async fn resolve_launch_binary(config: &BrowserConfig) -> BrowserResult<PathBuf> {
    let custom = config
        .binary_path
        .clone()
        .filter(|p| !p.as_os_str().is_empty());

    tokio::task::spawn_blocking(move || {
        if let Some(path) = custom {
            resolve_custom_binary(&path)
                .ok_or_else(|| BrowserError::InvalidBinaryPath(path.display().to_string()))
        } else {
            discover_browser(None)
                .map(|b| b.binary_path)
                .ok_or(BrowserError::BrowserNotFound)
        }
    })
    .await
    .map_err(|err| BrowserError::LaunchFailed(format!("Browser discovery join error: {err}")))?
}

fn pick_free_loopback_port() -> BrowserResult<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn endpoint_state_atomic_persistence_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let browser_dir = tmp.path().join("browser");
        assert!(read_endpoint_state(&browser_dir).is_none());

        let state1 = BrowserEndpointState {
            ws_url: "ws://127.0.0.1:51234/devtools/browser/aaaa".to_string(),
            port: 51234,
            pid: Some(4242),
            headless: false,
            binary_path: Some("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()),
        };
        write_endpoint_state_atomic(&browser_dir, &state1).unwrap();
        assert_eq!(read_endpoint_state(&browser_dir), Some(state1));

        // Overwrite atomically
        let state2 = BrowserEndpointState {
            ws_url: "ws://127.0.0.1:51235/devtools/browser/bbbb".to_string(),
            port: 51235,
            pid: Some(9999),
            headless: true,
            binary_path: None,
        };
        write_endpoint_state_atomic(&browser_dir, &state2).unwrap();
        assert_eq!(read_endpoint_state(&browser_dir), Some(state2));

        // Ensure no leftover `.tmp` files remain
        let entries: Vec<_> = fs::read_dir(&browser_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec!["endpoint.json".to_string()]);

        remove_endpoint_state(&browser_dir).unwrap();
        assert!(read_endpoint_state(&browser_dir).is_none());
        // Idempotent second removal
        remove_endpoint_state(&browser_dir).unwrap();
    }

    #[tokio::test]
    async fn resolve_cdp_ws_url_enforces_loopback_and_devtools_browser_path() {
        let direct = resolve_cdp_ws_url(
            "ws://127.0.0.1:9222/devtools/browser/test-id",
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert_eq!(direct, "ws://127.0.0.1:9222/devtools/browser/test-id");

        let ipv6_direct = resolve_cdp_ws_url(
            "ws://[::1]:9222/devtools/browser",
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert_eq!(ipv6_direct, "ws://[::1]:9222/devtools/browser");

        for bad in [
            "wss://example.com/devtools",
            "ws://example.com:9222/devtools/browser/abc",
            "ws://192.168.1.5:9222/devtools/browser/abc",
            "ws://127.0.0.1:9222@evil.test/devtools/browser/abc",
            "ws://127.0.0.1:9222/devtools/page/abc",
            "ws://127.0.0.1:9222/devtools/browser/abc?foo=bar",
            "http://example.com:9222",
            "http://169.254.169.254:80",
        ] {
            let err = resolve_cdp_ws_url(bad, Duration::from_secs(1))
                .await
                .unwrap_err();
            assert!(
                matches!(err, BrowserError::InvalidUrl { .. }),
                "expected InvalidUrl for {bad:?}, got {err:?}"
            );
        }

        // HTTP discovery must reject mismatched port or non-browser redirect in webSocketDebuggerUrl
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for body in [
                format!(r#"{{"webSocketDebuggerUrl":"ws://127.0.0.1:{}/devtools/browser/ok"}}"#, port),
                format!(r#"{{"webSocketDebuggerUrl":"ws://127.0.0.1:{}/devtools/browser/bad-port"}}"#, port.wrapping_add(1)),
                format!(r#"{{"webSocketDebuggerUrl":"ws://evil.test:{}/devtools/browser/bad-host"}}"#, port),
                format!(r#"{{"webSocketDebuggerUrl":"ws://127.0.0.1:{}/devtools/page/not-browser"}}"#, port),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut req = [0u8; 1024];
                let _ = stream.read(&mut req).await.unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let ep = format!("http://127.0.0.1:{port}");
        let ok = resolve_cdp_ws_url(&ep, Duration::from_secs(2)).await.unwrap();
        assert_eq!(ok, format!("ws://127.0.0.1:{port}/devtools/browser/ok"));
        for _ in 0..3 {
            let err = resolve_cdp_ws_url(&ep, Duration::from_secs(2))
                .await
                .unwrap_err();
            assert!(matches!(err, BrowserError::InvalidUrl { .. }));
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_if_headless_preserves_headed_state() {
        let tmp = TempDir::new().unwrap();
        let state = BrowserEndpointState {
            ws_url: "ws://127.0.0.1:59999/devtools/browser/fake".to_string(),
            port: 59999,
            pid: None,
            headless: false,
            binary_path: None,
        };
        write_endpoint_state_atomic(tmp.path(), &state).unwrap();

        let closed = shutdown_if_headless(tmp.path()).await.unwrap();
        assert!(!closed);
        assert!(read_endpoint_state(tmp.path()).is_some());
    }
}

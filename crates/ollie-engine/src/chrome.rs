//! User-approved "current Chrome" session coordinator supporting dual transports:
//! 1. Ollie Chrome Extension Bridge (`ChromeConnectionSource::Extension`, primary)
//! 2. Manual `chrome://inspect/#remote-debugging` WebSocket (`ChromeConnectionSource::RemoteDebugging`, fallback)
//!
//! Keeps the single approved CDP connection alive here rather than reconnecting for every CLI.

use crate::chrome_extension::{
    default_local_app_data_dir, has_valid_bridge_descriptor, inspect_bundled_extension_files,
    inspect_chromium_installations, inspect_native_messaging_registrations_for_engine,
    sync_bundled_extension, sync_native_messaging_manifests, BUILTIN_EXTENSION_ID,
};
use crate::mcp::BridgeTokenFile;
use crate::{OllieEngine, BUILTIN_BROWSER_MCP_ID};
use ollie_agents::ResolvedMcpServer;
use ollie_browser::{
    discover_current_chrome, read_endpoint_state, session::fetch_page_tabs,
    session::is_internal_browser_url, BrowserConfig, BrowserResult, CdpClient,
};
use ollie_core::{
    new_id, now_rfc3339, AgentExecutionMode, AppSettings, ChromeConnectionSource,
    ChromeConnectionState as State, ChromeExtensionCheckItem, ChromeExtensionCheckLevel,
    ChromeExtensionCheckReport, ChromeTab, CurrentChromeStatus, EngineEvent, OllieError,
    OlliePaths, OllieResult,
};
use ollie_mcp::BrowserBridge;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tracing::warn;

#[derive(Default)]
pub(super) enum ChromeSession {
    #[default]
    Disconnected,
    Connecting {
        id: String,
        _cancel: oneshot::Sender<()>,
    },
    Connected(ActiveChrome),
    Lost,
}

pub(super) struct ActiveChrome {
    source: ChromeConnectionSource,
    conn_id: Option<u64>,
    peer_id: Option<String>,
    extension_version: Option<String>,
    extension_ctrl: Option<mpsc::Sender<Value>>,
    client: Arc<CdpClient>,
    selected: Option<String>,
    bridges: HashMap<AgentExecutionMode, (BrowserBridge, BridgeTokenFile)>,
}

impl Drop for ActiveChrome {
    fn drop(&mut self) {
        // Also covers cancellation during the initial Target.getTargets.
        self.client.disconnect();
    }
}

async fn picker_tabs(client: &CdpClient) -> BrowserResult<Vec<ChromeTab>> {
    let mut tabs = Vec::new();
    for tab in fetch_page_tabs(client, None).await? {
        if is_internal_browser_url(&tab.url) {
            continue;
        }
        let Ok(mut url) = url::Url::parse(&tab.url) else {
            continue;
        };
        if !matches!(url.scheme(), "http" | "https" | "file") && tab.url != "about:blank" {
            continue;
        }
        url.set_query(None);
        url.set_fragment(None);
        let _ = url.set_username("");
        let _ = url.set_password(None);
        tabs.push(ChromeTab {
            target_id: tab.target_id,
            title: tab.title.chars().take(256).collect(),
            url: url.to_string(),
        });
    }
    Ok(tabs)
}

impl ActiveChrome {
    async fn attach_remote_debugging(
        endpoint: &str,
        locale: &str,
    ) -> BrowserResult<(Self, Vec<ChromeTab>)> {
        // The WebSocket handshake can be pending while Chrome asks for consent.
        let client = CdpClient::connect_with_timeout(endpoint, Duration::from_secs(60)).await?;
        let mut session = Self {
            source: ChromeConnectionSource::RemoteDebugging,
            conn_id: None,
            peer_id: None,
            extension_version: None,
            extension_ctrl: None,
            client: Arc::new(client.with_control_indicator(locale)),
            selected: None,
            bridges: HashMap::new(),
        };
        let tabs = picker_tabs(&session.client).await?;
        session.select_default(&tabs);
        Ok((session, tabs))
    }

    fn from_extension(
        conn_id: u64,
        peer_id: Option<String>,
        client: CdpClient,
        extension_version: Option<String>,
        ctrl_tx: mpsc::Sender<Value>,
    ) -> Self {
        // Do NOT attach `with_control_indicator` in Extension mode to avoid keeping
        // `chrome.debugger` (and Chrome's yellow infobar) attached while idle.
        Self {
            source: ChromeConnectionSource::Extension,
            conn_id: Some(conn_id),
            peer_id,
            extension_version,
            extension_ctrl: Some(ctrl_tx),
            client: Arc::new(client),
            selected: None,
            bridges: HashMap::new(),
        }
    }

    fn select_default(&mut self, tabs: &[ChromeTab]) {
        if self.source == ChromeConnectionSource::Extension {
            // In Extension mode, `None` means "Auto new tab in Ollie group (Recommended)".
            return;
        }
        if self.selected.is_none() {
            self.selected = tabs
                .iter()
                .find(|t| t.url != "about:blank")
                .or_else(|| tabs.first())
                .map(|t| t.target_id.clone());
            if let Some(id) = &self.selected {
                self.client.indicate_tab(id);
            }
        }
    }

    fn status(
        &self,
        tabs: Vec<ChromeTab>,
        paths: &OlliePaths,
        native_host_installed: bool,
    ) -> CurrentChromeStatus {
        CurrentChromeStatus {
            state: State::Connected,
            tabs,
            selected_target_id: self.selected.clone(),
            source: Some(self.source),
            extension_version: self.extension_version.clone(),
            native_host_installed,
            extension_dir: paths.browser_extension_dir().to_string_lossy().into_owned(),
            builtin_extension_id: BUILTIN_EXTENSION_ID.to_string(),
        }
    }

    fn bridge(
        &mut self,
        paths: &OlliePaths,
        mode: AgentExecutionMode,
    ) -> std::io::Result<&(BrowserBridge, BridgeTokenFile)> {
        use std::collections::hash_map::Entry;
        let pair = match self.bridges.entry(mode) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let mut config = BrowserConfig::from_browser_dir(paths.browser_dir());
                config.preferred_target_id = self.selected.clone();
                config.auto_create_tab =
                    self.source == ChromeConnectionSource::Extension && self.selected.is_none();
                let bridge = BrowserBridge::start(config, self.client.as_ref().clone(), mode)?;
                let token_file =
                    BridgeTokenFile::create("ollie-browser-tok-", bridge.session_token())?;
                entry.insert((bridge, token_file))
            }
        };
        Ok(pair)
    }

    fn send_extension_config(&self, locale: &str, group_new_tabs: bool) {
        if let Some(tx) = &self.extension_ctrl {
            let _ = tx.try_send(json!({
                "type": "config",
                "locale": locale,
                "groupNewTabs": group_new_tabs,
            }));
        }
    }

    #[cfg(test)]
    pub(crate) fn client_for_test(&self) -> Arc<CdpClient> {
        Arc::clone(&self.client)
    }
}

// Bind the approved transport and initial tab for one in-process turn.
// Never silently retarget a pending action to a reconnected browser.
pub(crate) struct BrowserBinding {
    client: Option<Arc<CdpClient>>,
    selected: Option<String>,
}

impl BrowserBinding {
    pub(crate) fn current(&self, session: &ChromeSession) -> bool {
        match (session, &self.client) {
            (ChromeSession::Disconnected, None) => true,
            (ChromeSession::Connected(active), Some(client)) => {
                Arc::ptr_eq(client, &active.client)
                    && client.is_alive()
                    && self.selected == active.selected
            }
            _ => false,
        }
    }
}

impl ChromeSession {
    pub(crate) fn builtin_browser(
        &self,
        paths: &OlliePaths,
        settings: &ollie_core::BrowserUseSettings,
    ) -> Option<(BrowserBinding, ollie_browser::BrowserManager, String)> {
        use ollie_browser::BrowserManager;
        match self {
            Self::Disconnected => {
                let config = crate::mcp::browser_config_from_settings(paths, settings);
                let target = if config.cdp_endpoint.is_some() {
                    "Configured CDP browser"
                } else {
                    "Ollie Browser"
                };
                Some((
                    BrowserBinding {
                        client: None,
                        selected: None,
                    },
                    BrowserManager::new(config),
                    target.into(),
                ))
            }
            Self::Connected(active) if active.client.is_alive() => {
                let mut config = BrowserConfig::from_browser_dir(paths.browser_dir());
                config.preferred_target_id = active.selected.clone();
                config.auto_create_tab =
                    active.source == ChromeConnectionSource::Extension && active.selected.is_none();
                if active.selected.is_none() && !config.auto_create_tab {
                    return None;
                }
                let binding = BrowserBinding {
                    client: Some(Arc::clone(&active.client)),
                    selected: active.selected.clone(),
                };
                Some((
                    binding,
                    BrowserManager::from_shared_client(config, active.client.as_ref().clone()),
                    "Chrome".into(),
                ))
            }
            _ => None,
        }
    }

    pub(super) fn set_indicator_locale(&self, locale: &str) {
        if let Self::Connected(active) = self {
            active.client.set_indicator_locale(locale);
        }
    }

    pub(super) fn send_extension_config(&self, locale: &str, group_new_tabs: bool) {
        if let Self::Connected(active) = self {
            active.send_extension_config(locale, group_new_tabs);
        }
    }

    /// Never silently fall back to the managed profile after Chrome goes away.
    pub(super) fn apply_to_turn(
        &mut self,
        paths: &OlliePaths,
        mode: AgentExecutionMode,
        servers: &mut Vec<ResolvedMcpServer>,
    ) {
        if matches!(self, Self::Disconnected) {
            return;
        }
        let Some(index) = servers.iter().position(|s| s.id == BUILTIN_BROWSER_MCP_ID) else {
            return;
        };
        let mut server = servers.remove(index);
        let Self::Connected(session) = self else {
            return;
        };
        if !session.client.is_alive() {
            *self = Self::Lost;
            return;
        }
        // In Extension mode, `selected == None` is valid (auto-creates a new tab in "Ollie" group).
        if session.source == ChromeConnectionSource::RemoteDebugging && session.selected.is_none() {
            return;
        }
        match session.bridge(paths, mode) {
            Ok((bridge, token_file)) => {
                // Use the same executable as the desktop to avoid mismatched relay versions.
                if let Ok(exe) = std::env::current_exe() {
                    server.command = exe.to_string_lossy().into_owned();
                    server.args = vec![
                        "mcp-stdio".into(),
                        "--browser-bridge".into(),
                        bridge.address().into(),
                    ];
                    server.env = [(
                        ollie_mcp::BROWSER_BRIDGE_TOKEN_FILE_ENV.into(),
                        token_file.path_str(),
                    )]
                    .into();
                    servers.insert(index, server);
                }
            }
            Err(error) => tracing::warn!(%error, "Could not start Chrome MCP bridge"),
        }
    }
}

fn same_extension_peer(existing: Option<&str>, incoming: Option<&str>) -> bool {
    matches!((existing, incoming), (Some(a), Some(b)) if !a.is_empty() && a == b)
}

impl OllieEngine {
    fn empty_chrome_status(&self, state: State) -> CurrentChromeStatus {
        CurrentChromeStatus {
            state,
            tabs: Vec::new(),
            selected_target_id: None,
            source: None,
            extension_version: None,
            native_host_installed: self.chrome_ext.is_native_host_installed(),
            extension_dir: self
                .paths
                .browser_extension_dir()
                .to_string_lossy()
                .into_owned(),
            builtin_extension_id: BUILTIN_EXTENSION_ID.to_string(),
        }
    }

    /// Start the bundled Chrome extension sync, Native Messaging Host registration,
    /// and private IPC bridge listener for desktop production startup.
    pub fn start_chrome_extension_bridge(&self) {
        self.start_chrome_extension_bridge_with_dirs(dirs::home_dir(), default_local_app_data_dir());
    }

    /// Configurable startup entrypoint allowing tests to redirect native host manifests
    /// into a temporary home directory without ever touching the real `$HOME`.
    pub fn start_chrome_extension_bridge_with_home(&self, home_dir: Option<PathBuf>) {
        let local_app_data = home_dir
            .as_ref()
            .map(|h| h.join("AppData").join("Local"));
        self.start_chrome_extension_bridge_with_dirs(home_dir, local_app_data);
    }

    fn start_chrome_extension_bridge_with_dirs(
        &self,
        home_dir: Option<PathBuf>,
        local_app_data: Option<PathBuf>,
    ) {
        self.chrome_ext.set_home_dir(home_dir);
        self.chrome_ext.set_local_app_data_dir(local_app_data);
        self.chrome_ext.set_host_enabled(true);
        let _ = self.chrome_ext.remember_runtime();

        if let Err(err) = sync_bundled_extension(&self.paths) {
            warn!(error = %err, "Failed to materialize bundled Chrome extension");
        }

        let settings = self.store.get_settings().unwrap_or_default();
        self.sync_native_hosts_if_configured(&settings.browser_use.custom_extension_ids);

        if settings.browser_use.enabled && settings.browser_use.extension_enabled {
            if let Err(err) = self.chrome_ext.ensure_server_running(&self.paths) {
                warn!(error = %err, "Failed to start Chrome extension bridge server");
            }
        }
        if self.chrome_ext.is_native_host_installed() {
            let status = self.empty_chrome_status(State::Disconnected);
            self.emit(EngineEvent::ChromeStatusChanged { status });
        }
    }

    pub(crate) fn sync_extension_group_tabs_from_peer(&self, group_new_tabs: bool) {
        let Ok(mut settings) = self.store.get_settings() else {
            return;
        };
        if settings.browser_use.extension_group_tabs == group_new_tabs {
            return;
        }
        settings.browser_use.extension_group_tabs = group_new_tabs;
        if let Ok(saved) = self.store.save_settings(&settings) {
            self.emit(EngineEvent::SettingsUpdated { settings: saved });
        }
    }

    pub(crate) fn stop_chrome_extension_bridge(&self) {
        self.chrome_ext.stop_server();
    }

    fn sync_native_hosts_if_configured(&self, custom_extension_ids: &[String]) {
        let Some(home_dir) = self.chrome_ext.home_dir() else {
            return;
        };
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        match sync_native_messaging_manifests(&self.paths, &home_dir, &exe, custom_extension_ids) {
            Ok(count) => {
                self.chrome_ext.set_native_host_installed(count > 0);
            }
            Err(err) => {
                warn!(error = %err, "Failed to sync Chrome Native Messaging Host manifests");
            }
        }
    }

    pub(crate) fn apply_chrome_settings_update(
        &self,
        previous: Option<&AppSettings>,
        saved: &AppSettings,
    ) {
        if !saved.browser_use.enabled {
            self.chrome_ext.stop_server();
            self.disconnect_current_chrome();
            return;
        }

        let prev_bu = previous.map(|p| &p.browser_use);
        let extension_turned_on = saved.browser_use.extension_enabled
            && prev_bu.is_some_and(|p| !p.enabled || !p.extension_enabled);
        if extension_turned_on {
            self.chrome_ext.set_paused(false);
        }

        if !saved.browser_use.extension_enabled {
            self.chrome_ext.stop_server();
            let disconnected_ext = {
                let mut session = self.chrome.lock();
                if matches!(
                    &*session,
                    ChromeSession::Connected(active)
                        if active.source == ChromeConnectionSource::Extension
                ) {
                    *session = ChromeSession::Disconnected;
                    true
                } else {
                    false
                }
            };
            if disconnected_ext {
                let status = self.empty_chrome_status(State::Disconnected);
                self.emit(EngineEvent::ChromeStatusChanged { status });
            }
        } else if self.chrome_ext.is_host_enabled() {
            if let Err(err) = self.chrome_ext.ensure_server_running(&self.paths) {
                warn!(error = %err, "Failed starting Chrome extension bridge after settings update");
            }
        }

        let custom_ids_changed = prev_bu
            .map(|p| p.custom_extension_ids != saved.browser_use.custom_extension_ids)
            .unwrap_or(false);
        if custom_ids_changed {
            self.sync_native_hosts_if_configured(&saved.browser_use.custom_extension_ids);
        }

        let session = self.chrome.lock();
        session.set_indicator_locale(&saved.locale);
        let config_changed = previous.is_none_or(|p| {
            p.locale != saved.locale
                || p.browser_use.extension_group_tabs != saved.browser_use.extension_group_tabs
        });
        if config_changed {
            session.send_extension_config(&saved.locale, saved.browser_use.extension_group_tabs);
        }
    }

    pub(crate) fn is_extension_auto_connect_blocked(&self) -> bool {
        if self.is_quitting() || self.chrome_ext.is_paused() {
            return true;
        }
        let Ok(settings) = self.store.get_settings() else {
            return true;
        };
        if !settings.browser_use.enabled || !settings.browser_use.extension_enabled {
            return true;
        }
        let session = self.chrome.lock();
        matches!(
            &*session,
            ChromeSession::Connecting { .. }
                | ChromeSession::Connected(ActiveChrome {
                    source: ChromeConnectionSource::RemoteDebugging,
                    ..
                })
        )
    }

    pub(crate) fn extension_config_snapshot(&self) -> (String, bool) {
        self.store
            .get_settings()
            .map(|s| (s.locale, s.browser_use.extension_group_tabs))
            .unwrap_or_else(|_| ("zh-CN".to_string(), true))
    }

    #[cfg(test)]
    pub(crate) fn activate_extension_connection(
        &self,
        conn_id: u64,
        client: CdpClient,
        extension_version: Option<String>,
        ctrl_tx: mpsc::Sender<Value>,
    ) -> bool {
        self.activate_extension_connection_with_peer(
            conn_id,
            None,
            false,
            client,
            extension_version,
            ctrl_tx,
        )
    }

    pub(crate) fn activate_extension_connection_with_peer(
        &self,
        conn_id: u64,
        peer_id: Option<String>,
        force: bool,
        client: CdpClient,
        extension_version: Option<String>,
        ctrl_tx: mpsc::Sender<Value>,
    ) -> bool {
        if self.is_quitting() || self.chrome_ext.is_paused() {
            return false;
        }
        let Ok(settings) = self.store.get_settings() else {
            return false;
        };
        if !settings.browser_use.enabled || !settings.browser_use.extension_enabled {
            return false;
        }

        let normalized_peer = peer_id
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());

        let mut session = self.chrome.lock();
        match &*session {
            ChromeSession::Connecting { .. } => false,
            ChromeSession::Connected(active)
                if active.source == ChromeConnectionSource::RemoteDebugging =>
            {
                false
            }
            ChromeSession::Connected(active)
                if active.source == ChromeConnectionSource::Extension
                    && active.client.is_alive()
                    && !force
                    && !same_extension_peer(active.peer_id.as_deref(), normalized_peer.as_deref()) =>
            {
                false
            }
            ChromeSession::Disconnected
            | ChromeSession::Lost
            | ChromeSession::Connected(_) => {
                *session = ChromeSession::Connected(ActiveChrome::from_extension(
                    conn_id,
                    normalized_peer,
                    client,
                    extension_version,
                    ctrl_tx,
                ));
                true
            }
        }
    }

    pub(crate) async fn emit_extension_connected_status(&self, conn_id: u64) {
        let client = {
            let session = self.chrome.lock();
            match &*session {
                ChromeSession::Connected(active) if active.conn_id == Some(conn_id) => {
                    active.client.clone()
                }
                _ => return,
            }
        };

        let tabs = picker_tabs(&client).await.unwrap_or_default();
        let status = {
            let session = self.chrome.lock();
            match &*session {
                ChromeSession::Connected(active) if active.conn_id == Some(conn_id) => {
                    Some(active.status(tabs, &self.paths, self.chrome_ext.is_native_host_installed()))
                }
                _ => None,
            }
        };
        if let Some(status) = status {
            self.emit(EngineEvent::ChromeStatusChanged { status });
        }
    }

    pub(crate) fn on_extension_disconnected(&self, conn_id: u64) {
        let transitioned_to_lost = {
            let mut session = self.chrome.lock();
            match &*session {
                ChromeSession::Connected(active) if active.conn_id == Some(conn_id) => {
                    *session = ChromeSession::Lost;
                    true
                }
                _ => false,
            }
        };
        if transitioned_to_lost {
            let status = self.empty_chrome_status(State::Lost);
            self.emit(EngineEvent::ChromeStatusChanged { status });
        }
    }

    /// Sync bundled extension assets and Native Messaging Host manifests, returning the
    /// materialized local unpacked extension directory path (`<OLLIE_HOME>/browser/chrome-extension`).
    pub fn prepare_chrome_extension_dir(&self) -> OllieResult<String> {
        let dir = sync_bundled_extension(&self.paths)?;
        let was_installed = self.chrome_ext.is_native_host_installed();
        let settings = self.store.get_settings().unwrap_or_default();
        self.sync_native_hosts_if_configured(&settings.browser_use.custom_extension_ids);
        if self.chrome_ext.is_native_host_installed() != was_installed {
            let state = match &*self.chrome.lock() {
                ChromeSession::Disconnected => Some(State::Disconnected),
                ChromeSession::Connecting { .. } => Some(State::Connecting),
                ChromeSession::Lost => Some(State::Lost),
                ChromeSession::Connected(_) => None,
            };
            if let Some(state) = state {
                let status = self.empty_chrome_status(state);
                self.emit(EngineEvent::ChromeStatusChanged { status });
            }
        }
        Ok(dir.to_string_lossy().into_owned())
    }

    /// Clear manual extension pause, re-sync extension & native manifests, ensure the bridge
    /// listener is running, and return the current Chrome connection status.
    pub async fn reconnect_chrome_extension(&self) -> OllieResult<CurrentChromeStatus> {
        let settings = self.store.get_settings()?;
        if !settings.browser_use.enabled || !settings.browser_use.extension_enabled {
            return Err(OllieError::Config(
                "Chrome extension bridge is disabled in settings".into(),
            ));
        }

        self.chrome_ext.set_paused(false);
        let _ = self.prepare_chrome_extension_dir()?;
        if self.chrome_ext.is_host_enabled() {
            self.chrome_ext
                .ensure_server_running(&self.paths)
                .map_err(|e| OllieError::Config(format!("Failed starting extension bridge: {e}")))?;
        }
        let status = self.current_chrome_status().await?;
        self.emit(EngineEvent::ChromeStatusChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    /// Run a comprehensive read-only installation and health check of the Ollie Chrome Extension:
    /// bundled extension files, Native Messaging Host registration, Chromium profile installation,
    /// local bridge server state, and live CDP round-trip probe.
    pub async fn check_chrome_extension(&self) -> OllieResult<ChromeExtensionCheckReport> {
        let home_dir = self.chrome_ext.home_dir().or_else(dirs::home_dir);
        let local_app_data = self
            .chrome_ext
            .local_app_data_dir()
            .or_else(default_local_app_data_dir);
        self.check_chrome_extension_with_dirs(home_dir.as_deref(), local_app_data.as_deref())
            .await
    }

    /// Parameterized variant of [`Self::check_chrome_extension`] for hermetic testing without
    /// touching the user's real `$HOME` or `%LOCALAPPDATA%`.
    pub async fn check_chrome_extension_with_dirs(
        &self,
        home_dir: Option<&Path>,
        local_app_data: Option<&Path>,
    ) -> OllieResult<ChromeExtensionCheckReport> {
        let settings = self.store.get_settings()?;
        let expected_version = env!("CARGO_PKG_VERSION").to_string();
        let extension_dir_path = self.paths.browser_extension_dir();
        let extension_dir = extension_dir_path.to_string_lossy().into_owned();
        let current_exe = std::env::current_exe().ok();

        // Probe live Chrome Extension session first (3s bounded round-trip).
        let active_extension = {
            let session = self.chrome.lock();
            match &*session {
                ChromeSession::Connected(active)
                    if active.source == ChromeConnectionSource::Extension =>
                {
                    Some((active.client.clone(), active.extension_version.clone()))
                }
                _ => None,
            }
        };

        let (live_connected, ping_ms, open_tab_count, session_ext_version, live_probe_error) =
            if let Some((client, ext_version)) = active_extension {
                let start = Instant::now();
                match tokio::time::timeout(Duration::from_secs(3), fetch_page_tabs(&client, None))
                    .await
                {
                    Ok(Ok(tabs)) => {
                        let elapsed_ms =
                            u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                        (true, Some(elapsed_ms), Some(tabs.len()), ext_version, None)
                    }
                    Ok(Err(err)) => (
                        false,
                        None,
                        None,
                        ext_version,
                        Some(format!("Extension session probe failed: {err}")),
                    ),
                    Err(_) => (
                        false,
                        None,
                        None,
                        ext_version,
                        Some("Extension session probe timed out after 3s".to_string()),
                    ),
                }
            } else {
                (false, None, None, None, None)
            };

        // 1. extension_files
        let (item_extension_files, _bundle_version) =
            inspect_bundled_extension_files(&extension_dir_path, &expected_version);

        // 2. native_host
        let native_inspection = inspect_native_messaging_registrations_for_engine(
            &self.paths,
            home_dir,
            current_exe.as_deref(),
        );
        let item_native_host = ChromeExtensionCheckItem {
            id: "native_host".to_string(),
            status: native_inspection.status,
            code: native_inspection.code,
            detail: native_inspection.detail,
        };

        // 3. browser_install
        let installations = inspect_chromium_installations(
            home_dir,
            local_app_data,
            &settings.browser_use.custom_extension_ids,
        );
        let enabled_matched: Vec<_> = installations
            .iter()
            .filter(|rec| rec.allowed_origin_matched && rec.enabled)
            .collect();
        let disabled_matched: Vec<_> = installations
            .iter()
            .filter(|rec| rec.allowed_origin_matched && !rec.enabled)
            .collect();
        let unregistered: Vec<_> = installations
            .iter()
            .filter(|rec| !rec.allowed_origin_matched)
            .collect();

        let (installed_in_browser, item_browser_install) = if !enabled_matched.is_empty() {
            let summary = enabled_matched
                .iter()
                .map(|r| format!("{} ({})", r.browser_name, r.profile_name))
                .collect::<Vec<_>>()
                .join(", ");
            (
                true,
                ChromeExtensionCheckItem {
                    id: "browser_install".to_string(),
                    status: ChromeExtensionCheckLevel::Ok,
                    code: "installed_enabled".to_string(),
                    detail: format!("Installed and enabled in {summary}"),
                },
            )
        } else if live_connected {
            (
                true,
                ChromeExtensionCheckItem {
                    id: "browser_install".to_string(),
                    status: ChromeExtensionCheckLevel::Ok,
                    code: "installed_enabled".to_string(),
                    detail: "Verified via active extension connection".to_string(),
                },
            )
        } else if !disabled_matched.is_empty() {
            let summary = disabled_matched
                .iter()
                .map(|r| {
                    if r.disable_reasons.is_empty() {
                        format!("{} ({})", r.browser_name, r.profile_name)
                    } else {
                        format!(
                            "{} ({}: {})",
                            r.browser_name,
                            r.profile_name,
                            r.disable_reasons.join(", ")
                        )
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            (
                true,
                ChromeExtensionCheckItem {
                    id: "browser_install".to_string(),
                    status: ChromeExtensionCheckLevel::Warn,
                    code: "installed_disabled".to_string(),
                    detail: format!("Extension is installed but disabled in {summary}"),
                },
            )
        } else if !unregistered.is_empty() {
            let summary = unregistered
                .iter()
                .map(|r| format!("{} ({}, ID {})", r.browser_name, r.profile_name, r.extension_id))
                .collect::<Vec<_>>()
                .join(", ");
            (
                true,
                ChromeExtensionCheckItem {
                    id: "browser_install".to_string(),
                    status: ChromeExtensionCheckLevel::Warn,
                    code: "unregistered_id".to_string(),
                    detail: format!("Detected Ollie extension with unregistered ID in {summary}"),
                },
            )
        } else {
            (
                false,
                ChromeExtensionCheckItem {
                    id: "browser_install".to_string(),
                    status: ChromeExtensionCheckLevel::Error,
                    code: "not_installed".to_string(),
                    detail: format!(
                        "Ollie Chrome Extension ({BUILTIN_EXTENSION_ID}) was not found in local Chromium profiles"
                    ),
                },
            )
        };

        // 4. bridge_server
        let bridge_enabled =
            settings.browser_use.enabled && settings.browser_use.extension_enabled;
        let paused = self.chrome_ext.is_paused();
        let listener_running = self.chrome_ext.is_server_running();
        let descriptor_valid = has_valid_bridge_descriptor(&self.paths);

        let item_bridge_server = if !bridge_enabled {
            ChromeExtensionCheckItem {
                id: "bridge_server".to_string(),
                status: ChromeExtensionCheckLevel::Warn,
                code: "disabled_in_settings".to_string(),
                detail: "Chrome extension bridge is disabled in Browser-Use settings".to_string(),
            }
        } else if paused {
            ChromeExtensionCheckItem {
                id: "bridge_server".to_string(),
                status: ChromeExtensionCheckLevel::Warn,
                code: "paused".to_string(),
                detail: "Extension auto-connect is manually paused".to_string(),
            }
        } else if listener_running && descriptor_valid {
            ChromeExtensionCheckItem {
                id: "bridge_server".to_string(),
                status: ChromeExtensionCheckLevel::Ok,
                code: "listening".to_string(),
                detail: "Local extension bridge listener is active".to_string(),
            }
        } else {
            let detail = if !listener_running {
                "Local extension bridge listener is not running".to_string()
            } else {
                format!(
                    "Missing or invalid extension bridge descriptor at {}",
                    self.paths.browser_extension_bridge_path().display()
                )
            };
            ChromeExtensionCheckItem {
                id: "bridge_server".to_string(),
                status: ChromeExtensionCheckLevel::Error,
                code: "not_listening".to_string(),
                detail,
            }
        };

        // 5. live_connection
        let item_live_connection = if live_connected {
            let latency = ping_ms.unwrap_or(0);
            let tabs = open_tab_count.unwrap_or(0);
            ChromeExtensionCheckItem {
                id: "live_connection".to_string(),
                status: ChromeExtensionCheckLevel::Ok,
                code: "connected".to_string(),
                detail: format!("Connected ({latency} ms, {tabs} open tabs)"),
            }
        } else if let Some(err_detail) = live_probe_error {
            ChromeExtensionCheckItem {
                id: "live_connection".to_string(),
                status: ChromeExtensionCheckLevel::Error,
                code: "disconnected".to_string(),
                detail: err_detail,
            }
        } else if paused {
            ChromeExtensionCheckItem {
                id: "live_connection".to_string(),
                status: ChromeExtensionCheckLevel::Warn,
                code: "paused".to_string(),
                detail: "Extension auto-connect is paused".to_string(),
            }
        } else if !enabled_matched.is_empty() {
            ChromeExtensionCheckItem {
                id: "live_connection".to_string(),
                status: ChromeExtensionCheckLevel::Warn,
                code: "installed_not_connected".to_string(),
                detail: "Extension is installed and enabled in browser, waiting for connection"
                    .to_string(),
            }
        } else {
            ChromeExtensionCheckItem {
                id: "live_connection".to_string(),
                status: ChromeExtensionCheckLevel::Warn,
                code: "disconnected".to_string(),
                detail: if !bridge_enabled {
                    "Extension bridge is disabled in settings".to_string()
                } else {
                    "Chrome extension is not connected".to_string()
                },
            }
        };

        let items = vec![
            item_extension_files,
            item_native_host,
            item_browser_install,
            item_bridge_server,
            item_live_connection,
        ];

        let overall_status = if items
            .iter()
            .any(|item| item.status == ChromeExtensionCheckLevel::Error)
        {
            ChromeExtensionCheckLevel::Error
        } else if items
            .iter()
            .any(|item| item.status == ChromeExtensionCheckLevel::Warn)
        {
            ChromeExtensionCheckLevel::Warn
        } else {
            ChromeExtensionCheckLevel::Ok
        };
        let ready = live_connected && overall_status == ChromeExtensionCheckLevel::Ok;

        let extension_version = if live_connected {
            session_ext_version
        } else {
            None
        }
        .or_else(|| {
            enabled_matched
                .iter()
                .find_map(|r| r.version.clone())
                .or_else(|| installations.iter().find_map(|r| r.version.clone()))
        });

        Ok(ChromeExtensionCheckReport {
            overall_status,
            ready,
            installed_in_browser,
            live_connected,
            extension_version,
            expected_version,
            builtin_extension_id: BUILTIN_EXTENSION_ID.to_string(),
            extension_dir,
            registered_browsers: native_inspection.registered_browsers,
            installations,
            ping_ms,
            open_tab_count,
            checked_at: now_rfc3339(),
            items,
        })
    }

    pub async fn connect_current_chrome(&self) -> OllieResult<CurrentChromeStatus> {
        self.connect_chrome_with(discover_current_chrome()).await
    }

    pub(super) async fn connect_chrome_with(
        &self,
        discovery: impl std::future::Future<Output = BrowserResult<String>>,
    ) -> OllieResult<CurrentChromeStatus> {
        let (cancel, cancelled) = oneshot::channel();
        let id = new_id("connect");
        let (reconnecting, locale) = {
            let mut session = self.chrome.lock();
            let settings = self.store.get_settings()?;
            if !settings.browser_use.enabled || self.is_quitting() {
                return Err(OllieError::Config("Browser-Use is disabled".into()));
            }
            if matches!(
                *session,
                ChromeSession::Connecting { .. } | ChromeSession::Connected(_)
            ) {
                return Err(OllieError::Config(
                    "Chrome is already connected or connecting".into(),
                ));
            }
            let lost = matches!(*session, ChromeSession::Lost);
            *session = ChromeSession::Connecting {
                id: id.clone(),
                _cancel: cancel,
            };
            (lost, settings.locale)
        };

        let connect = async {
            let endpoint = discovery
                .await
                .map_err(|e| OllieError::Config(e.to_string()))?;
            if read_endpoint_state(&self.paths.browser_dir()).is_some_and(|s| s.ws_url == endpoint)
            {
                return Err(OllieError::Config(
                    "Only Ollie's managed Chrome was found".into(),
                ));
            }
            ActiveChrome::attach_remote_debugging(&endpoint, &locale)
                .await
                .map_err(|_| {
                    OllieError::Config("Chrome WebSocket connection was not confirmed".into())
                })
        };
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(OllieError::Cancelled("Chrome connection cancelled".into())),
            result = connect => result,
        };
        let outcome = {
            let mut session = self.chrome.lock();
            if !matches!(&*session, ChromeSession::Connecting { id: active, .. } if active == &id) {
                return Err(OllieError::Cancelled("Chrome connection cancelled".into()));
            }
            match result {
                Ok((active, tabs)) => {
                    let status = active.status(
                        tabs,
                        &self.paths,
                        self.chrome_ext.is_native_host_installed(),
                    );
                    *session = ChromeSession::Connected(active);
                    Ok(status)
                }
                Err(err) => {
                    *session = if reconnecting {
                        ChromeSession::Lost
                    } else {
                        ChromeSession::Disconnected
                    };
                    Err(err)
                }
            }
        };
        if let Ok(ref status) = outcome {
            self.emit(EngineEvent::ChromeStatusChanged {
                status: status.clone(),
            });
        }
        outcome
    }

    pub fn disconnect_current_chrome(&self) -> CurrentChromeStatus {
        self.chrome_ext.set_paused(true);
        *self.chrome.lock() = ChromeSession::Disconnected;
        let status = self.empty_chrome_status(State::Disconnected);
        self.emit(EngineEvent::ChromeStatusChanged {
            status: status.clone(),
        });
        status
    }

    pub async fn current_chrome_status(&self) -> OllieResult<CurrentChromeStatus> {
        self.refresh_chrome(TabSelectionRequest::Keep).await
    }

    pub async fn select_chrome_tab(
        &self,
        target_id: Option<String>,
    ) -> OllieResult<CurrentChromeStatus> {
        let normalized = target_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let status = self
            .refresh_chrome(match normalized {
                Some(id) => TabSelectionRequest::Select(id),
                None => TabSelectionRequest::AutoNewTab,
            })
            .await?;
        self.emit(EngineEvent::ChromeStatusChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    async fn refresh_chrome(
        &self,
        requested: TabSelectionRequest,
    ) -> OllieResult<CurrentChromeStatus> {
        let client = match &*self.chrome.lock() {
            ChromeSession::Connected(active) => active.client.clone(),
            ChromeSession::Connecting { .. } => {
                return Ok(self.empty_chrome_status(State::Connecting))
            }
            ChromeSession::Disconnected => {
                return Ok(self.empty_chrome_status(State::Disconnected))
            }
            ChromeSession::Lost => return Ok(self.empty_chrome_status(State::Lost)),
        };
        let result = picker_tabs(&client).await;
        let (status, became_lost) = {
            let mut session = self.chrome.lock();
            let ChromeSession::Connected(active) = &mut *session else {
                if matches!(requested, TabSelectionRequest::Keep) {
                    let state = match &*session {
                        ChromeSession::Connecting { .. } => State::Connecting,
                        ChromeSession::Disconnected => State::Disconnected,
                        ChromeSession::Lost => State::Lost,
                        ChromeSession::Connected(_) => unreachable!(),
                    };
                    return Ok(self.empty_chrome_status(state));
                }
                return Err(OllieError::Cancelled("Chrome disconnected".into()));
            };
            if !Arc::ptr_eq(&active.client, &client) {
                return Err(OllieError::Cancelled("Chrome session changed".into()));
            }
            if let Ok(tabs) = result {
                match requested {
                    TabSelectionRequest::Keep => {}
                    TabSelectionRequest::AutoNewTab => {
                        if active.source == ChromeConnectionSource::Extension {
                            if active.selected.is_some() {
                                active.selected = None;
                                active.bridges.clear();
                            }
                        } else {
                            active.selected = None;
                            active.bridges.clear();
                        }
                    }
                    TabSelectionRequest::Select(id) => {
                        if !tabs.iter().any(|t| t.target_id == id) {
                            return Err(OllieError::NotFound(
                                "Chrome tab closed. Refresh and select another tab.".into(),
                            ));
                        }
                        active.client.indicate_tab(&id);
                        if active.selected.as_ref() != Some(&id) {
                            active.selected = Some(id);
                            // Retire the old MCP endpoints, including clients held in CLI warm pools.
                            active.bridges.clear();
                        }
                    }
                }
                active.select_default(&tabs);
                (
                    active.status(
                        tabs,
                        &self.paths,
                        self.chrome_ext.is_native_host_installed(),
                    ),
                    false,
                )
            } else {
                *session = ChromeSession::Lost;
                (self.empty_chrome_status(State::Lost), true)
            }
        };
        if became_lost {
            self.emit(EngineEvent::ChromeStatusChanged {
                status: status.clone(),
            });
        }
        Ok(status)
    }
}

enum TabSelectionRequest {
    Keep,
    AutoNewTab,
    Select(String),
}

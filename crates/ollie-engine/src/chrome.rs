//! User-approved "current Chrome" session coordinator supporting dual transports:
//! 1. Ollie Chrome Extension Bridge (`ChromeConnectionSource::Extension`, primary)
//! 2. Manual `chrome://inspect/#remote-debugging` WebSocket (`ChromeConnectionSource::RemoteDebugging`, fallback)
//!
//! Keeps the single approved CDP connection alive here rather than reconnecting for every CLI.

use crate::chrome_extension::{
    sync_bundled_extension, sync_native_messaging_manifests, BUILTIN_EXTENSION_ID,
};
use crate::{OllieEngine, BUILTIN_BROWSER_MCP_ID};
use ollie_agents::ResolvedMcpServer;
use ollie_browser::{
    discover_current_chrome, read_endpoint_state, session::fetch_page_tabs,
    session::is_internal_browser_url, BrowserConfig, BrowserResult, CdpClient,
};
use ollie_core::{
    new_id, AgentExecutionMode, AppSettings, ChromeConnectionSource,
    ChromeConnectionState as State, ChromeTab, CurrentChromeStatus, EngineEvent, OllieError,
    OlliePaths, OllieResult,
};
use ollie_mcp::BrowserBridge;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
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
    extension_version: Option<String>,
    extension_ctrl: Option<mpsc::Sender<Value>>,
    client: Arc<CdpClient>,
    selected: Option<String>,
    bridges: HashMap<AgentExecutionMode, BrowserBridge>,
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
        client: CdpClient,
        extension_version: Option<String>,
        ctrl_tx: mpsc::Sender<Value>,
    ) -> Self {
        // Do NOT attach `with_control_indicator` in Extension mode to avoid keeping
        // `chrome.debugger` (and Chrome's yellow infobar) attached while idle.
        Self {
            source: ChromeConnectionSource::Extension,
            conn_id: Some(conn_id),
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
    ) -> std::io::Result<&BrowserBridge> {
        use std::collections::hash_map::Entry;
        let bridge = match self.bridges.entry(mode) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let mut config = BrowserConfig::from_browser_dir(paths.browser_dir());
                config.preferred_target_id = self.selected.clone();
                config.auto_create_tab =
                    self.source == ChromeConnectionSource::Extension && self.selected.is_none();
                entry.insert(BrowserBridge::start(
                    config,
                    self.client.as_ref().clone(),
                    mode,
                )?)
            }
        };
        Ok(bridge)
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

impl ChromeSession {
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
            Ok(bridge) => {
                // Use the same executable as the desktop to avoid mismatched relay versions.
                if let Ok(exe) = std::env::current_exe() {
                    server.command = exe.to_string_lossy().into_owned();
                    server.args = vec![
                        "mcp-stdio".into(),
                        "--browser-bridge".into(),
                        bridge.address().into(),
                    ];
                    server.env = [bridge.relay_env()].into();
                    servers.insert(index, server);
                }
            }
            Err(error) => tracing::warn!(%error, "Could not start Chrome MCP bridge"),
        }
    }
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
        self.start_chrome_extension_bridge_with_home(dirs::home_dir());
    }

    /// Configurable startup entrypoint allowing tests to redirect native host manifests
    /// into a temporary home directory without ever touching the real `$HOME`.
    pub fn start_chrome_extension_bridge_with_home(&self, home_dir: Option<PathBuf>) {
        self.chrome_ext.set_home_dir(home_dir);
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

    pub(crate) fn activate_extension_connection(
        &self,
        conn_id: u64,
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

        let mut session = self.chrome.lock();
        match &*session {
            ChromeSession::Connecting { .. } => false,
            ChromeSession::Connected(active)
                if active.source == ChromeConnectionSource::RemoteDebugging =>
            {
                false
            }
            ChromeSession::Disconnected
            | ChromeSession::Lost
            | ChromeSession::Connected(_) => {
                *session = ChromeSession::Connected(ActiveChrome::from_extension(
                    conn_id,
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

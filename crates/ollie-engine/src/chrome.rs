//! A temporary, user-initiated override for the built-in Browser-Use server.
//! Keep the approved socket alive here rather than reconnecting for every CLI.
use crate::{OllieEngine, BUILTIN_BROWSER_MCP_ID};
use ollie_agents::ResolvedMcpServer;
use ollie_browser::{
    discover_current_chrome, read_endpoint_state, session::fetch_page_tabs,
    session::is_internal_browser_url, BrowserConfig, BrowserResult, CdpClient,
};
use ollie_core::{
    new_id, AgentExecutionMode, ChromeConnectionState as State, ChromeTab, CurrentChromeStatus,
    OllieError, OlliePaths, OllieResult,
};
use ollie_mcp::BrowserBridge;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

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

fn empty_status(state: State) -> CurrentChromeStatus {
    CurrentChromeStatus {
        state,
        tabs: Vec::new(),
        selected_target_id: None,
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
    async fn attach(endpoint: &str, locale: &str) -> BrowserResult<(Self, Vec<ChromeTab>)> {
        // The WebSocket handshake can be pending while Chrome asks for consent.
        let client = CdpClient::connect_with_timeout(endpoint, Duration::from_secs(60)).await?;
        let mut session = Self {
            client: Arc::new(client.with_control_indicator(locale)),
            selected: None,
            bridges: HashMap::new(),
        };
        let tabs = picker_tabs(&session.client).await?;
        session.select_default(&tabs);
        Ok((session, tabs))
    }

    fn select_default(&mut self, tabs: &[ChromeTab]) {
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

    fn status(&self, tabs: Vec<ChromeTab>) -> CurrentChromeStatus {
        CurrentChromeStatus {
            state: State::Connected,
            tabs,
            selected_target_id: self.selected.clone(),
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
                entry.insert(BrowserBridge::start(
                    config,
                    self.client.as_ref().clone(),
                    mode,
                )?)
            }
        };
        Ok(bridge)
    }
}

impl ChromeSession {
    pub(super) fn set_indicator_locale(&self, locale: &str) {
        if let Self::Connected(active) = self {
            active.client.set_indicator_locale(locale);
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
        if session.selected.is_none() {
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
            ActiveChrome::attach(&endpoint, &locale).await.map_err(|_| {
                OllieError::Config("Chrome WebSocket connection was not confirmed".into())
            })
        };
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(OllieError::Cancelled("Chrome connection cancelled".into())),
            result = connect => result,
        };
        let mut session = self.chrome.lock();
        if !matches!(&*session, ChromeSession::Connecting { id: active, .. } if active == &id) {
            return Err(OllieError::Cancelled("Chrome connection cancelled".into()));
        }
        match result {
            Ok((active, tabs)) => {
                let status = active.status(tabs);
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
    }

    pub fn disconnect_current_chrome(&self) -> CurrentChromeStatus {
        *self.chrome.lock() = ChromeSession::Disconnected;
        empty_status(State::Disconnected)
    }

    pub async fn current_chrome_status(&self) -> OllieResult<CurrentChromeStatus> {
        self.refresh_chrome(None).await
    }

    pub async fn select_chrome_tab(&self, target_id: String) -> OllieResult<CurrentChromeStatus> {
        self.refresh_chrome(Some(target_id)).await
    }

    async fn refresh_chrome(&self, requested: Option<String>) -> OllieResult<CurrentChromeStatus> {
        let client = match &*self.chrome.lock() {
            ChromeSession::Connected(active) => active.client.clone(),
            ChromeSession::Connecting { .. } => return Ok(empty_status(State::Connecting)),
            ChromeSession::Disconnected => return Ok(empty_status(State::Disconnected)),
            ChromeSession::Lost => return Ok(empty_status(State::Lost)),
        };
        let result = picker_tabs(&client).await;
        let mut session = self.chrome.lock();
        let ChromeSession::Connected(active) = &mut *session else {
            return Err(OllieError::Cancelled("Chrome disconnected".into()));
        };
        if !Arc::ptr_eq(&active.client, &client) {
            return Err(OllieError::Cancelled("Chrome session changed".into()));
        }
        let Ok(tabs) = result else {
            *session = ChromeSession::Lost;
            return Ok(empty_status(State::Lost));
        };
        if let Some(id) = requested {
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
        active.select_default(&tabs);
        Ok(active.status(tabs))
    }
}

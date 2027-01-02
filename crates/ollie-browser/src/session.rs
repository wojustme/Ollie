//! Thread-safe async [`BrowserManager`] facade managing lazy CDP connection,
//! active target/tab sessions, snapshot element references, and all 17 browser actions.

use crate::actions::{
    self, BrowserStatusInfo, ElementTarget, MouseButton, NavigateTarget, NavigationResult,
    ScreenshotResult, ScrollDirection, ScrollPosition, SelectedOption, TabInfo,
};
use crate::cdp::{CdpClient, CdpEvent, ConsoleMessage};
use crate::chrome_indicator::Activity;
use crate::error::{BrowserError, BrowserResult};
use crate::launcher::{
    self, close_managed_browser, ensure_browser_ws_url, probe_browser_status, BrowserConfig,
};
use crate::snapshot::{collect_page_snapshot, ElementRefInfo, PageSnapshot};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Mutex};

// The CDP attachment is cached, but the activity indication lasts only for
// this use of the session (including cancellation/error paths).
struct ToolSession {
    id: String,
    _activity: Option<Activity>,
}

impl std::ops::Deref for ToolSession {
    type Target = str;

    fn deref(&self) -> &str {
        &self.id
    }
}

#[derive(Default)]
struct SessionState {
    client: Option<CdpClient>,
    event_rx: Option<broadcast::Receiver<CdpEvent>>,
    active_target_id: Option<String>,
    attached_sessions: HashMap<String, String>,
    pending_attach: Option<tokio::task::JoinHandle<BrowserResult<(String, String)>>>,
    refs: HashMap<String, ElementRefInfo>,
}

impl SessionState {
    fn drain_detach_events(&mut self) {
        let Some(rx) = self.event_rx.as_mut() else {
            return;
        };
        loop {
            match rx.try_recv() {
                Ok(event) => {
                    if event.method == "Target.detachedFromTarget" {
                        if let Some(detached_sid) =
                            event.params.get("sessionId").and_then(Value::as_str)
                        {
                            let mut removed_active = false;
                            self.attached_sessions.retain(|tid, sid| {
                                let keep = sid != detached_sid;
                                if !keep && self.active_target_id.as_deref() == Some(tid.as_str()) {
                                    removed_active = true;
                                }
                                keep
                            });
                            if removed_active {
                                self.refs.clear();
                            }
                        }
                    }
                }
                Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                Err(broadcast::error::TryRecvError::Empty)
                | Err(broadcast::error::TryRecvError::Closed) => break,
            }
        }
    }

    fn evict_stale_session(&mut self, target_id: &str, session_id: &str) {
        if self.attached_sessions.get(target_id).map(String::as_str) == Some(session_id) {
            self.attached_sessions.remove(target_id);
        }
        if let Some(client) = &self.client {
            client.invalidate_isolated_world(session_id);
        }
        if self.active_target_id.as_deref() == Some(target_id) {
            self.refs.clear();
        }
    }

    // The MCP bridge can be retired while Chrome is still attaching. Keep the
    // request alive so close_browser can reclaim the resulting session ID.
    async fn finish_pending_attach(&mut self) -> BrowserResult<()> {
        if let Some(task) = &mut self.pending_attach {
            let result = task.await;
            self.pending_attach = None;
            let (target, session) = result.map_err(|e| {
                BrowserError::WebSocket(format!("Chrome attach task failed: {e}"))
            })??;
            self.attached_sessions.insert(target, session);
        }
        Ok(())
    }

    async fn attach(&mut self, client: &CdpClient, target_id: &str) -> BrowserResult<ToolSession> {
        let id = self.session_id(client, target_id).await?;
        Ok(ToolSession {
            id,
            _activity: client.indicator.as_ref().map(|i| i.begin(target_id)),
        })
    }

    async fn session_id(&mut self, client: &CdpClient, target_id: &str) -> BrowserResult<String> {
        self.drain_detach_events();
        self.finish_pending_attach().await?;
        self.drain_detach_events();
        if let Some(session) = self.attached_sessions.get(target_id) {
            return Ok(session.clone());
        }
        let target = target_id.to_owned();
        let connection = client.clone();
        self.pending_attach = Some(tokio::spawn(async move {
            let session = attach_to_target(&connection, &target).await?;
            Ok((target, session))
        }));
        self.finish_pending_attach().await?;
        let session = self.attached_sessions[target_id].clone();
        for method in ["Page.enable", "Runtime.enable", "Log.enable"] {
            let _ = client.send(method, json!({}), Some(&session)).await;
        }
        Ok(session)
    }

    /// The user's selected tab is an exact target, never an index or prefix. Keep a
    /// missing selection until the caller explicitly chooses or opens another tab.
    fn target_for_action(
        &mut self,
        tabs: &[TabInfo],
        config: &BrowserConfig,
    ) -> BrowserResult<Option<String>> {
        if let Some(id) = self.active_target_id.as_deref() {
            if tabs.iter().any(|tab| tab.target_id == id) {
                return Ok(Some(id.to_owned()));
            }
            self.attached_sessions.remove(id);
            self.refs.clear();
            if config.external_target_id().is_some() {
                return Err(BrowserError::TabNotFound(
                    "The selected Chrome tab was closed. Use browser_tabs and browser_tab_select to choose another tab.".into(),
                ));
            }
            self.active_target_id = None;
        }
        if config.auto_create_tab && config.external_target_id().is_none() {
            return Ok(None);
        }
        Ok(choose_default_tab(tabs).map(|tab| tab.target_id.clone()))
    }
}

struct BrowserManagerInner {
    config: BrowserConfig,
    shared_client: bool,
    state: Mutex<SessionState>,
}

/// High-level, thread-safe async Browser-Use session manager over pure-Rust CDP.
///
/// Lazily launches or attaches to the configured Chrome/Edge browser on the first
/// browser operation, maintains the active tab `sessionId` and latest snapshot ref map
/// (`"e1"`, `"e2"`, ...), and cleanly handles reconnects if the browser restarts.
#[derive(Clone)]
pub struct BrowserManager {
    inner: Arc<BrowserManagerInner>,
    web_only: bool,
}

impl BrowserManager {
    /// Create a new [`BrowserManager`] with the given [`BrowserConfig`].
    /// Does not launch a browser until an active browser operation is called.
    pub fn new(config: BrowserConfig) -> Self {
        Self {
            web_only: false,
            inner: Arc::new(BrowserManagerInner {
                config,
                shared_client: false,
                state: Mutex::new(SessionState::default()),
            }),
        }
    }

    /// Use the application's authorized connection with per-manager tab selection
    /// and element references. Only the application may reconnect or close it.
    pub fn from_shared_client(mut config: BrowserConfig, client: CdpClient) -> Self {
        config.cdp_endpoint = Some(client.ws_url().to_owned());
        let event_rx = Some(client.subscribe_events());
        let state = SessionState {
            client: Some(client),
            event_rx,
            active_target_id: config.external_target_id().map(str::to_owned),
            ..SessionState::default()
        };
        Self {
            web_only: false,
            inner: Arc::new(BrowserManagerInner {
                config,
                shared_client: true,
                state: Mutex::new(state),
            }),
        }
    }

    /// Restrict the built-in agent to ordinary web pages. Existing CLI sessions
    /// retain their original behavior. This doesn't change the shared transport.
    pub fn web_only(mut self) -> Self {
        self.web_only = true;
        self
    }

    async fn page_tabs(
        &self,
        client: &CdpClient,
        active_id: Option<&str>,
    ) -> BrowserResult<Vec<TabInfo>> {
        let mut tabs = fetch_page_tabs(client, active_id).await?;
        if self.web_only {
            tabs.retain_mut(|tab| {
                let Some(url) = web_page_url(&tab.url) else {
                    return false;
                };
                tab.url = url;
                true
            });
        }
        Ok(tabs)
    }

    fn page_url(&self, value: String) -> BrowserResult<String> {
        if self.web_only {
            web_page_url(&value).ok_or_else(web_page_required)
        } else {
            Ok(value)
        }
    }

    /// Return a reference to the manager's [`BrowserConfig`].
    pub fn config(&self) -> &BrowserConfig {
        &self.inner.config
    }

    /// Return a clone of the most recent snapshot element reference map (`"e1"` -> info).
    pub async fn current_refs(&self) -> HashMap<String, ElementRefInfo> {
        self.inner.state.lock().await.refs.clone()
    }

    /// 1. Non-intrusive browser runtime status plus currently active tab info (if connected).
    pub async fn status(&self) -> BrowserStatusInfo {
        let mut runtime = probe_browser_status(&self.inner.config).await;
        if self.inner.shared_client || self.web_only {
            // The application owns this connection. Do not send the debugging URL
            // to the agent or report a managed profile for the user's own Chrome.
            runtime.active_endpoint = None;
            runtime.profile_dir.clear();
        }
        let active_tab = {
            let guard = self.inner.state.lock().await;
            match (&guard.client, &guard.active_target_id) {
                (Some(client), Some(active_id)) if client.is_alive() => self
                    .page_tabs(client, Some(active_id.as_str()))
                    .await
                    .ok()
                    .and_then(|tabs| tabs.into_iter().find(|t| t.active)),
                _ => None,
            }
        };

        BrowserStatusInfo {
            runtime,
            active_tab,
        }
    }

    /// 2. List all open browser page tabs.
    pub async fn list_tabs(&self) -> BrowserResult<Vec<TabInfo>> {
        let mut guard = self.inner.state.lock().await;
        let client = self.ensure_connected_locked(&mut guard).await?;
        let active_id = guard.active_target_id.as_deref();
        self.page_tabs(&client, active_id).await
    }

    /// 3. Capture a compact AXTree + live DOM snapshot of the active page, updating element refs.
    pub async fn snapshot(&self, max_elements: Option<usize>) -> BrowserResult<PageSnapshot> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let res = match collect_page_snapshot(&client, &session_id, max_elements).await {
            Ok(v) => v,
            Err(err) if is_stale_session_error(&err) => {
                guard.evict_stale_session(&target_id, &session_id);
                let (client, _tid, fresh_sid) =
                    self.ensure_active_session_locked(&mut guard).await?;
                collect_page_snapshot(&client, &fresh_sid, max_elements).await?
            }
            Err(err) => return Err(err),
        };
        let (mut snap, ref_map) = res;
        if self.web_only {
            let url = web_page_url(&snap.url).ok_or_else(web_page_required)?;
            if url != snap.url {
                snap.tree = snap.tree.replace(&snap.url, &url);
                snap.url = url;
            }
        }
        guard.refs = ref_map;
        Ok(snap)
    }

    /// 4. Capture a viewport or full-page PNG screenshot saved under `config.screenshots_dir`.
    pub async fn screenshot(&self, full_page: bool) -> BrowserResult<ScreenshotResult> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        let _hidden = match &client.indicator {
            Some(indicator) => Some(indicator.hide(&target_id).await?),
            None => None,
        };
        match actions::capture_screenshot(
            &client,
            &session_id,
            &self.inner.config.screenshots_dir,
            full_page,
        )
        .await
        {
            Ok(res) => Ok(res),
            Err(err) if is_stale_session_error(&err) => {
                guard.evict_stale_session(&target_id, &session_id);
                let (client, _tid, fresh_sid) =
                    self.ensure_active_session_locked(&mut guard).await?;
                actions::capture_screenshot(
                    &client,
                    &fresh_sid,
                    &self.inner.config.screenshots_dir,
                    full_page,
                )
                .await
            }
            Err(err) => Err(err),
        }
    }

    /// 5. Return recent captured console logs and uncaught exceptions for the active tab.
    pub async fn console_messages(
        &self,
        limit: Option<usize>,
    ) -> BrowserResult<Vec<ConsoleMessage>> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let mut logs = client.console_messages(&session_id, limit);
        if self.web_only {
            for log in &mut logs {
                log.url = log.url.as_deref().and_then(web_page_url);
            }
        }
        Ok(logs)
    }

    /// 6. Navigate the active tab to a URL or execute `Back` / `Forward` / `Reload`, waiting until ready.
    pub async fn navigate(&self, target: NavigateTarget) -> BrowserResult<NavigationResult> {
        if self.web_only {
            if let NavigateTarget::Url(url) = &target {
                web_page_url(url).ok_or_else(web_page_required)?;
            }
        }
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;

        match target {
            NavigateTarget::Url(raw_url) => {
                let url = actions::normalize_navigation_url(&raw_url)?;
                let nav_res = client
                    .send("Page.navigate", json!({ "url": url }), Some(&session_id))
                    .await?;
                if let Some(err_text) = nav_res
                    .get("errorText")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    return Err(BrowserError::Cdp {
                        code: -1,
                        message: format!("Navigation failed: {err_text}"),
                    });
                }
            }
            NavigateTarget::Back => {
                navigate_history(&client, &session_id, -1, self.web_only).await?;
            }
            NavigateTarget::Forward => {
                navigate_history(&client, &session_id, 1, self.web_only).await?;
            }
            NavigateTarget::Reload => {
                client
                    .send("Page.reload", json!({}), Some(&session_id))
                    .await?;
            }
        }

        actions::wait_for_document_ready(&client, &session_id, Duration::from_secs(15)).await?;
        guard.refs.clear();

        let (url, title) = fetch_url_and_title(&client, &session_id).await;
        Ok(NavigationResult {
            url: self.page_url(url)?,
            title,
            target_id,
        })
    }

    /// 7. Open a new browser tab (optionally navigating to `url`) and make it the active tab.
    pub async fn tab_new(&self, url: Option<&str>) -> BrowserResult<TabInfo> {
        let initial_url = match url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(u) => actions::normalize_navigation_url(u)?,
            None => "about:blank".to_string(),
        };
        if self.web_only {
            web_page_url(&initial_url).ok_or_else(web_page_required)?;
        }
        let mut guard = self.inner.state.lock().await;
        let client = self.ensure_connected_locked(&mut guard).await?;

        let created = client
            .send("Target.createTarget", json!({ "url": initial_url }), None)
            .await?;
        let target_id = created
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or_else(|| BrowserError::Cdp {
                code: -1,
                message: "Target.createTarget did not return targetId".into(),
            })?
            .to_string();

        let session_id = guard.attach(&client, &target_id).await?;
        let _ = client
            .send(
                "Target.activateTarget",
                json!({ "targetId": target_id }),
                None,
            )
            .await;

        if initial_url != "about:blank" {
            actions::wait_for_document_ready(&client, &session_id, Duration::from_secs(15)).await?;
        }

        guard.active_target_id = Some(target_id.clone());
        guard.refs.clear();

        let (live_url, title) = fetch_url_and_title(&client, &session_id).await;
        Ok(TabInfo {
            target_id,
            title,
            url: self.page_url(live_url)?,
            active: true,
        })
    }

    /// 8. Select an open tab by `targetId` (exact or unambiguous prefix) or 0-based numeric index.
    pub async fn tab_select(&self, target_id_or_index: &str) -> BrowserResult<TabInfo> {
        self.select_tab(target_id_or_index.trim(), self.web_only)
            .await
    }

    /// Select exactly the reviewed page. Never reinterpret its ID as an index
    /// or prefix if a tab disappears or the list changes during approval.
    pub async fn tab_select_exact(&self, target_id: &str) -> BrowserResult<TabInfo> {
        self.select_tab(target_id, true).await
    }

    async fn select_tab(&self, needle: &str, exact: bool) -> BrowserResult<TabInfo> {
        if needle.is_empty() {
            return Err(BrowserError::InvalidArgument(
                "Tab target_id or index must not be empty".into(),
            ));
        }

        let mut guard = self.inner.state.lock().await;
        let client = self.ensure_connected_locked(&mut guard).await?;
        let tabs = fetch_page_tabs(&client, guard.active_target_id.as_deref()).await?;

        let chosen = if exact {
            tabs.into_iter()
                .find(|t| t.target_id == needle && web_page_url(&t.url).is_some())
                .ok_or_else(|| {
                    BrowserError::TabNotFound(
                        "Select an exact web page ID from browser_tabs.".into(),
                    )
                })?
        } else {
            resolve_tab_choice(&tabs, needle)?
        };
        let session_id = guard.attach(&client, &chosen.target_id).await?;

        let _ = client
            .send(
                "Target.activateTarget",
                json!({ "targetId": chosen.target_id }),
                None,
            )
            .await;

        guard.active_target_id = Some(chosen.target_id.clone());
        guard.refs.clear();

        let (url, title) = fetch_url_and_title(&client, &session_id).await;
        Ok(TabInfo {
            target_id: chosen.target_id,
            title,
            url: if exact {
                web_page_url(&url).ok_or_else(web_page_required)?
            } else {
                url
            },
            active: true,
        })
    }

    /// 9. Close the specified tab (`target_id`) or the currently active tab if `None`.
    pub async fn tab_close(&self, target_id: Option<&str>) -> BrowserResult<()> {
        if self.web_only {
            return Err(BrowserError::InvalidArgument(
                "Closing tabs is unavailable in this session.".into(),
            ));
        }
        let mut guard = self.inner.state.lock().await;
        let client = self.ensure_connected_locked(&mut guard).await?;

        let close_id = match target_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                let tabs = fetch_page_tabs(&client, guard.active_target_id.as_deref()).await?;
                resolve_tab_choice(&tabs, id)?.target_id
            }
            None => match guard.active_target_id.clone() {
                Some(active) => active,
                None => {
                    let tabs = fetch_page_tabs(&client, None).await?;
                    tabs.first()
                        .map(|t| t.target_id.clone())
                        .ok_or_else(|| BrowserError::TabNotFound("No open tabs to close".into()))?
                }
            },
        };

        client
            .send("Target.closeTarget", json!({ "targetId": close_id }), None)
            .await?;

        if let Some(indicator) = &client.indicator {
            indicator.closed(&close_id);
        }
        guard.attached_sessions.remove(&close_id);
        if guard.active_target_id.as_deref() == Some(close_id.as_str()) {
            guard.refs.clear();
            if self.inner.config.external_target_id().is_some() {
                // Keep the closed target ID so implicit actions cannot affect another tab.
                return Ok(());
            }
            guard.active_target_id = None;

            if !self.inner.config.auto_create_tab {
                // Best-effort switch to another remaining page tab if one exists.
                if let Ok(remaining) = fetch_page_tabs(&client, None).await {
                    if let Some(next) = choose_default_tab(&remaining) {
                        if guard.attach(&client, &next.target_id).await.is_ok() {
                            guard.active_target_id = Some(next.target_id.clone());
                        }
                    }
                }
            }
        }

        Ok(())
    }

    /// 10. Close the managed browser instance (if managed) and disconnect CDP cleanly.
    ///
    /// Returns `Ok(true)` if a managed browser was closed, or `Ok(false)` if none was running
    /// or if connected to an external `cdp_endpoint` (which is only disconnected, not killed).
    /// A shared connection stays open and only this manager's target sessions detach.
    pub async fn close_browser(&self) -> BrowserResult<bool> {
        let mut guard = self.inner.state.lock().await;
        self.release_locked(&mut guard).await;
        if self.inner.shared_client
            || self.inner.config.external_endpoint().is_some()
            || self.web_only
        {
            return Ok(false);
        }
        close_managed_browser(&self.inner.config.browser_dir).await
    }

    /// Release this manager's sessions without closing any browser or tab.
    /// A shared Chrome connection may still be used by other conversations.
    pub async fn release_session(&self) {
        let mut guard = self.inner.state.lock().await;
        self.release_locked(&mut guard).await;
    }

    async fn release_locked(&self, guard: &mut SessionState) {
        if self.inner.shared_client {
            guard.active_target_id = self.inner.config.external_target_id().map(str::to_owned);
            guard.refs.clear();
            let _ = guard.finish_pending_attach().await;
            if let Some(client) = guard.client.clone() {
                while let Some(target) = guard.attached_sessions.keys().next().cloned() {
                    let session_id = &guard.attached_sessions[&target];
                    // Chrome may have already detached a tab that was closed manually.
                    let _ = client
                        .send_with_timeout(
                            "Target.detachFromTarget",
                            json!({ "sessionId": session_id }),
                            None,
                            Duration::from_secs(2),
                        )
                        .await;
                    client.clear_console_messages(session_id);
                    guard.attached_sessions.remove(&target);
                }
            }
            return;
        }
        if let Some(client) = guard.client.take() {
            client.close().await;
        }
        guard.active_target_id = None;
        guard.pending_attach = None;
        guard.attached_sessions.clear();
        guard.refs.clear();
    }

    /// 11. Scroll an element into view and click its viewport center via CDP mouse events.
    pub async fn click(
        &self,
        target: ElementTarget,
        button: MouseButton,
        double_click: bool,
    ) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let res = actions::click_element(
            &client,
            &session_id,
            &guard.refs,
            &target,
            button,
            double_click,
        )
        .await;
        if let Err(ref err) = res {
            if is_stale_session_error(err) {
                guard.evict_stale_session(&target_id, &session_id);
            }
        }
        res
    }

    /// 12. Focus a form input/textarea/contenteditable element, clear existing text,
    ///     insert new text (including Unicode/CJK), and optionally press Enter.
    pub async fn fill(&self, target: ElementTarget, text: &str, submit: bool) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let res =
            actions::fill_element(&client, &session_id, &guard.refs, &target, text, submit).await;
        if let Err(ref err) = res {
            if is_stale_session_error(err) {
                guard.evict_stale_session(&target_id, &session_id);
            }
        }
        res
    }

    /// 13. Send a keyboard key or modifier chord (e.g. `"Enter"`, `"Escape"`, `"Control+a"`).
    pub async fn press_key(&self, key: &str) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let res = actions::press_key(&client, &session_id, key).await;
        if let Err(ref err) = res {
            if is_stale_session_error(err) {
                guard.evict_stale_session(&target_id, &session_id);
            }
        }
        res
    }

    /// 14. Select an `<option>` inside a `<select>` element by value or visible label.
    pub async fn select_option(
        &self,
        target: ElementTarget,
        value_or_label: &str,
    ) -> BrowserResult<SelectedOption> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let res =
            actions::select_option(&client, &session_id, &guard.refs, &target, value_or_label)
                .await;
        if let Err(ref err) = res {
            if is_stale_session_error(err) {
                guard.evict_stale_session(&target_id, &session_id);
            }
        }
        res
    }

    /// 15. Scroll the window or a target scrollable container.
    pub async fn scroll(
        &self,
        direction: ScrollDirection,
        amount: Option<i32>,
        target: Option<ElementTarget>,
    ) -> BrowserResult<ScrollPosition> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        let res = actions::scroll_page(
            &client,
            &session_id,
            &guard.refs,
            direction,
            amount,
            target.as_ref(),
        )
        .await;
        if let Err(ref err) = res {
            if is_stale_session_error(err) {
                guard.evict_stale_session(&target_id, &session_id);
            }
        }
        res
    }

    /// 16. Wait for text and/or a visible CSS selector to appear (timeout capped at 30,000 ms).
    pub async fn wait_for(
        &self,
        text: Option<&str>,
        selector: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        match actions::wait_for(&client, &session_id, text, selector, timeout_ms).await {
            Ok(()) => Ok(()),
            Err(err) if is_stale_session_error(&err) => {
                guard.evict_stale_session(&target_id, &session_id);
                let (client, _tid, fresh_sid) =
                    self.ensure_active_session_locked(&mut guard).await?;
                actions::wait_for(&client, &fresh_sid, text, selector, timeout_ms).await
            }
            Err(err) => Err(err),
        }
    }

    /// 17. Evaluate a JavaScript expression in the active tab context and return the JSON result.
    pub async fn evaluate_js(&self, expression: &str) -> BrowserResult<Value> {
        if self.web_only {
            return Err(BrowserError::InvalidArgument(
                "Script evaluation is unavailable in this session.".into(),
            ));
        }
        let mut guard = self.inner.state.lock().await;
        let (client, target_id, session_id) =
            self.ensure_active_session_locked(&mut guard).await?;
        match actions::evaluate_js(&client, &session_id, expression).await {
            Ok(val) => Ok(val),
            Err(err) if is_stale_session_error(&err) => {
                guard.evict_stale_session(&target_id, &session_id);
                let (client, _tid, fresh_sid) =
                    self.ensure_active_session_locked(&mut guard).await?;
                actions::evaluate_js(&client, &fresh_sid, expression).await
            }
            Err(err) => Err(err),
        }
    }

    async fn ensure_connected_locked(&self, guard: &mut SessionState) -> BrowserResult<CdpClient> {
        if let Some(ref client) = guard.client {
            if client.is_alive() {
                return Ok(client.clone());
            }
        }
        if self.inner.shared_client {
            return Err(BrowserError::WebSocket(
                "Chrome disconnected. Reconnect to Chrome in Ollie.".into(),
            ));
        }

        let ws_url = ensure_browser_ws_url(&self.inner.config).await?;
        let client = CdpClient::connect(&ws_url).await?;

        guard.event_rx = Some(client.subscribe_events());
        guard.client = Some(client.clone());
        guard.active_target_id = self.inner.config.external_target_id().map(str::to_owned);
        guard.pending_attach = None;
        guard.attached_sessions.clear();
        guard.refs.clear();

        Ok(client)
    }

    async fn ensure_active_session_locked(
        &self,
        guard: &mut SessionState,
    ) -> BrowserResult<(CdpClient, String, ToolSession)> {
        guard.drain_detach_events();
        let client = self.ensure_connected_locked(guard).await?;

        let tabs = self
            .page_tabs(&client, guard.active_target_id.as_deref())
            .await?;

        if self.web_only
            && guard
                .active_target_id
                .as_deref()
                .is_some_and(|id| !tabs.iter().any(|tab| tab.target_id == id))
        {
            guard.refs.clear();
            return Err(BrowserError::TabNotFound(
                "The selected page changed or closed. Select an available web page.".into(),
            ));
        }

        let target_id = if let Some(id) = guard.target_for_action(&tabs, &self.inner.config)? {
            id
        } else {
            let created = client
                .send("Target.createTarget", json!({ "url": "about:blank" }), None)
                .await?;
            created
                .get("targetId")
                .and_then(Value::as_str)
                .ok_or_else(|| BrowserError::Cdp {
                    code: -1,
                    message: "Target.createTarget did not return targetId".into(),
                })?
                .to_string()
        };

        let session_id = guard.attach(&client, &target_id).await?;
        guard.active_target_id = Some(target_id.clone());

        Ok((client, target_id, session_id))
    }
}

fn is_stale_session_error(err: &BrowserError) -> bool {
    match err {
        BrowserError::Cdp { message, .. } => actions::is_detached_session_message(message),
        _ => false,
    }
}

pub(crate) async fn attach_to_target(client: &CdpClient, target_id: &str) -> BrowserResult<String> {
    attach_to_target_with_timeout(client, target_id, Duration::from_secs(30)).await
}

pub(crate) async fn attach_to_target_with_timeout(
    client: &CdpClient,
    target_id: &str,
    timeout: Duration,
) -> BrowserResult<String> {
    let attached = client
        .send_with_timeout(
            "Target.attachToTarget",
            json!({
                "targetId": target_id,
                "flatten": true,
            }),
            None,
            timeout,
        )
        .await?;

    let session_id = attached
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| BrowserError::Cdp {
            code: -1,
            message: format!("Target.attachToTarget for '{target_id}' did not return sessionId"),
        })?
        .to_string();

    Ok(session_id)
}

/// List page targets without attaching to, activating, or changing any tab.
pub async fn fetch_page_tabs(
    client: &CdpClient,
    active_target_id: Option<&str>,
) -> BrowserResult<Vec<TabInfo>> {
    let res = client.send("Target.getTargets", json!({}), None).await?;
    let infos = res
        .get("targetInfos")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut tabs = Vec::new();
    for info in infos {
        if info.get("type").and_then(Value::as_str) != Some("page") {
            continue;
        }
        let Some(target_id) = info.get("targetId").and_then(Value::as_str) else {
            continue;
        };
        let url = info
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        // Skip Chrome internal devtools UI pages if regular pages exist.
        if url.starts_with("devtools://") {
            continue;
        }
        let title = info
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let active = active_target_id == Some(target_id);
        tabs.push(TabInfo {
            target_id: target_id.to_string(),
            title,
            url,
            active,
        });
    }

    Ok(tabs)
}

/// Identify browser UI pages and extension pages that are not regular content.
pub fn is_internal_browser_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("chrome://")
        || lower.starts_with("edge://")
        || lower.starts_with("brave://")
        || lower.starts_with("devtools://")
        || lower.starts_with("chrome-extension://")
        || lower.starts_with("chrome-untrusted://")
}

/// Select the most appropriate default tab when attaching to a browser without a prior active tab:
/// 1. Prefer an active user content page (`http://`, `https://`, `data:`, `file://`) over internal
///    browser welcome/settings pages (`chrome://`, `edge://`) and `about:blank`.
/// 2. Fall back to `about:blank` or empty-URL tabs.
/// 3. Finally fall back to the first available page tab.
pub(crate) fn choose_default_tab(tabs: &[TabInfo]) -> Option<&TabInfo> {
    if let Some(content_tab) = tabs.iter().find(|t| {
        let u = t.url.trim();
        !u.is_empty() && u != "about:blank" && !is_internal_browser_url(u)
    }) {
        return Some(content_tab);
    }
    if let Some(blank_tab) = tabs.iter().find(|t| !is_internal_browser_url(&t.url)) {
        return Some(blank_tab);
    }
    tabs.first()
}

fn resolve_tab_choice(tabs: &[TabInfo], needle: &str) -> BrowserResult<TabInfo> {
    if let Some(exact) = tabs.iter().find(|t| t.target_id == needle) {
        return Ok(exact.clone());
    }

    if let Ok(index) = needle.parse::<usize>() {
        if let Some(by_idx) = tabs.get(index) {
            return Ok(by_idx.clone());
        }
    }

    let prefix_matches: Vec<&TabInfo> = tabs
        .iter()
        .filter(|t| t.target_id.starts_with(needle))
        .collect();
    if prefix_matches.len() == 1 {
        return Ok(prefix_matches[0].clone());
    }

    Err(BrowserError::TabNotFound(format!(
        "No tab matching '{needle}' (open tabs: {})",
        tabs.len()
    )))
}

fn web_page_required() -> BrowserError {
    BrowserError::InvalidArgument("Select an HTTP(S) web page or about:blank.".into())
}

// Decide eligibility and return only the portion suitable for page metadata.
// Navigation itself still uses the complete URL the user approved.
fn web_page_url(value: &str) -> Option<String> {
    if value == "about:blank" {
        return Some(value.to_owned());
    }
    let mut url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    Some(url.into())
}

async fn navigate_history(
    client: &CdpClient,
    session_id: &str,
    delta: isize,
    web_only: bool,
) -> BrowserResult<()> {
    let history = client
        .send("Page.getNavigationHistory", json!({}), Some(session_id))
        .await?;
    let current_index = history
        .get("currentIndex")
        .and_then(Value::as_i64)
        .unwrap_or(0) as isize;
    let entries = history
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let next_index = current_index + delta;
    if next_index < 0 || (next_index as usize) >= entries.len() {
        let dir = if delta < 0 { "back" } else { "forward" };
        return Err(BrowserError::InvalidArgument(format!(
            "Cannot navigate {dir}: already at history boundary"
        )));
    }

    if web_only {
        entries[next_index as usize]["url"]
            .as_str()
            .and_then(web_page_url)
            .ok_or_else(web_page_required)?;
    }
    let entry_id = entries[next_index as usize]
        .get("id")
        .and_then(Value::as_i64)
        .ok_or_else(|| BrowserError::Cdp {
            code: -1,
            message: "History entry missing numeric id".into(),
        })?;

    client
        .send(
            "Page.navigateToHistoryEntry",
            json!({ "entryId": entry_id }),
            Some(session_id),
        )
        .await?;
    Ok(())
}

async fn fetch_url_and_title(client: &CdpClient, session_id: &str) -> (String, String) {
    let val = actions::evaluate_js(
        client,
        session_id,
        "({ url: window.location.href || '', title: document.title || '' })",
    )
    .await
    .ok();

    let url = val
        .as_ref()
        .and_then(|v| v.get("url"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let title = val
        .as_ref()
        .and_then(|v| v.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    (url, title)
}

/// Convenience re-export so callers can shut down headless browsers without importing `launcher`.
pub async fn shutdown_managed_if_headless(browser_dir: &std::path::Path) -> BrowserResult<bool> {
    launcher::shutdown_if_headless(browser_dir).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn web_only_requires_exact_web_tabs_and_detaches_only_its_own_session() {
        use tokio::sync::mpsc;
        let (out_tx, mut out_rx) = mpsc::channel::<String>(8);
        let (in_tx, in_rx) = mpsc::channel::<String>(8);
        let client = CdpClient::from_channels("extension://fixture".into(), out_tx, in_rx);
        let manager = BrowserManager::from_shared_client(
            BrowserConfig::from_browser_dir("unused"),
            client.clone(),
        )
        .web_only();
        let peer = tokio::spawn(async move {
            let mut selected = false;
            let mut detached = false;
            while let Some(raw) = out_rx.recv().await {
                let req: Value = serde_json::from_str(&raw).unwrap();
                let result = match req["method"].as_str().unwrap() {
                    "Target.getTargets" => json!({"targetInfos":[
                        {"type":"page","targetId":"other","url":"about:blank"},
                        {"type":"page","targetId":"blocked","url":"file:///private"},
                        {"type":"page","targetId":"settings","url":"chrome://settings"},
                        {"type":"page","targetId":"tab-web","url": if selected {
                            "data:text/html,changed"
                        } else {
                            "https://username:pw@example.org/page?code=private#frag"
                        }}
                    ]}),
                    "Target.attachToTarget" => {
                        assert_eq!(req["params"]["targetId"], "tab-web");
                        assert!(!selected);
                        json!({"sessionId":"session-web"})
                    }
                    "Target.activateTarget" => {
                        assert_eq!(req["params"]["targetId"], "tab-web");
                        selected = true;
                        json!({})
                    }
                    "Target.detachFromTarget" => {
                        assert_eq!(req["params"]["sessionId"], "session-web");
                        assert!(!detached);
                        detached = true;
                        json!({})
                    }
                    "Runtime.evaluate" => json!({"result":{"type":"object","value":{
                        "url":"https://example.org/page?code=private#frag","title":"Page"
                    }}}),
                    "Page.enable" | "Runtime.enable" | "Log.enable" => json!({}),
                    method => panic!("Unexpected browser action {method}"),
                };
                in_tx
                    .send(json!({"id":req["id"],"result":result}).to_string())
                    .await
                    .unwrap();
            }
            assert!(selected && detached);
        });
        let tabs = manager.list_tabs().await.unwrap();
        assert_eq!(tabs.len(), 2);
        assert_eq!(tabs[1].url, "https://example.org/page");
        for id in ["", "0", "tab-", "blocked", "settings", " tab-web"] {
            assert!(manager.tab_select_exact(id).await.is_err());
        }
        assert!(manager.tab_new(Some("file:///private")).await.is_err());
        assert!(manager.tab_close(None).await.is_err());
        let selected = manager.tab_select_exact("tab-web").await.unwrap();
        assert_eq!(selected.url, "https://example.org/page");
        // The target changed to a non-web document. It must not redirect
        // this action to the other surviving tab, even without a pinned ID.
        assert!(matches!(
            manager.snapshot(None).await,
            Err(BrowserError::TabNotFound(_))
        ));
        manager.release_session().await;
        manager.release_session().await;
        assert!(client.is_alive());
        client.disconnect();
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn web_only_releases_owned_transport_without_shutting_down_browser() {
        use tokio::sync::mpsc;
        let (out_tx, _out_rx) = mpsc::channel::<String>(4);
        let (_in_tx, in_rx) = mpsc::channel::<String>(4);
        let client = CdpClient::from_channels("fixture".into(), out_tx, in_rx);
        let manager = BrowserManager::new(BrowserConfig::from_browser_dir("unused")).web_only();
        manager.inner.state.lock().await.client = Some(client.clone());
        manager.release_session().await;
        assert!(!client.is_alive());
        assert!(manager.inner.state.lock().await.client.is_none());
    }

    #[test]
    fn a_missing_selected_target_never_falls_back_to_a_prefix_or_index() {
        let tabs = vec![TabInfo {
            target_id: "0abcdef".into(),
            title: "Other tab".into(),
            url: "https://example.com".into(),
            active: false,
        }];
        let mut config = BrowserConfig::from_browser_dir("unused");
        config.cdp_endpoint = Some("ws://127.0.0.1:9222/devtools/browser".into());
        config.preferred_target_id = Some("0".into());
        let mut state = SessionState {
            active_target_id: config.external_target_id().map(str::to_owned),
            ..SessionState::default()
        };
        for available in [tabs.as_slice(), &[], tabs.as_slice()] {
            assert!(matches!(
                state.target_for_action(available, &config),
                Err(BrowserError::TabNotFound(_))
            ));
        }

        config.preferred_target_id = None;
        assert_eq!(
            state.target_for_action(&tabs, &config).unwrap().as_deref(),
            Some("0abcdef")
        );
    }

    #[test]
    fn auto_create_tab_returns_none_unless_pinned_or_active_exists() {
        let tabs = vec![TabInfo {
            target_id: "tab-existing".into(),
            title: "User Reading".into(),
            url: "https://example.com".into(),
            active: false,
        }];
        let mut config = BrowserConfig::from_browser_dir("unused");
        config.cdp_endpoint = Some("extension://com.ollie.browser_bridge".into());
        config.auto_create_tab = true;

        // Without active_target_id or preferred_target_id, request a fresh tab instead of hijacking tab 0.
        let mut state = SessionState::default();
        assert_eq!(state.target_for_action(&tabs, &config).unwrap(), None);

        // Once active_target_id is set and exists, reuse it.
        state.active_target_id = Some("tab-existing".into());
        assert_eq!(
            state.target_for_action(&tabs, &config).unwrap().as_deref(),
            Some("tab-existing")
        );

        // If the active tab is closed while unpinned, clear it and return None so a new tab is created.
        state.active_target_id = Some("tab-closed".into());
        assert_eq!(state.target_for_action(&tabs, &config).unwrap(), None);
        assert_eq!(state.active_target_id, None);

        // If the user explicitly pinned a tab, preserve strict TabNotFound behavior when closed.
        config.preferred_target_id = Some("tab-pinned".into());
        state.active_target_id = Some("tab-pinned".into());
        assert!(matches!(
            state.target_for_action(&tabs, &config),
            Err(BrowserError::TabNotFound(_))
        ));
    }

    #[tokio::test]
    async fn auto_create_tab_creates_fresh_tab_via_channel_client_and_still_allows_tab_select() {
        use tokio::sync::mpsc;

        let (out_tx, mut out_rx) = mpsc::channel::<String>(32);
        let (in_tx, in_rx) = mpsc::channel::<String>(32);
        let client =
            CdpClient::from_channels("extension://com.ollie.browser_bridge".into(), out_tx, in_rx);

        let peer = tokio::spawn(async move {
            let mut tabs = vec![json!({
                "targetId": "tab-user-1",
                "type": "page",
                "title": "User Docs",
                "url": "https://docs.example.com"
            })];
            let mut created_count = 0usize;
            while let Some(raw) = out_rx.recv().await {
                let req: Value = serde_json::from_str(&raw).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "Target.getTargets" => json!({ "targetInfos": tabs }),
                    "Target.createTarget" => {
                        created_count += 1;
                        let new_id = format!("tab-ollie-{created_count}");
                        let url = req["params"]["url"].as_str().unwrap_or("about:blank");
                        tabs.push(json!({
                            "targetId": new_id,
                            "type": "page",
                            "title": "Ollie Tab",
                            "url": url
                        }));
                        json!({ "targetId": new_id })
                    }
                    "Target.attachToTarget" => {
                        let tid = req["params"]["targetId"].as_str().unwrap();
                        json!({ "sessionId": format!("sess-{tid}") })
                    }
                    "Target.activateTarget" | "Page.enable" | "Runtime.enable" | "Log.enable" => {
                        json!({})
                    }
                    "Runtime.evaluate" => {
                        let sid = req["sessionId"].as_str().unwrap_or("");
                        let expr = req["params"]["expression"].as_str().unwrap_or("");
                        if expr.contains("window.location.href") {
                            json!({
                                "result": {
                                    "type": "object",
                                    "value": { "url": "https://docs.example.com", "title": "User Docs" }
                                }
                            })
                        } else {
                            json!({ "result": { "type": "string", "value": sid } })
                        }
                    }
                    _ => json!({}),
                };
                in_tx
                    .send(json!({ "id": id, "result": result }).to_string())
                    .await
                    .unwrap();
            }
            created_count
        });

        let mut config = BrowserConfig::from_browser_dir("unused");
        config.auto_create_tab = true;
        let manager = BrowserManager::from_shared_client(config, client.clone());

        // list_tabs sees existing user tabs without creating anything yet.
        let initial_tabs = manager.list_tabs().await.unwrap();
        assert_eq!(initial_tabs.len(), 1);
        assert_eq!(initial_tabs[0].target_id, "tab-user-1");

        // First page action automatically creates tab-ollie-1 instead of hijacking tab-user-1!
        let sid = manager.evaluate_js("'check'").await.unwrap();
        assert_eq!(sid, json!("sess-tab-ollie-1"));

        // Second page action reuses tab-ollie-1 without creating another tab.
        let sid2 = manager.evaluate_js("'check2'").await.unwrap();
        assert_eq!(sid2, json!("sess-tab-ollie-1"));

        // Explicit tab_select can still switch to any open user tab!
        let selected = manager.tab_select("tab-user-1").await.unwrap();
        assert_eq!(selected.target_id, "tab-user-1");
        let sid3 = manager.evaluate_js("'check3'").await.unwrap();
        assert_eq!(sid3, json!("sess-tab-user-1"));

        client.disconnect();
        assert_eq!(peer.await.unwrap(), 1);
    }

    async fn check_shared_snapshot_refs(first: &BrowserManager, second: &BrowserManager) {
        async fn click_ref(manager: &BrowserManager) -> BrowserResult<()> {
            manager
                .click(ElementTarget::Ref("e1".into()), MouseButton::Left, false)
                .await
        }
        async fn expect_stale(manager: &BrowserManager) {
            assert!(matches!(
                click_ref(manager).await,
                Err(BrowserError::ElementNotFound(_))
            ));
        }

        // The managers are attached to the same document. Their short refs
        // must never resolve through another manager's snapshot.
        first
            .evaluate_js("document.body.innerHTML = '<button id=action>First</button>'")
            .await
            .unwrap();
        first.snapshot(None).await.unwrap();
        expect_stale(second).await;
        second.snapshot(None).await.unwrap();
        expect_stale(first).await;
        click_ref(second).await.unwrap();

        // Simulate navigation outside the second manager. Both the short ID and
        // the CSS selector exist on the new page but name a different action.
        first
            .navigate(NavigateTarget::Url(
                "data:text/html,%3Cbutton%20id=action%3ESecond%3C/button%3E".into(),
            ))
            .await
            .unwrap();
        expect_stale(second).await;
        first.snapshot(None).await.unwrap();
        expect_stale(second).await;
        click_ref(first).await.unwrap();
    }

    #[tokio::test]
    async fn shared_client_isolates_tab_selection_and_survives_manager_close() {
        if crate::discover_browser(None).is_none() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let mut config = BrowserConfig::from_browser_dir(dir.path());
        config.headless = true;
        let endpoint = ensure_browser_ws_url(&config).await.unwrap();
        // Run assertions in a separate task so cleanup still happens after a panic.
        let result = tokio::spawn(async move {
            let client = CdpClient::connect(&endpoint).await.unwrap();
            let new_tab = || async {
                client
                    .send("Target.createTarget", json!({ "url": "about:blank" }), None)
                    .await
                    .unwrap()["targetId"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            };
            let first_id = new_tab().await;
            let second_id = new_tab().await;
            config.preferred_target_id = Some(first_id.clone());
            let first = BrowserManager::from_shared_client(config.clone(), client.clone());
            config.preferred_target_id = Some(second_id.clone());
            let second = BrowserManager::from_shared_client(config, client.clone());
            assert!(first.status().await.runtime.active_endpoint.is_none());

            // Retiring a bridge may cancel a tool at the first await in attach.
            {
                let mut guard = first.inner.state.lock().await;
                tokio::select! {
                    biased;
                    _ = guard.attach(&client, &first_id) => panic!("unexpected synchronous attach"),
                    _ = std::future::ready(()) => {}
                }
                assert!(guard.pending_attach.is_some());
            }
            first.close_browser().await.unwrap();
            let info = client
                .send(
                    "Target.getTargetInfo",
                    json!({ "targetId": first_id }),
                    None,
                )
                .await
                .unwrap();
            assert_eq!(info["targetInfo"]["attached"], false);

            for (manager, id, title) in [(&first, &first_id, "A"), (&second, &second_id, "B")] {
                let active = manager
                    .list_tabs()
                    .await
                    .unwrap()
                    .into_iter()
                    .find(|t| t.active)
                    .unwrap();
                assert_eq!(&active.target_id, id);
                manager
                    .evaluate_js(&format!("document.title = '{title}'"))
                    .await
                    .unwrap();
            }
            assert_eq!(first.evaluate_js("document.title").await.unwrap(), "A");
            assert!(!first.close_browser().await.unwrap());
            assert_eq!(second.evaluate_js("document.title").await.unwrap(), "B");
            first.tab_select(&second_id).await.unwrap();
            assert_eq!(first.evaluate_js("document.title").await.unwrap(), "B");
            second.tab_close(None).await.unwrap();
            // Chrome acknowledges closeTarget before the tab disappears from getTargets.
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let tabs = first.list_tabs().await.unwrap();
                    if !tabs.iter().any(|tab| tab.target_id == second_id) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            for manager in [&first, &second] {
                assert!(matches!(
                    manager.evaluate_js("document.title").await,
                    Err(BrowserError::TabNotFound(_))
                ));
            }
            second.tab_select(&first_id).await.unwrap();
            assert_eq!(second.evaluate_js("document.title").await.unwrap(), "A");
            first.tab_select(&first_id).await.unwrap();
            check_shared_snapshot_refs(&first, &second).await;
            client.close().await;
            assert!(first.list_tabs().await.is_err());
            assert!(second.list_tabs().await.is_err());
        })
        .await;
        close_managed_browser(dir.path()).await.unwrap();
        result.unwrap();
    }

    #[test]
    fn choose_default_tab_prefers_user_content_over_internal_browser_pages() {
        let tabs = vec![
            TabInfo {
                target_id: "t-settings".into(),
                title: "Settings".into(),
                url: "chrome://settings/help".into(),
                active: false,
            },
            TabInfo {
                target_id: "t-blank".into(),
                title: "".into(),
                url: "about:blank".into(),
                active: false,
            },
            TabInfo {
                target_id: "t-app".into(),
                title: "My App".into(),
                url: "https://example.com".into(),
                active: false,
            },
        ];

        assert_eq!(choose_default_tab(&tabs).unwrap().target_id, "t-app");

        let only_internal_and_blank = &tabs[..2];
        assert_eq!(
            choose_default_tab(only_internal_and_blank)
                .unwrap()
                .target_id,
            "t-blank"
        );
    }

    #[tokio::test]
    async fn detached_event_and_stale_session_error_evict_and_reattach_cleanly() {
        use tokio::sync::mpsc;

        let (out_tx, mut out_rx) = mpsc::channel::<String>(32);
        let (in_tx, in_rx) = mpsc::channel::<String>(32);
        let client = CdpClient::from_channels("extension://detach-test".into(), out_tx, in_rx);
        let manager = BrowserManager::from_shared_client(
            BrowserConfig::from_browser_dir("unused"),
            client.clone(),
        );

        let peer = tokio::spawn(async move {
            let mut attach_seq = 0usize;
            while let Some(raw) = out_rx.recv().await {
                let req: Value = serde_json::from_str(&raw).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let sid = req["sessionId"].as_str().unwrap_or("");
                let msg = match method {
                    "Target.getTargets" => json!({
                        "id": id,
                        "result": {
                            "targetInfos": [{
                                "targetId": "tab-1",
                                "type": "page",
                                "title": "App",
                                "url": "https://example.com"
                            }]
                        }
                    }),
                    "Target.attachToTarget" => {
                        attach_seq += 1;
                        json!({
                            "id": id,
                            "result": { "sessionId": format!("sess-{attach_seq}") }
                        })
                    }
                    "Page.enable" | "Runtime.enable" | "Log.enable" => {
                        json!({ "id": id, "result": {} })
                    }
                    "Runtime.evaluate" => {
                        if sid == "sess-2" {
                            // Simulate a raced detach where sess-2 died before event arrived
                            json!({
                                "id": id,
                                "error": { "code": -32000, "message": "Session with given id not found" }
                            })
                        } else {
                            let res = json!({
                                "id": id,
                                "result": { "result": { "type": "string", "value": sid } }
                            });
                            if sid == "sess-1" {
                                // Send reply then immediately push Target.detachedFromTarget
                                in_tx.send(res.to_string()).await.unwrap();
                                in_tx
                                    .send(
                                        json!({
                                            "method": "Target.detachedFromTarget",
                                            "params": { "sessionId": "sess-1", "targetId": "tab-1" }
                                        })
                                        .to_string(),
                                    )
                                    .await
                                    .unwrap();
                                continue;
                            }
                            res
                        }
                    }
                    _ => json!({ "id": id, "result": {} }),
                };
                in_tx.send(msg.to_string()).await.unwrap();
            }
            attach_seq
        });

        // 1. Initial call attaches sess-1; peer then emits Target.detachedFromTarget(sess-1)
        let v1 = manager.evaluate_js("'a'").await.unwrap();
        assert_eq!(v1, json!("sess-1"));
        tokio::time::sleep(Duration::from_millis(20)).await;

        // 2. Next call sees Target.detachedFromTarget -> evicts sess-1 -> attaches sess-2 ->
        //    sess-2 fails with "Session with given id not found" -> auto-evicts and recovers on sess-3!
        let v2 = manager.evaluate_js("'b'").await.unwrap();
        assert_eq!(v2, json!("sess-3"));

        client.disconnect();
        assert_eq!(peer.await.unwrap(), 3);
    }
}

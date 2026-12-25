//! Thread-safe async [`BrowserManager`] facade managing lazy CDP connection,
//! active target/tab sessions, snapshot element references, and all 17 browser actions.

use crate::actions::{
    self, BrowserStatusInfo, ElementTarget, MouseButton, NavigateTarget, NavigationResult,
    ScreenshotResult, ScrollDirection, ScrollPosition, SelectedOption, TabInfo,
};
use crate::cdp::{CdpClient, ConsoleMessage};
use crate::error::{BrowserError, BrowserResult};
use crate::launcher::{
    self, close_managed_browser, ensure_browser_ws_url, probe_browser_status, BrowserConfig,
};
use crate::snapshot::{collect_page_snapshot, ElementRefInfo, PageSnapshot};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tracing::debug;

#[derive(Default)]
struct SessionState {
    client: Option<CdpClient>,
    active_target_id: Option<String>,
    active_session_id: Option<String>,
    attached_sessions: HashMap<String, String>,
    refs: HashMap<String, ElementRefInfo>,
}

struct BrowserManagerInner {
    config: BrowserConfig,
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
}

impl BrowserManager {
    /// Create a new [`BrowserManager`] with the given [`BrowserConfig`].
    /// Does not launch a browser until an active browser operation is called.
    pub fn new(config: BrowserConfig) -> Self {
        Self {
            inner: Arc::new(BrowserManagerInner {
                config,
                state: Mutex::new(SessionState::default()),
            }),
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
        let runtime = probe_browser_status(&self.inner.config).await;
        let active_tab = {
            let guard = self.inner.state.lock().await;
            match (&guard.client, &guard.active_target_id) {
                (Some(client), Some(active_id)) if client.is_alive() => {
                    fetch_page_tabs(client, Some(active_id.as_str()))
                        .await
                        .ok()
                        .and_then(|tabs| tabs.into_iter().find(|t| t.active))
                }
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
        fetch_page_tabs(&client, active_id).await
    }

    /// 3. Capture a compact AXTree + live DOM snapshot of the active page, updating element refs.
    pub async fn snapshot(&self, max_elements: Option<usize>) -> BrowserResult<PageSnapshot> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        let (snap, ref_map) = collect_page_snapshot(&client, &session_id, max_elements).await?;
        guard.refs = ref_map;
        Ok(snap)
    }

    /// 4. Capture a viewport or full-page PNG screenshot saved under `config.screenshots_dir`.
    pub async fn screenshot(&self, full_page: bool) -> BrowserResult<ScreenshotResult> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::capture_screenshot(
            &client,
            &session_id,
            &self.inner.config.screenshots_dir,
            full_page,
        )
        .await
    }

    /// 5. Return recent captured console logs and uncaught exceptions for the active tab.
    pub async fn console_messages(&self, limit: Option<usize>) -> BrowserResult<Vec<ConsoleMessage>> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        Ok(client.console_messages(&session_id, limit))
    }

    /// 6. Navigate the active tab to a URL or execute `Back` / `Forward` / `Reload`, waiting until ready.
    pub async fn navigate(&self, target: NavigateTarget) -> BrowserResult<NavigationResult> {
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
                navigate_history(&client, &session_id, -1).await?;
            }
            NavigateTarget::Forward => {
                navigate_history(&client, &session_id, 1).await?;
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
            url,
            title,
            target_id,
        })
    }

    /// 7. Open a new browser tab (optionally navigating to `url`) and make it the active tab.
    pub async fn tab_new(&self, url: Option<&str>) -> BrowserResult<TabInfo> {
        let mut guard = self.inner.state.lock().await;
        let client = self.ensure_connected_locked(&mut guard).await?;

        let initial_url = match url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(u) => actions::normalize_navigation_url(u)?,
            None => "about:blank".to_string(),
        };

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

        let session_id = attach_and_enable_target(&client, &target_id).await?;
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

        guard
            .attached_sessions
            .insert(target_id.clone(), session_id.clone());
        guard.active_target_id = Some(target_id.clone());
        guard.active_session_id = Some(session_id.clone());
        guard.refs.clear();

        let (live_url, title) = fetch_url_and_title(&client, &session_id).await;
        Ok(TabInfo {
            target_id,
            title,
            url: live_url,
            active: true,
        })
    }

    /// 8. Select an open tab by `targetId` (exact or unambiguous prefix) or 0-based numeric index.
    pub async fn tab_select(&self, target_id_or_index: &str) -> BrowserResult<TabInfo> {
        let needle = target_id_or_index.trim();
        if needle.is_empty() {
            return Err(BrowserError::InvalidArgument(
                "Tab target_id or index must not be empty".into(),
            ));
        }

        let mut guard = self.inner.state.lock().await;
        let client = self.ensure_connected_locked(&mut guard).await?;
        let tabs = fetch_page_tabs(&client, guard.active_target_id.as_deref()).await?;

        let chosen = resolve_tab_choice(&tabs, needle)?;
        let session_id = if let Some(existing) = guard.attached_sessions.get(&chosen.target_id) {
            existing.clone()
        } else {
            let sid = attach_and_enable_target(&client, &chosen.target_id).await?;
            guard
                .attached_sessions
                .insert(chosen.target_id.clone(), sid.clone());
            sid
        };

        let _ = client
            .send(
                "Target.activateTarget",
                json!({ "targetId": chosen.target_id }),
                None,
            )
            .await;

        guard.active_target_id = Some(chosen.target_id.clone());
        guard.active_session_id = Some(session_id.clone());
        guard.refs.clear();

        let (url, title) = fetch_url_and_title(&client, &session_id).await;
        Ok(TabInfo {
            target_id: chosen.target_id,
            title,
            url,
            active: true,
        })
    }

    /// 9. Close the specified tab (`target_id`) or the currently active tab if `None`.
    pub async fn tab_close(&self, target_id: Option<&str>) -> BrowserResult<()> {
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
            .send(
                "Target.closeTarget",
                json!({ "targetId": close_id }),
                None,
            )
            .await?;

        guard.attached_sessions.remove(&close_id);
        if guard.active_target_id.as_deref() == Some(close_id.as_str()) {
            guard.active_target_id = None;
            guard.active_session_id = None;
            guard.refs.clear();

            // Best-effort switch to another remaining page tab if one exists.
            if let Ok(remaining) = fetch_page_tabs(&client, None).await {
                if let Some(next) = choose_default_tab(&remaining) {
                    if let Ok(sid) = if let Some(existing) = guard.attached_sessions.get(&next.target_id) {
                        Ok(existing.clone())
                    } else {
                        attach_and_enable_target(&client, &next.target_id).await
                    } {
                        guard
                            .attached_sessions
                            .insert(next.target_id.clone(), sid.clone());
                        guard.active_target_id = Some(next.target_id.clone());
                        guard.active_session_id = Some(sid);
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
    pub async fn close_browser(&self) -> BrowserResult<bool> {
        let mut guard = self.inner.state.lock().await;
        if let Some(client) = guard.client.take() {
            client.close().await;
        }
        guard.active_target_id = None;
        guard.active_session_id = None;
        guard.attached_sessions.clear();
        guard.refs.clear();

        if self
            .inner
            .config
            .cdp_endpoint
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
        {
            return Ok(false);
        }

        close_managed_browser(&self.inner.config.browser_dir).await
    }

    /// 11. Scroll an element into view and click its viewport center via CDP mouse events.
    pub async fn click(
        &self,
        target: ElementTarget,
        button: MouseButton,
        double_click: bool,
    ) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::click_element(&client, &session_id, &guard.refs, &target, button, double_click)
            .await
    }

    /// 12. Focus a form input/textarea/contenteditable element, clear existing text,
    ///     insert new text (including Unicode/CJK), and optionally press Enter.
    pub async fn fill(
        &self,
        target: ElementTarget,
        text: &str,
        submit: bool,
    ) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::fill_element(&client, &session_id, &guard.refs, &target, text, submit).await
    }

    /// 13. Send a keyboard key or modifier chord (e.g. `"Enter"`, `"Escape"`, `"Control+a"`).
    pub async fn press_key(&self, key: &str) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::press_key(&client, &session_id, key).await
    }

    /// 14. Select an `<option>` inside a `<select>` element by value or visible label.
    pub async fn select_option(
        &self,
        target: ElementTarget,
        value_or_label: &str,
    ) -> BrowserResult<SelectedOption> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::select_option(&client, &session_id, &guard.refs, &target, value_or_label).await
    }

    /// 15. Scroll the window or a target scrollable container.
    pub async fn scroll(
        &self,
        direction: ScrollDirection,
        amount: Option<i32>,
        target: Option<ElementTarget>,
    ) -> BrowserResult<ScrollPosition> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::scroll_page(
            &client,
            &session_id,
            &guard.refs,
            direction,
            amount,
            target.as_ref(),
        )
        .await
    }

    /// 16. Wait for text and/or a visible CSS selector to appear (timeout capped at 30,000 ms).
    pub async fn wait_for(
        &self,
        text: Option<&str>,
        selector: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> BrowserResult<()> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::wait_for(&client, &session_id, text, selector, timeout_ms).await
    }

    /// 17. Evaluate a JavaScript expression in the active tab context and return the JSON result.
    pub async fn evaluate_js(&self, expression: &str) -> BrowserResult<Value> {
        let mut guard = self.inner.state.lock().await;
        let (client, _target_id, session_id) = self.ensure_active_session_locked(&mut guard).await?;
        actions::evaluate_js(&client, &session_id, expression).await
    }

    async fn ensure_connected_locked(&self, guard: &mut SessionState) -> BrowserResult<CdpClient> {
        if let Some(ref client) = guard.client {
            if client.is_alive() {
                return Ok(client.clone());
            }
            debug!("Previous CDP client is no longer alive; reconnecting");
        }

        let ws_url = ensure_browser_ws_url(&self.inner.config).await?;
        let client = CdpClient::connect(&ws_url).await?;

        guard.client = Some(client.clone());
        guard.active_target_id = None;
        guard.active_session_id = None;
        guard.attached_sessions.clear();
        guard.refs.clear();

        Ok(client)
    }

    async fn ensure_active_session_locked(
        &self,
        guard: &mut SessionState,
    ) -> BrowserResult<(CdpClient, String, String)> {
        let client = self.ensure_connected_locked(guard).await?;

        let tabs = fetch_page_tabs(&client, guard.active_target_id.as_deref()).await?;

        // Reuse existing attached session if the target is still open.
        if let (Some(target_id), Some(session_id)) = (
            guard.active_target_id.clone(),
            guard.active_session_id.clone(),
        ) {
            if tabs.iter().any(|t| t.target_id == target_id) {
                return Ok((client, target_id, session_id));
            }
            debug!(%target_id, "Previously active tab was closed externally; selecting another tab");
            guard.attached_sessions.remove(&target_id);
            guard.active_target_id = None;
            guard.active_session_id = None;
            guard.refs.clear();
        }

        let target_id = if let Some(chosen) = choose_default_tab(&tabs) {
            chosen.target_id.clone()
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

        let session_id = if let Some(existing) = guard.attached_sessions.get(&target_id) {
            existing.clone()
        } else {
            let sid = attach_and_enable_target(&client, &target_id).await?;
            guard
                .attached_sessions
                .insert(target_id.clone(), sid.clone());
            sid
        };

        guard.active_target_id = Some(target_id.clone());
        guard.active_session_id = Some(session_id.clone());

        Ok((client, target_id, session_id))
    }
}

async fn attach_and_enable_target(client: &CdpClient, target_id: &str) -> BrowserResult<String> {
    let attached = client
        .send(
            "Target.attachToTarget",
            json!({
                "targetId": target_id,
                "flatten": true,
            }),
            None,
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

    let _ = client.send("Page.enable", json!({}), Some(&session_id)).await;
    let _ = client
        .send("Runtime.enable", json!({}), Some(&session_id))
        .await;
    let _ = client.send("Log.enable", json!({}), Some(&session_id)).await;

    Ok(session_id)
}

async fn fetch_page_tabs(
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

fn is_internal_browser_url(url: &str) -> bool {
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
    if let Some(blank_tab) = tabs
        .iter()
        .find(|t| !is_internal_browser_url(&t.url))
    {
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

async fn navigate_history(client: &CdpClient, session_id: &str, delta: isize) -> BrowserResult<()> {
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
}

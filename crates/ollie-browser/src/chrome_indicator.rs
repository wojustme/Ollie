//! One display coordinator per approved desktop connection, shared by all
//! its MCP clients. Only it owns the extra CDP sessions used to draw badges.
use crate::{BrowserError, BrowserResult, CdpClient};
use serde_json::json;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::time::{timeout, Instant};

const SCRIPT: &str = include_str!("chrome_indicator.js");
const RENEW: Duration = Duration::from_secs(2);
const TTL_MS: u64 = 6000;
const COMMAND_TIMEOUT: Duration = Duration::from_millis(800);

pub(crate) struct Indicator {
    tx: mpsc::UnboundedSender<Change>,
    stop: watch::Sender<bool>,
    done: watch::Receiver<bool>,
}

enum Change {
    Select(String),
    Language(bool),
    Start(String),
    Finish(String),
    Hide(String, oneshot::Sender<BrowserResult<()>>),
    Reveal(String),
    Closed(String),
    Refresh,
}

/// A cancelled tool or screenshot must release its claim too.
pub(crate) struct Activity {
    tx: mpsc::UnboundedSender<Change>,
    target: String,
    hidden: bool,
}

impl Drop for Activity {
    fn drop(&mut self) {
        let target = std::mem::take(&mut self.target);
        let _ = self.tx.send(if self.hidden {
            Change::Reveal(target)
        } else {
            Change::Finish(target)
        });
    }
}

impl Indicator {
    pub(crate) fn start(client: CdpClient, locale: &str) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let (stop, mut stopped) = watch::channel(false);
        let (done_tx, done) = watch::channel(false);
        let mut display = Display {
            world: format!("ollie-{}", uuid::Uuid::new_v4()),
            english: locale == "en-US",
            ..Display::default()
        };
        tokio::spawn(async move {
            // Stop takes priority even over a blocked renderer or a burst of calls.
            tokio::select! {
                biased;
                _ = stopped.changed() => (),
                _ = display.run(&client, rx) => (),
            }
            if client.is_alive() {
                let _ = timeout(COMMAND_TIMEOUT, display.clear(&client)).await;
                let _ = timeout(COMMAND_TIMEOUT, client.close()).await;
            }
            client.disconnect();
            let _ = done_tx.send(true);
        });
        Self { tx, stop, done }
    }

    pub(crate) fn select(&self, target: &str) {
        let _ = self.tx.send(Change::Select(target.to_owned()));
    }

    pub(crate) fn language(&self, locale: &str) {
        let _ = self.tx.send(Change::Language(locale == "en-US"));
    }

    pub(crate) fn closed(&self, target: &str) {
        let _ = self.tx.send(Change::Closed(target.to_owned()));
    }

    pub(crate) fn begin(&self, target: &str) -> Activity {
        let _ = self.tx.send(Change::Start(target.to_owned()));
        Activity {
            tx: self.tx.clone(),
            target: target.to_owned(),
            hidden: false,
        }
    }

    pub(crate) async fn hide(&self, target: &str) -> BrowserResult<Activity> {
        let guard = Activity {
            tx: self.tx.clone(),
            target: target.to_owned(),
            hidden: true,
        };
        let (tx, ack) = oneshot::channel();
        let _ = self.tx.send(Change::Hide(target.to_owned(), tx));
        let wait = Duration::from_secs(3);
        timeout(wait, ack)
            .await
            .map_err(|_| BrowserError::Timeout {
                context: "Hiding Chrome control indicator for screenshot".into(),
                timeout_ms: wait.as_millis() as u64,
            })?
            .map_err(|_| BrowserError::WebSocket("Chrome display session closed".into()))??;
        Ok(guard)
    }

    pub(crate) fn stopped(&self) -> bool {
        *self.stop.borrow()
    }

    pub(crate) fn stop(&self) {
        self.stop.send_replace(true);
    }

    pub(crate) async fn stop_and_wait(&self) {
        self.stop.send_replace(true);
        let mut done = self.done.clone();
        if *done.borrow() {
            return;
        }
        let _ = timeout(COMMAND_TIMEOUT * 3, done.changed()).await;
    }
}

#[derive(Default)]
struct Tab {
    session: Option<String>,
    active: usize,
    screenshots: usize,
    busy_until: Option<Instant>,
    on_hidden: Vec<oneshot::Sender<BrowserResult<()>>>,
}

impl Tab {
    async fn draw(
        &mut self,
        client: &CdpClient,
        id: &str,
        world: &str,
        en: bool,
        ttl: u64,
    ) -> BrowserResult<()> {
        if self.session.is_none() && ttl > 0 {
            // Bound attachment with COMMAND_TIMEOUT so a single slow or hung tab
            // never stalls Indicator::hide() for screenshots on healthy tabs.
            let sid =
                crate::session::attach_to_target_with_timeout(client, id, COMMAND_TIMEOUT).await?;
            self.session = Some(sid.clone());
            client
                .send_with_timeout("Page.enable", json!({}), Some(&sid), COMMAND_TIMEOUT)
                .await?;
        }
        let Some(sid) = &self.session else {
            return Ok(());
        };
        // Use a fresh frame/context pair across navigation and renderer swaps.
        // No page globals, user gesture, persistent scripts or iframe injection.
        let tree = client
            .send_with_timeout("Page.getFrameTree", json!({}), Some(sid), COMMAND_TIMEOUT)
            .await?;
        let frame = &tree["frameTree"]["frame"];
        let url = frame["url"].as_str().unwrap_or("");
        if !["http:", "https:", "file:", "data:text/html", "about:blank"]
            .iter()
            .any(|s| url.starts_with(s))
        {
            return Ok(());
        }
        let world = client
            .send_with_timeout(
                "Page.createIsolatedWorld",
                json!({"frameId":frame["id"],"worldName":world}),
                Some(sid),
                COMMAND_TIMEOUT,
            )
            .await?;
        // Never fall back to evaluating in the page's main world.
        let context = world["executionContextId"]
            .as_i64()
            .ok_or_else(|| BrowserError::JsEvaluation("No isolated Chrome context".into()))?;
        let busy = self.active > 0 || self.busy_until.is_some_and(|t| t > Instant::now());
        let args = (
            std::process::id(),
            busy,
            self.screenshots > 0,
            if en { "en" } else { "zh" },
            ttl,
        );
        let expression = format!("({SCRIPT})(...{})", json!(args));
        let result = client
            .send_with_timeout(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "contextId": context,
                    "silent": true,
                    "returnByValue": true,
                }),
                Some(sid),
                COMMAND_TIMEOUT,
            )
            .await?;
        if result.get("exceptionDetails").is_some() {
            return Err(BrowserError::JsEvaluation(
                "Chrome control indicator unavailable".into(),
            ));
        }
        Ok(())
    }

    async fn remove(mut self, client: &CdpClient, id: &str, world: &str) {
        let _ = self.draw(client, id, world, false, 0).await;
        if let Some(sid) = self.session.take() {
            let _ = client
                .send_with_timeout(
                    "Target.detachFromTarget",
                    json!({"sessionId":sid}),
                    None,
                    COMMAND_TIMEOUT,
                )
                .await;
        }
    }
}

// Keep the last targeted page marked between calls. In parallel turns, retain
// each additional page for as long as a tool is running there.
#[derive(Default)]
struct Display {
    world: String,
    english: bool,
    selected: Option<String>,
    current: Option<String>,
    tabs: HashMap<String, Tab>,
}

impl Display {
    fn update(&mut self, change: Change) {
        match change {
            Change::Refresh => (),
            Change::Select(id) => {
                self.selected = Some(id.clone());
                self.current = Some(id);
            }
            Change::Language(english) => self.english = english,
            Change::Start(id) => {
                self.tabs.entry(id.clone()).or_default().active += 1;
                self.current = Some(id);
            }
            Change::Finish(id) => {
                if let Some(tab) = self.tabs.get_mut(&id) {
                    tab.active = tab.active.saturating_sub(1);
                    // Make even a very short click visible.
                    tab.busy_until = Some(Instant::now() + Duration::from_millis(1200));
                }
            }
            Change::Hide(id, tx) => {
                let tab = self.tabs.entry(id).or_default();
                tab.screenshots += 1;
                tab.on_hidden.push(tx);
            }
            Change::Reveal(id) => {
                if let Some(tab) = self.tabs.get_mut(&id) {
                    tab.screenshots = tab.screenshots.saturating_sub(1);
                }
            }
            Change::Closed(id) => {
                self.tabs.remove(&id);
                if self.selected.as_ref() == Some(&id) {
                    self.selected = None;
                }
                if self.current.as_ref() == Some(&id) {
                    self.current.clone_from(&self.selected);
                }
            }
        }
    }

    fn event(&self, event: crate::CdpEvent) -> Option<Change> {
        match event.method.as_str() {
            "Target.detachedFromTarget" => {
                let session = event.params["sessionId"].as_str()?;
                self.tabs
                    .iter()
                    .find(|(_, t)| t.session.as_deref() == Some(session))
                    .map(|(id, _)| Change::Closed(id.clone()))
            }
            "Page.domContentEventFired"
                if self.tabs.values().any(|t| t.session == event.session_id) =>
            {
                Some(Change::Refresh)
            }
            _ => None,
        }
    }

    async fn run(&mut self, client: &CdpClient, mut rx: mpsc::UnboundedReceiver<Change>) {
        let mut events = client.subscribe_events();
        let mut next = Instant::now() + RENEW;
        while client.is_alive() {
            let change = tokio::select! {
                change = rx.recv() => match change { Some(c) => c, None => break },
                event = events.recv() => match event {
                    Ok(e) => match self.event(e) { Some(c) => c, None => continue },
                    Err(broadcast::error::RecvError::Lagged(_)) => Change::Refresh,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                _ = tokio::time::sleep_until(next) => Change::Refresh,
            };
            self.update(change);
            // Coalesce rapid tool calls and concurrent screenshot requests.
            while let Ok(change) = rx.try_recv() {
                self.update(change);
            }
            next = self.render(client).await;
        }
    }

    async fn render(&mut self, client: &CdpClient) -> Instant {
        if let Some(id) = &self.current {
            self.tabs.entry(id.clone()).or_default();
        }
        let now = Instant::now();
        let mut next = now + RENEW;
        let mut retired = Vec::new();
        for (id, tab) in &mut self.tabs {
            if Some(id) != self.current.as_ref() && tab.active == 0 && tab.screenshots == 0 {
                retired.push(id.clone());
                continue;
            }
            if let Some(until) = tab.busy_until.filter(|t| *t > now) {
                next = next.min(until);
            }
            // A closing tab or navigation can race a render. Retry at renewal,
            // but never acknowledge a screenshot until the badge is hidden.
            let drawn = tab
                .draw(client, id, &self.world, self.english, TTL_MS)
                .await;
            for ack in tab.on_hidden.drain(..) {
                let _ = ack.send(drawn.as_ref().map(|_| ()).map_err(|_| {
                    BrowserError::JsEvaluation("Could not hide Chrome control indicator".into())
                }));
            }
            if drawn.is_err() && tab.session.is_none() {
                // A target closed before attachment has no detach event.
                retired.push(id.clone());
            }
        }
        for id in retired {
            if let Some(tab) = self.tabs.remove(&id) {
                tab.remove(client, &id, &self.world).await;
            }
            if self.current.as_ref() == Some(&id) {
                self.update(Change::Closed(id));
            }
        }
        next
    }

    async fn clear(&mut self, client: &CdpClient) {
        for (id, tab) in self.tabs.drain() {
            tab.remove(client, &id, &self.world).await;
        }
    }
}

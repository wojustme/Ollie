//! Multiplexed async Chrome DevTools Protocol (CDP) client over [`crate::ws::WsStream`].

use crate::chrome_indicator::Indicator;
use crate::error::{BrowserError, BrowserResult};
use crate::ws::{WsIncoming, WsReader, WsStream, WsWriter};
use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, oneshot, Mutex as AsyncMutex};
use tokio::task::AbortHandle;
use tracing::{debug, trace, warn};

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CONSOLE_MESSAGES_PER_SESSION: usize = 200;
const MAX_TRACKED_CONSOLE_SESSIONS: usize = 64;
const EVENT_CHANNEL_CAPACITY: usize = 256;

/// A captured browser console log, warning, error, or uncaught exception.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleMessage {
    pub level: String,
    pub text: String,
    pub source: Option<String>,
    pub url: Option<String>,
    pub line: Option<i64>,
    pub column: Option<i64>,
    pub timestamp_ms: i64,
}

/// A CDP notification event emitted by the browser or an attached target session.
#[derive(Debug, Clone)]
pub struct CdpEvent {
    pub method: String,
    pub session_id: Option<String>,
    pub params: Value,
}

enum CdpTransport {
    WebSocket(AsyncMutex<WsWriter>),
    Channel(Mutex<Option<mpsc::Sender<String>>>),
}

impl CdpTransport {
    async fn send_text(&self, text: &str) -> BrowserResult<()> {
        match self {
            Self::WebSocket(writer) => {
                let mut writer = writer.lock().await;
                writer.send_text(text).await
            }
            Self::Channel(tx_lock) => {
                let tx = tx_lock.lock().clone().ok_or_else(|| {
                    BrowserError::WebSocket("CDP channel transport is closed".into())
                })?;
                tx.send(text.to_string()).await.map_err(|_| {
                    BrowserError::WebSocket("CDP channel transport is closed".into())
                })
            }
        }
    }

    async fn send_pong(&self, payload: &[u8]) -> BrowserResult<()> {
        match self {
            Self::WebSocket(writer) => {
                let mut writer = writer.lock().await;
                writer.send_pong(payload).await
            }
            Self::Channel(_) => Ok(()),
        }
    }

    async fn send_close(&self, code: Option<u16>, reason: &str) -> BrowserResult<()> {
        match self {
            Self::WebSocket(writer) => {
                let mut writer = writer.lock().await;
                writer.send_close(code, reason).await
            }
            Self::Channel(tx_lock) => {
                tx_lock.lock().take();
                Ok(())
            }
        }
    }

    fn close_channel_sync(&self) {
        if let Self::Channel(tx_lock) = self {
            tx_lock.lock().take();
        }
    }
}

struct CdpClientInner {
    ws_url: String,
    next_id: AtomicU64,
    alive: AtomicBool,
    transport: CdpTransport,
    pending: Mutex<HashMap<u64, oneshot::Sender<BrowserResult<Value>>>>,
    console_buffers: Mutex<HashMap<String, VecDeque<ConsoleMessage>>>,
    events_tx: broadcast::Sender<CdpEvent>,
    reader_abort: Mutex<Option<AbortHandle>>,
}

impl Drop for CdpClientInner {
    fn drop(&mut self) {
        if let Some(handle) = self.reader_abort.lock().take() {
            handle.abort();
        }
    }
}

/// Thread-safe, cheaply cloneable multiplexed CDP client with background reader loop.
#[derive(Clone)]
pub struct CdpClient {
    inner: Arc<CdpClientInner>,
    pub(crate) indicator: Option<Arc<Indicator>>,
}

impl CdpClient {
    /// Connect to a CDP WebSocket endpoint using the default 10s connect timeout.
    pub async fn connect(ws_url: &str) -> BrowserResult<Self> {
        Self::connect_with_timeout(ws_url, DEFAULT_CONNECT_TIMEOUT).await
    }

    /// Connect to a CDP WebSocket endpoint with an explicit connect timeout.
    pub async fn connect_with_timeout(ws_url: &str, timeout: Duration) -> BrowserResult<Self> {
        let ws = WsStream::connect(ws_url, timeout).await?;
        let (reader, writer) = ws.into_split();
        let (events_tx, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);

        let inner = Arc::new(CdpClientInner {
            ws_url: ws_url.to_string(),
            next_id: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            transport: CdpTransport::WebSocket(AsyncMutex::new(writer)),
            pending: Mutex::new(HashMap::new()),
            console_buffers: Mutex::new(HashMap::new()),
            events_tx,
            reader_abort: Mutex::new(None),
        });

        let reader_inner = Arc::clone(&inner);
        let join = tokio::spawn(async move {
            cdp_reader_loop(reader, reader_inner).await;
        });
        *inner.reader_abort.lock() = Some(join.abort_handle());

        Ok(Self {
            inner,
            indicator: None,
        })
    }

    /// Construct a multiplexed CDP client backed by arbitrary async JSON-text channels
    /// (for example, the Ollie Chrome Extension Native Messaging bridge).
    pub fn from_channels(
        label: String,
        outgoing_tx: mpsc::Sender<String>,
        incoming_rx: mpsc::Receiver<String>,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);

        let inner = Arc::new(CdpClientInner {
            ws_url: label,
            next_id: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            transport: CdpTransport::Channel(Mutex::new(Some(outgoing_tx))),
            pending: Mutex::new(HashMap::new()),
            console_buffers: Mutex::new(HashMap::new()),
            events_tx,
            reader_abort: Mutex::new(None),
        });

        let reader_inner = Arc::clone(&inner);
        let join = tokio::spawn(async move {
            cdp_channel_reader_loop(incoming_rx, reader_inner).await;
        });
        *inner.reader_abort.lock() = Some(join.abort_handle());

        Self {
            inner,
            indicator: None,
        }
    }

    /// Only for the desktop's explicitly approved "current Chrome" connection.
    /// The display worker gets a private handle without a recursive indicator.
    pub fn with_control_indicator(mut self, locale: &str) -> Self {
        if self.indicator.is_none() {
            self.indicator = Some(Arc::new(Indicator::start(self.clone(), locale)));
        }
        self
    }

    pub fn indicate_tab(&self, id: &str) {
        if let Some(indicator) = &self.indicator {
            indicator.select(id);
        }
    }

    pub fn set_indicator_locale(&self, locale: &str) {
        if let Some(indicator) = &self.indicator {
            indicator.language(locale);
        }
    }

    /// Return the WebSocket debugger URL this client is connected to.
    pub fn ws_url(&self) -> &str {
        &self.inner.ws_url
    }

    /// Return whether the underlying CDP WebSocket reader is still alive.
    pub fn is_alive(&self) -> bool {
        self.inner.alive.load(Ordering::SeqCst)
            && !self.indicator.as_ref().is_some_and(|i| i.stopped())
    }

    /// Send a CDP command using the default 30s timeout.
    pub async fn send(
        &self,
        method: &str,
        params: Value,
        session_id: Option<&str>,
    ) -> BrowserResult<Value> {
        self.send_with_timeout(method, params, session_id, DEFAULT_COMMAND_TIMEOUT)
            .await
    }

    /// Send a CDP command with an explicit response timeout.
    pub async fn send_with_timeout(
        &self,
        method: &str,
        params: Value,
        session_id: Option<&str>,
        timeout: Duration,
    ) -> BrowserResult<Value> {
        if !self.is_alive() {
            return Err(BrowserError::WebSocket(
                "CDP WebSocket connection is closed".into(),
            ));
        }

        let id = self.inner.next_id.fetch_add(1, Ordering::SeqCst);
        let mut payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        if let Some(sid) = session_id {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("sessionId".to_string(), Value::String(sid.to_string()));
            }
        }
        let serialized = serde_json::to_string(&payload)?;

        let (tx, rx) = oneshot::channel();
        self.inner.pending.lock().insert(id, tx);

        let write_result = match &self.inner.transport {
            CdpTransport::WebSocket(writer) => {
                let mut writer = writer.lock().await;
                if !self.is_alive() {
                    self.inner.pending.lock().remove(&id);
                    return Err(BrowserError::WebSocket(
                        "CDP WebSocket connection is closed".into(),
                    ));
                }
                writer.send_text(&serialized).await
            }
            CdpTransport::Channel(_) => {
                if !self.is_alive() {
                    self.inner.pending.lock().remove(&id);
                    return Err(BrowserError::WebSocket(
                        "CDP channel transport is closed".into(),
                    ));
                }
                self.inner.transport.send_text(&serialized).await
            }
        };

        if let Err(err) = write_result {
            self.inner.pending.lock().remove(&id);
            self.inner.alive.store(false, Ordering::SeqCst);
            self.inner.transport.close_channel_sync();
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(BrowserError::WebSocket(format!(
                "CDP connection closed while waiting for response to '{method}'"
            ))),
            Err(_) => {
                self.inner.pending.lock().remove(&id);
                Err(BrowserError::Timeout {
                    context: format!("CDP command '{method}'"),
                    timeout_ms: timeout.as_millis() as u64,
                })
            }
        }
    }

    /// Subscribe to the broadcast stream of incoming CDP events.
    pub fn subscribe_events(&self) -> broadcast::Receiver<CdpEvent> {
        self.inner.events_tx.subscribe()
    }

    /// Return recent captured console/exception messages for `session_id` (most recent last).
    pub fn console_messages(&self, session_id: &str, limit: Option<usize>) -> Vec<ConsoleMessage> {
        let buffers = self.inner.console_buffers.lock();
        let Some(queue) = buffers.get(session_id) else {
            return Vec::new();
        };
        match limit {
            Some(0) => Vec::new(),
            Some(max) if queue.len() > max => {
                queue.iter().skip(queue.len() - max).cloned().collect()
            }
            _ => queue.iter().cloned().collect(),
        }
    }

    /// Clear captured console/exception messages for a specific `session_id`.
    pub fn clear_console_messages(&self, session_id: &str) {
        self.inner.console_buffers.lock().remove(session_id);
    }

    /// Gracefully close the underlying transport and stop the background reader.
    pub async fn close(&self) {
        self.inner.alive.store(false, Ordering::SeqCst);
        let _ = self
            .inner
            .transport
            .send_close(Some(1000), "client closing")
            .await;
        self.disconnect();
    }

    /// Immediately revoke all shared handles, including on synchronous settings changes.
    pub fn disconnect(&self) {
        // Reject new tool commands synchronously. The private display worker
        // can still remove its own badge before closing the socket.
        if let Some(indicator) = &self.indicator {
            indicator.stop();
            return;
        }
        self.inner.alive.store(false, Ordering::SeqCst);
        self.inner.transport.close_channel_sync();
        if let Some(handle) = self.inner.reader_abort.lock().take() {
            handle.abort();
        }
        fail_all_pending(&self.inner, "CDP client closed");
    }
}

async fn cdp_channel_reader_loop(mut rx: mpsc::Receiver<String>, inner: Arc<CdpClientInner>) {
    while let Some(text) = rx.recv().await {
        handle_cdp_json_message(&inner, &text);
    }
    inner.alive.store(false, Ordering::SeqCst);
    inner.transport.close_channel_sync();
    fail_all_pending(&inner, "CDP channel closed");
}

async fn cdp_reader_loop(mut reader: WsReader, inner: Arc<CdpClientInner>) {
    let reason = loop {
        match reader.read_event().await {
            Ok(Some(WsIncoming::Text(text))) => {
                handle_cdp_json_message(&inner, &text);
            }
            Ok(Some(WsIncoming::Binary(_))) => {
                trace!("Ignoring unexpected binary WebSocket frame on CDP channel");
            }
            Ok(Some(WsIncoming::Ping(payload))) => {
                if let Err(err) = inner.transport.send_pong(&payload).await {
                    break format!("Failed sending Pong on CDP channel: {err}");
                }
            }
            Ok(Some(WsIncoming::Pong(_))) => {}
            Ok(Some(WsIncoming::Close(code, close_reason))) => {
                debug!(?code, close_reason, "CDP peer closed WebSocket connection");
                let _ = inner
                    .transport
                    .send_close(code.or(Some(1000)), "")
                    .await;
                break "CDP peer closed connection".to_string();
            }
            Ok(None) => {
                break "CDP WebSocket reached EOF".to_string();
            }
            Err(err) => {
                warn!("CDP WebSocket read error: {err}");
                break format!("CDP WebSocket read error: {err}");
            }
        }
    };

    inner.alive.store(false, Ordering::SeqCst);
    fail_all_pending(&inner, &reason);
}

fn fail_all_pending(inner: &CdpClientInner, reason: &str) {
    let drained: Vec<(u64, oneshot::Sender<BrowserResult<Value>>)> =
        inner.pending.lock().drain().collect();
    for (_id, tx) in drained {
        let _ = tx.send(Err(BrowserError::WebSocket(reason.to_string())));
    }
}

fn handle_cdp_json_message(inner: &CdpClientInner, text: &str) {
    let msg: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(err) => {
            warn!("Failed to parse incoming CDP JSON message: {err}");
            return;
        }
    };

    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
        if let Some(tx) = inner.pending.lock().remove(&id) {
            if let Some(err_obj) = msg.get("error") {
                let code = err_obj.get("code").and_then(Value::as_i64).unwrap_or(-1);
                let message = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown CDP error")
                    .to_string();
                let _ = tx.send(Err(BrowserError::Cdp { code, message }));
            } else {
                let result = msg.get("result").cloned().unwrap_or_else(|| json!({}));
                let _ = tx.send(Ok(result));
            }
        }
        return;
    }

    if let Some(method) = msg.get("method").and_then(Value::as_str) {
        let session_id = msg
            .get("sessionId")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        if method == "Target.detachedFromTarget" {
            if let Some(detached_sid) = params.get("sessionId").and_then(Value::as_str) {
                inner.console_buffers.lock().remove(detached_sid);
            }
        } else if let Some(console_msg) = parse_console_event(method, &params) {
            let key = session_id.clone().unwrap_or_default();
            push_console_message(&inner.console_buffers, key, console_msg);
        }

        let _ = inner.events_tx.send(CdpEvent {
            method: method.to_string(),
            session_id,
            params,
        });
    }
}

fn push_console_message(
    buffers: &Mutex<HashMap<String, VecDeque<ConsoleMessage>>>,
    session_key: String,
    msg: ConsoleMessage,
) {
    let mut map = buffers.lock();
    if !map.contains_key(&session_key) && map.len() >= MAX_TRACKED_CONSOLE_SESSIONS {
        if let Some(first_key) = map.keys().next().cloned() {
            map.remove(&first_key);
        }
    }
    let queue = map.entry(session_key).or_default();
    if queue.len() >= MAX_CONSOLE_MESSAGES_PER_SESSION {
        queue.pop_front();
    }
    queue.push_back(msg);
}

pub(crate) fn parse_console_event(method: &str, params: &Value) -> Option<ConsoleMessage> {
    match method {
        "Runtime.consoleAPICalled" => {
            let raw_level = params.get("type").and_then(Value::as_str).unwrap_or("log");
            let level = normalize_console_level(raw_level);
            let args = params
                .get("args")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(format_remote_object)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();

            let top_frame = params
                .get("stackTrace")
                .and_then(|s| s.get("callFrames"))
                .and_then(Value::as_array)
                .and_then(|frames| frames.first());

            let url = top_frame
                .and_then(|f| f.get("url"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let line = top_frame
                .and_then(|f| f.get("lineNumber"))
                .and_then(Value::as_i64);
            let column = top_frame
                .and_then(|f| f.get("columnNumber"))
                .and_then(Value::as_i64);

            Some(ConsoleMessage {
                level,
                text: args,
                source: Some("console-api".to_string()),
                url,
                line,
                column,
                timestamp_ms: normalize_timestamp_ms(params.get("timestamp")),
            })
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails")?;
            let base_text = details
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("Uncaught exception");
            let exc_desc = details
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(Value::as_str);

            let text = match exc_desc {
                Some(desc) if !desc.is_empty() => {
                    if desc.contains(base_text) {
                        desc.to_string()
                    } else {
                        format!("{base_text}: {desc}")
                    }
                }
                _ => base_text.to_string(),
            };

            let url = details
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let line = details.get("lineNumber").and_then(Value::as_i64);
            let column = details.get("columnNumber").and_then(Value::as_i64);

            Some(ConsoleMessage {
                level: "error".to_string(),
                text,
                source: Some("exception".to_string()),
                url,
                line,
                column,
                timestamp_ms: normalize_timestamp_ms(params.get("timestamp")),
            })
        }
        "Log.entryAdded" => {
            let entry = params.get("entry")?;
            let raw_level = entry.get("level").and_then(Value::as_str).unwrap_or("info");
            let text = entry
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let source = entry
                .get("source")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let url = entry
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let line = entry.get("lineNumber").and_then(Value::as_i64);

            Some(ConsoleMessage {
                level: normalize_console_level(raw_level),
                text,
                source,
                url,
                line,
                column: None,
                timestamp_ms: normalize_timestamp_ms(entry.get("timestamp")),
            })
        }
        _ => None,
    }
}

fn normalize_console_level(level: &str) -> String {
    match level.to_ascii_lowercase().as_str() {
        "warning" => "warn".to_string(),
        "verbose" => "debug".to_string(),
        other => other.to_string(),
    }
}

fn normalize_timestamp_ms(val: Option<&Value>) -> i64 {
    if let Some(ts) = val.and_then(Value::as_f64) {
        if ts > 1_000_000_000_000.0 {
            return ts as i64;
        }
        if ts > 1_000_000_000.0 {
            return (ts * 1000.0) as i64;
        }
    }
    Utc::now().timestamp_millis()
}

fn format_remote_object(obj: &Value) -> String {
    if let Some(val) = obj.get("value") {
        if let Some(s) = val.as_str() {
            return s.to_string();
        }
        return val.to_string();
    }
    if let Some(unser) = obj.get("unserializableValue").and_then(Value::as_str) {
        return unser.to_string();
    }
    if let Some(desc) = obj.get("description").and_then(Value::as_str) {
        return desc.to_string();
    }
    if let Some(preview) = obj.get("preview") {
        if let Some(props) = preview.get("properties").and_then(Value::as_array) {
            let pairs: Vec<String> = props
                .iter()
                .filter_map(|p| {
                    let k = p.get("name")?.as_str()?;
                    let v = p.get("value").and_then(Value::as_str).unwrap_or("...");
                    Some(format!("{k}: {v}"))
                })
                .collect();
            if !pairs.is_empty() {
                return format!("{{ {} }}", pairs.join(", "));
            }
        }
    }
    obj.get("type")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_console_api_and_exception_events() {
        let console_params = json!({
            "type": "warning",
            "args": [
                { "type": "string", "value": "hello" },
                { "type": "number", "value": 42 }
            ],
            "timestamp": 1735123456789.0,
            "stackTrace": {
                "callFrames": [{ "url": "https://example.com/app.js", "lineNumber": 12, "columnNumber": 4 }]
            }
        });
        let parsed = parse_console_event("Runtime.consoleAPICalled", &console_params).unwrap();
        assert_eq!(parsed.level, "warn");
        assert_eq!(parsed.text, "hello 42");
        assert_eq!(parsed.url.as_deref(), Some("https://example.com/app.js"));
        assert_eq!(parsed.line, Some(12));
        assert_eq!(parsed.column, Some(4));

        let exc_params = json!({
            "timestamp": 1735123456999.0,
            "exceptionDetails": {
                "text": "Uncaught",
                "lineNumber": 99,
                "columnNumber": 3,
                "url": "https://example.com/app.js",
                "exception": { "description": "TypeError: foo is not a function" }
            }
        });
        let parsed_exc = parse_console_event("Runtime.exceptionThrown", &exc_params).unwrap();
        assert_eq!(parsed_exc.level, "error");
        assert_eq!(parsed_exc.source.as_deref(), Some("exception"));
        assert!(parsed_exc.text.contains("TypeError: foo is not a function"));
    }

    #[test]
    fn console_ring_buffer_is_bounded() {
        let map = Mutex::new(HashMap::new());
        for i in 0..(MAX_CONSOLE_MESSAGES_PER_SESSION + 25) {
            push_console_message(
                &map,
                "sess-1".to_string(),
                ConsoleMessage {
                    level: "log".to_string(),
                    text: format!("msg-{i}"),
                    source: None,
                    url: None,
                    line: None,
                    column: None,
                    timestamp_ms: i as i64,
                },
            );
        }
        let guard = map.lock();
        let q = guard.get("sess-1").unwrap();
        assert_eq!(q.len(), MAX_CONSOLE_MESSAGES_PER_SESSION);
        assert_eq!(q.front().unwrap().text, "msg-25");
        assert_eq!(
            q.back().unwrap().text,
            format!("msg-{}", MAX_CONSOLE_MESSAGES_PER_SESSION + 24)
        );
    }

    #[tokio::test]
    async fn channel_transport_handles_rpc_events_console_and_disconnect() {
        let (out_tx, mut out_rx) = mpsc::channel::<String>(16);
        let (in_tx, in_rx) = mpsc::channel::<String>(16);

        let client = CdpClient::from_channels(
            "extension://com.ollie.browser_bridge".into(),
            out_tx,
            in_rx,
        );
        assert!(client.is_alive());
        assert_eq!(client.ws_url(), "extension://com.ollie.browser_bridge");

        let mut events = client.subscribe_events();

        // Simulate peer handling commands + emitting console event.
        let peer = tokio::spawn(async move {
            // 1. Success response
            let req1: Value = serde_json::from_str(&out_rx.recv().await.unwrap()).unwrap();
            assert_eq!(req1["method"], "Target.getTargets");
            let id1 = req1["id"].as_u64().unwrap();
            in_tx
                .send(
                    json!({
                        "id": id1,
                        "result": { "targetInfos": [{ "targetId": "tab-1", "type": "page" }] }
                    })
                    .to_string(),
                )
                .await
                .unwrap();

            // Emit a console event on session "ext-sess-1"
            in_tx
                .send(
                    json!({
                        "method": "Runtime.consoleAPICalled",
                        "sessionId": "ext-sess-1",
                        "params": {
                            "type": "log",
                            "args": [{ "type": "string", "value": "bridge ok" }],
                            "timestamp": 1735123456789.0
                        }
                    })
                    .to_string(),
                )
                .await
                .unwrap();

            // 2. CDP error response
            let req2: Value = serde_json::from_str(&out_rx.recv().await.unwrap()).unwrap();
            assert_eq!(req2["method"], "Page.navigate");
            assert_eq!(req2["sessionId"], "ext-sess-1");
            let id2 = req2["id"].as_u64().unwrap();
            in_tx
                .send(
                    json!({
                        "id": id2,
                        "error": { "code": -32000, "message": "Cannot navigate internal page" }
                    })
                    .to_string(),
                )
                .await
                .unwrap();

            // 3. Receive third command and drop in_tx to simulate peer disconnect.
            let _req3 = out_rx.recv().await.unwrap();
            drop(in_tx);
        });

        let res1 = client.send("Target.getTargets", json!({}), None).await.unwrap();
        assert_eq!(res1["targetInfos"][0]["targetId"], "tab-1");

        let ev = events.recv().await.unwrap();
        assert_eq!(ev.method, "Runtime.consoleAPICalled");
        assert_eq!(ev.session_id.as_deref(), Some("ext-sess-1"));

        let console = client.console_messages("ext-sess-1", None);
        assert_eq!(console.len(), 1);
        assert_eq!(console[0].text, "bridge ok");

        let err2 = client
            .send(
                "Page.navigate",
                json!({ "url": "chrome://settings" }),
                Some("ext-sess-1"),
            )
            .await
            .unwrap_err();
        assert!(matches!(err2, BrowserError::Cdp { code: -32000, .. }));

        // Pending command fails cleanly when peer drops incoming channel.
        let err3 = client
            .send("Runtime.evaluate", json!({}), Some("ext-sess-1"))
            .await
            .unwrap_err();
        assert!(matches!(err3, BrowserError::WebSocket(_)));
        peer.await.unwrap();
        assert!(!client.is_alive());

        // Synchronous disconnect on a fresh client closes outgoing channel immediately.
        let (out_tx2, mut out_rx2) = mpsc::channel::<String>(4);
        let (_in_tx2, in_rx2) = mpsc::channel::<String>(4);
        let client2 = CdpClient::from_channels("extension://test".into(), out_tx2, in_rx2);
        client2.disconnect();
        assert!(!client2.is_alive());
        assert!(out_rx2.recv().await.is_none());
    }
}

//! High-level CDP browser actions: navigation, mouse/keyboard input, form fill,
//! select options, scrolling, waiting, JavaScript evaluation, and PNG screenshots.

use crate::cdp::CdpClient;
use crate::error::{BrowserError, BrowserResult};
use crate::launcher::BrowserRuntimeStatus;
use crate::snapshot::ElementRefInfo;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};
use url::Url;
use uuid::Uuid;

/// Hard upper bound for `wait_for` timeouts (30 seconds).
pub const MAX_WAIT_FOR_TIMEOUT_MS: u64 = 30_000;
/// Default `wait_for` timeout when not specified by the caller (10 seconds).
pub const DEFAULT_WAIT_FOR_TIMEOUT_MS: u64 = 10_000;
/// Maximum number of retained browser screenshots in the screenshots directory.
pub const DEFAULT_SCREENSHOT_MAX_COUNT: usize = 100;
/// Maximum retention age for captured browser screenshots (24 hours).
pub const DEFAULT_SCREENSHOT_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// Summary of an open browser page tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub target_id: String,
    pub title: String,
    pub url: String,
    pub active: bool,
}

/// Combined browser runtime status plus currently active tab (if connected).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatusInfo {
    #[serde(flatten)]
    pub runtime: BrowserRuntimeStatus,
    pub active_tab: Option<TabInfo>,
}

/// Result of a PNG screenshot capture.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotResult {
    pub path: PathBuf,
    pub png_base64: String,
    pub width: u32,
    pub height: u32,
}

/// Result of a page navigation action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationResult {
    pub url: String,
    pub title: String,
    pub target_id: String,
}

/// Result of selecting an `<option>` inside a `<select>` element.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedOption {
    pub value: String,
    pub label: String,
}

/// Viewport and container scroll position returned after scrolling.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollPosition {
    pub scroll_x: f64,
    pub scroll_y: f64,
    pub scroll_width: f64,
    pub scroll_height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
}

/// Target for [`crate::BrowserManager::navigate`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavigateTarget {
    Url(String),
    Back,
    Forward,
    Reload,
}

impl NavigateTarget {
    /// Parse a string into a [`NavigateTarget`]: accepts `"back"`, `"forward"`, `"reload"`, or a URL.
    pub fn parse(raw: &str) -> BrowserResult<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(BrowserError::InvalidArgument(
                "Navigation target must not be empty".into(),
            ));
        }
        match trimmed.to_ascii_lowercase().as_str() {
            "back" => Ok(Self::Back),
            "forward" => Ok(Self::Forward),
            "reload" | "refresh" => Ok(Self::Reload),
            _ => Ok(Self::Url(normalize_navigation_url(trimmed)?)),
        }
    }
}

/// Normalize and validate a navigation URL, rejecting unsafe `javascript:` URLs.
pub fn normalize_navigation_url(raw: &str) -> BrowserResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BrowserError::InvalidUrl {
            url: raw.to_string(),
            reason: "URL is empty".into(),
        });
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("javascript:") || lower.starts_with("vbscript:") {
        return Err(BrowserError::InvalidUrl {
            url: raw.to_string(),
            reason: "Script URLs are not allowed for navigation; use evaluate_js instead".into(),
        });
    }

    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("about:")
        || lower.starts_with("data:")
        || lower.starts_with("file://")
    {
        // Validate standard URLs (allow `data:` and `about:` verbatim after basic parse check)
        Url::parse(trimmed).map_err(|err| BrowserError::InvalidUrl {
            url: raw.to_string(),
            reason: err.to_string(),
        })?;
        return Ok(trimmed.to_string());
    }

    // Bare hostname or localhost:port convenience normalization.
    let candidate = if lower.starts_with("localhost")
        || lower.starts_with("127.0.0.1")
        || lower.starts_with("[::1]")
    {
        format!("http://{trimmed}")
    } else if !trimmed.contains("://") && !trimmed.contains(' ') {
        format!("https://{trimmed}")
    } else {
        trimmed.to_string()
    };

    let parsed = Url::parse(&candidate).map_err(|err| BrowserError::InvalidUrl {
        url: raw.to_string(),
        reason: err.to_string(),
    })?;
    Ok(parsed.to_string())
}

/// Reference to a target DOM element via either a snapshot ref (`"e1"`) or a CSS selector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ElementTarget {
    Ref(String),
    Selector(String),
}

impl ElementTarget {
    pub fn from_ref(r#ref: impl Into<String>) -> Self {
        Self::Ref(r#ref.into())
    }

    pub fn from_selector(selector: impl Into<String>) -> Self {
        Self::Selector(selector.into())
    }

    /// Construct from optional `ref` and `selector` parameters (preferring `ref` if both are present).
    pub fn from_optional(r#ref: Option<&str>, selector: Option<&str>) -> BrowserResult<Self> {
        if let Some(r) = r#ref.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(Self::Ref(r.to_string()));
        }
        if let Some(s) = selector.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(Self::Selector(s.to_string()));
        }
        Err(BrowserError::InvalidArgument(
            "Either 'ref' (e.g. \"e1\") or 'selector' (CSS selector) must be provided".into(),
        ))
    }
}

/// Mouse button for [`crate::BrowserManager::click`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MouseButton {
    #[default]
    Left,
    Right,
    Middle,
}

impl MouseButton {
    pub fn parse(raw: &str) -> BrowserResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "left" | "primary" => Ok(Self::Left),
            "right" | "secondary" => Ok(Self::Right),
            "middle" | "auxiliary" => Ok(Self::Middle),
            other => Err(BrowserError::InvalidArgument(format!(
                "Unsupported mouse button '{other}' (expected left, right, or middle)"
            ))),
        }
    }

    fn cdp_name(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Middle => "middle",
        }
    }

    fn cdp_buttons_mask(self) -> u32 {
        match self {
            Self::Left => 1,
            Self::Right => 2,
            Self::Middle => 4,
        }
    }
}

/// Scroll direction for [`crate::BrowserManager::scroll`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
    Top,
    Bottom,
}

impl ScrollDirection {
    pub fn parse(raw: &str) -> BrowserResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "up" => Ok(Self::Up),
            "down" => Ok(Self::Down),
            "left" => Ok(Self::Left),
            "right" => Ok(Self::Right),
            "top" => Ok(Self::Top),
            "bottom" => Ok(Self::Bottom),
            other => Err(BrowserError::InvalidArgument(format!(
                "Unsupported scroll direction '{other}' (expected up, down, left, right, top, or bottom)"
            ))),
        }
    }
}

/// Parsed keyboard event parameters for CDP `Input.dispatchKeyEvent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedKey {
    pub key: String,
    pub code: String,
    pub windows_virtual_key_code: i64,
    pub text: Option<String>,
    pub modifiers: i64,
    pub modifier_keys: Vec<ModifierKey>,
    pub commands: Vec<&'static str>,
}

/// Individual modifier key held during a keyboard chord.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModifierKey {
    pub bit: i64,
    pub key: &'static str,
    pub code: &'static str,
    pub vk: i64,
}

const MOD_ALT: ModifierKey = ModifierKey {
    bit: 1,
    key: "Alt",
    code: "AltLeft",
    vk: 18,
};
const MOD_CONTROL: ModifierKey = ModifierKey {
    bit: 2,
    key: "Control",
    code: "ControlLeft",
    vk: 17,
};
const MOD_META: ModifierKey = ModifierKey {
    bit: 4,
    key: "Meta",
    code: "MetaLeft",
    vk: 91,
};
const MOD_SHIFT: ModifierKey = ModifierKey {
    bit: 8,
    key: "Shift",
    code: "ShiftLeft",
    vk: 16,
};

/// Parse a key or chord specification such as `"Enter"`, `"Escape"`, `"Tab"`, `"ArrowDown"`,
/// `"Control+a"`, `"Meta+a"`, `"Ctrl+Shift+Z"`, or `"+"` into CDP key parameters.
pub fn parse_key_spec(spec: &str) -> BrowserResult<ParsedKey> {
    if spec.is_empty() {
        return Err(BrowserError::InvalidArgument(
            "Key specification must not be empty".into(),
        ));
    }

    // Special case: literal "+" or " "
    if spec == "+" {
        return Ok(ParsedKey {
            key: "+".to_string(),
            code: "Equal".to_string(),
            windows_virtual_key_code: 187,
            text: Some("+".to_string()),
            modifiers: 0,
            modifier_keys: Vec::new(),
            commands: Vec::new(),
        });
    }
    if spec == " " {
        return Ok(ParsedKey {
            key: " ".to_string(),
            code: "Space".to_string(),
            windows_virtual_key_code: 32,
            text: Some(" ".to_string()),
            modifiers: 0,
            modifier_keys: Vec::new(),
            commands: Vec::new(),
        });
    }

    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(BrowserError::InvalidArgument(
            "Key specification must not be empty".into(),
        ));
    }

    // Split chords on `+`, preserving a trailing literal `+` (e.g., `Control++`).
    let mut parts: Vec<&str> = Vec::new();
    let mut start = 0usize;
    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            if i == trimmed.len() - 1 && !parts.is_empty() {
                parts.push("+");
                start = trimmed.len();
                break;
            }
            let seg = trimmed[start..i].trim();
            if !seg.is_empty() {
                parts.push(seg);
            }
            start = i + 1;
        }
        i += 1;
    }
    if start < trimmed.len() {
        let seg = trimmed[start..].trim();
        if !seg.is_empty() {
            parts.push(seg);
        }
    }

    if parts.is_empty() {
        return Err(BrowserError::InvalidArgument(format!(
            "Invalid key specification '{spec}'"
        )));
    }

    let main_token = parts.pop().unwrap();
    let mut modifiers: i64 = 0;
    let mut modifier_keys: Vec<ModifierKey> = Vec::new();

    for token in parts {
        let m = match token.to_ascii_lowercase().as_str() {
            "alt" | "option" => MOD_ALT,
            "control" | "ctrl" => MOD_CONTROL,
            "meta" | "command" | "cmd" | "super" => MOD_META,
            "shift" => MOD_SHIFT,
            other => {
                return Err(BrowserError::InvalidArgument(format!(
                    "Unknown key modifier '{other}' in '{spec}'"
                )));
            }
        };
        if (modifiers & m.bit) == 0 {
            modifiers |= m.bit;
            modifier_keys.push(m);
        }
    }

    let (key, code, vk, base_text) = resolve_main_key(main_token)?;
    let has_non_shift_mod = (modifiers & (MOD_ALT.bit | MOD_CONTROL.bit | MOD_META.bit)) != 0;
    let text = if has_non_shift_mod { None } else { base_text };

    let mut commands = Vec::new();
    let has_accel = (modifiers & (MOD_CONTROL.bit | MOD_META.bit)) != 0;
    if has_accel && (modifiers & MOD_ALT.bit) == 0 {
        let shift = (modifiers & MOD_SHIFT.bit) != 0;
        match key.to_ascii_lowercase().as_str() {
            "a" if !shift => commands.push("selectAll"),
            "c" if !shift => commands.push("copy"),
            "x" if !shift => commands.push("cut"),
            "v" if !shift => commands.push("paste"),
            "z" if !shift => commands.push("undo"),
            "z" if shift => commands.push("redo"),
            "y" if !shift => commands.push("redo"),
            _ => {}
        }
    }

    Ok(ParsedKey {
        key,
        code,
        windows_virtual_key_code: vk,
        text,
        modifiers,
        modifier_keys,
        commands,
    })
}

fn resolve_main_key(token: &str) -> BrowserResult<(String, String, i64, Option<String>)> {
    let lower = token.to_ascii_lowercase();
    let named = match lower.as_str() {
        "enter" | "return" => Some(("Enter", "Enter", 13, Some("\r"))),
        "tab" => Some(("Tab", "Tab", 9, None)),
        "escape" | "esc" => Some(("Escape", "Escape", 27, None)),
        "backspace" => Some(("Backspace", "Backspace", 8, None)),
        "delete" | "del" => Some(("Delete", "Delete", 46, None)),
        "space" | "spacebar" => Some((" ", "Space", 32, Some(" "))),
        "arrowup" | "up" => Some(("ArrowUp", "ArrowUp", 38, None)),
        "arrowdown" | "down" => Some(("ArrowDown", "ArrowDown", 40, None)),
        "arrowleft" | "left" => Some(("ArrowLeft", "ArrowLeft", 37, None)),
        "arrowright" | "right" => Some(("ArrowRight", "ArrowRight", 39, None)),
        "home" => Some(("Home", "Home", 36, None)),
        "end" => Some(("End", "End", 35, None)),
        "pageup" => Some(("PageUp", "PageUp", 33, None)),
        "pagedown" => Some(("PageDown", "PageDown", 34, None)),
        "insert" => Some(("Insert", "Insert", 45, None)),
        "shift" => Some(("Shift", "ShiftLeft", 16, None)),
        "control" | "ctrl" => Some(("Control", "ControlLeft", 17, None)),
        "alt" | "option" => Some(("Alt", "AltLeft", 18, None)),
        "meta" | "command" | "cmd" => Some(("Meta", "MetaLeft", 91, None)),
        "f1" => Some(("F1", "F1", 112, None)),
        "f2" => Some(("F2", "F2", 113, None)),
        "f3" => Some(("F3", "F3", 114, None)),
        "f4" => Some(("F4", "F4", 115, None)),
        "f5" => Some(("F5", "F5", 116, None)),
        "f6" => Some(("F6", "F6", 117, None)),
        "f7" => Some(("F7", "F7", 118, None)),
        "f8" => Some(("F8", "F8", 119, None)),
        "f9" => Some(("F9", "F9", 120, None)),
        "f10" => Some(("F10", "F10", 121, None)),
        "f11" => Some(("F11", "F11", 122, None)),
        "f12" => Some(("F12", "F12", 123, None)),
        _ => None,
    };

    if let Some((k, c, vk, t)) = named {
        return Ok((
            k.to_string(),
            c.to_string(),
            vk,
            t.map(ToString::to_string),
        ));
    }

    let mut chars = token.chars();
    if let (Some(ch), None) = (chars.next(), chars.next()) {
        let (code, vk) = char_to_code_and_vk(ch);
        let s = ch.to_string();
        return Ok((s.clone(), code, vk, Some(s)));
    }

    Err(BrowserError::InvalidArgument(format!(
        "Unsupported key name '{token}'"
    )))
}

fn char_to_code_and_vk(ch: char) -> (String, i64) {
    if ch.is_ascii_alphabetic() {
        let upper = ch.to_ascii_uppercase();
        return (format!("Key{upper}"), upper as i64);
    }
    if ch.is_ascii_digit() {
        return (format!("Digit{ch}"), ch as i64);
    }
    match ch {
        ' ' => ("Space".to_string(), 32),
        '-' | '_' => ("Minus".to_string(), 189),
        '=' | '+' => ("Equal".to_string(), 187),
        '[' | '{' => ("BracketLeft".to_string(), 219),
        ']' | '}' => ("BracketRight".to_string(), 221),
        '\\' | '|' => ("Backslash".to_string(), 220),
        ';' | ':' => ("Semicolon".to_string(), 186),
        '\'' | '"' => ("Quote".to_string(), 222),
        ',' | '<' => ("Comma".to_string(), 188),
        '.' | '>' => ("Period".to_string(), 190),
        '/' | '?' => ("Slash".to_string(), 191),
        '`' | '~' => ("Backquote".to_string(), 192),
        _ => (String::new(), ch as i64),
    }
}

/// Parse PNG pixel dimensions `(width, height)` from raw PNG bytes by inspecting the IHDR header.
pub(crate) fn parse_png_dimensions(png_bytes: &[u8]) -> BrowserResult<(u32, u32)> {
    if png_bytes.len() < 24 || &png_bytes[0..8] != PNG_SIGNATURE {
        return Err(BrowserError::Cdp {
            code: -1,
            message: "Captured screenshot is not a valid PNG image".into(),
        });
    }
    let width = u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]);
    let height = u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]);
    Ok((width, height))
}

/// Evaluate a JavaScript expression in the active session and return its JSON value.
pub async fn evaluate_js(
    client: &CdpClient,
    session_id: &str,
    expression: &str,
) -> BrowserResult<Value> {
    evaluate_js_with_timeout(client, session_id, expression, Duration::from_secs(30)).await
}

/// Evaluate a JavaScript expression in the active session with an explicit timeout.
pub async fn evaluate_js_with_timeout(
    client: &CdpClient,
    session_id: &str,
    expression: &str,
    timeout: Duration,
) -> BrowserResult<Value> {
    if expression.trim().is_empty() {
        return Err(BrowserError::InvalidArgument(
            "JavaScript expression must not be empty".into(),
        ));
    }

    let res = client
        .send_with_timeout(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": true,
                "userGesture": true,
            }),
            Some(session_id),
            timeout,
        )
        .await?;

    extract_eval_result(&res)
}

/// Evaluate an internal DOM/element-lookup script in Ollie's dedicated CDP Isolated World.
pub(crate) async fn evaluate_isolated_js(
    client: &CdpClient,
    session_id: &str,
    expression: &str,
) -> BrowserResult<Value> {
    let res = client
        .evaluate_in_isolated_world(session_id, expression, false, true)
        .await?;
    extract_eval_result(&res)
}

fn extract_eval_result(res: &Value) -> BrowserResult<Value> {
    if let Some(exc) = res.get("exceptionDetails") {
        let msg = exc
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(Value::as_str)
            .or_else(|| exc.get("text").and_then(Value::as_str))
            .unwrap_or("JavaScript execution failed");
        return Err(BrowserError::JsEvaluation(msg.to_string()));
    }

    let Some(result) = res.get("result") else {
        return Ok(Value::Null);
    };

    if let Some(val) = result.get("value") {
        return Ok(val.clone());
    }
    if result.get("type").and_then(Value::as_str) == Some("undefined") {
        return Ok(Value::Null);
    }
    if let Some(unser) = result.get("unserializableValue").and_then(Value::as_str) {
        return Ok(Value::String(unser.to_string()));
    }
    if let Some(desc) = result.get("description").and_then(Value::as_str) {
        return Ok(Value::String(desc.to_string()));
    }

    Ok(Value::Null)
}

/// Returns `true` when `err` indicates a fatal CDP disconnect or detached/missing target session
/// that polling loops (`wait_for`, `wait_for_document_ready`) must propagate immediately rather
/// than swallowing until their deadline expires.
pub(crate) fn is_fatal_cdp_error(err: &BrowserError) -> bool {
    match err {
        BrowserError::WebSocket(_) => true,
        BrowserError::Cdp { message, .. } => is_detached_session_message(message),
        _ => false,
    }
}

pub(crate) fn is_detached_session_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("session with given id not found")
        || lower.contains("unknown cdp sessionid")
        || lower.contains("is no longer attached")
        || lower.contains("no target with given id")
        || lower.contains("target closed")
        || lower.contains("detached while")
}

/// Wait for `document.readyState` to reach interactive/complete after navigation.
pub async fn wait_for_document_ready(
    client: &CdpClient,
    session_id: &str,
    timeout: Duration,
) -> BrowserResult<()> {
    let deadline = Instant::now() + timeout;
    let mut saw_interactive_at: Option<Instant> = None;

    loop {
        let now = Instant::now();
        if now >= deadline {
            return Ok(());
        }
        let remaining = deadline.saturating_duration_since(now);
        match evaluate_js_with_timeout(client, session_id, "document.readyState", remaining).await {
            Ok(val) => match val.as_str() {
                Some("complete") => return Ok(()),
                Some("interactive") => {
                    let first = *saw_interactive_at.get_or_insert_with(Instant::now);
                    // Give subresources a brief grace period, then proceed so slow third-party scripts never stall navigation.
                    if first.elapsed() >= Duration::from_millis(1500) {
                        return Ok(());
                    }
                }
                _ => {}
            },
            Err(err) if is_fatal_cdp_error(&err) => return Err(err),
            Err(_) => {}
        }

        let now = Instant::now();
        if now >= deadline {
            return Ok(());
        }
        let sleep_dur = Duration::from_millis(100).min(deadline.saturating_duration_since(now));
        tokio::time::sleep(sleep_dur).await;
    }
}

/// Capture a viewport or full-page PNG screenshot, saving it under `screenshots_dir`.
pub async fn capture_screenshot(
    client: &CdpClient,
    session_id: &str,
    screenshots_dir: &Path,
    full_page: bool,
) -> BrowserResult<ScreenshotResult> {
    let mut params = json!({
        "format": "png",
        "fromSurface": true,
    });
    if full_page {
        if let Some(obj) = params.as_object_mut() {
            obj.insert("captureBeyondViewport".to_string(), Value::Bool(true));
        }
    }

    let res = client
        .send("Page.captureScreenshot", params, Some(session_id))
        .await?;

    let png_base64 = res
        .get("data")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| BrowserError::Cdp {
            code: -1,
            message: "Page.captureScreenshot returned empty image data".into(),
        })?
        .to_string();

    let b64_for_io = png_base64.clone();
    let dir_for_io = screenshots_dir.to_path_buf();
    let (path, width, height) = tokio::task::spawn_blocking(move || -> BrowserResult<_> {
        let png_bytes = BASE64_STANDARD
            .decode(&b64_for_io)
            .map_err(|err| BrowserError::Cdp {
                code: -1,
                message: format!("Failed decoding screenshot base64: {err}"),
            })?;

        let (width, height) = parse_png_dimensions(&png_bytes)?;

        fs::create_dir_all(&dir_for_io)?;
        let short_id = &Uuid::new_v4().simple().to_string()[..8];
        let stamp = Utc::now().format("%Y%m%d-%H%M%S");
        let path = dir_for_io.join(format!("shot-{stamp}-{short_id}.png"));
        fs::write(&path, &png_bytes)?;
        let _ = prune_browser_screenshots(
            &dir_for_io,
            DEFAULT_SCREENSHOT_MAX_COUNT,
            DEFAULT_SCREENSHOT_MAX_AGE,
        );
        Ok((path, width, height))
    })
    .await
    .map_err(|err| BrowserError::Io(std::io::Error::other(format!("Screenshot I/O task failed: {err}"))))??;

    Ok(ScreenshotResult {
        path,
        png_base64,
        width,
        height,
    })
}

/// Prune old or excess `shot-*.png` files under `screenshots_dir`, keeping at most `max_count`
/// newest screenshots younger than `max_age`. Returns the number of deleted files.
pub fn prune_browser_screenshots(
    screenshots_dir: &Path,
    max_count: usize,
    max_age: Duration,
) -> usize {
    let Ok(entries) = fs::read_dir(screenshots_dir) else {
        return 0;
    };
    let now = SystemTime::now();
    let mut kept: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    let mut removed = 0usize;

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.starts_with("shot-") || !name.ends_with(".png") {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let expired = now
            .duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false);
        if expired {
            if fs::remove_file(&path).is_ok() {
                removed += 1;
            }
            continue;
        }
        kept.push((modified, name.to_string(), path));
    }

    if kept.len() > max_count {
        // Sort newest-first so we preserve the latest `max_count` screenshots.
        kept.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        for (_, _, path) in kept.into_iter().skip(max_count) {
            if fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }

    removed
}

/// Dispatch a keyboard key or modifier chord via CDP `Input.dispatchKeyEvent`.
///
/// Guarantees that any modifier keys pressed before an intermediate error still receive
/// matching `keyUp` events in reverse order so modifier state is never left stuck.
pub async fn press_key(client: &CdpClient, session_id: &str, key: &str) -> BrowserResult<()> {
    let parsed = parse_key_spec(key)?;

    let mut pressed_mods: Vec<ModifierKey> = Vec::with_capacity(parsed.modifier_keys.len());
    let mut active_mods = 0i64;
    let mut first_err: Option<BrowserError> = None;

    // Press modifier keys first.
    for &m in &parsed.modifier_keys {
        active_mods |= m.bit;
        match client
            .send(
                "Input.dispatchKeyEvent",
                json!({
                    "type": "rawKeyDown",
                    "modifiers": active_mods,
                    "key": m.key,
                    "code": m.code,
                    "windowsVirtualKeyCode": m.vk,
                    "nativeVirtualKeyCode": m.vk,
                }),
                Some(session_id),
            )
            .await
        {
            Ok(_) => pressed_mods.push(m),
            Err(err) => {
                active_mods &= !m.bit;
                first_err = Some(err);
                break;
            }
        }
    }

    if first_err.is_none() {
        // Main key down.
        let down_type = if parsed.text.is_some() {
            "keyDown"
        } else {
            "rawKeyDown"
        };
        let mut down_params = json!({
            "type": down_type,
            "modifiers": parsed.modifiers,
            "key": parsed.key,
            "code": parsed.code,
            "windowsVirtualKeyCode": parsed.windows_virtual_key_code,
            "nativeVirtualKeyCode": parsed.windows_virtual_key_code,
        });
        if let Some(obj) = down_params.as_object_mut() {
            if let Some(ref txt) = parsed.text {
                obj.insert("text".to_string(), Value::String(txt.clone()));
                obj.insert("unmodifiedText".to_string(), Value::String(txt.clone()));
            }
            if !parsed.commands.is_empty() {
                obj.insert("commands".to_string(), json!(parsed.commands));
            }
        }
        if let Err(err) = client
            .send("Input.dispatchKeyEvent", down_params, Some(session_id))
            .await
        {
            first_err = Some(err);
        } else if let Err(err) = client
            .send(
                "Input.dispatchKeyEvent",
                json!({
                    "type": "keyUp",
                    "modifiers": parsed.modifiers,
                    "key": parsed.key,
                    "code": parsed.code,
                    "windowsVirtualKeyCode": parsed.windows_virtual_key_code,
                    "nativeVirtualKeyCode": parsed.windows_virtual_key_code,
                }),
                Some(session_id),
            )
            .await
        {
            first_err = Some(err);
        }
    }

    // Always release already-pressed modifier keys in reverse order.
    for m in pressed_mods.iter().rev() {
        active_mods &= !m.bit;
        if let Err(err) = client
            .send(
                "Input.dispatchKeyEvent",
                json!({
                    "type": "keyUp",
                    "modifiers": active_mods,
                    "key": m.key,
                    "code": m.code,
                    "windowsVirtualKeyCode": m.vk,
                    "nativeVirtualKeyCode": m.vk,
                }),
                Some(session_id),
            )
            .await
        {
            if first_err.is_none() {
                first_err = Some(err);
            }
        }
    }

    match first_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

/// Scroll target element into view, compute its viewport center, and dispatch CDP mouse events.
pub async fn click_element(
    client: &CdpClient,
    session_id: &str,
    refs: &HashMap<String, ElementRefInfo>,
    target: &ElementTarget,
    button: MouseButton,
    double_click: bool,
) -> BrowserResult<()> {
    let (x, y) = resolve_element_center(client, session_id, refs, target).await?;

    dispatch_mouse_click(client, session_id, x, y, button, 1).await?;
    if double_click {
        dispatch_mouse_click(client, session_id, x, y, button, 2).await?;
    }
    Ok(())
}

async fn dispatch_mouse_click(
    client: &CdpClient,
    session_id: &str,
    x: f64,
    y: f64,
    button: MouseButton,
    click_count: u32,
) -> BrowserResult<()> {
    if click_count == 1 {
        client
            .send(
                "Input.dispatchMouseEvent",
                json!({
                    "type": "mouseMoved",
                    "x": x,
                    "y": y,
                    "button": "none",
                    "buttons": 0,
                }),
                Some(session_id),
            )
            .await?;
    }

    client
        .send(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mousePressed",
                "x": x,
                "y": y,
                "button": button.cdp_name(),
                "buttons": button.cdp_buttons_mask(),
                "clickCount": click_count,
            }),
            Some(session_id),
        )
        .await?;

    client
        .send(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mouseReleased",
                "x": x,
                "y": y,
                "button": button.cdp_name(),
                "buttons": 0,
                "clickCount": click_count,
            }),
            Some(session_id),
        )
        .await?;

    Ok(())
}

/// Focus an input/textarea/contenteditable element, clear any existing value (React-compatible),
/// insert `text` via CDP `Input.insertText` (supporting Unicode/CJK), and optionally press Enter.
pub async fn fill_element(
    client: &CdpClient,
    session_id: &str,
    refs: &HashMap<String, ElementRefInfo>,
    target: &ElementTarget,
    text: &str,
    submit: bool,
) -> BrowserResult<()> {
    let (x, y) = resolve_element_center(client, session_id, refs, target).await?;
    // Genuine mouse click ensures OS/browser focus and activates lazy editors.
    dispatch_mouse_click(client, session_id, x, y, MouseButton::Left, 1).await?;

    let lookup_js = build_element_lookup_js(refs, target)?;
    let clear_js = format!(
        r#"(() => {{
  const el = {lookup_js};
  if (!el) return {{ ok: false, error: 'Element not found when clearing value' }};
  if (el.disabled) return {{ ok: false, error: 'Element is disabled' }};
  el.focus();
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea') {{
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {{
      setter.call(el, '');
    }} else {{
      el.value = '';
    }}
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    try {{ el.setSelectionRange(0, 0); }} catch (_) {{}}
    return {{ ok: true }};
  }}
  if (el.isContentEditable) {{
    const sel = window.getSelection();
    if (sel) {{
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }}
    try {{ document.execCommand('delete', false); }} catch (_) {{}}
    if (el.textContent) el.textContent = '';
    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    return {{ ok: true }};
  }}
  return {{ ok: false, error: 'Target element is not an input, textarea, or contenteditable element (' + tag + ')' }};
}})()"#
    );

    let clear_res = evaluate_isolated_js(client, session_id, &clear_js).await?;
    if !clear_res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let msg = clear_res
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Failed to focus/clear element");
        return Err(BrowserError::ElementNotFound(msg.to_string()));
    }

    if !text.is_empty() {
        client
            .send("Input.insertText", json!({ "text": text }), Some(session_id))
            .await?;
    }

    if submit {
        press_key(client, session_id, "Enter").await?;
    }

    Ok(())
}

/// Select an `<option>` inside a `<select>` element by value or visible label.
pub async fn select_option(
    client: &CdpClient,
    session_id: &str,
    refs: &HashMap<String, ElementRefInfo>,
    target: &ElementTarget,
    value_or_label: &str,
) -> BrowserResult<SelectedOption> {
    let lookup_js = build_element_lookup_js(refs, target)?;
    let wanted_json = serde_json::to_string(value_or_label)?;

    let js = format!(
        r#"(() => {{
  const el = {lookup_js};
  if (!el) return {{ ok: false, error: 'Select element not found' }};
  if (el.tagName.toLowerCase() !== 'select') {{
    return {{ ok: false, error: 'Target element is <' + el.tagName.toLowerCase() + '>, not <select>' }};
  }}
  if (el.disabled) return {{ ok: false, error: 'Select element is disabled' }};
  el.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }});
  el.focus();

  const wanted = {wanted_json};
  const wantedTrim = wanted.trim();
  const wantedLower = wantedTrim.toLowerCase();
  const opts = Array.from(el.options || []);

  let match = opts.find((o) => o.value === wanted);
  if (!match) match = opts.find((o) => (o.textContent || o.label || '').trim() === wantedTrim);
  if (!match) match = opts.find((o) => o.value.trim().toLowerCase() === wantedLower || (o.textContent || o.label || '').trim().toLowerCase() === wantedLower);

  if (!match) {{
    const available = opts.slice(0, 15).map((o) => `${{o.value}} (${{(o.textContent || o.label || '').trim()}})`).join(', ');
    return {{ ok: false, error: `Option "${{wanted}}" not found. Available options: [${{available}}]` }};
  }}

  el.value = match.value;
  match.selected = true;
  el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  return {{
    ok: true,
    value: match.value,
    label: (match.textContent || match.label || match.value).trim(),
  }};
}})()"#
    );

    let res = evaluate_isolated_js(client, session_id, &js).await?;
    if !res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let msg = res
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Failed to select option");
        return Err(BrowserError::ElementNotFound(msg.to_string()));
    }

    Ok(SelectedOption {
        value: res
            .get("value")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        label: res
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

/// Scroll either the window or a specific element container in the requested direction.
pub async fn scroll_page(
    client: &CdpClient,
    session_id: &str,
    refs: &HashMap<String, ElementRefInfo>,
    direction: ScrollDirection,
    amount: Option<i32>,
    target: Option<&ElementTarget>,
) -> BrowserResult<ScrollPosition> {
    let delta = amount.unwrap_or(500).abs();
    let dir_str = match direction {
        ScrollDirection::Up => "up",
        ScrollDirection::Down => "down",
        ScrollDirection::Left => "left",
        ScrollDirection::Right => "right",
        ScrollDirection::Top => "top",
        ScrollDirection::Bottom => "bottom",
    };

    let target_lookup = match target {
        Some(t) => build_element_lookup_js(refs, t)?,
        None => "null".to_string(),
    };
    let has_target = target.is_some();

    let js = format!(
        r#"(() => {{
  const hasTarget = {has_target};
  const el = {target_lookup};
  if (hasTarget && !el) {{
    return {{ ok: false, error: 'Scroll target element not found' }};
  }}
  const dir = "{dir_str}";
  const delta = {delta};

  if (el) {{
    if (dir === 'up') el.scrollBy({{ top: -delta, behavior: 'instant' }});
    else if (dir === 'down') el.scrollBy({{ top: delta, behavior: 'instant' }});
    else if (dir === 'left') el.scrollBy({{ left: -delta, behavior: 'instant' }});
    else if (dir === 'right') el.scrollBy({{ left: delta, behavior: 'instant' }});
    else if (dir === 'top') el.scrollTop = 0;
    else if (dir === 'bottom') el.scrollTop = el.scrollHeight;
    return {{
      ok: true,
      scrollX: el.scrollLeft || 0,
      scrollY: el.scrollTop || 0,
      scrollWidth: el.scrollWidth || 0,
      scrollHeight: el.scrollHeight || 0,
      viewportWidth: el.clientWidth || 0,
      viewportHeight: el.clientHeight || 0,
    }};
  }} else {{
    const maxY = Math.max(
      (document.documentElement && document.documentElement.scrollHeight) || 0,
      (document.body && document.body.scrollHeight) || 0
    );
    if (dir === 'up') window.scrollBy({{ top: -delta, behavior: 'instant' }});
    else if (dir === 'down') window.scrollBy({{ top: delta, behavior: 'instant' }});
    else if (dir === 'left') window.scrollBy({{ left: -delta, behavior: 'instant' }});
    else if (dir === 'right') window.scrollBy({{ left: delta, behavior: 'instant' }});
    else if (dir === 'top') window.scrollTo({{ top: 0, behavior: 'instant' }});
    else if (dir === 'bottom') window.scrollTo({{ top: maxY, behavior: 'instant' }});
    return {{
      ok: true,
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      scrollWidth: (document.documentElement && document.documentElement.scrollWidth) || 0,
      scrollHeight: maxY,
      viewportWidth: window.innerWidth || 0,
      viewportHeight: window.innerHeight || 0,
    }};
  }}
}})()"#
    );

    let res = evaluate_isolated_js(client, session_id, &js).await?;
    if !res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let msg = res
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Failed to scroll");
        return Err(BrowserError::ElementNotFound(msg.to_string()));
    }

    Ok(ScrollPosition {
        scroll_x: res.get("scrollX").and_then(Value::as_f64).unwrap_or(0.0),
        scroll_y: res.get("scrollY").and_then(Value::as_f64).unwrap_or(0.0),
        scroll_width: res.get("scrollWidth").and_then(Value::as_f64).unwrap_or(0.0),
        scroll_height: res
            .get("scrollHeight")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        viewport_width: res
            .get("viewportWidth")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        viewport_height: res
            .get("viewportHeight")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
    })
}

/// Wait until specified text and/or visible CSS selector appears on the page (capped at 30,000 ms).
pub async fn wait_for(
    client: &CdpClient,
    session_id: &str,
    text: Option<&str>,
    selector: Option<&str>,
    timeout_ms: Option<u64>,
) -> BrowserResult<()> {
    let clean_text = text.map(str::trim).filter(|s| !s.is_empty());
    let clean_selector = selector.map(str::trim).filter(|s| !s.is_empty());
    if clean_text.is_none() && clean_selector.is_none() {
        return Err(BrowserError::InvalidArgument(
            "wait_for requires at least one of 'text' or 'selector'".into(),
        ));
    }

    let effective_timeout_ms = timeout_ms
        .unwrap_or(DEFAULT_WAIT_FOR_TIMEOUT_MS)
        .clamp(100, MAX_WAIT_FOR_TIMEOUT_MS);
    let deadline = Instant::now() + Duration::from_millis(effective_timeout_ms);

    let text_json = serde_json::to_string(&clean_text)?;
    let sel_json = serde_json::to_string(&clean_selector)?;

    let check_js = format!(
        r#"(() => {{
  const wantText = {text_json};
  const wantSel = {sel_json};
  const isVisible = (el) => {{
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style) return true;
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }};

  if (wantSel) {{
    let el = null;
    try {{ el = document.querySelector(wantSel); }} catch (_) {{ return false; }}
    if (!el || !isVisible(el)) return false;
    if (wantText) {{
      const txt = (el.innerText || el.textContent || '');
      return txt.includes(wantText);
    }}
    return true;
  }}

  if (wantText) {{
    const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
    return bodyText.includes(wantText);
  }}
  return false;
}})()"#
    );

    loop {
        let now = Instant::now();
        let remaining = deadline.saturating_duration_since(now);
        if !remaining.is_zero() {
            match evaluate_js_with_timeout(client, session_id, &check_js, remaining).await {
                Ok(Value::Bool(true)) => return Ok(()),
                Ok(_) => {}
                Err(err) if is_fatal_cdp_error(&err) => return Err(err),
                Err(_) => {}
            }
        }
        let now = Instant::now();
        if now >= deadline {
            let mut desc = Vec::new();
            if let Some(s) = clean_selector {
                desc.push(format!("selector '{s}'"));
            }
            if let Some(t) = clean_text {
                desc.push(format!("text '{t}'"));
            }
            return Err(BrowserError::Timeout {
                context: format!("Waiting for {}", desc.join(" containing ")),
                timeout_ms: effective_timeout_ms,
            });
        }
        let sleep_dur = Duration::from_millis(120).min(deadline.saturating_duration_since(now));
        tokio::time::sleep(sleep_dur).await;
    }
}

async fn resolve_element_center(
    client: &CdpClient,
    session_id: &str,
    refs: &HashMap<String, ElementRefInfo>,
    target: &ElementTarget,
) -> BrowserResult<(f64, f64)> {
    let lookup_js = build_element_lookup_js(refs, target)?;

    let scroll_js = format!(
        r#"(() => {{
  const el = {lookup_js};
  if (!el) return {{ ok: false }};
  el.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }});
  return {{ ok: true }};
}})()"#
    );

    let scroll_res = evaluate_isolated_js(client, session_id, &scroll_js).await?;
    if !scroll_res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return Err(BrowserError::ElementNotFound(describe_target(target)));
    }

    // Allow a brief layout settle tick after scrolling into view.
    tokio::time::sleep(Duration::from_millis(25)).await;

    let rect_js = format!(
        r#"(() => {{
  const el = {lookup_js};
  if (!el) return {{ ok: false, error: 'Element disappeared after scrolling' }};
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {{
    return {{ ok: false, error: 'Element has zero visible size' }};
  }}
  return {{
    ok: true,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  }};
}})()"#
    );

    let rect_res = evaluate_isolated_js(client, session_id, &rect_js).await?;
    if !rect_res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let msg = rect_res
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Element not visible");
        return Err(BrowserError::ElementNotFound(format!(
            "{}: {msg}",
            describe_target(target)
        )));
    }

    let x = rect_res.get("x").and_then(Value::as_f64).unwrap_or(0.0);
    let y = rect_res.get("y").and_then(Value::as_f64).unwrap_or(0.0);
    Ok((x, y))
}

fn build_element_lookup_js(
    refs: &HashMap<String, ElementRefInfo>,
    target: &ElementTarget,
) -> BrowserResult<String> {
    match target {
        ElementTarget::Ref(raw_ref) => {
            let norm = normalize_ref_id(raw_ref);
            if norm.is_empty() {
                return Err(BrowserError::InvalidArgument(
                    "Element ref must not be empty".into(),
                ));
            }
            let snapshot_id = refs
                .get(&norm)
                .map(|info| info.snapshot_id)
                .filter(|id| !id.is_nil())
                .ok_or_else(|| {
                    BrowserError::ElementNotFound(format!(
                        "Unknown ref '{norm}'. Call ollie_tool_browser_snapshot again."
                    ))
                })?;
            let ref_json = serde_json::to_string(&norm)?;
            // A new document or another manager's snapshot can reuse e1, e2, ...
            // and the same CSS selectors for unrelated elements. Never guess.
            Ok(format!(
                r#"(() => {{
  const map = window.__ollieRefs;
  const el = map && map.snapshotId === '{snapshot_id}' && map[{ref_json}];
  return el && el.isConnected && el.ownerDocument === document ? el : null;
}})()"#
            ))
        }
        ElementTarget::Selector(selector) => {
            let trimmed = selector.trim();
            if trimmed.is_empty() {
                return Err(BrowserError::InvalidArgument(
                    "CSS selector must not be empty".into(),
                ));
            }
            let sel_json = serde_json::to_string(trimmed)?;
            Ok(format!(
                r#"(() => {{
  try {{ return document.querySelector({sel_json}); }} catch (_) {{ return null; }}
}})()"#
            ))
        }
    }
}

pub(crate) fn normalize_ref_id(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim()
        .to_string()
}

fn describe_target(target: &ElementTarget) -> String {
    match target {
        ElementTarget::Ref(r) => format!(
            "ref '{}'. Call ollie_tool_browser_snapshot again.",
            normalize_ref_id(r)
        ),
        ElementTarget::Selector(s) => format!("selector '{s}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_parser_handles_named_keys_and_chords() {
        let enter = parse_key_spec("Enter").unwrap();
        assert_eq!(enter.key, "Enter");
        assert_eq!(enter.code, "Enter");
        assert_eq!(enter.windows_virtual_key_code, 13);
        assert_eq!(enter.text.as_deref(), Some("\r"));
        assert_eq!(enter.modifiers, 0);

        let esc = parse_key_spec("Escape").unwrap();
        assert_eq!(esc.key, "Escape");
        assert_eq!(esc.windows_virtual_key_code, 27);
        assert_eq!(esc.text, None);

        let ctrl_a = parse_key_spec("Control+a").unwrap();
        assert_eq!(ctrl_a.key, "a");
        assert_eq!(ctrl_a.code, "KeyA");
        assert_eq!(ctrl_a.modifiers, MOD_CONTROL.bit);
        assert_eq!(ctrl_a.text, None);
        assert_eq!(ctrl_a.commands, vec!["selectAll"]);

        let meta_a = parse_key_spec("Meta+a").unwrap();
        assert_eq!(meta_a.modifiers, MOD_META.bit);
        assert_eq!(meta_a.commands, vec!["selectAll"]);

        let shift_tab = parse_key_spec("Shift+Tab").unwrap();
        assert_eq!(shift_tab.key, "Tab");
        assert_eq!(shift_tab.modifiers, MOD_SHIFT.bit);

        let ctrl_shift_z = parse_key_spec("Ctrl+Shift+z").unwrap();
        assert_eq!(ctrl_shift_z.modifiers, MOD_CONTROL.bit | MOD_SHIFT.bit);
        assert_eq!(ctrl_shift_z.commands, vec!["redo"]);

        let literal_plus = parse_key_spec("+").unwrap();
        assert_eq!(literal_plus.key, "+");
        assert_eq!(literal_plus.text.as_deref(), Some("+"));

        assert!(parse_key_spec("BogusMod+a").is_err());
        assert!(parse_key_spec("").is_err());
    }

    #[test]
    fn navigation_target_parsing_and_url_normalization() {
        assert_eq!(NavigateTarget::parse("back").unwrap(), NavigateTarget::Back);
        assert_eq!(
            NavigateTarget::parse("FORWARD").unwrap(),
            NavigateTarget::Forward
        );
        assert_eq!(
            NavigateTarget::parse("reload").unwrap(),
            NavigateTarget::Reload
        );
        assert_eq!(
            NavigateTarget::parse("example.com/docs").unwrap(),
            NavigateTarget::Url("https://example.com/docs".to_string())
        );
        assert_eq!(
            NavigateTarget::parse("localhost:3000").unwrap(),
            NavigateTarget::Url("http://localhost:3000/".to_string())
        );
        assert!(NavigateTarget::parse("javascript:alert(1)").is_err());
    }

    #[test]
    fn png_header_dimension_parser_validates_magic_bytes() {
        let mut fake_png = Vec::new();
        fake_png.extend_from_slice(PNG_SIGNATURE);
        fake_png.extend_from_slice(&13u32.to_be_bytes());
        fake_png.extend_from_slice(b"IHDR");
        fake_png.extend_from_slice(&1280u32.to_be_bytes());
        fake_png.extend_from_slice(&800u32.to_be_bytes());

        assert_eq!(parse_png_dimensions(&fake_png).unwrap(), (1280, 800));
        assert!(parse_png_dimensions(b"not-a-png").is_err());
    }

    #[test]
    fn ref_id_normalization_strips_optional_brackets() {
        assert_eq!(normalize_ref_id("[e12]"), "e12");
        assert_eq!(normalize_ref_id(" e3 "), "e3");
    }

    #[test]
    fn prune_browser_screenshots_enforces_max_count_and_preserves_other_files() {
        let dir = std::env::temp_dir().join(format!(
            "ollie-browser-prune-test-{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let unrelated = dir.join("keep.png");
        fs::write(&unrelated, b"unrelated").unwrap();
        for idx in 0..5 {
            let p = dir.join(format!("shot-20260101-00000{idx}-abcd1234.png"));
            fs::write(&p, b"png").unwrap();
        }
        let removed = prune_browser_screenshots(&dir, 2, Duration::from_secs(3600));
        assert_eq!(removed, 3);
        assert!(unrelated.exists());
        let remaining_shots = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("shot-") && n.ends_with(".png"))
            })
            .count();
        assert_eq!(remaining_shots, 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn press_key_releases_pressed_modifiers_on_intermediate_error() {
        use tokio::sync::mpsc;
        let (out_tx, mut out_rx) = mpsc::channel::<String>(16);
        let (in_tx, in_rx) = mpsc::channel::<String>(16);
        let client = CdpClient::from_channels("extension://key-test".into(), out_tx, in_rx);

        let peer = tokio::spawn(async move {
            let mut dispatched = Vec::new();
            while let Some(raw) = out_rx.recv().await {
                let req: Value = serde_json::from_str(&raw).unwrap();
                let id = req["id"].as_u64().unwrap();
                let kind = req["params"]["type"].as_str().unwrap().to_string();
                let key = req["params"]["key"].as_str().unwrap().to_string();
                dispatched.push((kind.clone(), key.clone()));
                // Fail main keyDown ("z") after Control and Shift are already pressed
                let reply = if key == "z" && (kind == "rawKeyDown" || kind == "keyDown") {
                    json!({ "id": id, "error": { "code": -32000, "message": "injected dispatch failure" } })
                } else {
                    json!({ "id": id, "result": {} })
                };
                in_tx.send(reply.to_string()).await.unwrap();
            }
            dispatched
        });

        let err = press_key(&client, "s1", "Control+Shift+z")
            .await
            .unwrap_err();
        assert!(matches!(err, BrowserError::Cdp { .. }));
        client.disconnect();

        let dispatched = peer.await.unwrap();
        assert_eq!(
            dispatched,
            vec![
                ("rawKeyDown".into(), "Control".into()),
                ("rawKeyDown".into(), "Shift".into()),
                ("rawKeyDown".into(), "z".into()),
                ("keyUp".into(), "Shift".into()),
                ("keyUp".into(), "Control".into()),
            ]
        );
    }

    #[tokio::test]
    async fn wait_for_and_document_ready_propagate_fatal_disconnect_immediately() {
        use tokio::sync::mpsc;
        let (out_tx, mut out_rx) = mpsc::channel::<String>(8);
        let (in_tx, in_rx) = mpsc::channel::<String>(8);
        let client = CdpClient::from_channels("extension://wait-test".into(), out_tx, in_rx);

        let peer = tokio::spawn(async move {
            let req: Value = serde_json::from_str(&out_rx.recv().await.unwrap()).unwrap();
            in_tx
                .send(
                    json!({
                        "id": req["id"],
                        "error": { "code": -32000, "message": "Session with given id not found" }
                    })
                    .to_string(),
                )
                .await
                .unwrap();
            let req2: Value = serde_json::from_str(&out_rx.recv().await.unwrap()).unwrap();
            in_tx
                .send(
                    json!({
                        "id": req2["id"],
                        "error": { "code": -32000, "message": "Unknown CDP sessionId: dead" }
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        });

        let start = Instant::now();
        let err1 = wait_for(&client, "dead", Some("Ready"), None, Some(10_000))
            .await
            .unwrap_err();
        assert!(matches!(err1, BrowserError::Cdp { .. }));
        assert!(start.elapsed() < Duration::from_secs(2));

        let start2 = Instant::now();
        let err2 = wait_for_document_ready(&client, "dead", Duration::from_secs(10))
            .await
            .unwrap_err();
        assert!(matches!(err2, BrowserError::Cdp { .. }));
        assert!(start2.elapsed() < Duration::from_secs(2));

        peer.await.unwrap();
    }
}

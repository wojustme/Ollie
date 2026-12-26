//! Built-in Computer-Use MCP tool suite backed by `ollie-computer`.
//!
//! Exposes 11 orthogonal desktop automation tools split across:
//! - 4 read-only observation tools (`readOnlyHint: true`, allowed in Plan mode, no exclusive lease):
//!   `computer_status`, `computer_windows`, `computer_screenshot`, `computer_cursor`
//! - 7 interactive tools (`readOnlyHint: false`, denied in Plan mode by `ToolRegistry`,
//!   acquire turn-level exclusive lease via [`ComputerLeaseProvider`]):
//!   `computer_focus_window`, `computer_click`, `computer_move_drag`, `computer_scroll`,
//!   `computer_type`, `computer_key`, `computer_wait`
//!
//! All 7 interactive tools support optional `capture_after?: "none" | "screenshot"` (default `"none"`)
//! and `settle_ms?: u64` (default `180`, clamped `0..=5000`).

use crate::protocol::{ToolAnnotations, ToolCallOutput, ToolSpec};
use crate::registry::{McpTool, McpToolSuite};
use async_trait::async_trait;
use ollie_computer::{
    CancelFlag, CaptureRegion, ClickOptions, ComputerManager, ComputerScope, KeyModifier,
    MouseButton, MoveDragAction, MoveDragOptions, ScreenshotOptions, ScreenshotOutput,
    ScrollDirection, ScrollOptions, TypeTextOptions, WaitOptions,
};
use serde_json::{json, Value};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

/// Exact number of built-in tools registered by [`ComputerToolSuite`].
pub const COMPUTER_TOOL_COUNT: usize = 11;

/// Reserved MCP server ID for Ollie's built-in Computer-Use suite.
pub const COMPUTER_MCP_SERVER_ID: &str = "ollie_computer";

const DEFAULT_SETTLE_MS: u64 = 180;
const MAX_SETTLE_MS: u64 = 5_000;

/// Per-call dynamic context resolved by [`ComputerLeaseProvider`].
#[derive(Debug, Clone)]
pub struct ComputerToolContext {
    /// Session identifier passed to [`ComputerManager`] (typically the active `thread_id`).
    pub session_id: String,
    /// Dynamic desktop control scope for this session (`FullDesktop`, `LockedWindow`, `LockedApp`, or `Paused`).
    pub scope: ComputerScope,
    /// Optional cancellation flag triggered on turn cancel or global emergency stop.
    pub cancel: Option<CancelFlag>,
}

/// Active interactive tool call handle returned by [`ComputerLeaseProvider::acquire_interactive`].
///
/// Dropping the guard marks the individual tool invocation finished while leaving any turn-level
/// exclusive lease ownership managed by the provider.
pub trait ComputerLeaseGuard: Send + Sync {
    /// Report the focused/targeted application and window title so host UI (e.g. HUD pill)
    /// can reflect which desktop app is currently being controlled.
    fn update_target(&self, _app_name: Option<&str>, _window_title: Option<&str>) {}
}

/// Strategy trait decoupling [`ComputerToolSuite`] from `ollie-engine` orchestration.
///
/// - In desktop host-bridged mode (`--computer-bridge`), `ollie-engine`'s `ComputerCoordinator`
///   implements this trait to dynamically resolve `cwd -> active thread_id -> ThreadComputerScope`,
///   supply the turn's [`CancelFlag`], and serialize interactive calls via a FIFO turn-level lease.
/// - In standalone CLI mode (`--suite computer`), [`DefaultComputerLeaseProvider`] supplies a
///   static session context with no cross-turn queueing.
#[async_trait]
pub trait ComputerLeaseProvider: Send + Sync {
    /// Resolve dynamic context for a read-only observation tool without taking an exclusive lease.
    async fn resolve_context(&self) -> Result<ComputerToolContext, String>;

    /// Resolve dynamic context and acquire (or confirm ownership of) the exclusive interaction lease
    /// before executing an interactive tool.
    async fn acquire_interactive(
        &self,
        tool_name: &str,
    ) -> Result<(ComputerToolContext, Box<dyn ComputerLeaseGuard>), String>;
}

struct NoopLeaseGuard;

impl ComputerLeaseGuard for NoopLeaseGuard {}

/// Simple standalone [`ComputerLeaseProvider`] used by `ollie-mcp --suite computer` and unit tests.
#[derive(Debug, Clone)]
pub struct DefaultComputerLeaseProvider {
    session_id: String,
    scope: ComputerScope,
    cancel: Option<CancelFlag>,
}

impl DefaultComputerLeaseProvider {
    pub fn new(session_id: impl Into<String>, scope: ComputerScope) -> Self {
        Self {
            session_id: session_id.into(),
            scope,
            cancel: None,
        }
    }

    pub fn with_cancel(mut self, cancel: CancelFlag) -> Self {
        self.cancel = Some(cancel);
        self
    }
}

impl Default for DefaultComputerLeaseProvider {
    fn default() -> Self {
        Self::new("standalone", ComputerScope::FullDesktop)
    }
}

#[async_trait]
impl ComputerLeaseProvider for DefaultComputerLeaseProvider {
    async fn resolve_context(&self) -> Result<ComputerToolContext, String> {
        Ok(ComputerToolContext {
            session_id: self.session_id.clone(),
            scope: self.scope.clone(),
            cancel: self.cancel.clone(),
        })
    }

    async fn acquire_interactive(
        &self,
        _tool_name: &str,
    ) -> Result<(ComputerToolContext, Box<dyn ComputerLeaseGuard>), String> {
        if matches!(self.scope, ComputerScope::Paused) {
            return Err("Computer-Use is paused for this conversation.".to_string());
        }
        if self.cancel.as_ref().is_some_and(CancelFlag::is_cancelled) {
            return Err("Computer-Use operation cancelled.".to_string());
        }
        Ok((
            ComputerToolContext {
                session_id: self.session_id.clone(),
                scope: self.scope.clone(),
                cancel: self.cancel.clone(),
            },
            Box::new(NoopLeaseGuard),
        ))
    }
}

/// Built-in MCP suite exposing Ollie's pure-Rust [`ComputerManager`].
pub struct ComputerToolSuite {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

impl ComputerToolSuite {
    /// Create a standalone [`ComputerToolSuite`] backed by `manager` and [`DefaultComputerLeaseProvider`].
    pub fn new(manager: Arc<ComputerManager>) -> Self {
        Self::with_provider(manager, Arc::new(DefaultComputerLeaseProvider::default()))
    }

    /// Create a [`ComputerToolSuite`] with a custom [`ComputerLeaseProvider`] (e.g. `ComputerCoordinator`).
    pub fn with_provider(
        manager: Arc<ComputerManager>,
        provider: Arc<dyn ComputerLeaseProvider>,
    ) -> Self {
        Self { manager, provider }
    }
}

impl McpToolSuite for ComputerToolSuite {
    fn suite_name(&self) -> &'static str {
        "computer"
    }

    fn tools(self: Box<Self>) -> Vec<Arc<dyn McpTool>> {
        let m = self.manager;
        let p = self.provider;
        vec![
            // 4 read-only observation tools (`readOnlyHint: true`, no exclusive lease)
            Arc::new(ComputerStatusTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerWindowsTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerScreenshotTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerCursorTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            // 7 interactive tools (`readOnlyHint: false`, exclusive turn-level lease)
            Arc::new(ComputerFocusWindowTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerClickTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerMoveDragTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerScrollTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerTypeTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerKeyTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerWaitTool {
                manager: m,
                provider: p,
            }),
        ]
    }
}

// =============================================================================
// Shared Parsing & Post-Action Screenshot Helpers
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureAfter {
    None,
    Screenshot,
}

#[derive(Debug, Clone, Copy)]
struct PostCaptureOptions {
    capture_after: CaptureAfter,
    settle_ms: u64,
}

fn get_str<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| args.get(*k).and_then(Value::as_str))
}

fn get_non_empty_str<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    get_str(args, keys).map(str::trim).filter(|s| !s.is_empty())
}

fn get_bool(args: &Value, keys: &[&str], default: bool) -> bool {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_bool))
        .unwrap_or(default)
}

fn get_u64(args: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| args.get(*k).and_then(Value::as_u64))
}

fn get_u32(args: &Value, keys: &[&str], field_name: &str) -> Result<Option<u32>, ToolCallOutput> {
    for k in keys {
        if let Some(val) = args.get(*k) {
            if val.is_null() {
                continue;
            }
            let raw = val.as_u64().ok_or_else(|| {
                ToolCallOutput::error(format!("Invalid integer parameter '{field_name}'."))
            })?;
            let parsed = u32::try_from(raw).map_err(|_| {
                ToolCallOutput::error(format!(
                    "Integer parameter '{field_name}' is out of u32 range: {raw}"
                ))
            })?;
            return Ok(Some(parsed));
        }
    }
    Ok(None)
}

fn get_i32(args: &Value, keys: &[&str], field_name: &str) -> Result<Option<i32>, ToolCallOutput> {
    for k in keys {
        if let Some(val) = args.get(*k) {
            if val.is_null() {
                continue;
            }
            let raw = val.as_i64().ok_or_else(|| {
                ToolCallOutput::error(format!("Invalid integer parameter '{field_name}'."))
            })?;
            let parsed = i32::try_from(raw).map_err(|_| {
                ToolCallOutput::error(format!(
                    "Integer parameter '{field_name}' is out of i32 range: {raw}"
                ))
            })?;
            return Ok(Some(parsed));
        }
    }
    Ok(None)
}

fn get_f64(args: &Value, keys: &[&str], field_name: &str) -> Result<Option<f64>, ToolCallOutput> {
    for k in keys {
        if let Some(val) = args.get(*k) {
            if val.is_null() {
                continue;
            }
            let num = val.as_f64().ok_or_else(|| {
                ToolCallOutput::error(format!("Invalid numeric parameter '{field_name}'."))
            })?;
            if !num.is_finite() {
                return Err(ToolCallOutput::error(format!(
                    "Numeric parameter '{field_name}' must be finite."
                )));
            }
            return Ok(Some(num));
        }
    }
    Ok(None)
}

fn require_f64(args: &Value, keys: &[&str], field_name: &str) -> Result<f64, ToolCallOutput> {
    get_f64(args, keys, field_name)?
        .ok_or_else(|| ToolCallOutput::error(format!("Missing required numeric parameter '{field_name}'.")))
}

fn parse_post_capture(args: &Value) -> Result<PostCaptureOptions, ToolCallOutput> {
    let capture_after = match get_non_empty_str(args, &["capture_after", "captureAfter"]) {
        None => CaptureAfter::None,
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "none" => CaptureAfter::None,
            "screenshot" => CaptureAfter::Screenshot,
            other => {
                return Err(ToolCallOutput::error(format!(
                    "Invalid 'capture_after' value '{other}' (expected \"none\" or \"screenshot\")."
                )));
            }
        },
    };
    let settle_ms = get_u64(args, &["settle_ms", "settleMs"])
        .unwrap_or(DEFAULT_SETTLE_MS)
        .min(MAX_SETTLE_MS);
    Ok(PostCaptureOptions {
        capture_after,
        settle_ms,
    })
}

fn parse_capture_region(args: &Value) -> Result<Option<CaptureRegion>, ToolCallOutput> {
    let Some(val) = args.get("region") else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(obj) = val.as_object() else {
        return Err(ToolCallOutput::error(
            "Parameter 'region' must be an object with integer fields { x, y, width, height }.",
        ));
    };
    let get_req_i32 = |k: &str| -> Result<i32, ToolCallOutput> {
        let raw = obj
            .get(k)
            .and_then(Value::as_i64)
            .ok_or_else(|| ToolCallOutput::error(format!("Missing integer 'region.{k}'.")))?;
        i32::try_from(raw)
            .map_err(|_| ToolCallOutput::error(format!("'region.{k}' is out of i32 range.")))
    };
    let get_req_u32 = |k: &str| -> Result<u32, ToolCallOutput> {
        let raw = obj
            .get(k)
            .and_then(Value::as_u64)
            .ok_or_else(|| ToolCallOutput::error(format!("Missing positive integer 'region.{k}'.")))?;
        u32::try_from(raw)
            .map_err(|_| ToolCallOutput::error(format!("'region.{k}' is out of u32 range.")))
    };
    let region = CaptureRegion {
        x: get_req_i32("x")?,
        y: get_req_i32("y")?,
        width: get_req_u32("width")?,
        height: get_req_u32("height")?,
    };
    region
        .validate()
        .map_err(|err| ToolCallOutput::error(err.to_string()))?;
    Ok(Some(region))
}

fn parse_mouse_button(args: &Value) -> Result<MouseButton, ToolCallOutput> {
    match get_non_empty_str(args, &["button"]) {
        None => Ok(MouseButton::Left),
        Some(raw) => MouseButton::from_str(raw).map_err(|err| ToolCallOutput::error(err.to_string())),
    }
}

fn parse_modifiers(args: &Value) -> Result<Vec<KeyModifier>, ToolCallOutput> {
    let Some(val) = args.get("modifiers") else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return Err(ToolCallOutput::error(
            "Parameter 'modifiers' must be an array of strings (\"meta\", \"ctrl\", \"alt\", \"shift\").",
        ));
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(raw) = item.as_str() else {
            return Err(ToolCallOutput::error(
                "Each entry in 'modifiers' must be a string.",
            ));
        };
        let modifier =
            KeyModifier::from_str(raw).map_err(|err| ToolCallOutput::error(err.to_string()))?;
        out.push(modifier);
    }
    Ok(out)
}

fn serialize_json_output<T: serde::Serialize>(value: &T) -> ToolCallOutput {
    match serde_json::to_value(value) {
        Ok(val) => ToolCallOutput::json(&val),
        Err(err) => ToolCallOutput::error(format!("Failed to serialize computer result: {err}")),
    }
}

fn format_screenshot_summary(shot: &ScreenshotOutput) -> String {
    format!(
        "Captured {}x{} screenshot (target: {}, logical: {}x{} at ({}, {})) saved to \"{}\"",
        shot.width,
        shot.height,
        shot.target_label,
        shot.viewport.logical_width,
        shot.viewport.logical_height,
        shot.viewport.logical_x,
        shot.viewport.logical_y,
        shot.path.display(),
    )
}

async fn sleep_cancellable(duration: Duration, cancel: Option<&CancelFlag>) -> Result<(), String> {
    if duration.is_zero() {
        if cancel.is_some_and(CancelFlag::is_cancelled) {
            return Err("Operation cancelled.".to_string());
        }
        return Ok(());
    }
    if let Some(flag) = cancel {
        if flag.is_cancelled() {
            return Err("Operation cancelled.".to_string());
        }
        tokio::select! {
            _ = tokio::time::sleep(duration) => Ok(()),
            _ = flag.cancelled() => Err("Operation cancelled during post-action settle delay.".to_string()),
        }
    } else {
        tokio::time::sleep(duration).await;
        Ok(())
    }
}

async fn finalize_interactive_result<T: serde::Serialize>(
    manager: &Arc<ComputerManager>,
    ctx: &ComputerToolContext,
    payload: &T,
    post: PostCaptureOptions,
) -> ToolCallOutput {
    let mut value = match serde_json::to_value(payload) {
        Ok(val) => val,
        Err(err) => {
            return ToolCallOutput::error(format!("Failed to serialize computer result: {err}"));
        }
    };

    if post.capture_after == CaptureAfter::None {
        return ToolCallOutput::json(&value);
    }

    if let Err(err) = sleep_cancellable(Duration::from_millis(post.settle_ms), ctx.cancel.as_ref()).await {
        return ToolCallOutput::error(err);
    }

    let mgr = Arc::clone(manager);
    let session_id = ctx.session_id.clone();
    let scope = ctx.scope.clone();
    let shot_res = tokio::task::spawn_blocking(move || {
        mgr.screenshot(&session_id, &scope, ScreenshotOptions::default())
    })
    .await;

    let shot = match shot_res {
        Ok(Ok(s)) => s,
        Ok(Err(err)) => {
            return ToolCallOutput::error(format!(
                "Action succeeded, but post-action screenshot failed: {err}"
            ));
        }
        Err(err) => {
            return ToolCallOutput::error(format!(
                "Action succeeded, but post-action screenshot task failed: {err}"
            ));
        }
    };

    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "screenshot".to_string(),
            json!({
                "width": shot.width,
                "height": shot.height,
                "targetLabel": shot.target_label,
                "path": shot.path.to_string_lossy(),
                "viewport": shot.viewport,
            }),
        );
    }
    let rendered = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
    ToolCallOutput::with_image(rendered, shot.base64, shot.mime_type)
}

fn post_capture_schema_props() -> Value {
    json!({
        "capture_after": {
            "type": "string",
            "enum": ["none", "screenshot"],
            "default": "none",
            "description": "When set to \"screenshot\", waits settle_ms after the action and returns a fresh screenshot image alongside the result."
        },
        "settle_ms": {
            "type": "integer",
            "minimum": 0,
            "maximum": 5000,
            "default": 180,
            "description": "Optional delay in milliseconds (0..=5000, default 180) before capturing when capture_after is \"screenshot\"."
        }
    })
}

fn merge_post_capture_props(mut props: serde_json::Map<String, Value>) -> Value {
    if let Value::Object(extra) = post_capture_schema_props() {
        for (k, v) in extra {
            props.insert(k, v);
        }
    }
    Value::Object(props)
}

// =============================================================================
// 1. Read-Only Tools (`readOnlyHint: true`, no exclusive lease)
// =============================================================================

struct ComputerStatusTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerStatusTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "computer_status".to_string(),
            description: "Inspect OS desktop automation support, Screen Recording and Accessibility permissions, connected displays (logical bounds and scale factor), active conversation target scope, and denylist configuration."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, _args: Value) -> ToolCallOutput {
        let ctx = match self.provider.resolve_context().await {
            Ok(c) => c,
            Err(err) => return ToolCallOutput::error(err),
        };
        let mgr = Arc::clone(&self.manager);
        let scope = ctx.scope;
        match tokio::task::spawn_blocking(move || mgr.status(&scope)).await {
            Ok(report) => serialize_json_output(&report),
            Err(err) => ToolCallOutput::error(format!("computer_status task failed: {err}")),
        }
    }
}

struct ComputerWindowsTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerWindowsTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "computer_windows".to_string(),
            description: "List visible (non-minimized) desktop windows within the active conversation scope, with window_id, app_name, process_name, pid, title, display_id, logical bounds, focus flag, and optional blocked_reason."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "app": {
                        "type": "string",
                        "description": "Optional case-insensitive filter matching app name, process name, or window title."
                    },
                    "include_blocked": {
                        "type": "boolean",
                        "default": false,
                        "description": "When true, include windows blocked by safety guards with their blocked_reason annotated."
                    }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let ctx = match self.provider.resolve_context().await {
            Ok(c) => c,
            Err(err) => return ToolCallOutput::error(err),
        };
        let app_filter = get_non_empty_str(&args, &["app"]).map(ToString::to_string);
        let include_blocked = get_bool(&args, &["include_blocked", "includeBlocked"], false);
        let mgr = Arc::clone(&self.manager);
        let scope = ctx.scope.clone();
        match tokio::task::spawn_blocking(move || {
            mgr.list_windows(&scope, app_filter.as_deref(), include_blocked)
        })
        .await
        {
            Ok(Ok(windows)) => ToolCallOutput::json(&json!({
                "count": windows.len(),
                "scope": ctx.scope,
                "windows": windows,
            })),
            Ok(Err(err)) => ToolCallOutput::error(err.to_string()),
            Err(err) => ToolCallOutput::error(format!("computer_windows task failed: {err}")),
        }
    }
}

struct ComputerScreenshotTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerScreenshotTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "computer_screenshot".to_string(),
            description: "Capture a downscaled JPEG screenshot of a target desktop window, display, or sub-region, persist it to Ollie's computer screenshots directory, record the HiDPI viewport mapping for subsequent pointer coordinates, and return both the summary metadata (dimensions, target, file path) and the JPEG image."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "window_id": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional target window ID (from computer_windows). Automatically defaults to the locked window when the conversation scope is locked."
                    },
                    "display_id": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional display ID (from computer_status) when capturing a display."
                    },
                    "region": {
                        "type": "object",
                        "description": "Optional logical coordinate sub-region relative to the display origin.",
                        "properties": {
                            "x": { "type": "integer" },
                            "y": { "type": "integer" },
                            "width": { "type": "integer", "minimum": 1 },
                            "height": { "type": "integer", "minimum": 1 }
                        },
                        "required": ["x", "y", "width", "height"]
                    },
                    "show_cursor": {
                        "type": "boolean",
                        "default": false,
                        "description": "Overlay a high-contrast cursor crosshair at the current cursor position."
                    }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let window_id = match get_u32(&args, &["window_id", "windowId"], "window_id") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let display_id = match get_u32(&args, &["display_id", "displayId"], "display_id") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let region = match parse_capture_region(&args) {
            Ok(r) => r,
            Err(out) => return out,
        };
        let show_cursor = get_bool(&args, &["show_cursor", "showCursor"], false);

        let ctx = match self.provider.resolve_context().await {
            Ok(c) => c,
            Err(err) => return ToolCallOutput::error(err),
        };
        if matches!(ctx.scope, ComputerScope::Paused) {
            return ToolCallOutput::error(
                "Computer-Use is paused for this conversation. Resume or select a target window before taking screenshots.",
            );
        }

        let mgr = Arc::clone(&self.manager);
        let opts = ScreenshotOptions {
            window_id,
            display_id,
            region,
            show_cursor,
        };
        match tokio::task::spawn_blocking(move || mgr.screenshot(&ctx.session_id, &ctx.scope, opts))
            .await
        {
            Ok(Ok(shot)) => {
                let summary = format_screenshot_summary(&shot);
                ToolCallOutput::with_image(summary, shot.base64, shot.mime_type)
            }
            Ok(Err(err)) => ToolCallOutput::error(err.to_string()),
            Err(err) => ToolCallOutput::error(format!("computer_screenshot task failed: {err}")),
        }
    }
}

struct ComputerCursorTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerCursorTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "computer_cursor".to_string(),
            description: "Read the current mouse cursor position in OS logical coordinates and mapped to the latest screenshot canvas coordinates for this session."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, _args: Value) -> ToolCallOutput {
        let ctx = match self.provider.resolve_context().await {
            Ok(c) => c,
            Err(err) => return ToolCallOutput::error(err),
        };
        let mgr = Arc::clone(&self.manager);
        match tokio::task::spawn_blocking(move || mgr.cursor(&ctx.session_id)).await {
            Ok(Ok(pos)) => serialize_json_output(&pos),
            Ok(Err(err)) => ToolCallOutput::error(err.to_string()),
            Err(err) => ToolCallOutput::error(format!("computer_cursor task failed: {err}")),
        }
    }
}

// =============================================================================
// 2. Interactive Tools (`readOnlyHint: false`, exclusive turn-level lease)
// =============================================================================

struct ComputerFocusWindowTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerFocusWindowTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "window_id".to_string(),
            json!({
                "type": "integer",
                "minimum": 0,
                "description": "Target window ID (from computer_windows) to bring to the foreground."
            }),
        );
        props.insert(
            "app".to_string(),
            json!({
                "type": "string",
                "description": "Application name, process name, or title substring to focus when window_id is omitted."
            }),
        );
        ToolSpec {
            name: "computer_focus_window".to_string(),
            description: "Bring an allowed, in-scope desktop window to the foreground and remember it as the active target window for focus restoration."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props)
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let window_id = match get_u32(&args, &["window_id", "windowId"], "window_id") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let app = get_non_empty_str(&args, &["app"]).map(ToString::to_string);
        if window_id.is_none() && app.is_none() {
            return ToolCallOutput::error(
                "Missing required parameter: provide either 'window_id' or 'app'.",
            );
        }
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_focus_window").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let focused = match tokio::task::spawn_blocking(move || {
            mgr.focus_window(&session_id, &scope, window_id, app.as_deref())
        })
        .await
        {
            Ok(Ok(win)) => win,
            Ok(Err(err)) => return ToolCallOutput::error(err.to_string()),
            Err(err) => {
                return ToolCallOutput::error(format!("computer_focus_window task failed: {err}"));
            }
        };

        lease_guard.update_target(Some(&focused.app_name), Some(&focused.title));
        finalize_interactive_result(&self.manager, &ctx, &focused, post).await
    }
}

struct ComputerClickTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerClickTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "x".to_string(),
            json!({ "type": "number", "description": "Horizontal coordinate in the latest screenshot image space." }),
        );
        props.insert(
            "y".to_string(),
            json!({ "type": "number", "description": "Vertical coordinate in the latest screenshot image space." }),
        );
        props.insert(
            "window_id".to_string(),
            json!({ "type": "integer", "minimum": 0, "description": "Optional target window ID to validate and focus before clicking." }),
        );
        props.insert(
            "button".to_string(),
            json!({ "type": "string", "enum": ["left", "right", "middle"], "default": "left", "description": "Mouse button to click." }),
        );
        props.insert(
            "clicks".to_string(),
            json!({ "type": "integer", "enum": [1, 2, 3], "default": 1, "description": "Number of clicks (1 = single, 2 = double, 3 = triple)." }),
        );
        props.insert(
            "modifiers".to_string(),
            json!({
                "type": "array",
                "items": { "type": "string", "enum": ["meta", "ctrl", "alt", "shift"] },
                "description": "Optional modifier keys held during the click."
            }),
        );
        ToolSpec {
            name: "computer_click".to_string(),
            description: "Click at screenshot coordinates (x, y) after mapping to OS logical coordinates, verifying safety guards/scope/UIPI, restoring target focus if needed, and checking for physical mouse takeover."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props),
                "required": ["x", "y"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let x = match require_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match require_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let window_id = match get_u32(&args, &["window_id", "windowId"], "window_id") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let button = match parse_mouse_button(&args) {
            Ok(b) => b,
            Err(out) => return out,
        };
        let clicks_raw = match get_u32(&args, &["clicks"], "clicks") {
            Ok(v) => v.unwrap_or(1),
            Err(out) => return out,
        };
        if !(1..=3).contains(&clicks_raw) {
            return ToolCallOutput::error(format!(
                "Parameter 'clicks' must be 1, 2, or 3 (got {clicks_raw})."
            ));
        }
        let modifiers = match parse_modifiers(&args) {
            Ok(m) => m,
            Err(out) => return out,
        };
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_click").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let opts = ClickOptions {
            x,
            y,
            window_id,
            button,
            clicks: clicks_raw as u8,
            modifiers,
        };
        let result = match tokio::task::spawn_blocking(move || mgr.click(&session_id, &scope, opts))
            .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return ToolCallOutput::error(err.to_string()),
            Err(err) => return ToolCallOutput::error(format!("computer_click task failed: {err}")),
        };

        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result(&self.manager, &ctx, &result, post).await
    }
}

struct ComputerMoveDragTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerMoveDragTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "action".to_string(),
            json!({ "type": "string", "enum": ["move", "drag"], "description": "Whether to move the cursor or press-and-drag." }),
        );
        props.insert(
            "from_x".to_string(),
            json!({ "type": "number", "description": "Optional starting X coordinate in screenshot space for drag (defaults to current cursor)." }),
        );
        props.insert(
            "from_y".to_string(),
            json!({ "type": "number", "description": "Optional starting Y coordinate in screenshot space for drag (defaults to current cursor)." }),
        );
        props.insert(
            "x".to_string(),
            json!({ "type": "number", "description": "Destination X coordinate in screenshot image space." }),
        );
        props.insert(
            "y".to_string(),
            json!({ "type": "number", "description": "Destination Y coordinate in screenshot image space." }),
        );
        props.insert(
            "button".to_string(),
            json!({ "type": "string", "enum": ["left", "right", "middle"], "default": "left", "description": "Mouse button held during drag." }),
        );
        props.insert(
            "steps".to_string(),
            json!({ "type": "integer", "minimum": 1, "maximum": 200, "default": 12, "description": "Number of smooth interpolation steps during drag." }),
        );
        ToolSpec {
            name: "computer_move_drag".to_string(),
            description: "Move the cursor to (x, y) or smoothly drag from (from_x, from_y) to (x, y) with physical mouse takeover checks and automatic button release on abort."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props),
                "required": ["action", "x", "y"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(action_raw) = get_non_empty_str(&args, &["action"]) else {
            return ToolCallOutput::error(
                "Missing required parameter 'action' (expected \"move\" or \"drag\").",
            );
        };
        let action = match action_raw.to_ascii_lowercase().as_str() {
            "move" => MoveDragAction::Move,
            "drag" => MoveDragAction::Drag,
            other => {
                return ToolCallOutput::error(format!(
                    "Invalid 'action' value '{other}' (expected \"move\" or \"drag\")."
                ));
            }
        };
        let from_x = match get_f64(&args, &["from_x", "fromX"], "from_x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let from_y = match get_f64(&args, &["from_y", "fromY"], "from_y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let x = match require_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match require_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let button = match parse_mouse_button(&args) {
            Ok(b) => b,
            Err(out) => return out,
        };
        let steps = match get_u32(&args, &["steps"], "steps") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_move_drag").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let cancel = ctx.cancel.clone();
        let opts = MoveDragOptions {
            action,
            from_x,
            from_y,
            x,
            y,
            button,
            steps,
            step_interval_ms: None,
        };
        let result = match tokio::task::spawn_blocking(move || {
            mgr.move_drag(&session_id, &scope, opts, cancel.as_ref())
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return ToolCallOutput::error(err.to_string()),
            Err(err) => {
                return ToolCallOutput::error(format!("computer_move_drag task failed: {err}"));
            }
        };

        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result(&self.manager, &ctx, &result, post).await
    }
}

struct ComputerScrollTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerScrollTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "direction".to_string(),
            json!({ "type": "string", "enum": ["up", "down", "left", "right"], "description": "Scroll direction." }),
        );
        props.insert(
            "amount".to_string(),
            json!({ "type": "integer", "minimum": 1, "maximum": 50, "default": 3, "description": "Scroll wheel notches (1..=50, default 3)." }),
        );
        props.insert(
            "x".to_string(),
            json!({ "type": "number", "description": "Optional screenshot X coordinate to position cursor before scrolling." }),
        );
        props.insert(
            "y".to_string(),
            json!({ "type": "number", "description": "Optional screenshot Y coordinate to position cursor before scrolling." }),
        );
        ToolSpec {
            name: "computer_scroll".to_string(),
            description: "Scroll the mouse wheel vertically or horizontally at the current cursor or specified screenshot coordinates (x, y)."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props),
                "required": ["direction"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(dir_raw) = get_non_empty_str(&args, &["direction"]) else {
            return ToolCallOutput::error(
                "Missing required parameter 'direction' (expected \"up\", \"down\", \"left\", or \"right\").",
            );
        };
        let direction = match ScrollDirection::from_str(dir_raw) {
            Ok(d) => d,
            Err(err) => return ToolCallOutput::error(err.to_string()),
        };
        let amount = match get_i32(&args, &["amount"], "amount") {
            Ok(v) => v.unwrap_or(3),
            Err(out) => return out,
        };
        let x = match get_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match get_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_scroll").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let opts = ScrollOptions {
            direction,
            amount,
            x,
            y,
        };
        let result = match tokio::task::spawn_blocking(move || mgr.scroll(&session_id, &scope, opts))
            .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return ToolCallOutput::error(err.to_string()),
            Err(err) => return ToolCallOutput::error(format!("computer_scroll task failed: {err}")),
        };

        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result(&self.manager, &ctx, &result, post).await
    }
}

struct ComputerTypeTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerTypeTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "text".to_string(),
            json!({ "type": "string", "description": "Unicode text to type directly into the focused input without modifying the OS clipboard." }),
        );
        props.insert(
            "x".to_string(),
            json!({ "type": "number", "description": "Optional screenshot X coordinate to click before typing." }),
        );
        props.insert(
            "y".to_string(),
            json!({ "type": "number", "description": "Optional screenshot Y coordinate to click before typing." }),
        );
        props.insert(
            "clear".to_string(),
            json!({ "type": "boolean", "default": false, "description": "When true, select-all and clear existing text before typing." }),
        );
        props.insert(
            "submit".to_string(),
            json!({ "type": "boolean", "default": false, "description": "When true, press Enter after typing." }),
        );
        ToolSpec {
            name: "computer_type".to_string(),
            description: "Type Unicode text directly via OS keyboard synthesis (never touching the clipboard), optionally clicking (x, y), clearing existing input, or pressing Enter."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props),
                "required": ["text"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(text) = get_str(&args, &["text"]).map(ToString::to_string) else {
            return ToolCallOutput::error("Missing required string parameter 'text'.");
        };
        let x = match get_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match get_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let clear = get_bool(&args, &["clear"], false);
        let submit = get_bool(&args, &["submit"], false);
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_type").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let opts = TypeTextOptions {
            text,
            x,
            y,
            clear,
            submit,
        };
        let result = match tokio::task::spawn_blocking(move || mgr.type_text(&session_id, &scope, opts))
            .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return ToolCallOutput::error(err.to_string()),
            Err(err) => return ToolCallOutput::error(format!("computer_type task failed: {err}")),
        };

        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result(&self.manager, &ctx, &result, post).await
    }
}

struct ComputerKeyTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerKeyTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "key".to_string(),
            json!({ "type": "string", "description": "Single key (e.g. \"Enter\", \"Escape\", \"Tab\", \"ArrowDown\", \"F5\") or modifier chord (e.g. \"Meta+s\", \"Control+Shift+p\")." }),
        );
        props.insert(
            "repeat".to_string(),
            json!({ "type": "integer", "minimum": 1, "maximum": 50, "default": 1, "description": "Number of times to send the key press (1..=50, default 1)." }),
        );
        ToolSpec {
            name: "computer_key".to_string(),
            description: "Send a keyboard key or shortcut chord to the focused target window with automatic focus restoration and RAII modifier key release."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props),
                "required": ["key"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(key) = get_non_empty_str(&args, &["key"]).map(ToString::to_string) else {
            return ToolCallOutput::error("Missing required non-empty string parameter 'key'.");
        };
        let repeat = match get_u32(&args, &["repeat"], "repeat") {
            Ok(v) => v.unwrap_or(1),
            Err(out) => return out,
        };
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_key").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let result = match tokio::task::spawn_blocking(move || {
            mgr.press_key(&session_id, &scope, &key, repeat)
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return ToolCallOutput::error(err.to_string()),
            Err(err) => return ToolCallOutput::error(format!("computer_key task failed: {err}")),
        };

        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result(&self.manager, &ctx, &result, post).await
    }
}

struct ComputerWaitTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerWaitTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "duration_ms".to_string(),
            json!({ "type": "integer", "minimum": 100, "maximum": 15000, "description": "Fixed delay in milliseconds (100..=15000, default 500 when window_title is omitted)." }),
        );
        props.insert(
            "window_title".to_string(),
            json!({ "type": "string", "description": "Optional window title substring to poll for until an allowed in-scope window appears." }),
        );
        props.insert(
            "timeout_ms".to_string(),
            json!({ "type": "integer", "minimum": 100, "maximum": 15000, "description": "Maximum polling timeout in milliseconds (100..=15000, default 5000) when window_title is set." }),
        );
        ToolSpec {
            name: "computer_wait".to_string(),
            description: "Wait for a fixed duration (100..=15000ms) or poll until an in-scope desktop window with a matching title appears, aborting immediately on cancellation."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props)
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let duration_ms = get_u64(&args, &["duration_ms", "durationMs"]);
        let window_title =
            get_non_empty_str(&args, &["window_title", "windowTitle"]).map(ToString::to_string);
        let timeout_ms = get_u64(&args, &["timeout_ms", "timeoutMs"]);
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive("computer_wait").await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let opts = WaitOptions {
            duration_ms,
            window_title,
            timeout_ms,
        };
        let result = match self.manager.wait(&ctx.scope, opts, ctx.cancel.as_ref()).await {
            Ok(r) => r,
            Err(err) => return ToolCallOutput::error(err.to_string()),
        };

        if let Some(ref win) = result.matched_window {
            lease_guard.update_target(Some(&win.app_name), Some(&win.title));
        }
        finalize_interactive_result(&self.manager, &ctx, &result, post).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ContentBlock;
    use crate::ToolRegistry;
    use ollie_computer::{ComputerConfig, MockPlatformBackend, MockPlatformState, WindowInfo};
    use ollie_core::AgentExecutionMode;
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    fn sample_window() -> WindowInfo {
        WindowInfo {
            window_id: 42,
            app_name: "Notes".to_string(),
            process_name: "com.apple.Notes".to_string(),
            pid: 500,
            title: "Meeting Scratchpad".to_string(),
            display_id: Some(1),
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            is_focused: true,
            is_minimized: false,
            blocked_reason: None,
        }
    }

    fn make_mock_manager() -> (TempDir, Arc<ComputerManager>) {
        let tmp = TempDir::new().unwrap();
        let mut cfg = ComputerConfig::new(tmp.path().join("screenshots"));
        cfg.self_pid = 99999;
        let state = MockPlatformState {
            windows: vec![sample_window()],
            ..Default::default()
        };
        let backend = Arc::new(MockPlatformBackend::with_state(state));
        (tmp, Arc::new(ComputerManager::with_backend(cfg, backend)))
    }

    struct CountingLeaseProvider {
        resolve_calls: AtomicUsize,
        interactive_calls: AtomicUsize,
        scope: ComputerScope,
    }

    #[async_trait]
    impl ComputerLeaseProvider for CountingLeaseProvider {
        async fn resolve_context(&self) -> Result<ComputerToolContext, String> {
            self.resolve_calls.fetch_add(1, Ordering::SeqCst);
            Ok(ComputerToolContext {
                session_id: "test-session".to_string(),
                scope: self.scope.clone(),
                cancel: None,
            })
        }

        async fn acquire_interactive(
            &self,
            _tool_name: &str,
        ) -> Result<(ComputerToolContext, Box<dyn ComputerLeaseGuard>), String> {
            self.interactive_calls.fetch_add(1, Ordering::SeqCst);
            if matches!(self.scope, ComputerScope::Paused) {
                return Err("Computer-Use is paused for this conversation.".to_string());
            }
            Ok((
                ComputerToolContext {
                    session_id: "test-session".to_string(),
                    scope: self.scope.clone(),
                    cancel: None,
                },
                Box::new(NoopLeaseGuard),
            ))
        }
    }

    #[tokio::test]
    async fn suite_registers_exact_11_tools_and_enforces_plan_mode_and_read_only_no_lease() {
        let (_tmp, manager) = make_mock_manager();
        let provider = Arc::new(CountingLeaseProvider {
            resolve_calls: AtomicUsize::new(0),
            interactive_calls: AtomicUsize::new(0),
            scope: ComputerScope::FullDesktop,
        });
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::with_provider(
            manager,
            provider.clone(),
        )));

        let specs = registry.list_specs();
        assert_eq!(specs.len(), COMPUTER_TOOL_COUNT);
        assert_eq!(specs.len(), 11);

        let expected_read_only: HashSet<&str> = [
            "computer_status",
            "computer_windows",
            "computer_screenshot",
            "computer_cursor",
        ]
        .into_iter()
        .collect();

        let expected_interactive: HashSet<&str> = [
            "computer_focus_window",
            "computer_click",
            "computer_move_drag",
            "computer_scroll",
            "computer_type",
            "computer_key",
            "computer_wait",
        ]
        .into_iter()
        .collect();

        for spec in &specs {
            if expected_read_only.contains(spec.name.as_str()) {
                assert_eq!(
                    spec.annotations.read_only_hint,
                    Some(true),
                    "tool '{}' must be readOnlyHint=true",
                    spec.name
                );
            } else {
                assert!(
                    expected_interactive.contains(spec.name.as_str()),
                    "unexpected tool '{}'",
                    spec.name
                );
                assert_eq!(
                    spec.annotations.read_only_hint,
                    Some(false),
                    "tool '{}' must be readOnlyHint=false",
                    spec.name
                );
                // Every interactive tool must declare capture_after & settle_ms in its schema
                let props = spec.input_schema["properties"].as_object().unwrap();
                assert!(props.contains_key("capture_after"), "{}", spec.name);
                assert!(props.contains_key("settle_ms"), "{}", spec.name);
            }
        }

        // Plan mode allows all 4 read-only tools and NEVER acquires interactive lease
        for ro in &expected_read_only {
            let out = registry
                .call_tool(ro, json!({}), AgentExecutionMode::Plan)
                .await
                .unwrap();
            assert!(!out.is_error, "Plan mode should allow '{ro}': {out:?}");
        }
        assert_eq!(provider.resolve_calls.load(Ordering::SeqCst), 4);
        assert_eq!(provider.interactive_calls.load(Ordering::SeqCst), 0);

        // Plan mode denies all 7 interactive tools before touching provider or manager
        for rw in &expected_interactive {
            let out = registry
                .call_tool(rw, json!({}), AgentExecutionMode::Plan)
                .await
                .unwrap();
            assert!(out.is_error, "Plan mode must deny '{rw}'");
            assert!(
                matches!(&out.content[0], ContentBlock::Text { text } if text.contains("Denied in Plan mode")),
                "unexpected denial text for '{rw}': {out:?}"
            );
        }
        assert_eq!(
            provider.interactive_calls.load(Ordering::SeqCst),
            0,
            "Plan-denied tools must never acquire interactive lease"
        );
    }

    #[tokio::test]
    async fn capture_after_screenshot_returns_multimodal_jpeg_with_saved_path() {
        let (_tmp, manager) = make_mock_manager();
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::new(manager)));

        // First establish viewport mapping via computer_screenshot
        let initial = registry
            .call_tool("computer_screenshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!initial.is_error, "{initial:?}");
        assert_eq!(initial.content.len(), 2);
        assert!(matches!(
            &initial.content[1],
            ContentBlock::Image { mime_type, data } if mime_type == "image/jpeg" && !data.is_empty()
        ));

        // Interactive click with capture_after="screenshot" and settle_ms=0 returns text + JPEG
        let clicked = registry
            .call_tool(
                "computer_click",
                json!({
                    "x": 320,
                    "y": 240,
                    "capture_after": "screenshot",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!clicked.is_error, "click failed: {clicked:?}");
        assert_eq!(clicked.content.len(), 2);
        match &clicked.content[0] {
            ContentBlock::Text { text } => {
                let parsed: Value = serde_json::from_str(text).unwrap();
                assert_eq!(parsed["targetApp"], "Notes");
                assert!(parsed["screenshot"]["path"]
                    .as_str()
                    .unwrap()
                    .contains("screenshots"));
                assert_eq!(parsed["screenshot"]["width"], 1280);
            }
            other => panic!("expected text block, got {other:?}"),
        }
        assert!(matches!(
            &clicked.content[1],
            ContentBlock::Image { mime_type, data } if mime_type == "image/jpeg" && !data.is_empty()
        ));

        // Interactive click with default capture_after ("none") returns text-only
        let clicked_no_img = registry
            .call_tool(
                "computer_click",
                json!({ "x": 320, "y": 240 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!clicked_no_img.is_error);
        assert_eq!(clicked_no_img.content.len(), 1);
    }

    #[tokio::test]
    async fn paused_scope_refuses_screenshots_and_interactive_tools() {
        let (_tmp, manager) = make_mock_manager();
        let provider = Arc::new(DefaultComputerLeaseProvider::new(
            "paused-session",
            ComputerScope::Paused,
        ));
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::with_provider(manager, provider)));

        let shot = registry
            .call_tool("computer_screenshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(shot.is_error);

        let click = registry
            .call_tool(
                "computer_click",
                json!({ "x": 100, "y": 100 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(click.is_error);

        // computer_status still works to report paused state
        let status = registry
            .call_tool("computer_status", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!status.is_error);
    }
}

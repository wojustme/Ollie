//! Built-in Computer-Use MCP tool suite backed by `ollie-computer`.
//!
//! Exposes 14 orthogonal desktop automation tools split across:
//! - 5 read-only observation tools (`readOnlyHint: true`, allowed in Plan mode, no exclusive lease):
//!   `computer_status`, `computer_windows`, `computer_screenshot`, `computer_cursor`,
//!   `computer_snapshot`
//! - 9 interactive tools (`readOnlyHint: false`, denied in Plan mode by `ToolRegistry`,
//!   acquire turn-level exclusive lease via [`ComputerLeaseProvider`]):
//!   `computer_open_app`, `computer_focus_window`, `computer_click`, `computer_move_drag`, `computer_scroll`,
//!   `computer_type`, `computer_key`, `computer_wait`, `computer_batch`
//!
//! All 9 interactive tools support optional `capture_after?: "none" | "screenshot" | "snapshot" | "both"`
//! (default `"none"`), `capture_scope?: "window" | "display"` (default `"window"`),
//! and `settle_ms?: u64` (default `180`, clamped `0..=5000`).

use crate::protocol::{ContentBlock, ToolAnnotations, ToolCallOutput, ToolSpec};
use crate::registry::{McpTool, McpToolSuite};
use async_trait::async_trait;
use ollie_computer::{
    BatchOptions, BatchStep, CancelFlag, CaptureRegion, ClickOptions, ComputerError,
    ComputerManager, ComputerScope, KeyModifier, MouseButton, MoveDragAction, MoveDragOptions,
    ScreenshotOptions, ScreenshotOutput, ScrollDirection, ScrollOptions, SnapshotOptions,
    SnapshotOutput, TypeTextOptions, WaitOptions, DEFAULT_BATCH_DELAY_MS,
    DEFAULT_SNAPSHOT_MAX_DEPTH, DEFAULT_SNAPSHOT_MAX_ELEMENTS, DEFAULT_SNAPSHOT_TIMEOUT_MS,
    MAX_BATCH_DELAY_MS, MAX_BATCH_STEPS, MAX_SNAPSHOT_MAX_DEPTH, MAX_SNAPSHOT_MAX_ELEMENTS,
    MAX_SNAPSHOT_TIMEOUT_MS, MIN_SNAPSHOT_MAX_DEPTH, MIN_SNAPSHOT_MAX_ELEMENTS,
    MIN_SNAPSHOT_TIMEOUT_MS,
};
use ollie_core::{
    TOOL_COMPUTER_BATCH, TOOL_COMPUTER_CLICK, TOOL_COMPUTER_CURSOR, TOOL_COMPUTER_FOCUS_WINDOW,
    TOOL_COMPUTER_KEY, TOOL_COMPUTER_MOVE_DRAG, TOOL_COMPUTER_OPEN_APP, TOOL_COMPUTER_SCREENSHOT,
    TOOL_COMPUTER_SCROLL, TOOL_COMPUTER_SNAPSHOT, TOOL_COMPUTER_STATUS, TOOL_COMPUTER_TYPE,
    TOOL_COMPUTER_WAIT, TOOL_COMPUTER_WINDOWS,
};
use serde_json::{json, Value};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

/// Exact number of built-in tools registered by [`ComputerToolSuite`].
pub const COMPUTER_TOOL_COUNT: usize = 14;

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

    /// Report the latest persisted screenshot path captured during this interaction so
    /// host UI can render a live Picture-in-Picture preview without stealing window focus.
    fn update_screenshot(&self, _path: &str) {}

    /// Record that a non-silent foreground interaction preempted `prev_pid` in favor of
    /// `target_pid`, enabling turn-end focus restoration when `restore_previous_focus` is enabled.
    fn record_focus_preempted(&self, _prev_pid: u32, _target_pid: Option<u32>) {}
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

    /// Report a freshly persisted screenshot path for the given session (used by read-only
    /// `computer_screenshot` calls as well as interactive post-captures to drive live PiP preview).
    fn report_screenshot(&self, _session_id: &str, _path: &str) {}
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

mod cua;
pub use cua::CuaDriver;

/// Built-in MCP suite exposing Ollie's pure-Rust [`ComputerManager`].
pub struct ComputerToolSuite {
    driver: Option<Arc<CuaDriver>>,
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
        Self { manager, provider, driver: None }
    }

    pub fn with_driver(mut self, driver: Arc<CuaDriver>) -> Self {
        self.driver = Some(driver);
        self
    }
}

impl McpToolSuite for ComputerToolSuite {
    fn suite_name(&self) -> &'static str {
        "computer"
    }

    fn tools(self: Box<Self>) -> Vec<Arc<dyn McpTool>> {
        let m = self.manager;
        let p = self.provider;
        let tools: Vec<Arc<dyn McpTool>> = vec![
            // 5 read-only observation tools (`readOnlyHint: true`, no exclusive lease)
            Arc::new(ComputerStatusTool {
                driver: self.driver.clone(),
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
            Arc::new(ComputerSnapshotTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            // 9 interactive tools (`readOnlyHint: false`, exclusive turn-level lease)
            Arc::new(cua::OpenApp {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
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
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
            Arc::new(ComputerBatchTool {
                manager: Arc::clone(&m),
                provider: Arc::clone(&p),
            }),
        ];
        match self.driver {
            Some(driver) => cua::wrap(tools, m, p, driver),
            None => tools,
        }
    }
}

// =============================================================================
// Shared Parsing & Post-Action Screenshot Helpers
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureAfter {
    None,
    Screenshot,
    Snapshot,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureScope {
    Window,
    Display,
}

#[derive(Debug, Clone, Copy)]
struct PostCaptureOptions {
    capture_after: CaptureAfter,
    capture_scope: CaptureScope,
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

fn get_u64_checked(
    args: &Value,
    keys: &[&str],
    field_name: &str,
) -> Result<Option<u64>, ToolCallOutput> {
    for k in keys {
        if let Some(val) = args.get(*k) {
            if val.is_null() {
                continue;
            }
            let raw = val.as_u64().ok_or_else(|| {
                ToolCallOutput::error(format!("Invalid integer parameter '{field_name}'."))
            })?;
            return Ok(Some(raw));
        }
    }
    Ok(None)
}

fn get_element_ref(args: &Value) -> Option<String> {
    get_non_empty_str(args, &["ref", "element_ref", "elementRef"]).map(ToString::to_string)
}

fn parse_post_capture(args: &Value) -> Result<PostCaptureOptions, ToolCallOutput> {
    let capture_after = match get_non_empty_str(args, &["capture_after", "captureAfter"]) {
        None => CaptureAfter::None,
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "none" => CaptureAfter::None,
            "screenshot" => CaptureAfter::Screenshot,
            "snapshot" => CaptureAfter::Snapshot,
            "both" => CaptureAfter::Both,
            other => {
                return Err(ToolCallOutput::error(format!(
                    "Invalid 'capture_after' value '{other}' (expected \"none\", \"screenshot\", \"snapshot\", or \"both\")."
                )));
            }
        },
    };
    let capture_scope = match get_non_empty_str(args, &["capture_scope", "captureScope"]) {
        None => CaptureScope::Window,
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "window" => CaptureScope::Window,
            "display" => CaptureScope::Display,
            other => {
                return Err(ToolCallOutput::error(format!(
                    "Invalid 'capture_scope' value '{other}' (expected \"window\" or \"display\")."
                )));
            }
        },
    };
    let settle_ms = get_u64(args, &["settle_ms", "settleMs"])
        .unwrap_or(DEFAULT_SETTLE_MS)
        .min(MAX_SETTLE_MS);
    Ok(PostCaptureOptions {
        capture_after,
        capture_scope,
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

fn native_error_output(err: ComputerError) -> ToolCallOutput {
    match &err {
        ComputerError::PermissionDenied { permission, detail } => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "permission_denied",
                "retryable": false,
                "safeToRetry": false,
                "missingPermissions": [format!("{permission:?}").to_ascii_lowercase()],
                "error": detail,
                "hint": "Stop immediately and ask the user to grant the missing permissions in Ollie Settings > Computer Control. Do not run shell/AppleScript workarounds or retry."
            })
            .to_string(),
        ),
        ComputerError::WindowNotFound(detail) => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "window_not_found",
                "retryable": true,
                "safeToRetry": true,
                "error": format!("Window not found: {detail}"),
                "hint": "Call ollie_tool_computer_windows to inspect currently available windows or ollie_tool_computer_open_app to launch/restore the application."
            })
            .to_string(),
        ),
        ComputerError::TargetOccluded {
            expected_app,
            expected_window_id,
            occluding_app,
            occluding_window_id,
        } => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "target_occluded",
                "retryable": true,
                "safeToRetry": true,
                "expectedWindowId": expected_window_id,
                "expectedApp": expected_app,
                "occludingWindowId": occluding_window_id,
                "occludingApp": occluding_app,
                "error": err.to_string(),
                "hint": "The target window was covered by another app and input was blocked to prevent misdirected typing/clicking. Call ollie_tool_computer_focus_window on the target window or use a fresh ollie_tool_computer_snapshot ref."
            })
            .to_string(),
        ),
        ComputerError::ScopeViolation { detail } => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "scope_violation",
                "retryable": false,
                "safeToRetry": false,
                "error": detail
            })
            .to_string(),
        ),
        ComputerError::BlockedTarget { reason, detail, .. } => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "blocked_target",
                "retryable": false,
                "safeToRetry": false,
                "reason": reason,
                "error": detail
            })
            .to_string(),
        ),
        ComputerError::UserTakeover { distance, .. } => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "user_takeover",
                "retryable": false,
                "safeToRetry": false,
                "distancePx": distance,
                "error": err.to_string()
            })
            .to_string(),
        ),
        ComputerError::Cancelled(detail) => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "cancelled",
                "retryable": false,
                "safeToRetry": false,
                "error": detail
            })
            .to_string(),
        ),
        _ => ToolCallOutput::error(
            json!({
                "driver": "native",
                "code": "computer_error",
                "error": err.to_string()
            })
            .to_string(),
        ),
    }
}

pub(in crate::suites::computer) async fn read_frontmost_pid(
    manager: &Arc<ComputerManager>,
) -> Option<u32> {
    let mgr = Arc::clone(manager);
    tokio::task::spawn_blocking(move || mgr.backend().frontmost_pid())
        .await
        .ok()
        .flatten()
}

pub(in crate::suites::computer) async fn maybe_record_focus_preempted(
    lease_guard: &dyn ComputerLeaseGuard,
    prev_pid: Option<u32>,
    target_pid: Option<u32>,
    used_ax_action: bool,
    manager: &Arc<ComputerManager>,
) {
    if used_ax_action {
        return;
    }
    let Some(prev) = prev_pid else {
        return;
    };
    let effective_target = match target_pid {
        Some(pid) => Some(pid),
        None => read_frontmost_pid(manager).await,
    };
    if effective_target != Some(prev) {
        lease_guard.record_focus_preempted(prev, effective_target);
    }
}

fn is_sparse_snapshot(snap: &SnapshotOutput) -> bool {
    let has_editable = snap.elements.iter().any(|e| {
        matches!(
            e.role.as_str(),
            "textfield" | "textarea" | "combobox" | "secure_textfield"
        )
    });
    snap.elements.len() <= 3 && !has_editable
}

fn format_screenshot_json(shot: &ScreenshotOutput) -> Value {
    let path_str = shot.path.to_string_lossy().into_owned();
    let mut shot_val = json!({
        "width": shot.width,
        "height": shot.height,
        "targetLabel": shot.target_label,
        "path": path_str,
        "viewport": shot.viewport,
    });
    let mut payload = json!({
        "driver": "native",
        "screenshot": shot_val,
    });
    if let Some(wid) = shot.viewport.window_id {
        payload["windowId"] = json!(wid);
    }
    if let Some(did) = shot.viewport.display_id {
        payload["displayId"] = json!(did);
    }
    if let Some(diff) = &shot.diff {
        payload["imageChanged"] = json!(diff.image_changed);
        payload["changedRatio"] = json!(diff.changed_ratio);
        if let Some(region) = diff.changed_region {
            payload["changedRegion"] = json!(region);
        }
        if diff.unchanged_streak >= 2 {
            payload["unchangedStreak"] = json!(diff.unchanged_streak);
            payload["hint"] = json!(
                "Window content is unchanged across consecutive screenshots. Stop polling screenshots; check focus or report the current state."
            );
        }
        shot_val["diff"] = json!(diff);
        payload["screenshot"] = shot_val;
    }
    payload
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

fn capture_post_screenshot(
    manager: &ComputerManager,
    session_id: &str,
    scope: &ComputerScope,
    capture_scope: CaptureScope,
    preferred_window_id: Option<u32>,
) -> ollie_computer::ComputerResult<ScreenshotOutput> {
    if capture_scope == CaptureScope::Display || matches!(scope, ComputerScope::LockedWindow { .. })
    {
        return manager.screenshot(session_id, scope, ScreenshotOptions::default());
    }

    if let Some(wid) = preferred_window_id {
        let win_opts = ScreenshotOptions {
            window_id: Some(wid),
            ..Default::default()
        };
        let fallback_display_id = manager
            .last_target_window(session_id)
            .and_then(|w| w.display_id)
            .or_else(|| manager.last_viewport(session_id).and_then(|v| v.display_id));
        match manager.screenshot(session_id, scope, win_opts) {
            Ok(shot) => return Ok(shot),
            Err(ComputerError::WindowNotFound(_) | ComputerError::CaptureFailed(_))
                if matches!(scope, ComputerScope::FullDesktop) =>
            {
                let fallback_opts = ScreenshotOptions {
                    display_id: fallback_display_id,
                    ..Default::default()
                };
                return manager
                    .screenshot(session_id, scope, fallback_opts)
                    .or_else(|_| manager.screenshot(session_id, scope, ScreenshotOptions::default()));
            }
            Err(
                ComputerError::WindowNotFound(_)
                | ComputerError::CaptureFailed(_)
                | ComputerError::ScopeViolation { .. },
            ) if matches!(scope, ComputerScope::LockedApp { .. }) => {
                let fallback_opts = ScreenshotOptions {
                    display_id: fallback_display_id,
                    ..Default::default()
                };
                return manager
                    .screenshot(session_id, scope, fallback_opts)
                    .or_else(|_| manager.screenshot(session_id, scope, ScreenshotOptions::default()));
            }
            Err(err) => return Err(err),
        }
    }

    manager.screenshot(session_id, scope, ScreenshotOptions::default())
}

fn capture_post_snapshot(
    manager: &ComputerManager,
    session_id: &str,
    scope: &ComputerScope,
    preferred_window_id: Option<u32>,
) -> ollie_computer::ComputerResult<SnapshotOutput> {
    let window_id = if matches!(scope, ComputerScope::LockedWindow { .. }) {
        None
    } else {
        preferred_window_id
    };
    let opts = SnapshotOptions {
        window_id,
        ..Default::default()
    };
    match manager.snapshot(session_id, scope, opts) {
        Ok(snap) => Ok(snap),
        Err(ComputerError::WindowNotFound(_) | ComputerError::ScopeViolation { .. })
            if window_id.is_some() =>
        {
            manager.snapshot(session_id, scope, SnapshotOptions::default())
        }
        Err(err) => Err(err),
    }
}

fn format_json_with_error(value: &Value, is_error: bool) -> ToolCallOutput {
    let rendered = serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string());
    ToolCallOutput {
        content: vec![ContentBlock::Text { text: rendered }],
        is_error,
    }
}

pub(in crate::suites::computer) async fn finalize_interactive_result_with_provider<
    T: serde::Serialize,
>(
    manager: &Arc<ComputerManager>,
    ctx: &ComputerToolContext,
    provider: Option<&dyn ComputerLeaseProvider>,
    payload: &T,
    target_window_id: Option<u32>,
    post: PostCaptureOptions,
) -> ToolCallOutput {
    finalize_interactive_result_full(
        manager,
        ctx,
        provider,
        payload,
        target_window_id,
        post,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn finalize_interactive_result_full<T: serde::Serialize>(
    manager: &Arc<ComputerManager>,
    ctx: &ComputerToolContext,
    provider: Option<&dyn ComputerLeaseProvider>,
    payload: &T,
    target_window_id: Option<u32>,
    post: PostCaptureOptions,
    force_is_error: bool,
) -> ToolCallOutput {
    finalize_interactive_result_inner(
        manager,
        ctx,
        provider,
        payload,
        target_window_id,
        post,
        force_is_error,
    )
    .await
}

async fn finalize_interactive_result_inner<T: serde::Serialize>(
    manager: &Arc<ComputerManager>,
    ctx: &ComputerToolContext,
    provider: Option<&dyn ComputerLeaseProvider>,
    payload: &T,
    target_window_id: Option<u32>,
    post: PostCaptureOptions,
    force_is_error: bool,
) -> ToolCallOutput {
    let mut value = match serde_json::to_value(payload) {
        Ok(val) => val,
        Err(err) => {
            return ToolCallOutput::error(format!("Failed to serialize computer result: {err}"));
        }
    };

    if post.capture_after == CaptureAfter::None
        || (force_is_error && ctx.cancel.as_ref().is_some_and(CancelFlag::is_cancelled))
    {
        return format_json_with_error(&value, force_is_error);
    }

    if let Err(err) =
        sleep_cancellable(Duration::from_millis(post.settle_ms), ctx.cancel.as_ref()).await
    {
        if force_is_error {
            return format_json_with_error(&value, true);
        }
        return ToolCallOutput::error(err);
    }

    let preferred_window_id =
        target_window_id.or_else(|| manager.last_target_window_id(&ctx.session_id));

    let mgr = Arc::clone(manager);
    let session_id = ctx.session_id.clone();
    let scope = ctx.scope.clone();
    let capture_after = post.capture_after;
    let capture_scope = post.capture_scope;

    let capture_res = tokio::task::spawn_blocking(move || {
        let mut shot_out: Option<ScreenshotOutput> = None;
        let mut snap_out: Option<SnapshotOutput> = None;
        let mut snap_err: Option<String> = None;

        if matches!(capture_after, CaptureAfter::Snapshot | CaptureAfter::Both) {
            match capture_post_snapshot(&mgr, &session_id, &scope, preferred_window_id) {
                Ok(snap) => snap_out = Some(snap),
                Err(err) => {
                    if capture_after == CaptureAfter::Snapshot {
                        return Err(format!("post-action snapshot failed: {err}"));
                    }
                    snap_err = Some(err.to_string());
                }
            }
        }

        if matches!(capture_after, CaptureAfter::Screenshot | CaptureAfter::Both) {
            match capture_post_screenshot(
                &mgr,
                &session_id,
                &scope,
                capture_scope,
                preferred_window_id,
            ) {
                Ok(shot) => shot_out = Some(shot),
                Err(err) => return Err(format!("post-action screenshot failed: {err}")),
            }
        }

        Ok((shot_out, snap_out, snap_err))
    })
    .await;

    let (shot_opt, snap_opt, snap_err) = match capture_res {
        Ok(Ok(res)) => res,
        Ok(Err(err)) => {
            if force_is_error {
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("captureError".to_string(), json!(err));
                }
                return format_json_with_error(&value, true);
            }
            return ToolCallOutput::error(format!("Action succeeded, but {err}"));
        }
        Err(err) => {
            let msg = format!("post-action capture task failed: {err}");
            if force_is_error {
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("captureError".to_string(), json!(msg));
                }
                return format_json_with_error(&value, true);
            }
            return ToolCallOutput::error(format!("Action succeeded, but {msg}"));
        }
    };

    if let Some(snap) = snap_opt {
        let sparse = is_sparse_snapshot(&snap);
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "axQuality".to_string(),
                json!(if sparse { "sparse" } else { "rich" }),
            );
            obj.insert(
                "snapshot".to_string(),
                json!({
                    "tree": snap.tree,
                    "window": snap.window,
                    "elementCount": snap.elements.len(),
                    "axQuality": if sparse { "sparse" } else { "rich" },
                    "truncated": snap.truncated,
                    "elapsedMs": snap.elapsed_ms,
                }),
            );
        }
    } else if let Some(err) = snap_err {
        if let Some(obj) = value.as_object_mut() {
            obj.insert("snapshotError".to_string(), json!(err));
        }
    }

    if let Some(shot) = shot_opt {
        let path_str = shot.path.to_string_lossy().into_owned();
        if let Some(p) = provider {
            p.report_screenshot(&ctx.session_id, &path_str);
        }
        if let Some(obj) = value.as_object_mut() {
            let mut shot_val = json!({
                "width": shot.width,
                "height": shot.height,
                "targetLabel": shot.target_label,
                "path": path_str,
                "viewport": shot.viewport,
            });
            if let Some(diff) = &shot.diff {
                obj.insert("imageChanged".to_string(), json!(diff.image_changed));
                obj.insert("changedRatio".to_string(), json!(diff.changed_ratio));
                if let Some(region) = diff.changed_region {
                    obj.insert("changedRegion".to_string(), json!(region));
                }
                if diff.unchanged_streak >= 2 {
                    obj.insert("unchangedStreak".to_string(), json!(diff.unchanged_streak));
                }
                shot_val["diff"] = json!(diff);
            }
            obj.insert("screenshot".to_string(), shot_val);
        }
        let rendered = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
        let mut out = ToolCallOutput::with_image(rendered, shot.base64, shot.mime_type);
        out.is_error = force_is_error;
        return out;
    }

    format_json_with_error(&value, force_is_error)
}

pub(in crate::suites::computer) fn enrich_window_json(
    win: &ollie_computer::WindowInfo,
    displays: &[ollie_computer::DisplayInfo],
) -> Value {
    let mut val = json!(win);
    if let Some(obj) = val.as_object_mut() {
        obj.insert("isOnScreen".to_string(), json!(!win.is_minimized));
        if let Some(display) = displays.iter().find(|d| Some(d.display_id) == win.display_id) {
            obj.insert("isPrimaryDisplay".to_string(), json!(display.is_primary));
            if !display.name.trim().is_empty() {
                obj.insert("displayName".to_string(), json!(display.name));
            }
            obj.insert(
                "displayBounds".to_string(),
                json!({
                    "x": display.x,
                    "y": display.y,
                    "width": display.width,
                    "height": display.height,
                }),
            );
            if !display.is_primary && (win.x < 0 || win.y < 0) {
                obj.insert(
                    "coordinateNote".to_string(),
                    json!("Visible on a secondary display; negative x/y are valid multi-monitor coordinates, not off-screen."),
                );
            }
        }
    }
    val
}

fn post_capture_schema_props() -> Value {
    json!({
        "capture_after": {
            "type": "string",
            "enum": ["none", "screenshot", "snapshot", "both"],
            "default": "none",
            "description": "Post-action observation mode: \"none\", \"screenshot\" (fresh JPEG image), \"snapshot\" (compact accessibility tree with [u1] refs), or \"both\" (embedded snapshot + JPEG image)."
        },
        "capture_scope": {
            "type": "string",
            "enum": ["window", "display"],
            "default": "window",
            "description": "When capture_after includes a screenshot, \"window\" (default) captures the targeted window first (falling back to display if closed) and \"display\" captures the full display (respecting locked session scopes)."
        },
        "settle_ms": {
            "type": "integer",
            "minimum": 0,
            "maximum": 5000,
            "default": 180,
            "description": "Optional delay in milliseconds (0..=5000, default 180) before capturing when capture_after is not \"none\"."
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
    driver: Option<Arc<CuaDriver>>,
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerStatusTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_COMPUTER_STATUS.to_string(),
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
            Ok(report) => {
                let mut value = json!(report);
                let cua = self.driver.as_ref().is_some_and(|driver| driver.active());
                value["driver"] = json!(if cua { "cua" } else { "native" });
                serialize_json_output(&value)
            }
            Err(err) => ToolCallOutput::error(format!("ollie_tool_computer_status task failed: {err}")),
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
            name: TOOL_COMPUTER_WINDOWS.to_string(),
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
        let app_filter_for_meta = app_filter.clone();
        match tokio::task::spawn_blocking(move || {
            let windows = mgr.list_windows(&scope, app_filter.as_deref(), include_blocked)?;
            let displays = mgr.backend().list_displays().unwrap_or_default();
            Ok::<_, ollie_computer::ComputerError>((windows, displays))
        })
        .await
        {
            Ok(Ok((windows, displays))) => {
                let title_match_only = app_filter_for_meta.as_deref().is_some_and(|filter| {
                    let needle = filter.trim().to_ascii_lowercase();
                    !windows.is_empty()
                        && !windows.iter().any(|w| {
                            w.app_name.to_ascii_lowercase().contains(&needle)
                                || w.process_name.to_ascii_lowercase().contains(&needle)
                                || (matches!(
                                    needle.as_str(),
                                    "飞书" | "feishu" | "lark" | "com.electron.lark"
                                ) && (w.app_name.contains("飞书")
                                    || w.app_name.to_ascii_lowercase().contains("lark")
                                    || w.process_name.to_ascii_lowercase().contains("lark")))
                        })
                });
                let enriched: Vec<Value> = windows
                    .iter()
                    .map(|w| enrich_window_json(w, &displays))
                    .collect();
                let mut payload = json!({
                    "count": enriched.len(),
                    "scope": ctx.scope,
                    "windows": enriched,
                });
                if title_match_only {
                    let filter = app_filter_for_meta.as_deref().unwrap_or("");
                    payload["titleMatchOnly"] = json!(true);
                    payload["hint"] = json!(format!(
                        "No visible window matched application '{filter}' by app/process name (it may be hidden, minimized, or on another Space); showing title-only matches. Call ollie_tool_computer_open_app({{\"app\":\"{filter}\"}}) to restore or launch it."
                    ));
                }
                ToolCallOutput::json(&payload)
            }
            Ok(Err(err)) => ToolCallOutput::error(err.to_string()),
            Err(err) => ToolCallOutput::error(format!("ollie_tool_computer_windows task failed: {err}")),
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
            name: TOOL_COMPUTER_SCREENSHOT.to_string(),
            description: "Capture a downscaled JPEG screenshot of a target desktop window, display, or sub-region, persist it to Ollie's computer screenshots directory, record the HiDPI viewport mapping for subsequent pointer coordinates, and return both the summary metadata (dimensions, target, file path) and the JPEG image."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "window_id": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional target window ID (from ollie_tool_computer_windows). Automatically defaults to the locked window when the conversation scope is locked."
                    },
                    "display_id": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional display ID (from ollie_tool_computer_status) when capturing a display."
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
        let session_id = ctx.session_id.clone();
        match tokio::task::spawn_blocking(move || mgr.screenshot(&ctx.session_id, &ctx.scope, opts))
            .await
        {
            Ok(Ok(shot)) => {
                self.provider
                    .report_screenshot(&session_id, &shot.path.to_string_lossy());
                let payload = format_screenshot_json(&shot);
                let rendered = serde_json::to_string_pretty(&payload)
                    .unwrap_or_else(|_| payload.to_string());
                ToolCallOutput::with_image(rendered, shot.base64, shot.mime_type)
            }
            Ok(Err(err)) => native_error_output(err),
            Err(err) => ToolCallOutput::error(format!("ollie_tool_computer_screenshot task failed: {err}")),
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
            name: TOOL_COMPUTER_CURSOR.to_string(),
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
        if matches!(ctx.scope, ComputerScope::Paused) {
            return ToolCallOutput::error(
                "Computer-Use is paused for this conversation. Resume or select a target window before reading the cursor position.",
            );
        }
        let mgr = Arc::clone(&self.manager);
        match tokio::task::spawn_blocking(move || mgr.cursor(&ctx.session_id)).await {
            Ok(Ok(pos)) => serialize_json_output(&pos),
            Ok(Err(err)) => ToolCallOutput::error(err.to_string()),
            Err(err) => ToolCallOutput::error(format!("ollie_tool_computer_cursor task failed: {err}")),
        }
    }
}

struct ComputerSnapshotTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerSnapshotTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_COMPUTER_SNAPSHOT.to_string(),
            description: "Extract a compact native OS Accessibility Tree (macOS AXUIElement / Windows UIAutomation) for the target desktop window with automatic password-field redaction and indexed refs ([u1], [u2], ...). Pass those refs as 'ref' to ollie_tool_computer_click, ollie_tool_computer_type, ollie_tool_computer_scroll, or ollie_tool_computer_batch for fast, silent, coordinate-free desktop interaction."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "window_id": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional target window ID (from ollie_tool_computer_windows). Defaults to the locked window, last targeted window, or frontmost allowed window."
                    },
                    "max_elements": {
                        "type": "integer",
                        "minimum": MIN_SNAPSHOT_MAX_ELEMENTS,
                        "maximum": MAX_SNAPSHOT_MAX_ELEMENTS,
                        "default": DEFAULT_SNAPSHOT_MAX_ELEMENTS,
                        "description": "Maximum interactive accessibility elements to include (1..=500, default 200)."
                    },
                    "max_depth": {
                        "type": "integer",
                        "minimum": MIN_SNAPSHOT_MAX_DEPTH,
                        "maximum": MAX_SNAPSHOT_MAX_DEPTH,
                        "default": DEFAULT_SNAPSHOT_MAX_DEPTH,
                        "description": "Maximum tree traversal depth from the window root (1..=24, default 16 with automatic deepening to 24 for shallow trees)."
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "minimum": MIN_SNAPSHOT_TIMEOUT_MS,
                        "maximum": MAX_SNAPSHOT_TIMEOUT_MS,
                        "default": DEFAULT_SNAPSHOT_TIMEOUT_MS,
                        "description": "Accessibility traversal timeout in milliseconds (200..=5000, default 1500)."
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
        let max_elements = match get_u32(&args, &["max_elements", "maxElements"], "max_elements") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let max_depth = match get_u32(&args, &["max_depth", "maxDepth"], "max_depth") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let timeout_ms = match get_u64_checked(&args, &["timeout_ms", "timeoutMs"], "timeout_ms") {
            Ok(v) => v,
            Err(out) => return out,
        };

        let ctx = match self.provider.resolve_context().await {
            Ok(c) => c,
            Err(err) => return ToolCallOutput::error(err),
        };
        if matches!(ctx.scope, ComputerScope::Paused) {
            return ToolCallOutput::error(
                "Computer-Use is paused for this conversation. Resume or select a target window before capturing snapshots.",
            );
        }

        let mut opts = SnapshotOptions {
            window_id,
            ..Default::default()
        };
        if let Some(v) = max_elements {
            opts.max_elements = v as usize;
        }
        if let Some(v) = max_depth {
            opts.max_depth = v as usize;
        }
        if let Some(v) = timeout_ms {
            opts.timeout_ms = v;
        }

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        match tokio::task::spawn_blocking(move || {
            let snap = mgr.snapshot(&session_id, &scope, opts)?;
            let displays = mgr.backend().list_displays().unwrap_or_default();
            let sparse = is_sparse_snapshot(&snap);
            let appshot = if sparse {
                mgr.screenshot(
                    &session_id,
                    &scope,
                    ScreenshotOptions {
                        window_id: Some(snap.window.window_id),
                        ..Default::default()
                    },
                )
                .ok()
            } else {
                None
            };
            Ok::<_, ComputerError>((snap, displays, sparse, appshot))
        })
        .await
        {
            Ok(Ok((snap, displays, sparse, appshot))) => {
                let win_json = enrich_window_json(&snap.window, &displays);
                let mut payload = json!({
                    "driver": "native",
                    "tree": snap.tree,
                    "window": win_json,
                    "elementCount": snap.elements.len(),
                    "axQuality": if sparse { "sparse" } else { "rich" },
                    "truncated": snap.truncated,
                    "elapsedMs": snap.elapsed_ms,
                    "hint": "Use element refs such as \"u1\" or \"[u1]\" from the tree above as the 'ref' parameter in ollie_tool_computer_click, ollie_tool_computer_type, ollie_tool_computer_scroll, or ollie_tool_computer_batch."
                });
                if let Some(shot) = appshot {
                    let path_str = shot.path.to_string_lossy().into_owned();
                    self.provider.report_screenshot(&ctx.session_id, &path_str);
                    payload["appshot"] = json!(true);
                    payload["screenshot"] = json!({
                        "width": shot.width,
                        "height": shot.height,
                        "targetLabel": shot.target_label,
                        "path": path_str,
                        "viewport": shot.viewport,
                    });
                    payload["hint"] = json!(
                        "Sparse accessibility tree detected; bundled a window screenshot (Appshot) so you can target controls by screenshot coordinates."
                    );
                    let rendered = serde_json::to_string_pretty(&payload)
                        .unwrap_or_else(|_| payload.to_string());
                    return ToolCallOutput::with_image(rendered, shot.base64, shot.mime_type);
                }
                ToolCallOutput::json(&payload)
            }
            Ok(Err(err)) => native_error_output(err),
            Err(err) => ToolCallOutput::error(format!("ollie_tool_computer_snapshot task failed: {err}")),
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
                "description": "Target window ID (from ollie_tool_computer_windows) to bring to the foreground."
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
            name: TOOL_COMPUTER_FOCUS_WINDOW.to_string(),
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

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_FOCUS_WINDOW).await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let prev_pid = read_frontmost_pid(&self.manager).await;
        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let focused = match tokio::task::spawn_blocking(move || {
            mgr.focus_window(&session_id, &scope, window_id, app.as_deref())
        })
        .await
        {
            Ok(Ok(win)) => win,
            Ok(Err(err)) => return native_error_output(err),
            Err(err) => {
                return ToolCallOutput::error(format!("ollie_tool_computer_focus_window task failed: {err}"));
            }
        };

        maybe_record_focus_preempted(
            &*lease_guard,
            prev_pid,
            Some(focused.pid),
            false,
            &self.manager,
        )
        .await;
        lease_guard.update_target(Some(&focused.app_name), Some(&focused.title));
        let mut payload = serde_json::to_value(&focused).unwrap_or_else(|_| json!({}));
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("driver".to_string(), json!("native"));
            obj.insert("verified".to_string(), json!(focused.is_focused));
            if !focused.is_focused {
                obj.insert(
                    "focusWarning".to_string(),
                    json!(
                        "macOS did not confirm foreground focus for this window within the timeout; another window may still hold focus. Retry ollie_tool_computer_focus_window or verify with ollie_tool_computer_windows."
                    ),
                );
            }
        }
        finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &payload,
            Some(focused.window_id),
            post,
        )
        .await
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
            "ref".to_string(),
            json!({ "type": "string", "description": "Optional accessibility snapshot element ref (e.g. \"u1\" or \"[u1]\" from ollie_tool_computer_snapshot). Attempts silent native AX/UIA click first and falls back to physical click at element center. Provide EITHER 'ref' OR both 'x' and 'y'." }),
        );
        props.insert(
            "x".to_string(),
            json!({ "type": "number", "description": "Horizontal coordinate in the latest screenshot image space (required alongside 'y' when 'ref' is omitted)." }),
        );
        props.insert(
            "y".to_string(),
            json!({ "type": "number", "description": "Vertical coordinate in the latest screenshot image space (required alongside 'x' when 'ref' is omitted)." }),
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
            name: TOOL_COMPUTER_CLICK.to_string(),
            description: "Click a snapshot element ref (e.g. \"u1\", attempting silent AX/UIA press first) or screenshot coordinates (x, y) after mapping to OS logical coordinates, verifying safety guards/scope/UIPI, restoring target focus if needed, and checking for physical mouse takeover."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props)
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let element_ref = get_element_ref(&args);
        let x = match get_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match get_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        if element_ref.is_none() && (x.is_none() || y.is_none()) {
            return ToolCallOutput::error(
                "Missing required target: provide either 'ref' (e.g. \"u1\") or both 'x' and 'y'.",
            );
        }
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

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_CLICK).await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let prev_pid = read_frontmost_pid(&self.manager).await;
        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let opts = ClickOptions {
            x,
            y,
            element_ref,
            window_id,
            button,
            clicks: clicks_raw as u8,
            modifiers,
        };
        let result = match tokio::task::spawn_blocking(move || mgr.click(&session_id, &scope, opts))
            .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return native_error_output(err),
            Err(err) => return ToolCallOutput::error(format!("ollie_tool_computer_click task failed: {err}")),
        };

        maybe_record_focus_preempted(
            &*lease_guard,
            prev_pid,
            result.target_pid,
            result.used_ax_action,
            &self.manager,
        )
        .await;
        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.target_window_id,
            post,
        )
        .await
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
            name: TOOL_COMPUTER_MOVE_DRAG.to_string(),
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

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_MOVE_DRAG).await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let prev_pid = read_frontmost_pid(&self.manager).await;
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
            Ok(Err(err)) => return native_error_output(err),
            Err(err) => {
                return ToolCallOutput::error(format!("ollie_tool_computer_move_drag task failed: {err}"));
            }
        };

        maybe_record_focus_preempted(
            &*lease_guard,
            prev_pid,
            result.target_pid,
            false,
            &self.manager,
        )
        .await;
        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.target_window_id,
            post,
        )
        .await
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
            "ref".to_string(),
            json!({ "type": "string", "description": "Optional accessibility snapshot element ref (e.g. \"u1\") to position cursor at element center before scrolling." }),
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
            name: TOOL_COMPUTER_SCROLL.to_string(),
            description: "Scroll the mouse wheel vertically or horizontally at a snapshot element ref, specified screenshot coordinates (x, y), or the current cursor position."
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
        let element_ref = get_element_ref(&args);
        let x = match get_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match get_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        if element_ref.is_none() && (x.is_some() != y.is_some()) {
            return ToolCallOutput::error(
                "Parameters 'x' and 'y' must either both be provided or both omitted for ollie_tool_computer_scroll.",
            );
        }
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_SCROLL).await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let prev_pid = read_frontmost_pid(&self.manager).await;
        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let opts = ScrollOptions {
            direction,
            amount,
            x,
            y,
            element_ref,
        };
        let result = match tokio::task::spawn_blocking(move || mgr.scroll(&session_id, &scope, opts))
            .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return native_error_output(err),
            Err(err) => return ToolCallOutput::error(format!("ollie_tool_computer_scroll task failed: {err}")),
        };

        maybe_record_focus_preempted(
            &*lease_guard,
            prev_pid,
            result.target_pid,
            false,
            &self.manager,
        )
        .await;
        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.target_window_id,
            post,
        )
        .await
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
            "ref".to_string(),
            json!({ "type": "string", "description": "Optional accessibility snapshot element ref (e.g. \"u2\"). Attempts silent native AX/UIA set_value first (when clear=false, submit=false, and non-secure), falling back to clicking element center and typing." }),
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
            "window_id".to_string(),
            json!({ "type": "integer", "minimum": 0, "description": "Optional target window ID to validate and focus before clicking (x, y) and typing." }),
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
            name: TOOL_COMPUTER_TYPE.to_string(),
            description: "Type Unicode text directly via OS keyboard synthesis (never touching the clipboard) or silently via native AX/UIA when targeting a snapshot element ref, optionally clicking (x, y), clearing existing input, or pressing Enter."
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
        let element_ref = get_element_ref(&args);
        let x = match get_f64(&args, &["x"], "x") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let y = match get_f64(&args, &["y"], "y") {
            Ok(v) => v,
            Err(out) => return out,
        };
        let window_id = match get_u32(&args, &["window_id", "windowId"], "window_id") {
            Ok(v) => v,
            Err(out) => return out,
        };
        if element_ref.is_none() && (x.is_some() != y.is_some()) {
            return ToolCallOutput::error(
                "Parameters 'x' and 'y' must either both be provided or both omitted for ollie_tool_computer_type.",
            );
        }
        let targeted_control = element_ref.is_some() || (x.is_some() && y.is_some());
        let clear = get_bool(&args, &["clear"], false);
        let submit = get_bool(&args, &["submit"], false);
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_TYPE).await {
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
            element_ref,
            window_id,
            clear,
            submit,
        };
        let prev_pid = read_frontmost_pid(&self.manager).await;
        let result = match tokio::task::spawn_blocking(move || mgr.type_text(&session_id, &scope, opts))
            .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return native_error_output(err),
            Err(err) => return ToolCallOutput::error(format!("ollie_tool_computer_type task failed: {err}")),
        };

        maybe_record_focus_preempted(
            &*lease_guard,
            prev_pid,
            result.target_pid,
            result.used_ax_action,
            &self.manager,
        )
        .await;
        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        let focused_role = result.focused_element_role.clone();
        let mut out = finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.target_window_id,
            post,
        )
        .await;
        if !targeted_control && !out.is_error {
            if let Some(ContentBlock::Text { text: body }) = out.content.first_mut() {
                if let Ok(mut parsed) = serde_json::from_str::<Value>(body) {
                    let image_unchanged = parsed["imageChanged"].as_bool() == Some(false);
                    let role_editable = focused_role.as_deref().is_some_and(|r| {
                        matches!(
                            r,
                            "textfield" | "textarea" | "secure_textfield" | "combobox" | "editable"
                        )
                    });
                    if image_unchanged || (focused_role.is_some() && !role_editable) {
                        let role_desc = focused_role.as_deref().unwrap_or("unknown");
                        let msg = if image_unchanged {
                            format!(
                                "Typed without ref or coordinates and window pixels did not change (imageChanged=false, focusedElementRole={role_desc}). No editable input appears focused; locate and click the input field's ref or coordinates before typing again."
                            )
                        } else {
                            format!(
                                "Typed without ref or coordinates while focusedElementRole={role_desc} (not a standard editable text field). Verify the text landed in the intended input."
                            )
                        };
                        if let Some(obj) = parsed.as_object_mut() {
                            obj.insert("inputWarning".to_string(), json!(msg));
                        }
                        if let Ok(rendered) = serde_json::to_string_pretty(&parsed) {
                            *body = rendered;
                        }
                    }
                }
            }
        }
        out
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
            name: TOOL_COMPUTER_KEY.to_string(),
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

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_KEY).await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let mgr = Arc::clone(&self.manager);
        let session_id = ctx.session_id.clone();
        let scope = ctx.scope.clone();
        let prev_pid = read_frontmost_pid(&self.manager).await;
        let result = match tokio::task::spawn_blocking(move || {
            mgr.press_key(&session_id, &scope, &key, repeat)
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => return native_error_output(err),
            Err(err) => return ToolCallOutput::error(format!("ollie_tool_computer_key task failed: {err}")),
        };

        maybe_record_focus_preempted(
            &*lease_guard,
            prev_pid,
            result.target_pid,
            false,
            &self.manager,
        )
        .await;
        lease_guard.update_target(
            result.target_app.as_deref(),
            result.target_window_title.as_deref(),
        );
        finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.target_window_id,
            post,
        )
        .await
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
            name: TOOL_COMPUTER_WAIT.to_string(),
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

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_WAIT).await {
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
            Err(err) => return native_error_output(err),
        };

        if let Some(ref win) = result.matched_window {
            lease_guard.update_target(Some(&win.app_name), Some(&win.title));
        }
        finalize_interactive_result_with_provider(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.matched_window.as_ref().map(|w| w.window_id),
            post,
        )
        .await
    }
}

fn parse_batch_step(raw: &Value, index: usize) -> Result<BatchStep, ToolCallOutput> {
    let Some(obj) = raw.as_object() else {
        return Err(ToolCallOutput::error(format!(
            "Batch action at index {index} must be a JSON object."
        )));
    };
    let mut normalized = obj.clone();
    let Some(action_str) = normalized
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
    else {
        return Err(ToolCallOutput::error(format!(
            "Batch action at index {index} is missing a string 'action' field."
        )));
    };

    match action_str.as_str() {
        "focus" | "focus_window" | "focuswindow" => {
            normalized.insert("action".to_string(), json!("focus_window"));
        }
        "click" => {
            normalized.insert("action".to_string(), json!("click"));
        }
        "move_drag" | "movedrag" => {
            normalized.insert("action".to_string(), json!("move_drag"));
        }
        "drag" => {
            normalized.insert("action".to_string(), json!("move_drag"));
            normalized
                .entry("mode".to_string())
                .or_insert_with(|| json!("drag"));
        }
        "move" => {
            normalized.insert("action".to_string(), json!("move_drag"));
            normalized
                .entry("mode".to_string())
                .or_insert_with(|| json!("move"));
        }
        "scroll" => {
            normalized.insert("action".to_string(), json!("scroll"));
        }
        "type" | "type_text" | "typetext" => {
            normalized.insert("action".to_string(), json!("type_text"));
        }
        "key" | "press_key" | "presskey" => {
            normalized.insert("action".to_string(), json!("press_key"));
        }
        "wait" => {
            normalized.insert("action".to_string(), json!("wait"));
        }
        other => {
            return Err(ToolCallOutput::error(format!(
                "Batch action at index {index} has unknown action '{other}' (expected one of: focus_window, click, move_drag, scroll, type_text, press_key, wait)."
            )));
        }
    }

    serde_json::from_value::<BatchStep>(Value::Object(normalized)).map_err(|err| {
        ToolCallOutput::error(format!(
            "Invalid batch action at index {index} ('{action_str}'): {err}"
        ))
    })
}

struct ComputerBatchTool {
    manager: Arc<ComputerManager>,
    provider: Arc<dyn ComputerLeaseProvider>,
}

#[async_trait]
impl McpTool for ComputerBatchTool {
    fn spec(&self) -> ToolSpec {
        let mut props = serde_json::Map::new();
        props.insert(
            "actions".to_string(),
            json!({
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_BATCH_STEPS,
                "description": "Ordered list of 1..=25 sequential desktop actions to execute in a single round-trip. Short-circuits immediately on the first safety/takeover/cancel/error while returning completed steps and the abort reason.",
                "items": {
                    "type": "object",
                    "required": ["action"],
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["focus_window", "click", "move_drag", "scroll", "type_text", "press_key", "wait"],
                            "description": "Canonical step action (also accepts aliases: \"focus\", \"drag\", \"move\", \"type\", \"key\")."
                        },
                        "window_id": { "type": "integer", "minimum": 0 },
                        "app": { "type": "string" },
                        "ref": { "type": "string", "description": "Accessibility snapshot element ref (e.g. \"u1\") for click, type_text, or scroll." },
                        "x": { "type": "number" },
                        "y": { "type": "number" },
                        "button": { "type": "string", "enum": ["left", "right", "middle"] },
                        "clicks": { "type": "integer", "enum": [1, 2, 3] },
                        "modifiers": { "type": "array", "items": { "type": "string", "enum": ["meta", "ctrl", "alt", "shift"] } },
                        "mode": { "type": "string", "enum": ["move", "drag"], "description": "Motion mode for move_drag." },
                        "from_x": { "type": "number" },
                        "from_y": { "type": "number" },
                        "steps": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "direction": { "type": "string", "enum": ["up", "down", "left", "right"] },
                        "amount": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "text": { "type": "string" },
                        "clear": { "type": "boolean" },
                        "submit": { "type": "boolean" },
                        "key": { "type": "string" },
                        "repeat": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "duration_ms": { "type": "integer", "minimum": 100, "maximum": 15000 },
                        "window_title": { "type": "string" },
                        "timeout_ms": { "type": "integer", "minimum": 100, "maximum": 15000 }
                    }
                }
            }),
        );
        props.insert(
            "delay_ms".to_string(),
            json!({
                "type": "integer",
                "minimum": 0,
                "maximum": MAX_BATCH_DELAY_MS,
                "default": DEFAULT_BATCH_DELAY_MS,
                "description": "Cancellable delay in milliseconds between consecutive actions (0..=2000, default 60)."
            }),
        );
        ToolSpec {
            name: TOOL_COMPUTER_BATCH.to_string(),
            description: "Execute a sequence of 1..=25 desktop actions (focus_window, click, move_drag, scroll, type_text, press_key, wait) in one round-trip with cancellable inter-step delays, immediate short-circuit on error/takeover/safety block, and optional post-batch screenshot/snapshot capture."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": merge_post_capture_props(props),
                "required": ["actions"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(actions_arr) = args
            .get("actions")
            .or_else(|| args.get("steps"))
            .and_then(Value::as_array)
        else {
            return ToolCallOutput::error(
                "Missing required array parameter 'actions' (1..=25 batch steps).",
            );
        };
        if actions_arr.is_empty() {
            return ToolCallOutput::error("Parameter 'actions' must contain at least 1 step.");
        }
        if actions_arr.len() > MAX_BATCH_STEPS {
            return ToolCallOutput::error(format!(
                "Parameter 'actions' supports at most {MAX_BATCH_STEPS} steps (got {}).",
                actions_arr.len()
            ));
        }

        let mut steps = Vec::with_capacity(actions_arr.len());
        for (idx, item) in actions_arr.iter().enumerate() {
            match parse_batch_step(item, idx) {
                Ok(step) => steps.push(step),
                Err(out) => return out,
            }
        }

        let delay_ms = match get_u64_checked(&args, &["delay_ms", "delayMs"], "delay_ms") {
            Ok(v) => v.unwrap_or(DEFAULT_BATCH_DELAY_MS).min(MAX_BATCH_DELAY_MS),
            Err(out) => return out,
        };
        let post = match parse_post_capture(&args) {
            Ok(p) => p,
            Err(out) => return out,
        };

        let (ctx, lease_guard) = match self.provider.acquire_interactive(TOOL_COMPUTER_BATCH).await {
            Ok(res) => res,
            Err(err) => return ToolCallOutput::error(err),
        };

        let prev_pid = read_frontmost_pid(&self.manager).await;
        let opts = BatchOptions { steps, delay_ms };
        let result = match self
            .manager
            .execute_batch(&ctx.session_id, &ctx.scope, opts, ctx.cancel.as_ref())
            .await
        {
            Ok(r) => r,
            Err(err) => return native_error_output(err),
        };

        maybe_record_focus_preempted(&*lease_guard, prev_pid, None, false, &self.manager).await;
        if result.target_app.is_some() || result.target_window_title.is_some() {
            lease_guard.update_target(
                result.target_app.as_deref(),
                result.target_window_title.as_deref(),
            );
        }

        finalize_interactive_result_full(
            &self.manager,
            &ctx,
            Some(&*self.provider),
            &result,
            result.target_window_id,
            post,
            result.aborted,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ContentBlock;
    use crate::ToolRegistry;
    use ollie_computer::{
        AccessibilityNode, ComputerConfig, MockPlatformBackend, MockPlatformState, WindowInfo,
    };
    use ollie_core::AgentExecutionMode;
    use std::collections::{HashMap, HashSet};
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

    fn sample_ax_nodes() -> Vec<AccessibilityNode> {
        vec![
            AccessibilityNode {
                role: "button".to_string(),
                title: "Send".to_string(),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 400,
                y: 260,
                width: 80,
                height: 32,
                depth: 1,
                ax_path: vec![0, 1],
            },
            AccessibilityNode {
                role: "textfield".to_string(),
                title: "Message".to_string(),
                value: Some("Draft".to_string()),
                enabled: true,
                focused: true,
                is_secure: false,
                x: 120,
                y: 260,
                width: 240,
                height: 32,
                depth: 1,
                ax_path: vec![0, 2],
            },
            AccessibilityNode {
                role: "secure_textfield".to_string(),
                title: "Password".to_string(),
                value: Some("super-secret".to_string()),
                enabled: true,
                focused: false,
                is_secure: true,
                x: 120,
                y: 310,
                width: 240,
                height: 32,
                depth: 1,
                ax_path: vec![0, 3],
            },
        ]
    }

    pub(super) fn make_mock_manager_with_backend() -> (TempDir, Arc<MockPlatformBackend>, Arc<ComputerManager>) {
        let tmp = TempDir::new().unwrap();
        let mut cfg = ComputerConfig::new(tmp.path().join("screenshots"));
        cfg.self_pid = 99999;
        let mut ax_trees = HashMap::new();
        ax_trees.insert(42, sample_ax_nodes());
        let state = MockPlatformState {
            windows: vec![sample_window()],
            ax_trees,
            ..Default::default()
        };
        let backend = Arc::new(MockPlatformBackend::with_state(state));
        let manager = Arc::new(ComputerManager::with_backend(cfg, backend.clone()));
        (tmp, backend, manager)
    }

    fn make_mock_manager() -> (TempDir, Arc<ComputerManager>) {
        let (tmp, _backend, manager) = make_mock_manager_with_backend();
        (tmp, manager)
    }

    pub(super) fn parse_text_json(out: &ToolCallOutput) -> Value {
        match &out.content[0] {
            ContentBlock::Text { text } => serde_json::from_str(text).unwrap(),
            other => panic!("expected text block, got {other:?}"),
        }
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
    async fn suite_registers_exact_14_tools_and_enforces_plan_mode_and_read_only_no_lease() {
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
        assert_eq!(specs.len(), 14);

        let expected_read_only: HashSet<&str> = [
            TOOL_COMPUTER_STATUS,
            TOOL_COMPUTER_WINDOWS,
            TOOL_COMPUTER_SCREENSHOT,
            TOOL_COMPUTER_CURSOR,
            TOOL_COMPUTER_SNAPSHOT,
        ]
        .into_iter()
        .collect();

        let expected_interactive: HashSet<&str> = [
            TOOL_COMPUTER_OPEN_APP,
            TOOL_COMPUTER_FOCUS_WINDOW,
            TOOL_COMPUTER_CLICK,
            TOOL_COMPUTER_MOVE_DRAG,
            TOOL_COMPUTER_SCROLL,
            TOOL_COMPUTER_TYPE,
            TOOL_COMPUTER_KEY,
            TOOL_COMPUTER_WAIT,
            TOOL_COMPUTER_BATCH,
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
                // Every interactive tool must declare capture_after, capture_scope & settle_ms
                let props = spec.input_schema["properties"].as_object().unwrap();
                assert!(props.contains_key("capture_after"), "{}", spec.name);
                assert!(props.contains_key("capture_scope"), "{}", spec.name);
                assert!(props.contains_key("settle_ms"), "{}", spec.name);
            }
        }

        // Plan mode allows all 5 read-only tools (including computer_snapshot) and NEVER acquires interactive lease
        for ro in &expected_read_only {
            let out = registry
                .call_tool(ro, json!({}), AgentExecutionMode::Plan)
                .await
                .unwrap();
            assert!(!out.is_error, "Plan mode should allow '{ro}': {out:?}");
        }
        assert_eq!(provider.resolve_calls.load(Ordering::SeqCst), 5);
        assert_eq!(provider.interactive_calls.load(Ordering::SeqCst), 0);

        // Plan mode denies all 9 interactive tools (including computer_batch) before touching provider or manager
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
    async fn snapshot_and_ref_based_click_type_scroll_surface_used_ax_action() {
        let (_tmp, backend, manager) = make_mock_manager_with_backend();
        backend.state.lock().ax_click_succeeds = true;
        backend.state.lock().ax_set_value_succeeds = true;

        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::new(manager)));

        // 1. computer_snapshot returns formatted tree, metadata, redacted password, and ref guidance
        let snap = registry
            .call_tool(
                TOOL_COMPUTER_SNAPSHOT,
                json!({ "window_id": 42, "max_elements": 50, "max_depth": 8, "timeout_ms": 1000 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!snap.is_error, "snapshot failed: {snap:?}");
        let snap_json = parse_text_json(&snap);
        assert_eq!(snap_json["elementCount"], 3);
        assert_eq!(snap_json["truncated"], false);
        assert_eq!(snap_json["window"]["windowId"], 42);
        let tree = snap_json["tree"].as_str().unwrap();
        assert!(tree.contains("[u1] button \"Send\""));
        assert!(tree.contains("[u2] textfield \"Message\""));
        assert!(tree.contains("[redacted]"));
        assert!(!tree.contains("super-secret"));
        assert!(snap_json["hint"].as_str().unwrap().contains("[u1]"));

        // 2. computer_click with missing ref and coords returns validation error
        let invalid_click = registry
            .call_tool(TOOL_COMPUTER_CLICK, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(invalid_click.is_error);

        // 3. Silent AX click via `ref` sets usedAxAction = true
        let ax_click = registry
            .call_tool(
                TOOL_COMPUTER_CLICK,
                json!({ "ref": "[u1]" }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!ax_click.is_error, "ax click failed: {ax_click:?}");
        let ax_click_json = parse_text_json(&ax_click);
        assert_eq!(ax_click_json["usedAxAction"], true);
        assert_eq!(ax_click_json["targetWindowId"], 42);

        // 4. Silent AX type via `element_ref` alias sets usedAxAction = true
        let ax_type = registry
            .call_tool(
                TOOL_COMPUTER_TYPE,
                json!({ "element_ref": "u2", "text": "Hello AX" }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!ax_type.is_error, "ax type failed: {ax_type:?}");
        let ax_type_json = parse_text_json(&ax_type);
        assert_eq!(ax_type_json["usedAxAction"], true);
        assert_eq!(ax_type_json["charCount"], 8);

        // 5. Fallback to physical click when AX fails sets usedAxAction = false
        backend.state.lock().ax_click_succeeds = false;
        let phys_click = registry
            .call_tool(
                TOOL_COMPUTER_CLICK,
                json!({ "elementRef": "u1" }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!phys_click.is_error, "physical fallback click failed: {phys_click:?}");
        let phys_click_json = parse_text_json(&phys_click);
        assert_eq!(phys_click_json["usedAxAction"], false);

        // 6. computer_scroll accepts `ref`
        let scrolled = registry
            .call_tool(
                TOOL_COMPUTER_SCROLL,
                json!({ "direction": "down", "amount": 4, "ref": "u2" }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!scrolled.is_error, "ref scroll failed: {scrolled:?}");
        let scroll_json = parse_text_json(&scrolled);
        assert_eq!(scroll_json["targetWindowId"], 42);
    }

    #[tokio::test]
    async fn computer_batch_executes_aliases_and_short_circuits_with_partial_progress() {
        let (_tmp, backend, manager) = make_mock_manager_with_backend();
        backend.state.lock().ax_click_succeeds = true;
        backend.state.lock().ax_set_value_succeeds = true;

        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::new(manager.clone())));

        // Seed snapshot + viewport
        assert!(!registry
            .call_tool(TOOL_COMPUTER_SNAPSHOT, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap()
            .is_error);
        assert!(!registry
            .call_tool(TOOL_COMPUTER_SCREENSHOT, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap()
            .is_error);

        // 1. Successful batch with aliases ("focus", "type", "key", "click") and capture_after="both"
        let ok_batch = registry
            .call_tool(
                TOOL_COMPUTER_BATCH,
                json!({
                    "actions": [
                        { "action": "focus", "window_id": 42 },
                        { "action": "type", "ref": "u2", "text": "ship it" },
                        { "action": "click", "ref": "u1" },
                        { "action": "key", "key": "Enter" }
                    ],
                    "delay_ms": 0,
                    "capture_after": "both",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!ok_batch.is_error, "batch failed: {ok_batch:?}");
        assert_eq!(ok_batch.content.len(), 2);
        let ok_json = parse_text_json(&ok_batch);
        assert_eq!(ok_json["completedSteps"], 4);
        assert_eq!(ok_json["totalSteps"], 4);
        assert_eq!(ok_json["aborted"], false);
        assert!(ok_json["snapshot"]["tree"].as_str().unwrap().contains("[u1]"));
        assert_eq!(ok_json["screenshot"]["viewport"]["windowId"], 42);
        assert!(matches!(
            &ok_batch.content[1],
            ContentBlock::Image { mime_type, .. } if mime_type == "image/jpeg"
        ));

        // 2. Mid-batch short-circuit: step 0 succeeds, step 1 fails on unknown ref, step 2 never runs,
        // is_error = true, AND capture_after="screenshot" is still attached since not cancelled!
        let aborted_batch = registry
            .call_tool(
                TOOL_COMPUTER_BATCH,
                json!({
                    "actions": [
                        { "action": "focus_window", "window_id": 42 },
                        { "action": "click", "ref": "u999" },
                        { "action": "press_key", "key": "Escape" }
                    ],
                    "delay_ms": 0,
                    "capture_after": "screenshot",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(aborted_batch.is_error, "aborted batch must set is_error=true");
        assert_eq!(
            aborted_batch.content.len(),
            2,
            "non-cancelled aborted batch should still attach screenshot: {aborted_batch:?}"
        );
        let abort_json = parse_text_json(&aborted_batch);
        assert_eq!(abort_json["aborted"], true);
        assert_eq!(abort_json["completedSteps"], 1);
        assert_eq!(abort_json["totalSteps"], 3);
        assert_eq!(abort_json["steps"].as_array().unwrap().len(), 2);
        assert_eq!(abort_json["steps"][0]["ok"], true);
        assert_eq!(abort_json["steps"][1]["ok"], false);
        assert!(abort_json["error"].as_str().is_some());
        assert_eq!(abort_json["screenshot"]["viewport"]["windowId"], 42);
    }

    #[tokio::test]
    async fn capture_after_window_centric_display_scope_snapshot_both_and_fallback() {
        let (_tmp, backend, manager) = make_mock_manager_with_backend();
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::new(manager.clone())));

        // Establish initial display viewport
        let initial = registry
            .call_tool(TOOL_COMPUTER_SCREENSHOT, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!initial.is_error, "{initial:?}");
        assert_eq!(initial.content.len(), 2);

        // 1. Default capture_scope ("window") prefers target window_id=42 over full display
        let win_clicked = registry
            .call_tool(
                TOOL_COMPUTER_CLICK,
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
        assert!(!win_clicked.is_error, "window capture click failed: {win_clicked:?}");
        assert_eq!(win_clicked.content.len(), 2);
        let win_json = parse_text_json(&win_clicked);
        assert_eq!(win_json["targetApp"], "Notes");
        assert_eq!(win_json["screenshot"]["viewport"]["windowId"], 42);
        assert!(win_json["screenshot"]["targetLabel"]
            .as_str()
            .unwrap()
            .contains("window 42"));
        assert!(win_json["screenshot"]["path"]
            .as_str()
            .unwrap()
            .contains("screenshots"));
        assert_eq!(win_json["screenshot"]["width"], 1280);
        assert!(matches!(
            &win_clicked.content[1],
            ContentBlock::Image { mime_type, data } if mime_type == "image/jpeg" && !data.is_empty()
        ));

        // 2. Explicit capture_scope="display" captures full display (windowId == null)
        let disp_clicked = registry
            .call_tool(
                TOOL_COMPUTER_CLICK,
                json!({
                    "x": 320,
                    "y": 240,
                    "capture_after": "screenshot",
                    "capture_scope": "display",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!disp_clicked.is_error, "display capture click failed: {disp_clicked:?}");
        let disp_json = parse_text_json(&disp_clicked);
        assert!(disp_json["screenshot"]["viewport"]["windowId"].is_null());
        assert!(disp_json["screenshot"]["targetLabel"]
            .as_str()
            .unwrap()
            .contains("display 1"));

        // 3. capture_after="snapshot" embeds accessibility snapshot and returns text-only
        let snap_after = registry
            .call_tool(
                TOOL_COMPUTER_KEY,
                json!({
                    "key": "Enter",
                    "capture_after": "snapshot",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!snap_after.is_error, "snapshot after key failed: {snap_after:?}");
        assert_eq!(snap_after.content.len(), 1);
        let snap_after_json = parse_text_json(&snap_after);
        assert_eq!(snap_after_json["snapshot"]["elementCount"], 3);
        assert_eq!(snap_after_json["snapshot"]["truncated"], false);
        assert!(snap_after_json["snapshot"]["tree"]
            .as_str()
            .unwrap()
            .contains("[u1] button \"Send\""));

        // 4. capture_after="both" returns BOTH snapshot metadata AND JPEG image
        let both_after = registry
            .call_tool(
                TOOL_COMPUTER_KEY,
                json!({
                    "key": "Tab",
                    "capture_after": "both",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!both_after.is_error, "both after key failed: {both_after:?}");
        assert_eq!(both_after.content.len(), 2);
        let both_json = parse_text_json(&both_after);
        assert!(both_json["snapshot"]["tree"]
            .as_str()
            .unwrap()
            .contains("[u2] textfield \"Message\""));
        assert_eq!(both_json["screenshot"]["viewport"]["windowId"], 42);
        assert!(matches!(
            &both_after.content[1],
            ContentBlock::Image { mime_type, data } if mime_type == "image/jpeg" && !data.is_empty()
        ));

        // 5. Fallback to display screenshot when preferred window disappears under FullDesktop
        backend.state.lock().windows.clear();
        let fallback_wait = registry
            .call_tool(
                TOOL_COMPUTER_WAIT,
                json!({
                    "duration_ms": 100,
                    "capture_after": "screenshot",
                    "capture_scope": "window",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(
            !fallback_wait.is_error,
            "expected graceful fallback to display when window disappears: {fallback_wait:?}"
        );
        let fallback_json = parse_text_json(&fallback_wait);
        assert!(fallback_json["screenshot"]["viewport"]["windowId"].is_null());
        assert!(fallback_json["screenshot"]["targetLabel"]
            .as_str()
            .unwrap()
            .contains("display 1"));

        // 6. Default capture_after ("none") returns text-only
        let wait_no_img = registry
            .call_tool(
                TOOL_COMPUTER_WAIT,
                json!({ "duration_ms": 100 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!wait_no_img.is_error);
        assert_eq!(wait_no_img.content.len(), 1);
    }

    #[tokio::test]
    async fn paused_scope_refuses_cursor_screenshots_snapshots_and_interactive_tools() {
        let (_tmp, manager) = make_mock_manager();
        let provider = Arc::new(DefaultComputerLeaseProvider::new(
            "paused-session",
            ComputerScope::Paused,
        ));
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::with_provider(manager, provider)));

        let shot = registry
            .call_tool(TOOL_COMPUTER_SCREENSHOT, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(shot.is_error);

        let snap = registry
            .call_tool(TOOL_COMPUTER_SNAPSHOT, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(snap.is_error);

        for mode in [AgentExecutionMode::Plan, AgentExecutionMode::Auto] {
            let cursor = registry.call_tool(TOOL_COMPUTER_CURSOR, json!({}), mode).await.unwrap();
            assert!(cursor.is_error);
            assert!(matches!(
                &cursor.content[0], ContentBlock::Text { text } if text.contains("paused")
            ));
        }

        let click = registry
            .call_tool(
                TOOL_COMPUTER_CLICK,
                json!({ "x": 100, "y": 100 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(click.is_error);

        // computer_status still works to report paused state
        let status = registry
            .call_tool(TOOL_COMPUTER_STATUS, json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!status.is_error);
    }

    #[tokio::test]
    async fn native_screenshot_and_window_not_found_return_structured_json() {
        let (_tmp, manager) = make_mock_manager();
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::new(manager)));

        let shot = registry
            .call_tool(
                TOOL_COMPUTER_SCREENSHOT,
                json!({ "window_id": 42 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!shot.is_error);
        let shot_json = parse_text_json(&shot);
        assert_eq!(shot_json["driver"], "native");
        assert_eq!(shot_json["windowId"], 42);
        assert!(shot_json["screenshot"]["path"]
            .as_str()
            .is_some_and(|p| p.contains("shot-")));

        let missing = registry
            .call_tool(
                TOOL_COMPUTER_SNAPSHOT,
                json!({ "window_id": 99999 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(missing.is_error);
        let missing_json = parse_text_json(&missing);
        assert_eq!(missing_json["driver"], "native");
        assert_eq!(missing_json["code"], "window_not_found");
        assert!(missing_json["error"]
            .as_str()
            .is_some_and(|e| e.contains("99999")));
    }

    #[tokio::test]
    async fn blind_type_text_warns_when_window_unchanged_and_target_occluded_returns_structured_json() {
        let (_tmp, backend, manager) = make_mock_manager_with_backend();
        {
            let mut st = backend.state.lock();
            st.focused_element_roles.insert(42, "group".to_string());
            st.windows.push(WindowInfo {
                window_id: 99,
                app_name: "TRAE CN".to_string(),
                process_name: "TRAE CN".to_string(),
                pid: 9999,
                title: "IDE".to_string(),
                display_id: Some(1),
                x: 0,
                y: 0,
                width: 1440,
                height: 900,
                is_focused: false,
                is_minimized: false,
                blocked_reason: None,
            });
        }
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(ComputerToolSuite::new(manager)));

        // Seed baseline screenshot for window 42 so post-type screenshot diff sees imageChanged=false
        let shot = registry
            .call_tool(
                TOOL_COMPUTER_SCREENSHOT,
                json!({ "window_id": 42 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!shot.is_error);

        // Blind computer_type (no ref, no x/y) with non-editable focused role and identical pixels
        let typed = registry
            .call_tool(
                TOOL_COMPUTER_TYPE,
                json!({
                    "text": "hello",
                    "submit": true,
                    "capture_after": "screenshot",
                    "settle_ms": 0
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!typed.is_error);
        let typed_json = parse_text_json(&typed);
        assert_eq!(typed_json["focusedElementRole"], "group");
        assert_eq!(typed_json["imageChanged"], false);
        assert!(
            typed_json["inputWarning"]
                .as_str()
                .is_some_and(|w| w.contains("imageChanged=false") && w.contains("group")),
            "expected inputWarning on blind type: {typed_json}"
        );

        // Now occlude window 42 with TRAE CN (#99) and refuse focus on 42 -> target_occluded JSON!
        backend.bring_to_front(99);
        backend.state.lock().refuse_focus_window_ids.push(42);
        let occluded = registry
            .call_tool(
                TOOL_COMPUTER_TYPE,
                json!({
                    "x": 200,
                    "y": 200,
                    "text": "blocked",
                    "submit": true
                }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(occluded.is_error);
        let occ_json = parse_text_json(&occluded);
        assert_eq!(occ_json["driver"], "native");
        assert_eq!(occ_json["code"], "target_occluded");
        assert_eq!(occ_json["expectedWindowId"], 42);
        assert_eq!(occ_json["occludingApp"], "TRAE CN");
    }
}

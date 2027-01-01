//! Built-in Browser-Use MCP tool suite backed by `ollie-browser` pure-Rust CDP.
//!
//! Exposes 17 orthogonal tools split across:
//! - 5 read-only observation tools (`readOnlyHint: true`, allowed in Plan mode):
//!   `browser_status`, `browser_tabs`, `browser_snapshot`, `browser_screenshot`,
//!   `browser_console_messages`
//! - 5 navigation & tab lifecycle tools (`readOnlyHint: false`):
//!   `browser_navigate`, `browser_tab_new`, `browser_tab_select`, `browser_tab_close`,
//!   `browser_close`
//! - 7 page interaction tools (`readOnlyHint: false`):
//!   `browser_click`, `browser_fill`, `browser_press_key`, `browser_select_option`,
//!   `browser_scroll`, `browser_wait_for`, `browser_evaluate`

use crate::protocol::{ToolAnnotations, ToolCallOutput, ToolSpec};
use crate::registry::{McpTool, McpToolSuite};
use async_trait::async_trait;
use ollie_browser::{
    BrowserManager, ElementTarget, MouseButton, NavigateTarget, ScrollDirection,
};
use ollie_core::{
    TOOL_BROWSER_CLICK, TOOL_BROWSER_CLOSE, TOOL_BROWSER_CONSOLE_MESSAGES, TOOL_BROWSER_EVALUATE,
    TOOL_BROWSER_FILL, TOOL_BROWSER_NAVIGATE, TOOL_BROWSER_PRESS_KEY, TOOL_BROWSER_SCREENSHOT,
    TOOL_BROWSER_SCROLL, TOOL_BROWSER_SELECT_OPTION, TOOL_BROWSER_SNAPSHOT, TOOL_BROWSER_STATUS,
    TOOL_BROWSER_TABS, TOOL_BROWSER_TAB_CLOSE, TOOL_BROWSER_TAB_NEW, TOOL_BROWSER_TAB_SELECT,
    TOOL_BROWSER_WAIT_FOR,
};
use serde_json::{json, Value};
use std::sync::Arc;

/// Exact number of built-in tools registered by [`BrowserToolSuite`].
pub const BROWSER_TOOL_COUNT: usize = 17;

/// Built-in MCP suite exposing Ollie's pure-Rust CDP [`BrowserManager`].
pub struct BrowserToolSuite {
    manager: Arc<BrowserManager>,
}

impl BrowserToolSuite {
    /// Create a new [`BrowserToolSuite`] backed by `manager`.
    pub fn new(manager: Arc<BrowserManager>) -> Self {
        Self { manager }
    }
}

impl McpToolSuite for BrowserToolSuite {
    fn suite_name(&self) -> &'static str {
        "browser"
    }

    fn tools(self: Box<Self>) -> Vec<Arc<dyn McpTool>> {
        let m = self.manager;
        vec![
            // Read-only observation tools (5)
            Arc::new(BrowserStatusTool(Arc::clone(&m))),
            Arc::new(BrowserTabsTool(Arc::clone(&m))),
            Arc::new(BrowserSnapshotTool(Arc::clone(&m))),
            Arc::new(BrowserScreenshotTool(Arc::clone(&m))),
            Arc::new(BrowserConsoleMessagesTool(Arc::clone(&m))),
            // Navigation & tab lifecycle tools (5)
            Arc::new(BrowserNavigateTool(Arc::clone(&m))),
            Arc::new(BrowserTabNewTool(Arc::clone(&m))),
            Arc::new(BrowserTabSelectTool(Arc::clone(&m))),
            Arc::new(BrowserTabCloseTool(Arc::clone(&m))),
            Arc::new(BrowserCloseTool(Arc::clone(&m))),
            // Page interaction tools (7)
            Arc::new(BrowserClickTool(Arc::clone(&m))),
            Arc::new(BrowserFillTool(Arc::clone(&m))),
            Arc::new(BrowserPressKeyTool(Arc::clone(&m))),
            Arc::new(BrowserSelectOptionTool(Arc::clone(&m))),
            Arc::new(BrowserScrollTool(Arc::clone(&m))),
            Arc::new(BrowserWaitForTool(Arc::clone(&m))),
            Arc::new(BrowserEvaluateTool(m)),
        ]
    }
}

// =============================================================================
// Helpers
// =============================================================================

fn get_str<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_str))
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
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_u64))
}

fn get_i32(args: &Value, keys: &[&str]) -> Option<i32> {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_i64))
        .and_then(|v| i32::try_from(v).ok())
}

fn parse_element_target(args: &Value) -> Result<ElementTarget, ToolCallOutput> {
    ElementTarget::from_optional(
        get_str(args, &["ref"]),
        get_str(args, &["selector"]),
    )
    .map_err(|err| ToolCallOutput::error(err.to_string()))
}

fn serialize_json_output<T: serde::Serialize>(value: &T) -> ToolCallOutput {
    match serde_json::to_value(value) {
        Ok(val) => ToolCallOutput::json(&val),
        Err(err) => ToolCallOutput::error(format!("Failed to serialize browser result: {err}")),
    }
}

// =============================================================================
// 1. Read-Only Tools (`readOnlyHint: true`)
// =============================================================================

struct BrowserStatusTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserStatusTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_STATUS.to_string(),
            description: "Inspect detected local Chromium browser info, managed session running state, persistent profile directory, and currently active tab without launching a browser."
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
        let status = self.0.status().await;
        serialize_json_output(&status)
    }
}

struct BrowserTabsTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserTabsTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_TABS.to_string(),
            description: "List all open browser page tabs with targetId, title, URL, and active tab flag."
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
        match self.0.list_tabs().await {
            Ok(tabs) => ToolCallOutput::json(&json!({
                "count": tabs.len(),
                "tabs": tabs,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserSnapshotTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserSnapshotTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_SNAPSHOT.to_string(),
            description: "Capture a compact semantic DOM + accessibility snapshot of the active page with short element refs ([e1], [e2], ...) for ollie_tool_browser_click, ollie_tool_browser_fill, ollie_tool_browser_select_option, and ollie_tool_browser_scroll. If a CAPTCHA, anti-bot verification, or login wall is reported in the snapshot, STOP automatic interaction and ask the user to complete verification or sign-in manually in the visible Ollie browser window before calling ollie_tool_browser_snapshot again."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "max_elements": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1000,
                        "description": "Optional maximum number of interactive element refs to include (default 200)."
                    }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let max_elements =
            get_u64(&args, &["max_elements", "maxElements"]).map(|v| v as usize);
        match self.0.snapshot(max_elements).await {
            Ok(snap) => ToolCallOutput::text(snap.tree),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserScreenshotTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserScreenshotTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_SCREENSHOT.to_string(),
            description: "Capture a PNG screenshot of the active tab (viewport by default, or full page when full_page is true), save it to Ollie's browser screenshots directory, and return both the file path/dimensions and the PNG image."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "full_page": {
                        "type": "boolean",
                        "default": false,
                        "description": "Capture the full scrollable document instead of only the current viewport."
                    }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let full_page = get_bool(&args, &["full_page", "fullPage"], false);
        match self.0.screenshot(full_page).await {
            Ok(shot) => {
                let scope = if full_page { "full-page" } else { "viewport" };
                let summary = format!(
                    "Saved {scope} PNG screenshot ({}x{}) to {}",
                    shot.width,
                    shot.height,
                    shot.path.display()
                );
                ToolCallOutput::with_image(summary, shot.png_base64, "image/png")
            }
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserConsoleMessagesTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserConsoleMessagesTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_CONSOLE_MESSAGES.to_string(),
            description: "Read recent browser console logs and uncaught JavaScript exceptions captured on the active tab."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "description": "Maximum number of most recent console messages to return (default 50)."
                    }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let limit = get_u64(&args, &["limit"]).map(|v| v as usize);
        match self.0.console_messages(limit).await {
            Ok(messages) => ToolCallOutput::json(&json!({
                "count": messages.len(),
                "messages": messages,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

// =============================================================================
// 2. Navigation & Tab Management Tools (`readOnlyHint: false`)
// =============================================================================

struct BrowserNavigateTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserNavigateTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_NAVIGATE.to_string(),
            description: "Navigate the active browser tab to a URL or perform history navigation (action: \"back\", \"forward\", or \"reload\"), waiting for the document to become ready. Call ollie_tool_browser_snapshot afterwards to inspect interactive elements or check for login/CAPTCHA prompts."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Destination URL to open (e.g. \"https://example.com\" or \"http://localhost:3000\")."
                    },
                    "action": {
                        "type": "string",
                        "enum": ["back", "forward", "reload"],
                        "description": "Optional history/reload action instead of navigating to a new URL."
                    }
                }
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let target = if let Some(action) = get_non_empty_str(&args, &["action"]) {
            match action.to_ascii_lowercase().as_str() {
                "back" => NavigateTarget::Back,
                "forward" => NavigateTarget::Forward,
                "reload" | "refresh" => NavigateTarget::Reload,
                other => {
                    return ToolCallOutput::error(format!(
                        "Unsupported navigation action '{other}' (expected \"back\", \"forward\", or \"reload\")"
                    ));
                }
            }
        } else if let Some(url) = get_non_empty_str(&args, &["url"]) {
            match NavigateTarget::parse(url) {
                Ok(t) => t,
                Err(err) => return ToolCallOutput::error(err.to_string()),
            }
        } else {
            return ToolCallOutput::error(
                "Missing required parameter: provide either 'url' or 'action' (\"back\" | \"forward\" | \"reload\").",
            );
        };

        match self.0.navigate(target).await {
            Ok(nav) => serialize_json_output(&nav),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserTabNewTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserTabNewTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_TAB_NEW.to_string(),
            description: "Open a new browser tab (optionally loading a URL) and make it the active tab."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Optional initial URL to load in the new tab (defaults to about:blank)."
                    }
                }
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let url = get_non_empty_str(&args, &["url"]);
        match self.0.tab_new(url).await {
            Ok(tab) => serialize_json_output(&tab),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserTabSelectTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserTabSelectTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_TAB_SELECT.to_string(),
            description: "Switch the active browser tab by target_id (exact or unambiguous prefix) or 0-based numeric tab index."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "target_id": {
                        "type": "string",
                        "description": "Target ID (from ollie_tool_browser_tabs) or 0-based numeric tab index as a string."
                    },
                    "index": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional 0-based tab index alternative to target_id."
                    }
                }
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let selector = if let Some(tid) =
            get_non_empty_str(&args, &["target_id", "targetId", "tab"])
        {
            tid.to_string()
        } else if let Some(idx) = get_u64(&args, &["index"]) {
            idx.to_string()
        } else {
            return ToolCallOutput::error(
                "Missing required parameter: provide 'target_id' (from ollie_tool_browser_tabs) or 'index'.",
            );
        };

        match self.0.tab_select(&selector).await {
            Ok(tab) => serialize_json_output(&tab),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserTabCloseTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserTabCloseTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_TAB_CLOSE.to_string(),
            description: "Close a browser tab by target_id (or close the currently active tab when omitted)."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "target_id": {
                        "type": "string",
                        "description": "Optional target ID (or 0-based index) of the tab to close; defaults to the active tab."
                    }
                }
            }),
            annotations: ToolAnnotations::destructive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let target_id = get_non_empty_str(&args, &["target_id", "targetId"])
            .map(ToString::to_string)
            .or_else(|| get_u64(&args, &["index"]).map(|i| i.to_string()));
        match self.0.tab_close(target_id.as_deref()).await {
            Ok(()) => ToolCallOutput::json(&json!({
                "closed": true,
                "targetId": target_id,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserCloseTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserCloseTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_CLOSE.to_string(),
            description: "Close the managed Ollie browser instance cleanly and clear its saved endpoint state (if attached to an external CDP endpoint, disconnects without killing the external browser)."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::destructive(),
        }
    }

    async fn call(&self, _args: Value) -> ToolCallOutput {
        match self.0.close_browser().await {
            Ok(closed) => ToolCallOutput::json(&json!({
                "closed": closed,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

// =============================================================================
// 3. Page Interaction Tools (`readOnlyHint: false`)
// =============================================================================

struct BrowserClickTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserClickTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_CLICK.to_string(),
            description: "Scroll a page element into view and click it using either a snapshot ref (e.g. \"e3\") or CSS selector. Never use this tool to click through CAPTCHAs or anti-bot challenges; if ollie_tool_browser_snapshot reports a CAPTCHA or login wall, ask the user to complete it manually in the browser window."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "ref": {
                        "type": "string",
                        "description": "Element reference ID from the latest ollie_tool_browser_snapshot (e.g. \"e3\")."
                    },
                    "selector": {
                        "type": "string",
                        "description": "CSS selector fallback when no snapshot ref is used."
                    },
                    "button": {
                        "type": "string",
                        "enum": ["left", "right", "middle"],
                        "default": "left",
                        "description": "Mouse button to click."
                    },
                    "double_click": {
                        "type": "boolean",
                        "default": false,
                        "description": "Perform a double click when true."
                    }
                }
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let target = match parse_element_target(&args) {
            Ok(t) => t,
            Err(err_out) => return err_out,
        };
        let button = match get_str(&args, &["button"]) {
            Some(raw) => match MouseButton::parse(raw) {
                Ok(b) => b,
                Err(err) => return ToolCallOutput::error(err.to_string()),
            },
            None => MouseButton::Left,
        };
        let double_click = get_bool(&args, &["double_click", "doubleClick"], false);

        match self.0.click(target, button, double_click).await {
            Ok(()) => ToolCallOutput::json(&json!({
                "clicked": true,
                "button": button,
                "doubleClick": double_click,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserFillTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserFillTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_FILL.to_string(),
            description: "Focus a text input, textarea, or contenteditable element (by snapshot ref or CSS selector), clear its existing content, insert the provided text (supports Unicode/CJK), and optionally submit with Enter. Never use this tool to solve CAPTCHAs or bypass login walls; ask the user to sign in manually in the visible browser window."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "ref": {
                        "type": "string",
                        "description": "Element reference ID from the latest ollie_tool_browser_snapshot (e.g. \"e1\")."
                    },
                    "selector": {
                        "type": "string",
                        "description": "CSS selector fallback when no snapshot ref is used."
                    },
                    "text": {
                        "type": "string",
                        "description": "Text to fill into the element."
                    },
                    "submit": {
                        "type": "boolean",
                        "default": false,
                        "description": "Press Enter after inserting text to submit the enclosing form."
                    }
                },
                "required": ["text"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let target = match parse_element_target(&args) {
            Ok(t) => t,
            Err(err_out) => return err_out,
        };
        let Some(text) = get_str(&args, &["text"]) else {
            return ToolCallOutput::error("Missing required string parameter 'text'.");
        };
        let submit = get_bool(&args, &["submit"], false);

        match self.0.fill(target, text, submit).await {
            Ok(()) => ToolCallOutput::json(&json!({
                "filled": true,
                "length": text.chars().count(),
                "submitted": submit,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserPressKeyTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserPressKeyTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_PRESS_KEY.to_string(),
            description: "Dispatch a keyboard key or modifier chord to the active page (e.g. \"Enter\", \"Escape\", \"Tab\", \"ArrowDown\", \"Control+a\", \"Meta+c\")."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "key": {
                        "type": "string",
                        "description": "Key name or modifier chord such as \"Enter\", \"Escape\", \"Tab\", \"ArrowDown\", or \"Control+a\"."
                    }
                },
                "required": ["key"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(key) = get_non_empty_str(&args, &["key"]) else {
            return ToolCallOutput::error("Missing required non-empty string parameter 'key'.");
        };
        match self.0.press_key(key).await {
            Ok(()) => ToolCallOutput::json(&json!({
                "pressed": key,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserSelectOptionTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserSelectOptionTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_SELECT_OPTION.to_string(),
            description: "Select an <option> inside a <select> dropdown (by snapshot ref or CSS selector) matching either the option's value attribute or visible label."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "ref": {
                        "type": "string",
                        "description": "Element reference ID from the latest ollie_tool_browser_snapshot."
                    },
                    "selector": {
                        "type": "string",
                        "description": "CSS selector fallback when no snapshot ref is used."
                    },
                    "value": {
                        "type": "string",
                        "description": "Option value attribute or visible option text to select."
                    }
                },
                "required": ["value"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let target = match parse_element_target(&args) {
            Ok(t) => t,
            Err(err_out) => return err_out,
        };
        let Some(value) = get_str(&args, &["value"]) else {
            return ToolCallOutput::error("Missing required string parameter 'value'.");
        };

        match self.0.select_option(target, value).await {
            Ok(selected) => serialize_json_output(&selected),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserScrollTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserScrollTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_SCROLL.to_string(),
            description: "Scroll the active page window or a specific scrollable container (by snapshot ref or CSS selector) in a direction and return the resulting scroll position."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "direction": {
                        "type": "string",
                        "enum": ["up", "down", "left", "right", "top", "bottom"],
                        "description": "Direction to scroll."
                    },
                    "amount": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional scroll distance in pixels (ignored for \"top\" and \"bottom\")."
                    },
                    "ref": {
                        "type": "string",
                        "description": "Optional element reference ID of a scrollable container."
                    },
                    "selector": {
                        "type": "string",
                        "description": "Optional CSS selector of a scrollable container."
                    }
                },
                "required": ["direction"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(dir_raw) = get_non_empty_str(&args, &["direction"]) else {
            return ToolCallOutput::error(
                "Missing required string parameter 'direction' (up, down, left, right, top, or bottom).",
            );
        };
        let direction = match ScrollDirection::parse(dir_raw) {
            Ok(d) => d,
            Err(err) => return ToolCallOutput::error(err.to_string()),
        };
        let amount = get_i32(&args, &["amount"]);
        let has_ref = get_non_empty_str(&args, &["ref"]).is_some();
        let has_selector = get_non_empty_str(&args, &["selector"]).is_some();
        let target = if has_ref || has_selector {
            match parse_element_target(&args) {
                Ok(t) => Some(t),
                Err(err_out) => return err_out,
            }
        } else {
            None
        };

        match self.0.scroll(direction, amount, target).await {
            Ok(pos) => serialize_json_output(&pos),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserWaitForTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserWaitForTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_WAIT_FOR.to_string(),
            description: "Wait until specific visible text and/or a visible CSS selector appears on the active page (timeout capped at 30000 ms)."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Substring expected to appear in visible page text."
                    },
                    "selector": {
                        "type": "string",
                        "description": "CSS selector expected to match a visible element."
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "minimum": 100,
                        "maximum": 30000,
                        "description": "Maximum wait duration in milliseconds (default 10000, capped at 30000)."
                    }
                }
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let text = get_non_empty_str(&args, &["text"]);
        let selector = get_non_empty_str(&args, &["selector"]);
        if text.is_none() && selector.is_none() {
            return ToolCallOutput::error(
                "Provide at least one of 'text' or 'selector' to wait for.",
            );
        }
        let timeout_ms = get_u64(&args, &["timeout_ms", "timeoutMs"]);

        match self.0.wait_for(text, selector, timeout_ms).await {
            Ok(()) => ToolCallOutput::json(&json!({
                "matched": true,
                "text": text,
                "selector": selector,
            })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

struct BrowserEvaluateTool(Arc<BrowserManager>);

#[async_trait]
impl McpTool for BrowserEvaluateTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: TOOL_BROWSER_EVALUATE.to_string(),
            description: "Evaluate a JavaScript expression in the active page context (awaits returned Promises) and return its JSON-serializable result."
                .to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "expression": {
                        "type": "string",
                        "description": "JavaScript expression to evaluate in the active tab."
                    }
                },
                "required": ["expression"]
            }),
            annotations: ToolAnnotations::interactive(),
        }
    }

    async fn call(&self, args: Value) -> ToolCallOutput {
        let Some(expr) = get_non_empty_str(&args, &["expression"]) else {
            return ToolCallOutput::error(
                "Missing required non-empty string parameter 'expression'.",
            );
        };
        match self.0.evaluate_js(expr).await {
            Ok(val) => ToolCallOutput::json(&json!({ "result": val })),
            Err(err) => ToolCallOutput::error(err.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ToolRegistry;
    use ollie_browser::BrowserConfig;
    use ollie_core::AgentExecutionMode;
    use std::collections::HashSet;
    use tempfile::TempDir;

    #[tokio::test]
    async fn suite_registers_exact_17_tools_with_expected_annotations_and_plan_guard() {
        let tmp = TempDir::new().unwrap();
        let manager = Arc::new(BrowserManager::new(BrowserConfig::from_browser_dir(
            tmp.path().join("browser"),
        )));
        let mut registry = ToolRegistry::new();
        registry.register_suite(Box::new(BrowserToolSuite::new(manager)));

        let specs = registry.list_specs();
        assert_eq!(specs.len(), BROWSER_TOOL_COUNT);
        assert_eq!(specs.len(), 17);

        let expected_read_only: HashSet<&str> = [
            TOOL_BROWSER_STATUS,
            TOOL_BROWSER_TABS,
            TOOL_BROWSER_SNAPSHOT,
            TOOL_BROWSER_SCREENSHOT,
            TOOL_BROWSER_CONSOLE_MESSAGES,
        ]
        .into_iter()
        .collect();

        let expected_mutating: HashSet<&str> = [
            TOOL_BROWSER_NAVIGATE,
            TOOL_BROWSER_TAB_NEW,
            TOOL_BROWSER_TAB_SELECT,
            TOOL_BROWSER_TAB_CLOSE,
            TOOL_BROWSER_CLOSE,
            TOOL_BROWSER_CLICK,
            TOOL_BROWSER_FILL,
            TOOL_BROWSER_PRESS_KEY,
            TOOL_BROWSER_SELECT_OPTION,
            TOOL_BROWSER_SCROLL,
            TOOL_BROWSER_WAIT_FOR,
            TOOL_BROWSER_EVALUATE,
        ]
        .into_iter()
        .collect();

        for spec in &specs {
            if expected_read_only.contains(spec.name.as_str()) {
                assert_eq!(
                    spec.annotations.read_only_hint,
                    Some(true),
                    "tool '{}' must have readOnlyHint=true",
                    spec.name
                );
            } else {
                assert!(
                    expected_mutating.contains(spec.name.as_str()),
                    "unexpected tool '{}'",
                    spec.name
                );
                assert_eq!(
                    spec.annotations.read_only_hint,
                    Some(false),
                    "tool '{}' must have readOnlyHint=false",
                    spec.name
                );
            }
        }

        // Snapshot description explicitly guides manual handoff for CAPTCHA / login walls.
        let snap_spec = specs
            .iter()
            .find(|s| s.name == TOOL_BROWSER_SNAPSHOT)
            .expect("ollie_tool_browser_snapshot registered");
        assert!(snap_spec.description.contains("CAPTCHA"));
        assert!(snap_spec.description.contains("login wall"));

        // Plan mode permits ollie_tool_browser_status and refuses every mutating tool before touching CDP.
        let status_out = registry
            .call_tool(TOOL_BROWSER_STATUS, json!({}), AgentExecutionMode::Plan)
            .await
            .unwrap();
        assert!(!status_out.is_error);

        for name in &expected_mutating {
            let denied = registry
                .call_tool(name, json!({}), AgentExecutionMode::Plan)
                .await
                .unwrap();
            assert!(denied.is_error, "Plan mode must deny '{name}'");
        }
    }
}

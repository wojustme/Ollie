//! Transient click-through click-ripple overlay (`computer-ripple`) shown at the
//! logical screen coordinates of Computer-Use mouse clicks.
//!
//! Design goals:
//! - Lazily created on the main thread when the first click ripple is displayed.
//! - Borderless, transparent, shadowless, always-on-top, all-workspaces, non-focusable
//!   (`focused(false)` + `focusable(false)`), `skip_taskbar(true)`, and strictly click-through
//!   (`set_ignore_cursor_events(true)` + macOS `NSWindow::setIgnoresMouseEvents(true)`).
//! - On macOS, NEVER calls Tauri's `window.show()` (which invokes `makeKeyAndOrderFront` and
//!   activates `Ollie.app`); instead uses `orderFrontRegardless()` at `NSFloatingWindowLevel + 1`
//!   so target application focus is never disturbed.
//! - Auto-hides after 420ms only if no newer click generation (`seq`) superseded it, so rapid
//!   double-clicks restart cleanly and never leave a ghost overlay on screen.
//! - Synchronously hides on the main thread before screenshot capture and destroys cleanly
//!   on app shutdown.

use parking_lot::Mutex;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, WebviewUrl, WebviewWindowBuilder, Wry};
use tracing::{debug, warn};

/// Window label for the transient Computer-Use click-ripple overlay.
pub const COMPUTER_RIPPLE_LABEL: &str = "computer-ripple";

/// Targeted Tauri event emitted to the `computer-ripple` WebView on each click.
pub const CLICK_RIPPLE_EVENT: &str = "ollie://click-ripple";

const RIPPLE_SIZE: f64 = 72.0;
const RIPPLE_HALF_SIZE: f64 = RIPPLE_SIZE / 2.0;
const RIPPLE_HIDE_DELAY: Duration = Duration::from_millis(420);
const HIDE_FOR_CAPTURE_TIMEOUT: Duration = Duration::from_millis(150);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct RippleState {
    seq: u64,
    visible: bool,
    hidden_for_capture: bool,
    closing: bool,
}

impl RippleState {
    fn begin_ripple(&mut self) -> Option<u64> {
        if self.closing || self.hidden_for_capture {
            return None;
        }
        self.seq = self.seq.saturating_add(1);
        self.visible = true;
        Some(self.seq)
    }

    fn should_show_generation(self, seq: u64) -> bool {
        !self.closing && !self.hidden_for_capture && self.visible && self.seq == seq
    }

    fn should_hide_for_timeout(&mut self, seq: u64) -> bool {
        if self.closing {
            return false;
        }
        if self.seq == seq && self.visible {
            self.visible = false;
            return true;
        }
        false
    }

    fn set_hidden_for_capture(&mut self, hidden: bool) -> bool {
        if self.closing {
            return false;
        }
        self.hidden_for_capture = hidden;
        if hidden {
            self.visible = false;
            true
        } else {
            false
        }
    }

    fn mark_closing(&mut self) {
        self.closing = true;
        self.visible = false;
    }
}

/// Manages lifecycle, positioning, and auto-hide of the `computer-ripple` `WebviewWindow`.
pub struct ComputerRippleController {
    app_handle: AppHandle<Wry>,
    state: Arc<Mutex<RippleState>>,
}

impl ComputerRippleController {
    pub fn new(app_handle: AppHandle<Wry>) -> Self {
        Self {
            app_handle,
            state: Arc::new(Mutex::new(RippleState::default())),
        }
    }

    /// Display a transient click ripple centered at `(logical_x, logical_y)`.
    pub fn show_ripple(&self, logical_x: i32, logical_y: i32, button: &str, clicks: u8) {
        let Some(seq) = self.state.lock().begin_ripple() else {
            return;
        };

        let normalized_button = normalize_ripple_button(button);
        let normalized_clicks = clicks.clamp(1, 3);

        let handle = self.app_handle.clone();
        let state = Arc::clone(&self.state);
        if let Err(err) = self.app_handle.run_on_main_thread(move || {
            apply_ripple_show(
                &handle,
                &state,
                logical_x,
                logical_y,
                normalized_button,
                normalized_clicks,
                seq,
            );
        }) {
            debug!(error = %err, "failed to schedule Computer-Use click-ripple display");
            return;
        }

        let handle_for_timer = self.app_handle.clone();
        let state_for_timer = Arc::clone(&self.state);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(RIPPLE_HIDE_DELAY).await;
            if !state_for_timer.lock().should_hide_for_timeout(seq) {
                return;
            }
            let handle_for_hide = handle_for_timer.clone();
            let state_for_hide = Arc::clone(&state_for_timer);
            if let Err(err) = handle_for_timer.run_on_main_thread(move || {
                let snapshot = *state_for_hide.lock();
                if snapshot.closing {
                    destroy_ripple_window(&handle_for_hide);
                } else if !snapshot.visible && snapshot.seq == seq {
                    if let Some(window) = handle_for_hide.get_webview_window(COMPUTER_RIPPLE_LABEL)
                    {
                        if let Err(err) = window.hide() {
                            debug!(
                                error = %err,
                                "failed to auto-hide Computer-Use click-ripple window"
                            );
                        }
                    }
                }
            }) {
                debug!(error = %err, "failed to schedule Computer-Use click-ripple auto-hide");
            }
        });
    }

    /// Synchronously hide the click ripple before screenshot capture so screenshots never
    /// include a lingering animation. Clearing `hidden` does not re-show an expired ripple.
    pub fn set_hidden_for_capture(&self, hidden: bool) {
        let should_hide = self.state.lock().set_hidden_for_capture(hidden);
        if !should_hide {
            return;
        }

        if self
            .app_handle
            .get_webview_window(COMPUTER_RIPPLE_LABEL)
            .is_none()
        {
            return;
        }

        let (tx, rx) = mpsc::channel();
        let handle = self.app_handle.clone();
        let state = Arc::clone(&self.state);
        match self.app_handle.run_on_main_thread(move || {
            let snapshot = *state.lock();
            if snapshot.closing {
                destroy_ripple_window(&handle);
            } else if snapshot.hidden_for_capture || !snapshot.visible {
                if let Some(window) = handle.get_webview_window(COMPUTER_RIPPLE_LABEL) {
                    if let Err(err) = window.hide() {
                        debug!(
                            error = %err,
                            "failed to hide Computer-Use click-ripple window for capture"
                        );
                    }
                }
            }
            let _ = tx.send(());
        }) {
            Ok(()) => {
                if let Err(err) = rx.recv_timeout(HIDE_FOR_CAPTURE_TIMEOUT) {
                    debug!(
                        error = %err,
                        "timed out waiting for main-thread Computer-Use click-ripple hide before capture"
                    );
                }
            }
            Err(err) => {
                debug!(
                    error = %err,
                    "failed to schedule Computer-Use click-ripple hide for capture"
                );
            }
        }
    }

    /// Permanently mark the ripple overlay as closing and destroy any existing window
    /// so it cannot orphan or block application exit.
    pub fn close(&self) {
        self.state.lock().mark_closing();
        destroy_ripple_window(&self.app_handle);
    }
}

/// Immediately hide and destroy the `computer-ripple` window if it exists.
pub fn destroy_ripple_window(app_handle: &AppHandle<Wry>) {
    if let Some(window) = app_handle.get_webview_window(COMPUTER_RIPPLE_LABEL) {
        let _ = window.hide();
        if let Err(err) = window.destroy() {
            debug!(error = %err, "failed to destroy Computer-Use click-ripple window");
        }
    }
}

fn normalize_ripple_button(button: &str) -> &'static str {
    match button.trim().to_ascii_lowercase().as_str() {
        "right" => "right",
        "middle" => "middle",
        _ => "left",
    }
}

fn build_ripple_url(seq: u64, button: &str, clicks: u8) -> String {
    format!("index.html?hud=click-ripple&seq={seq}&button={button}&clicks={clicks}")
}

/// Compute top-left logical coordinates to center the 72×72 ripple window on `(logical_x, logical_y)`.
pub(crate) fn compute_ripple_origin(logical_x: i32, logical_y: i32) -> (f64, f64) {
    (
        f64::from(logical_x) - RIPPLE_HALF_SIZE,
        f64::from(logical_y) - RIPPLE_HALF_SIZE,
    )
}

fn apply_ripple_show(
    app_handle: &AppHandle<Wry>,
    state: &Mutex<RippleState>,
    logical_x: i32,
    logical_y: i32,
    button: &'static str,
    clicks: u8,
    seq: u64,
) {
    {
        let snapshot = *state.lock();
        if snapshot.closing {
            destroy_ripple_window(app_handle);
            return;
        }
        if !snapshot.should_show_generation(seq) {
            return;
        }
    }

    let (origin_x, origin_y) = compute_ripple_origin(logical_x, logical_y);
    let (window, created) = match app_handle.get_webview_window(COMPUTER_RIPPLE_LABEL) {
        Some(existing) => (existing, false),
        None => match create_ripple_window(app_handle, origin_x, origin_y, seq, button, clicks) {
            Ok(win) => (win, true),
            Err(err) => {
                warn!(error = %err, "failed to create Computer-Use click-ripple window");
                return;
            }
        },
    };

    // Re-check latest state in case a capture hide, close, or newer click arrived during lazy creation.
    {
        let snapshot = *state.lock();
        if snapshot.closing {
            destroy_ripple_window(app_handle);
            return;
        }
        if !snapshot.should_show_generation(seq) {
            if snapshot.hidden_for_capture || !snapshot.visible {
                let _ = window.hide();
            }
            return;
        }
    }

    if !created {
        if let Err(err) = window.set_position(LogicalPosition::new(origin_x, origin_y)) {
            debug!(error = %err, "failed to reposition Computer-Use click-ripple window");
        }
    }

    show_ripple_non_activating(&window);

    if let Err(err) = app_handle.emit_to(
        COMPUTER_RIPPLE_LABEL,
        CLICK_RIPPLE_EVENT,
        serde_json::json!({
            "button": button,
            "clicks": clicks,
            "seq": seq,
        }),
    ) {
        debug!(error = %err, "failed to emit ollie://click-ripple event");
    }
}

/// Show the click-ripple overlay without activating Ollie or intercepting pointer events.
///
/// On macOS, Tauri's `window.show()` calls `NSWindow::makeKeyAndOrderFront`, which activates
/// `Ollie.app` and steals focus from the target app. Calling `orderFrontRegardless()` with
/// `setIgnoresMouseEvents(true)` at `NSFloatingWindowLevel + 1` keeps clicks transparent and
/// preserves focus in the target application.
#[cfg(target_os = "macos")]
fn show_ripple_non_activating(window: &tauri::WebviewWindow<Wry>) {
    use objc2_app_kit::{NSFloatingWindowLevel, NSWindow};

    if let Err(err) = window.set_ignore_cursor_events(true) {
        debug!(error = %err, "failed to set ignore_cursor_events on computer-ripple window");
    }

    match window.ns_window() {
        Ok(ptr) if !ptr.is_null() => {
            // SAFETY: Executed exclusively on the main thread inside `apply_ripple_show`.
            // `ns_window()` returns a valid `NSWindow` pointer owned by Tauri while `window` is alive.
            unsafe {
                let ns_win = &*(ptr as *const NSWindow);
                ns_win.setHidesOnDeactivate(false);
                ns_win.setIgnoresMouseEvents(true);
                ns_win.setLevel(NSFloatingWindowLevel + 1);
                ns_win.orderFrontRegardless();
            }
        }
        Ok(_) => debug!("Computer-Use click-ripple ns_window pointer was null"),
        Err(err) => {
            debug!(error = %err, "failed to access ns_window for Computer-Use click-ripple")
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn show_ripple_non_activating(window: &tauri::WebviewWindow<Wry>) {
    if let Err(err) = window.set_ignore_cursor_events(true) {
        debug!(error = %err, "failed to set ignore_cursor_events on computer-ripple window");
    }
    if let Err(err) = window.show() {
        debug!(error = %err, "failed to show Computer-Use click-ripple window");
    }
}

fn create_ripple_window(
    app_handle: &AppHandle<Wry>,
    x: f64,
    y: f64,
    seq: u64,
    button: &str,
    clicks: u8,
) -> tauri::Result<tauri::WebviewWindow<Wry>> {
    let url = build_ripple_url(seq, button, clicks);

    let builder = WebviewWindowBuilder::new(
        app_handle,
        COMPUTER_RIPPLE_LABEL,
        WebviewUrl::App(url.into()),
    )
    .title("Ollie Click Feedback")
    .inner_size(RIPPLE_SIZE, RIPPLE_SIZE)
    .position(x, y)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .visible_on_all_workspaces(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .skip_taskbar(true)
    .focused(false)
    .focusable(false)
    .visible(false);

    #[cfg(target_os = "windows")]
    let builder = builder.no_redirection_bitmap(true);

    let window = builder.build()?;
    if let Err(err) = window.set_ignore_cursor_events(true) {
        debug!(error = %err, "failed to set ignore_cursor_events on computer-ripple window");
    }
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_centered_ripple_origin_across_positive_edge_and_negative_coords() {
        assert_eq!(compute_ripple_origin(500, 300), (464.0, 264.0));
        assert_eq!(compute_ripple_origin(36, 36), (0.0, 0.0));
        assert_eq!(compute_ripple_origin(0, 0), (-36.0, -36.0));
        assert_eq!(compute_ripple_origin(-200, -50), (-236.0, -86.0));
    }

    #[test]
    fn normalizes_button_and_builds_initial_url() {
        assert_eq!(normalize_ripple_button("left"), "left");
        assert_eq!(normalize_ripple_button(" RIGHT "), "right");
        assert_eq!(normalize_ripple_button("Middle"), "middle");
        assert_eq!(normalize_ripple_button("unknown"), "left");

        assert_eq!(
            build_ripple_url(7, "right", 2),
            "index.html?hud=click-ripple&seq=7&button=right&clicks=2"
        );
    }

    #[test]
    fn generation_and_timeout_hide_transitions_handle_rapid_clicks() {
        let mut state = RippleState::default();

        // First click starts generation 1.
        let seq1 = state.begin_ripple().expect("first ripple should start");
        assert_eq!(seq1, 1);
        assert!(state.should_show_generation(seq1));

        // Second rapid click supersedes generation 1 before its timeout fires.
        let seq2 = state.begin_ripple().expect("second ripple should start");
        assert_eq!(seq2, 2);
        assert!(!state.should_show_generation(seq1));
        assert!(state.should_show_generation(seq2));

        // Stale timeout for seq1 must NOT hide the active seq2 ripple.
        assert!(!state.should_hide_for_timeout(seq1));
        assert!(state.visible);
        assert!(state.should_show_generation(seq2));

        // Matching timeout for seq2 hides it cleanly and prevents duplicate hide.
        assert!(state.should_hide_for_timeout(seq2));
        assert!(!state.visible);
        assert!(!state.should_show_generation(seq2));
        assert!(!state.should_hide_for_timeout(seq2));
    }

    #[test]
    fn hidden_for_capture_and_closing_suppress_ripples_and_do_not_reshow() {
        let mut state = RippleState::default();

        let seq1 = state.begin_ripple().expect("ripple should start");
        assert!(state.should_show_generation(seq1));

        // Capture hide immediately marks invisible and requests synchronous hide.
        assert!(state.set_hidden_for_capture(true));
        assert!(!state.visible);
        assert!(!state.should_show_generation(seq1));
        assert!(!state.should_hide_for_timeout(seq1));

        // Clicks arriving while hidden for capture are skipped cleanly.
        assert_eq!(state.begin_ripple(), None);

        // Clearing hidden_for_capture does not re-show an expired ripple.
        assert!(!state.set_hidden_for_capture(false));
        assert!(!state.visible);

        // Subsequent click after capture resumes normally.
        let seq2 = state.begin_ripple().expect("post-capture ripple should start");
        assert_eq!(seq2, 2);
        assert!(state.should_show_generation(seq2));

        // Closing permanently suppresses all future shows and timeouts.
        state.mark_closing();
        assert!(!state.visible);
        assert!(!state.should_show_generation(seq2));
        assert!(!state.should_hide_for_timeout(seq2));
        assert_eq!(state.begin_ripple(), None);
        assert!(!state.set_hidden_for_capture(true));
    }
}

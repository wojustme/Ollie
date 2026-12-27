//! Floating borderless status HUD pill (`computer-hud`) shown while Computer-Use holds
//! an active desktop-control lease.
//!
//! Design goals:
//! - Lazily created on the main thread when Computer-Use first becomes active.
//! - Borderless, transparent, always-on-top, non-focusable (`focusable(false)` + `focused(false)`)
//!   so showing or hiding it never steals keyboard focus from the controlled target application,
//!   while keeping mouse clicks enabled (`accept_first_mouse(true)`) so the user can always click
//!   the red Stop button in a single click.
//! - Synchronously hides on the main thread (bounded wait via channel) before `xcap` screenshots
//!   and restores cleanly afterwards if still active.
//! - Closed/destroyed whenever the main window exits or the app quits so it never orphans or
//!   blocks app termination.

use ollie_core::ComputerControlStatus;
use parking_lot::Mutex;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{AppHandle, LogicalPosition, Manager, WebviewUrl, WebviewWindowBuilder, Wry};
use tracing::{debug, warn};

/// Window label for the floating Computer-Use status HUD.
pub const COMPUTER_HUD_LABEL: &str = "computer-hud";

const COMPUTER_HUD_URL: &str = "index.html?hud=computer";
const HUD_WIDTH: f64 = 360.0;
const HUD_HEIGHT: f64 = 44.0;
const HUD_MACOS_MIN_TOP_OFFSET: f64 = 44.0;
const HUD_MACOS_WORK_AREA_MARGIN: f64 = 6.0;
const HUD_OTHER_WORK_AREA_MARGIN: f64 = 12.0;
const HUD_FALLBACK_X: f64 = 480.0;
const HUD_FALLBACK_Y: f64 = 44.0;
const HIDE_FOR_CAPTURE_TIMEOUT: Duration = Duration::from_millis(150);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct HudState {
    active: bool,
    hidden_for_capture: bool,
    closing: bool,
    needs_reposition: bool,
}

impl HudState {
    fn should_be_visible(self) -> bool {
        self.active && !self.hidden_for_capture && !self.closing
    }
}

/// Manages lifecycle and visibility of the floating `computer-hud` `WebviewWindow`.
pub struct ComputerHudController {
    app_handle: AppHandle<Wry>,
    state: Arc<Mutex<HudState>>,
}

impl ComputerHudController {
    pub fn new(app_handle: AppHandle<Wry>) -> Self {
        Self {
            app_handle,
            state: Arc::new(Mutex::new(HudState::default())),
        }
    }

    /// Update HUD visibility from live [`ComputerControlStatus`].
    ///
    /// Lazily creates and shows the HUD when `status.active && !hidden_for_capture`, and hides
    /// an existing HUD window when `!status.active`.
    pub fn set_hud_status(&self, status: &ComputerControlStatus) {
        let should_show = {
            let mut guard = self.state.lock();
            if guard.closing {
                return;
            }
            let was_active = guard.active;
            guard.active = status.active;
            if !was_active && guard.active {
                guard.needs_reposition = true;
            }
            guard.should_be_visible()
        };

        if !should_show && self.app_handle.get_webview_window(COMPUTER_HUD_LABEL).is_none() {
            return;
        }

        let handle = self.app_handle.clone();
        let state = Arc::clone(&self.state);
        if let Err(err) = self.app_handle.run_on_main_thread(move || {
            apply_hud_visibility(&handle, &state);
        }) {
            debug!(error = %err, "failed to schedule Computer-Use HUD status update");
        }
    }

    /// Temporarily hide the HUD while a desktop screenshot is captured, and restore it
    /// afterwards if Computer-Use is still active.
    ///
    /// When `hidden == true` and the HUD window currently exists, blocks briefly (up to 150ms)
    /// for the main-thread `hide()` call to complete before returning to the capture thread.
    pub fn set_hidden_for_capture(&self, hidden: bool) {
        let should_show_after = {
            let mut guard = self.state.lock();
            if guard.closing {
                return;
            }
            guard.hidden_for_capture = hidden;
            guard.should_be_visible()
        };

        if hidden {
            if self.app_handle.get_webview_window(COMPUTER_HUD_LABEL).is_none() {
                return;
            }
            let (tx, rx) = mpsc::channel();
            let handle = self.app_handle.clone();
            let state = Arc::clone(&self.state);
            match self.app_handle.run_on_main_thread(move || {
                apply_hud_visibility(&handle, &state);
                let _ = tx.send(());
            }) {
                Ok(()) => {
                    if let Err(err) = rx.recv_timeout(HIDE_FOR_CAPTURE_TIMEOUT) {
                        debug!(
                            error = %err,
                            "timed out waiting for main-thread Computer-Use HUD hide before capture"
                        );
                    }
                }
                Err(err) => {
                    debug!(error = %err, "failed to schedule Computer-Use HUD hide for capture");
                }
            }
        } else if should_show_after {
            let handle = self.app_handle.clone();
            let state = Arc::clone(&self.state);
            if let Err(err) = self.app_handle.run_on_main_thread(move || {
                apply_hud_visibility(&handle, &state);
            }) {
                debug!(error = %err, "failed to schedule Computer-Use HUD restore after capture");
            }
        }
    }

    /// Permanently mark the HUD as closing and destroy any existing HUD window so it cannot
    /// orphan or prevent application shutdown.
    pub fn close(&self) {
        {
            let mut guard = self.state.lock();
            guard.closing = true;
            guard.active = false;
        }
        destroy_hud_window(&self.app_handle);
    }
}

/// Immediately hide and destroy the `computer-hud` window if it exists.
pub fn destroy_hud_window(app_handle: &AppHandle<Wry>) {
    if let Some(window) = app_handle.get_webview_window(COMPUTER_HUD_LABEL) {
        let _ = window.hide();
        if let Err(err) = window.destroy() {
            debug!(error = %err, "failed to destroy Computer-Use HUD window");
        }
    }
}

fn apply_hud_visibility(app_handle: &AppHandle<Wry>, state: &Mutex<HudState>) {
    let snapshot = *state.lock();
    if snapshot.closing {
        destroy_hud_window(app_handle);
        return;
    }

    if snapshot.should_be_visible() {
        let (window, created) = match app_handle.get_webview_window(COMPUTER_HUD_LABEL) {
            Some(existing) => (existing, false),
            None => match create_hud_window(app_handle) {
                Ok(win) => (win, true),
                Err(err) => {
                    warn!(error = %err, "failed to create Computer-Use HUD window");
                    return;
                }
            },
        };

        // Re-check latest state in case a capture hide or stop arrived during lazy creation.
        let should_reposition = {
            let mut guard = state.lock();
            if !guard.should_be_visible() {
                let _ = window.hide();
                return;
            }
            let reposition = !created && guard.needs_reposition;
            guard.needs_reposition = false;
            reposition
        };

        if should_reposition {
            let (x, y) = resolve_primary_hud_position(app_handle);
            let _ = window.set_position(LogicalPosition::new(x, y));
        }

        // Show the HUD without activating Ollie.app or stealing focus from the target app.
        show_hud_non_activating(&window);
    } else if let Some(window) = app_handle.get_webview_window(COMPUTER_HUD_LABEL) {
        if let Err(err) = window.hide() {
            debug!(error = %err, "failed to hide Computer-Use HUD window");
        }
    }
}

/// Show the floating HUD pill without activating Ollie or stealing keyboard focus.
///
/// On macOS, Tauri's `window.show()` calls `NSWindow::makeKeyAndOrderFront`, which activates
/// `Ollie.app` and pulls Ollie's main window in front of the target application even when
/// `focusable(false)` is set. Calling `orderFrontRegardless` directly avoids activating Ollie.
#[cfg(target_os = "macos")]
fn show_hud_non_activating(window: &tauri::WebviewWindow<Wry>) {
    use objc2_app_kit::{NSFloatingWindowLevel, NSWindow};

    match window.ns_window() {
        Ok(ptr) if !ptr.is_null() => {
            // SAFETY: Executed exclusively on the main thread inside `apply_hud_visibility`.
            // `ns_window()` returns a valid `NSWindow` pointer owned by Tauri while `window` is alive.
            unsafe {
                let ns_win = &*(ptr as *const NSWindow);
                ns_win.setHidesOnDeactivate(false);
                ns_win.setLevel(NSFloatingWindowLevel);
                ns_win.orderFrontRegardless();
            }
        }
        Ok(_) => debug!("Computer-Use HUD ns_window pointer was null"),
        Err(err) => debug!(error = %err, "failed to access ns_window for Computer-Use HUD"),
    }
}

#[cfg(not(target_os = "macos"))]
fn show_hud_non_activating(window: &tauri::WebviewWindow<Wry>) {
    if let Err(err) = window.show() {
        debug!(error = %err, "failed to show Computer-Use HUD window");
    }
}

fn create_hud_window(app_handle: &AppHandle<Wry>) -> tauri::Result<tauri::WebviewWindow<Wry>> {
    let (x, y) = resolve_primary_hud_position(app_handle);

    let builder = WebviewWindowBuilder::new(
        app_handle,
        COMPUTER_HUD_LABEL,
        WebviewUrl::App(COMPUTER_HUD_URL.into()),
    )
    .title("Ollie Computer Control")
    .inner_size(HUD_WIDTH, HUD_HEIGHT)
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
    .accept_first_mouse(true)
    .visible(false);

    #[cfg(target_os = "windows")]
    let builder = builder.no_redirection_bitmap(true);

    builder.build()
}

fn resolve_primary_hud_position(app_handle: &AppHandle<Wry>) -> (f64, f64) {
    let monitor = app_handle
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| {
            app_handle
                .get_webview_window("main")
                .and_then(|win| win.current_monitor().ok().flatten())
        });

    let Some(monitor) = monitor else {
        return (HUD_FALLBACK_X, HUD_FALLBACK_Y);
    };

    let work_area = monitor.work_area();
    let mon_pos = monitor.position();
    let mon_size = monitor.size();
    let width = if work_area.size.width > 0 {
        work_area.size.width
    } else {
        mon_size.width
    };

    compute_hud_position(
        work_area.position.x,
        work_area.position.y,
        width,
        mon_pos.y,
        monitor.scale_factor(),
        cfg!(target_os = "macos"),
    )
}

/// Compute top-center logical coordinates for the HUD pill on a monitor work area.
pub(crate) fn compute_hud_position(
    work_area_x: i32,
    work_area_y: i32,
    work_area_width: u32,
    monitor_y: i32,
    scale_factor: f64,
    is_macos: bool,
) -> (f64, f64) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let wa_x = f64::from(work_area_x) / scale;
    let wa_y = f64::from(work_area_y) / scale;
    let wa_w = f64::from(work_area_width) / scale;
    let mon_y = f64::from(monitor_y) / scale;

    let x = (wa_x + (wa_w - HUD_WIDTH) / 2.0).round();
    let y = if is_macos {
        (wa_y + HUD_MACOS_WORK_AREA_MARGIN)
            .max(mon_y + HUD_MACOS_MIN_TOP_OFFSET)
            .round()
    } else {
        (wa_y + HUD_OTHER_WORK_AREA_MARGIN).round()
    };

    (x, y)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hud_state_visibility_transitions() {
        let mut s = HudState::default();
        assert!(!s.should_be_visible());

        s.active = true;
        assert!(s.should_be_visible());

        s.hidden_for_capture = true;
        assert!(!s.should_be_visible());

        s.hidden_for_capture = false;
        assert!(s.should_be_visible());

        s.active = false;
        assert!(!s.should_be_visible());

        s.active = true;
        s.closing = true;
        assert!(!s.should_be_visible());
    }

    #[test]
    fn computes_centered_top_position_for_macos_notch_and_classic_displays() {
        // 14" MacBook Pro Retina 2x (3024x1964 physical, 38pt menu bar -> 76px work_area.y)
        let (x, y) = compute_hud_position(0, 76, 3024, 0, 2.0, true);
        assert_eq!(x, 576.0);
        assert_eq!(y, 44.0);

        // External 4K @ 2x with classic 25pt menu bar (50px work_area.y)
        let (x, y) = compute_hud_position(0, 50, 3840, 0, 2.0, true);
        assert_eq!(x, 780.0);
        assert_eq!(y, 44.0);

        // Tall menu bar (50pt -> 100px @ 2x) keeps 6pt margin below work_area.y
        let (x, y) = compute_hud_position(0, 100, 3840, 0, 2.0, true);
        assert_eq!(x, 780.0);
        assert_eq!(y, 56.0);
    }

    #[test]
    fn computes_centered_top_position_for_windows_scaled_and_offset_monitors() {
        // Windows 11 1920x1080 @ 150% DPI (logical 1280x720)
        let (x, y) = compute_hud_position(0, 0, 1920, 0, 1.5, false);
        assert_eq!(x, 460.0);
        assert_eq!(y, 12.0);

        // Secondary/offset monitor starting at x=1920 @ 1x with invalid scale fallback
        let (x, y) = compute_hud_position(1920, 40, 1920, 0, 0.0, false);
        assert_eq!(x, 2700.0);
        assert_eq!(y, 52.0);
    }
}

//! Host-side Computer-Use coordinator for [`OllieEngine`].
//!
//! Responsibilities:
//! - Wraps `Arc<ollie_computer::ComputerManager>` with a refcounted [`HudVisibilityHook`] that
//!   hides the floating HUD pill (plus a short compositor settle delay) during screenshot capture.
//! - Maintains one persistent [`ComputerBridge`] per [`AgentExecutionMode`] reused across all
//!   threads and turns so `compute_mcp_signature` stays 100% invariant when Composer scope changes.
//! - Tracks active local running turns (`thread_id`, `turn_id`, canonicalized `cwd`, `CancelFlag`)
//!   and maps incoming bridge `cwd` dynamically at call time.
//! - Caches per-thread SQLite scopes and checks live window ownership before each desktop call.
//! - Serializes interactive tool calls across concurrent turns via a strict FIFO turn-level
//!   exclusive `ComputerLease` queue while allowing read-only observation calls concurrently.
//! - Coordinates global emergency stop (releasing held inputs, revoking leases/waiters,
//!   cancelling active computer-controlling turns, hiding HUD).

use crate::mcp::BridgeTokenFile;
use crate::{EngineEventHub, HostBridge, OllieEngine, BUILTIN_COMPUTER_MCP_ID};
use async_trait::async_trait;
use ollie_agents::{CancellationToken, ResolvedMcpServer};
use ollie_computer::{
    CancelFlag, ClickFeedbackHook, ComputerConfig, ComputerManager, ComputerScope, DoctorReport,
    HudVisibilityHook, MouseButton, PermissionKind, WindowInfo,
};
#[cfg(test)]
use ollie_computer::PlatformBackend;
use ollie_core::{
    AgentExecutionMode, AppSettings, ComputerControlStatus, ComputerDoctorStatus,
    ComputerUseSettings, DesktopDisplayInfo, DesktopWindowInfo, EngineEvent, OllieError,
    OlliePaths, OllieResult, ThreadComputerScope,
};
use ollie_mcp::{
    ComputerBridge, ComputerLeaseGuard, ComputerLeaseProvider, ComputerToolContext,
    ComputerToolSuite, CuaDriver,
};
use parking_lot::{Mutex, MutexGuard, RwLock};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::task::AbortHandle;
use tracing::warn;

const HUD_HIDE_SETTLE_MS: u64 = 30;

/// Convert [`ComputerUseSettings`] + [`OlliePaths`] into an [`ollie_computer::ComputerConfig`].
pub fn computer_config_from_settings(
    paths: &OlliePaths,
    settings: &ComputerUseSettings,
) -> ComputerConfig {
    let mut cfg = ComputerConfig::new(paths.computer_screenshots_dir());
    cfg.max_screenshot_dimension = settings.max_screenshot_dimension;
    cfg.allow_terminal_apps = settings.allow_terminal_apps;
    cfg.custom_blocked_apps = settings
        .custom_blocked_apps
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    cfg.restore_previous_focus = settings.restore_previous_focus;
    cfg
}

fn to_computer_scope(scope: &ThreadComputerScope) -> ComputerScope {
    match scope {
        ThreadComputerScope::FullDesktop => ComputerScope::FullDesktop,
        ThreadComputerScope::LockedWindow {
            window_id,
            pid,
            app_name,
            title,
        } => ComputerScope::LockedWindow {
            window_id: *window_id,
            pid: *pid,
            app_name: app_name.clone(),
            title: title.clone(),
        },
        ThreadComputerScope::LockedApp { app_name } => ComputerScope::LockedApp {
            app_name: app_name.clone(),
        },
        ThreadComputerScope::Paused => ComputerScope::Paused,
    }
}

fn to_desktop_window_info(win: WindowInfo) -> DesktopWindowInfo {
    DesktopWindowInfo {
        window_id: win.window_id,
        app_name: win.app_name,
        process_name: win.process_name,
        pid: win.pid,
        title: win.title,
        display_id: win.display_id,
        x: win.x,
        y: win.y,
        width: win.width,
        height: win.height,
        is_focused: win.is_focused,
        blocked_reason: win.blocked_reason,
    }
}

fn to_doctor_status(
    report: DoctorReport,
    cua_available: bool,
    emergency_stop_shortcut: String,
    shortcut_registered: bool,
) -> ComputerDoctorStatus {
    ComputerDoctorStatus {
        cua_available,
        supported: report.supported,
        platform: report.platform,
        screen_recording_granted: report.screen_recording_granted,
        accessibility_granted: report.accessibility_granted,
        needs_restart_after_grant: report.needs_restart_after_grant,
        displays: report
            .displays
            .into_iter()
            .map(|d| DesktopDisplayInfo {
                display_id: d.display_id,
                name: d.name,
                x: d.x,
                y: d.y,
                width: d.width,
                height: d.height,
                scale_factor: d.scale_factor,
                is_primary: d.is_primary,
            })
            .collect(),
        screenshot_count: report.screenshot_count,
        screenshot_bytes: report.screenshot_bytes,
        screenshots_dir: report.screenshots_dir,
        emergency_stop_shortcut,
        shortcut_registered,
        error: report.error,
    }
}

fn canonicalize_lossy(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Refcounted HUD visibility hook ensuring the floating Computer-Use status pill stays hidden
/// across potentially overlapping read-only screenshot captures and settles briefly before capture.
struct EngineHudHook {
    bridge: Arc<dyn HostBridge>,
    hide_depth: AtomicUsize,
    settle: Duration,
}

impl EngineHudHook {
    fn new(bridge: Arc<dyn HostBridge>, settle: Duration) -> Self {
        Self {
            bridge,
            hide_depth: AtomicUsize::new(0),
            settle,
        }
    }
}

impl HudVisibilityHook for EngineHudHook {
    fn before_capture(&self) {
        let prev = self.hide_depth.fetch_add(1, Ordering::AcqRel);
        if prev == 0 {
            self.bridge.set_computer_hud_hidden_for_capture(true);
        }
        if !self.settle.is_zero() {
            std::thread::sleep(self.settle);
        }
    }

    fn after_capture(&self) {
        let prev = self.hide_depth.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            self.bridge.set_computer_hud_hidden_for_capture(false);
        }
    }
}

/// Forwards click feedback events from [`ComputerManager`] to [`HostBridge::show_computer_click_ripple`].
struct BridgeClickFeedbackHook {
    bridge: Arc<dyn HostBridge>,
}

impl ClickFeedbackHook for BridgeClickFeedbackHook {
    fn on_click(&self, logical_x: i32, logical_y: i32, button: MouseButton, clicks: u8) {
        let button_str = match button {
            MouseButton::Left => "left",
            MouseButton::Right => "right",
            MouseButton::Middle => "middle",
        };
        self.bridge
            .show_computer_click_ripple(logical_x, logical_y, button_str, clicks);
    }
}

#[derive(Debug, Clone)]
struct ActiveTurn {
    thread_id: String,
    turn_id: String,
    canonical_cwd: PathBuf,
    builtin: bool,
    cancel_flag: CancelFlag,
    turn_cancel: CancellationToken,
}

#[derive(Debug, Clone)]
struct LeaseHolder {
    thread_id: String,
    turn_id: String,
    target_app: Option<String>,
    target_window_title: Option<String>,
    latest_screenshot_path: Option<String>,
    in_flight_calls: usize,
    /// Set when cancellation/emergency-stop arrives while an OS call is still executing,
    /// deferring lease release until the final in-flight call's guard drops.
    deferred_release: bool,
    /// Foreground PID captured before the first non-silent Native interaction in this turn.
    origin_pid: Option<u32>,
    /// Target PIDs focused/controlled during this turn, used to avoid yanking focus back if the
    /// user manually switched to an unrelated third application mid-turn.
    controlled_pids: Vec<u32>,
}

#[derive(Debug, Clone)]
struct LeaseWaiter {
    waiter_id: u64,
    thread_id: String,
    turn_id: String,
    cancel_flag: CancelFlag,
}

#[derive(Default)]
struct LeaseState {
    holder: Option<LeaseHolder>,
    queue: VecDeque<LeaseWaiter>,
    next_waiter_id: u64,
}

impl LeaseState {
    fn enqueue_waiter(&mut self, turn: &ActiveTurn) -> u64 {
        self.next_waiter_id = self.next_waiter_id.wrapping_add(1);
        let id = self.next_waiter_id;
        self.queue.push_back(LeaseWaiter {
            waiter_id: id,
            thread_id: turn.thread_id.clone(),
            turn_id: turn.turn_id.clone(),
            cancel_flag: turn.cancel_flag.clone(),
        });
        id
    }
}

/// Shared coordinator state kept separate from [`ComputerBridge`] listeners so bridge accept tasks
/// never create an `Arc` reference cycle back to [`ComputerCoordinator`].
struct CoordinatorInner {
    cua: Arc<CuaDriver>,
    manager: Arc<ComputerManager>,
    bridge: Arc<dyn HostBridge>,
    event_hub: Arc<EngineEventHub>,
    emergency_stop_shortcut: RwLock<String>,
    scopes: RwLock<HashMap<String, ThreadComputerScope>>,
    active_turns: Mutex<HashMap<String, ActiveTurn>>,
    lease_state: Mutex<LeaseState>,
    lease_notify: Notify,
    last_emitted_status: Mutex<Option<ComputerControlStatus>>,
}

impl CoordinatorInner {
    fn emit_engine_event(&self, event: EngineEvent) {
        self.event_hub.publish(event.clone());
        self.bridge.emit_event(&event);
    }
    fn control_status(&self) -> ComputerControlStatus {
        let shortcut = self.emergency_stop_shortcut.read().clone();
        let state = self.lease_state.lock();
        match &state.holder {
            Some(holder) => ComputerControlStatus {
                active: true,
                thread_id: Some(holder.thread_id.clone()),
                target_app: holder.target_app.clone(),
                target_window_title: holder.target_window_title.clone(),
                queued_count: state.queue.len(),
                emergency_stop_shortcut: shortcut,
                latest_screenshot_path: holder.latest_screenshot_path.clone(),
            },
            None => ComputerControlStatus {
                active: false,
                thread_id: None,
                target_app: None,
                target_window_title: None,
                queued_count: state.queue.len(),
                emergency_stop_shortcut: shortcut,
                latest_screenshot_path: None,
            },
        }
    }

    fn publish_control_status(&self, force: bool) {
        let status = self.control_status();
        let should_emit = {
            let mut last = self.last_emitted_status.lock();
            if !force && last.as_ref() == Some(&status) {
                false
            } else {
                *last = Some(status.clone());
                true
            }
        };
        if should_emit {
            self.bridge.set_computer_hud(&status);
            self.emit_engine_event(EngineEvent::ComputerControlChanged { status });
        }
    }

    fn window_lock_valid(&self, scope: &ThreadComputerScope) -> bool {
        !matches!(scope, ThreadComputerScope::LockedWindow { .. })
            || self.manager.list_windows(&to_computer_scope(scope), None, false)
                .is_ok_and(|windows| !windows.is_empty())
    }

    fn thread_scope(&self, thread_id: &str) -> ThreadComputerScope {
        let scope = self.scopes.read().get(thread_id).cloned().unwrap_or(ThreadComputerScope::Paused);
        if !matches!(scope, ThreadComputerScope::LockedWindow { .. }) {
            return scope;
        }
        self.checked_window_scope(thread_id, scope)
    }

    fn checked_window_scope(
        &self,
        thread_id: &str,
        scope: ThreadComputerScope,
    ) -> ThreadComputerScope {
        // Enumerate without holding a lock. A successful OS check is stale too
        // if the user paused control or switched targets in the meantime.
        if self.window_lock_valid(&scope) {
            return if self.scopes.read().get(thread_id) == Some(&scope) {
                scope
            } else {
                ThreadComputerScope::Paused
            };
        }
        // Window scope is already stored as paused on disk. Do not clobber a
        // newer selection while the OS was enumerating windows.
        {
            let mut scopes = self.scopes.write();
            if scopes.get(thread_id) != Some(&scope) {
                return ThreadComputerScope::Paused;
            }
            scopes.insert(thread_id.to_owned(), ThreadComputerScope::Paused);
        }
        self.release_paused_thread(thread_id);
        self.emit_engine_event(EngineEvent::ThreadComputerScopeChanged {
            thread_id: thread_id.to_owned(),
            scope: ThreadComputerScope::Paused,
        });
        ThreadComputerScope::Paused
    }

    fn lock_lease_for_scope(
        &self,
        thread_id: &str,
        checked: &ThreadComputerScope,
    ) -> Result<MutexGuard<'_, LeaseState>, String> {
        // Use the same lock order as finish_in_flight_call. Recheck before
        // reserving a call, both on the fast path and after waiting in FIFO.
        let state = self.lease_state.lock();
        if self.scopes.read().get(thread_id) != Some(checked) {
            return Err("Desktop scope changed. Check the selected target before retrying.".into());
        }
        Ok(state)
    }

    fn maybe_restore_focus_for_holder(&self, holder: Option<LeaseHolder>) {
        let Some(holder) = holder else {
            return;
        };
        if !self.manager.config().restore_previous_focus {
            return;
        }
        let Some(origin_pid) = holder.origin_pid else {
            return;
        };
        let controlled_pids = holder.controlled_pids;
        let manager = Arc::clone(&self.manager);
        let _ = std::thread::Builder::new()
            .name("ollie-restore-focus".to_string())
            .spawn(move || {
                let current_pid = manager.backend().frontmost_pid();
                if current_pid == Some(origin_pid) {
                    return;
                }
                let still_on_controlled_app = controlled_pids.is_empty()
                    || current_pid.is_some_and(|p| controlled_pids.contains(&p));
                if still_on_controlled_app {
                    let _ = manager.backend().activate_pid(origin_pid);
                }
            });
    }

    fn record_holder_focus_preempted(
        &self,
        thread_id: &str,
        turn_id: &str,
        prev_pid: u32,
        target_pid: Option<u32>,
    ) {
        let mut state = self.lease_state.lock();
        if let Some(holder) = state
            .holder
            .as_mut()
            .filter(|h| h.thread_id == thread_id && h.turn_id == turn_id)
        {
            if holder.origin_pid.is_none() {
                holder.origin_pid = Some(prev_pid);
            }
            if let Some(tpid) = target_pid {
                if Some(tpid) != holder.origin_pid && !holder.controlled_pids.contains(&tpid) {
                    holder.controlled_pids.push(tpid);
                }
            }
        }
    }

    fn release_paused_thread(&self, thread_id: &str) {
        self.cua.reset(thread_id);
        let (released_holder, has_waiter) = {
            let mut state = self.lease_state.lock();
            // Only clear the active holder immediately when no interactive tool call is
            // currently executing; otherwise `finish_in_flight_call` defers release until the
            // active OS call finishes so the next waiter cannot synthesize input concurrently.
            let released = if state
                .holder
                .as_ref()
                .is_some_and(|h| h.thread_id == thread_id && h.in_flight_calls == 0)
            {
                state.holder.take()
            } else {
                None
            };
            let queued = state.queue.iter().any(|w| w.thread_id == thread_id);
            (released, queued)
        };
        let was_released = released_holder.is_some();
        if was_released {
            if let Err(err) = self.manager.emergency_release_all() {
                warn!(error = %err, "failed to release desktop inputs when pausing thread");
            }
            self.maybe_restore_focus_for_holder(released_holder);
        }
        if was_released || has_waiter {
            self.lease_notify.notify_waiters();
            self.publish_control_status(false);
        }
    }

    /// Dynamically resolve the currently running local turn owning `cwd` (canonicalized).
    /// Prefers exact canonical path equality and falls back to longest-prefix ancestor match.
    fn resolve_active_turn_by_cwd(&self, cwd: Option<&Path>) -> Option<ActiveTurn> {
        let canonical = canonicalize_lossy(cwd?);
        let turns = self.active_turns.lock();

        if let Some(exact) = turns
            .values()
            .find(|t| !t.builtin && t.canonical_cwd == canonical)
        {
            return Some(exact.clone());
        }

        turns
            .values()
            .filter(|t| !t.builtin && canonical.starts_with(&t.canonical_cwd))
            .max_by_key(|t| t.canonical_cwd.as_os_str().len())
            .cloned()
    }

    fn is_turn_active(&self, thread_id: &str, turn_id: &str) -> bool {
        self.active_turns
            .lock()
            .get(thread_id)
            .is_some_and(|t| t.turn_id == turn_id)
    }

    fn unregister_active_turn(&self, thread_id: &str, turn_id: &str) {
        let removed_turn = {
            let mut turns = self.active_turns.lock();
            if turns.get(thread_id).is_some_and(|t| t.turn_id == turn_id) {
                turns.remove(thread_id)
            } else {
                None
            }
        };

        if removed_turn.is_some() {
            self.cua.reset(thread_id);
        }
        let was_cancelled = removed_turn
            .as_ref()
            .is_some_and(|t| t.cancel_flag.is_cancelled() || t.turn_cancel.is_cancelled());

        let (released_holder, removed_waiter) = {
            let mut state = self.lease_state.lock();
            let released = if state
                .holder
                .as_ref()
                .is_some_and(|h| h.thread_id == thread_id && h.turn_id == turn_id)
            {
                if state.holder.as_ref().is_some_and(|h| h.in_flight_calls > 0) {
                    if let Some(h) = state.holder.as_mut() {
                        h.deferred_release = true;
                    }
                    None
                } else {
                    state.holder.take()
                }
            } else {
                None
            };
            let before_len = state.queue.len();
            state
                .queue
                .retain(|w| !(w.thread_id == thread_id && w.turn_id == turn_id));
            let removed = state.queue.len() != before_len;
            (released, removed)
        };

        let was_released = released_holder.is_some();
        if was_released && was_cancelled {
            if let Err(err) = self.manager.emergency_release_all() {
                warn!(error = %err, "failed to release desktop inputs after turn cancellation");
            }
        }
        if was_released {
            self.maybe_restore_focus_for_holder(released_holder);
        }
        if was_released || removed_waiter {
            self.lease_notify.notify_waiters();
            self.publish_control_status(false);
        }
    }

    fn cancel_thread(&self, thread_id: &str) {
        self.cua.reset(thread_id);
        let mut cancelled_waiter = false;
        if let Some(turn) = self.active_turns.lock().get(thread_id).cloned() {
            turn.cancel_flag.cancel();
            turn.turn_cancel.cancel();
        }
        let released_holder = {
            let mut state = self.lease_state.lock();
            for w in &state.queue {
                if w.thread_id == thread_id {
                    w.cancel_flag.cancel();
                    cancelled_waiter = true;
                }
            }
            if state
                .holder
                .as_ref()
                .is_some_and(|h| h.thread_id == thread_id)
            {
                if state.holder.as_ref().is_some_and(|h| h.in_flight_calls > 0) {
                    if let Some(h) = state.holder.as_mut() {
                        h.deferred_release = true;
                    }
                    None
                } else {
                    state.holder.take()
                }
            } else {
                None
            }
        };
        let was_released = released_holder.is_some();
        if was_released {
            if let Err(err) = self.manager.emergency_release_all() {
                warn!(error = %err, "failed to release desktop inputs on thread cancel");
            }
            self.maybe_restore_focus_for_holder(released_holder);
        }
        if cancelled_waiter || was_released {
            self.lease_notify.notify_waiters();
            self.publish_control_status(false);
        }
    }

    fn update_holder_target(
        &self,
        thread_id: &str,
        turn_id: &str,
        app_name: Option<&str>,
        window_title: Option<&str>,
    ) {
        let changed = {
            let mut state = self.lease_state.lock();
            if let Some(holder) = state
                .holder
                .as_mut()
                .filter(|h| h.thread_id == thread_id && h.turn_id == turn_id)
            {
                let next_app = app_name.map(ToString::to_string).or(holder.target_app.clone());
                let next_title = window_title
                    .map(ToString::to_string)
                    .or(holder.target_window_title.clone());
                if holder.target_app != next_app || holder.target_window_title != next_title {
                    holder.target_app = next_app;
                    holder.target_window_title = next_title;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if changed {
            self.publish_control_status(false);
        }
    }

    fn update_holder_screenshot(&self, thread_id: &str, turn_id: Option<&str>, path: &str) {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return;
        }
        let changed = {
            let mut state = self.lease_state.lock();
            if let Some(holder) = state.holder.as_mut().filter(|h| {
                h.thread_id == thread_id && turn_id.is_none_or(|tid| h.turn_id == tid)
            }) {
                let next = Some(trimmed.to_string());
                if holder.latest_screenshot_path != next {
                    holder.latest_screenshot_path = next;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if changed {
            self.publish_control_status(false);
        }
    }

    fn finish_in_flight_call(&self, thread_id: &str, turn_id: &str) {
        let (notify, released_holder) = {
            let mut state = self.lease_state.lock();
            if let Some(holder) = state
                .holder
                .as_mut()
                .filter(|h| h.thread_id == thread_id && h.turn_id == turn_id)
            {
                holder.in_flight_calls = holder.in_flight_calls.saturating_sub(1);
                if holder.in_flight_calls == 0
                    && (holder.deferred_release
                        || matches!(
                            self.scopes.read().get(thread_id),
                            Some(ThreadComputerScope::Paused)
                        ))
                {
                    (true, state.holder.take())
                } else {
                    (true, None)
                }
            } else {
                (false, None)
            }
        };
        let released_deferred = released_holder.is_some();
        if released_deferred {
            if let Err(err) = self.manager.emergency_release_all() {
                warn!(
                    error = %err,
                    "failed to release desktop inputs after deferred lease release"
                );
            }
            self.maybe_restore_focus_for_holder(released_holder);
        }
        if notify {
            self.lease_notify.notify_waiters();
        }
        if released_deferred {
            self.publish_control_status(false);
        }
    }

    fn emergency_stop(&self) -> Vec<String> {
        self.cua.stop();
        if let Err(err) = self.manager.emergency_release_all() {
            warn!(error = %err, "emergency_release_all reported an error");
        }

        let mut stopped = Vec::new();
        let mut push_unique = |tid: String| {
            if !stopped.contains(&tid) {
                stopped.push(tid);
            }
        };

        let (released_holder, had_waiters) = {
            let mut state = self.lease_state.lock();
            let holder = match state.holder.as_mut() {
                Some(h) if h.in_flight_calls > 0 => {
                    push_unique(h.thread_id.clone());
                    h.deferred_release = true;
                    None
                }
                Some(_) => {
                    let taken = state.holder.take();
                    if let Some(ref h) = taken {
                        push_unique(h.thread_id.clone());
                    }
                    taken
                }
                None => None,
            };
            let had_waiters = !state.queue.is_empty();
            while let Some(waiter) = state.queue.pop_front() {
                waiter.cancel_flag.cancel();
                push_unique(waiter.thread_id);
            }
            (holder, had_waiters)
        };
        self.maybe_restore_focus_for_holder(released_holder);

        {
            let turns = self.active_turns.lock();
            for tid in &stopped {
                if let Some(turn) = turns.get(tid) {
                    turn.cancel_flag.cancel();
                    turn.turn_cancel.cancel();
                }
            }
        }

        if had_waiters || self.lease_state.lock().holder.is_none() {
            self.lease_notify.notify_waiters();
        }
        self.publish_control_status(true);
        stopped
    }
}

/// RAII guard returned by [`ComputerCoordinator::register_active_turn`].
///
/// Guarantees that when a local turn exits, cancels, or unwinds, its active-turn entry is
/// unregistered, its exclusive `ComputerLease` (if held) is released, held inputs are released on
/// abort, queued FIFO waiters are notified, and the HUD pill updates immediately.
pub(crate) struct ComputerTurnGuard {
    inner: Arc<CoordinatorInner>,
    thread_id: String,
    turn_id: String,
    cancel_forwarder: Option<AbortHandle>,
}

impl Drop for ComputerTurnGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.cancel_forwarder.take() {
            handle.abort();
        }
        self.inner
            .unregister_active_turn(&self.thread_id, &self.turn_id);
    }
}

struct ActiveCallLeaseGuard {
    inner: Arc<CoordinatorInner>,
    thread_id: String,
    turn_id: String,
}

impl ComputerLeaseGuard for ActiveCallLeaseGuard {
    fn update_target(&self, app_name: Option<&str>, window_title: Option<&str>) {
        self.inner
            .update_holder_target(&self.thread_id, &self.turn_id, app_name, window_title);
    }

    fn update_screenshot(&self, path: &str) {
        self.inner
            .update_holder_screenshot(&self.thread_id, Some(&self.turn_id), path);
    }

    fn record_focus_preempted(&self, prev_pid: u32, target_pid: Option<u32>) {
        self.inner
            .record_holder_focus_preempted(&self.thread_id, &self.turn_id, prev_pid, target_pid);
    }
}

impl Drop for ActiveCallLeaseGuard {
    fn drop(&mut self) {
        self.inner
            .finish_in_flight_call(&self.thread_id, &self.turn_id);
    }
}

/// RAII waiter cleanup guard ensuring dropped/cancelled async futures never stall the FIFO queue.
struct QueueWaiterGuard {
    inner: Arc<CoordinatorInner>,
    waiter_id: u64,
    armed: bool,
}

impl QueueWaiterGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for QueueWaiterGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let removed = {
            let mut state = self.inner.lease_state.lock();
            let before = state.queue.len();
            state.queue.retain(|w| w.waiter_id != self.waiter_id);
            state.queue.len() != before
        };
        if removed {
            self.inner.lease_notify.notify_waiters();
            self.inner.publish_control_status(false);
        }
    }
}

struct CoordinatorLeaseProvider {
    inner: Arc<CoordinatorInner>,
    cwd: Option<PathBuf>,
    builtin: Option<(String, ThreadComputerScope)>,
}

impl CoordinatorLeaseProvider {
    fn active_turn(&self) -> Option<ActiveTurn> {
        if let Some((id, _)) = &self.builtin {
            return self
                .inner
                .active_turns
                .lock()
                .get(id)
                .filter(|t| t.builtin)
                .cloned();
        }
        self.inner.resolve_active_turn_by_cwd(self.cwd.as_deref())
    }

    fn scope(&self, id: &str) -> Result<ThreadComputerScope, String> {
        let scope = self.inner.thread_scope(id);
        if self
            .builtin
            .as_ref()
            .is_some_and(|(_, approved)| approved != &scope || scope == ThreadComputerScope::Paused)
        {
            return Err("Computer scope changed. Review access and send a new message.".into());
        }
        Ok(scope)
    }
}

#[async_trait]
impl ComputerLeaseProvider for CoordinatorLeaseProvider {
    async fn resolve_context(&self) -> Result<ComputerToolContext, String> {
        if let Some(turn) = self.active_turn() {
            let scope = self.scope(&turn.thread_id)?;
            Ok(ComputerToolContext {
                session_id: turn.thread_id,
                scope: to_computer_scope(&scope),
                cancel: Some(turn.cancel_flag),
            })
        } else {
            Err("No active Ollie turn found for this workspace. Desktop observation is unavailable.".into())
        }
    }

    async fn acquire_interactive(
        &self,
        _tool_name: &str,
    ) -> Result<(ComputerToolContext, Box<dyn ComputerLeaseGuard>), String> {
        let turn = self.active_turn()
            .ok_or_else(|| {
                "No active Ollie turn found for this workspace; interactive desktop control is only permitted during an active local turn."
                    .to_string()
            })?;

        let check_eligible = || -> Result<ThreadComputerScope, String> {
            if !self.inner.is_turn_active(&turn.thread_id, &turn.turn_id) {
                return Err("Turn ended before acquiring desktop control lease.".to_string());
            }
            if turn.cancel_flag.is_cancelled() || turn.turn_cancel.is_cancelled() {
                return Err("Desktop control cancelled by emergency stop or turn abort.".to_string());
            }
            let scope = self.scope(&turn.thread_id)?;
            if matches!(scope, ThreadComputerScope::Paused) {
                return Err(
                    "Computer-Use is paused for this conversation. Resume or select a target window in Ollie before continuing."
                        .to_string(),
                );
            }
            Ok(scope)
        };

        let initial_scope = check_eligible()?;

        // Fast-path: either this turn already holds the exclusive lease (with no in-flight call),
        // or the lease is completely free and the FIFO queue is empty.
        let mut enqueued_waiter_id: Option<u64> = None;
        let fast_acquired = {
            let mut state = self.inner.lock_lease_for_scope(&turn.thread_id, &initial_scope)?;
            if let Some(holder) = state.holder.as_mut() {
                if holder.thread_id == turn.thread_id
                    && holder.turn_id == turn.turn_id
                    && !holder.deferred_release
                {
                    if holder.in_flight_calls == 0 {
                        holder.in_flight_calls = 1;
                        Some(false)
                    } else {
                        None
                    }
                } else {
                    enqueued_waiter_id = Some(state.enqueue_waiter(&turn));
                    None
                }
            } else if state.queue.is_empty() {
                state.holder = Some(LeaseHolder {
                    thread_id: turn.thread_id.clone(),
                    turn_id: turn.turn_id.clone(),
                    target_app: None,
                    target_window_title: None,
                    latest_screenshot_path: None,
                    in_flight_calls: 1,
                    deferred_release: false,
                    origin_pid: None,
                    controlled_pids: Vec::new(),
                });
                Some(true)
            } else {
                enqueued_waiter_id = Some(state.enqueue_waiter(&turn));
                None
            }
        };

        if let Some(newly_acquired) = fast_acquired {
            if newly_acquired {
                self.inner.publish_control_status(false);
            }
            return Ok((
                ComputerToolContext {
                    session_id: turn.thread_id.clone(),
                    scope: to_computer_scope(&initial_scope),
                    cancel: Some(turn.cancel_flag.clone()),
                },
                Box::new(ActiveCallLeaseGuard {
                    inner: Arc::clone(&self.inner),
                    thread_id: turn.thread_id,
                    turn_id: turn.turn_id,
                }),
            ));
        }

        // If we queued behind another turn, emit updated queued_count for HUD/UI.
        let mut queue_guard = enqueued_waiter_id.map(|waiter_id| {
            self.inner.publish_control_status(false);
            QueueWaiterGuard {
                inner: Arc::clone(&self.inner),
                waiter_id,
                armed: true,
            }
        });

        loop {
            let notified = self.inner.lease_notify.notified();
            tokio::pin!(notified);
            // Register waiter before inspecting state under lock to prevent lost wakeups.
            notified.as_mut().enable();

            let live_scope = check_eligible()?;

            let mut newly_enqueued = false;
            let acquired_now = {
                let mut state = self.inner.lock_lease_for_scope(&turn.thread_id, &live_scope)?;
                match enqueued_waiter_id {
                    None => {
                        // Waiting for our own turn's previous in-flight call to complete.
                        if let Some(holder) = state.holder.as_mut() {
                            if holder.thread_id == turn.thread_id
                                && holder.turn_id == turn.turn_id
                                && !holder.deferred_release
                            {
                                if holder.in_flight_calls == 0 {
                                    holder.in_flight_calls = 1;
                                    Some(false)
                                } else {
                                    None
                                }
                            } else {
                                // Lease was transferred/revoked while waiting -> enqueue at tail
                                let id = state.enqueue_waiter(&turn);
                                enqueued_waiter_id = Some(id);
                                queue_guard = Some(QueueWaiterGuard {
                                    inner: Arc::clone(&self.inner),
                                    waiter_id: id,
                                    armed: true,
                                });
                                newly_enqueued = true;
                                None
                            }
                        } else if state.queue.is_empty() {
                            state.holder = Some(LeaseHolder {
                                thread_id: turn.thread_id.clone(),
                                turn_id: turn.turn_id.clone(),
                                target_app: None,
                                target_window_title: None,
                                latest_screenshot_path: None,
                                in_flight_calls: 1,
                                deferred_release: false,
                                origin_pid: None,
                                controlled_pids: Vec::new(),
                            });
                            Some(true)
                        } else {
                            // Holder cleared while other waiters are already queued -> enqueue at tail
                            let id = state.enqueue_waiter(&turn);
                            enqueued_waiter_id = Some(id);
                            queue_guard = Some(QueueWaiterGuard {
                                inner: Arc::clone(&self.inner),
                                waiter_id: id,
                                armed: true,
                            });
                            newly_enqueued = true;
                            None
                        }
                    }
                    Some(my_id) => {
                        if state.holder.is_none()
                            && state.queue.front().is_some_and(|w| w.waiter_id == my_id)
                        {
                            state.queue.pop_front();
                            state.holder = Some(LeaseHolder {
                                thread_id: turn.thread_id.clone(),
                                turn_id: turn.turn_id.clone(),
                                target_app: None,
                                target_window_title: None,
                                latest_screenshot_path: None,
                                in_flight_calls: 1,
                                deferred_release: false,
                                origin_pid: None,
                                controlled_pids: Vec::new(),
                            });
                            Some(true)
                        } else {
                            None
                        }
                    }
                }
            };

            if newly_enqueued {
                self.inner.publish_control_status(false);
            }

            if let Some(status_changed) = acquired_now {
                if let Some(mut g) = queue_guard.take() {
                    g.disarm();
                }
                if status_changed {
                    self.inner.publish_control_status(false);
                }
                return Ok((
                    ComputerToolContext {
                        session_id: turn.thread_id.clone(),
                        scope: to_computer_scope(&live_scope),
                        cancel: Some(turn.cancel_flag.clone()),
                    },
                    Box::new(ActiveCallLeaseGuard {
                        inner: Arc::clone(&self.inner),
                        thread_id: turn.thread_id,
                        turn_id: turn.turn_id,
                    }),
                ));
            }

            tokio::select! {
                biased;
                _ = turn.cancel_flag.cancelled() => {
                    return Err("Desktop control cancelled by emergency stop or turn abort.".to_string());
                }
                _ = turn.turn_cancel.cancelled() => {
                    return Err("Desktop control cancelled by emergency stop or turn abort.".to_string());
                }
                _ = &mut notified => {}
            }
        }
    }

    fn report_screenshot(&self, session_id: &str, path: &str) {
        self.inner.update_holder_screenshot(session_id, None, path);
    }
}

/// Host coordinator owning [`ComputerManager`], per-mode [`ComputerBridge`] listeners,
/// per-thread scopes, active turn registry, and the turn-level FIFO exclusive lease queue.
pub(crate) struct ComputerCoordinator {
    inner: Arc<CoordinatorInner>,
    bridges: Mutex<HashMap<AgentExecutionMode, (ComputerBridge, BridgeTokenFile)>>,
}

impl ComputerCoordinator {
    pub(crate) fn new(
        paths: &OlliePaths,
        settings: &ComputerUseSettings,
        bridge: Arc<dyn HostBridge>,
        event_hub: Arc<EngineEventHub>,
    ) -> Self {
        let config = computer_config_from_settings(paths, settings);
        let manager = Arc::new(ComputerManager::new(config));
        Self::from_manager(
            manager,
            settings,
            bridge,
            event_hub,
            Duration::from_millis(HUD_HIDE_SETTLE_MS),
        )
    }

    #[cfg(test)]
    pub(crate) fn with_backend(
        paths: &OlliePaths,
        settings: &ComputerUseSettings,
        bridge: Arc<dyn HostBridge>,
        event_hub: Arc<EngineEventHub>,
        backend: Arc<dyn PlatformBackend>,
        hud_settle: Duration,
    ) -> Self {
        let config = computer_config_from_settings(paths, settings);
        let manager = Arc::new(ComputerManager::with_backend(config, backend));
        Self::from_manager(manager, settings, bridge, event_hub, hud_settle)
    }

    fn from_manager(
        manager: Arc<ComputerManager>,
        settings: &ComputerUseSettings,
        bridge: Arc<dyn HostBridge>,
        event_hub: Arc<EngineEventHub>,
        hud_settle: Duration,
    ) -> Self {
        let hook = Arc::new(EngineHudHook::new(Arc::clone(&bridge), hud_settle));
        manager.set_hud_hook(Some(hook));
        manager.set_click_feedback_hook(Some(Arc::new(BridgeClickFeedbackHook {
            bridge: Arc::clone(&bridge),
        })));

        let inner = Arc::new(CoordinatorInner {
            #[cfg(not(test))]
            cua: Arc::new(CuaDriver::bundled(settings.driver)),
            #[cfg(test)]
            cua: Arc::new(CuaDriver::default()),
            manager,
            bridge,
            event_hub,
            emergency_stop_shortcut: RwLock::new(settings.emergency_stop_shortcut.clone()),
            scopes: RwLock::new(HashMap::new()),
            active_turns: Mutex::new(HashMap::new()),
            lease_state: Mutex::new(LeaseState::default()),
            lease_notify: Notify::new(),
            last_emitted_status: Mutex::new(None),
        });

        Self {
            inner,
            bridges: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn manager(&self) -> Arc<ComputerManager> {
        Arc::clone(&self.inner.manager)
    }

    pub(crate) fn emergency_stop_shortcut(&self) -> String {
        self.inner.emergency_stop_shortcut.read().clone()
    }

    pub(crate) fn builtin_suite(
        &self,
        thread_id: &str,
        scope: ThreadComputerScope,
    ) -> ComputerToolSuite {
        let provider = Arc::new(CoordinatorLeaseProvider {
            inner: Arc::clone(&self.inner),
            cwd: None,
            builtin: Some((thread_id.to_owned(), scope)),
        });
        ComputerToolSuite::with_provider(Arc::clone(&self.inner.manager), provider)
            .with_driver(self.inner.cua.clone())
    }

    /// Build a [`ComputerToolSuite`] bound directly to this coordinator for the given `cwd`
    /// (used by in-process unit tests).
    #[cfg(test)]
    pub(crate) fn make_suite_for_cwd(&self, cwd: Option<PathBuf>) -> ComputerToolSuite {
        let provider = Arc::new(CoordinatorLeaseProvider {
            inner: Arc::clone(&self.inner),
            cwd,
            builtin: None,
        });
        ComputerToolSuite::with_provider(Arc::clone(&self.inner.manager), provider)
            .with_driver(self.inner.cua.clone())
    }

    /// Ensure a persistent [`ComputerBridge`] exists for `mode` and inject `ollie_computer`
    /// into `servers`. Reuses the exact same endpoint & capability token across turns and
    /// scope changes so warm-pool CLI MCP signatures stay 100% invariant.
    pub(crate) fn apply_to_turn(
        &self,
        mode: AgentExecutionMode,
        servers: &mut Vec<ResolvedMcpServer>,
    ) {
        let Ok(exe) = std::env::current_exe() else {
            warn!("Could not determine current executable path for ollie_computer bridge");
            return;
        };

        let mut bridges = self.bridges.lock();
        let (bridge, token_file) = match bridges.entry(mode) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let inner = Arc::clone(&self.inner);
                match ComputerBridge::start(mode, move |cwd| {
                    let provider = Arc::new(CoordinatorLeaseProvider {
                        inner: Arc::clone(&inner),
                        cwd,
                        builtin: None,
                    });
                    ComputerToolSuite::with_provider(Arc::clone(&inner.manager), provider)
                        .with_driver(inner.cua.clone())
                }) {
                    Ok(b) => match BridgeTokenFile::create("ollie-comp-tok-", b.session_token()) {
                        Ok(file) => entry.insert((b, file)),
                        Err(error) => {
                            warn!(%error, mode = mode.as_str(), "Could not create Computer-Use bridge token file");
                            return;
                        }
                    },
                    Err(error) => {
                        warn!(%error, mode = mode.as_str(), "Could not start Computer-Use MCP bridge");
                        return;
                    }
                }
            }
        };

        let mut env = BTreeMap::new();
        env.insert(
            ollie_mcp::COMPUTER_BRIDGE_TOKEN_FILE_ENV.to_string(),
            token_file.path_str(),
        );

        servers.retain(|s| !s.id.eq_ignore_ascii_case(BUILTIN_COMPUTER_MCP_ID));
        servers.push(ResolvedMcpServer {
            id: BUILTIN_COMPUTER_MCP_ID.to_string(),
            command: exe.to_string_lossy().into_owned(),
            url: None,
            args: vec![
                "mcp-stdio".to_string(),
                "--computer-bridge".to_string(),
                bridge.address().to_string(),
            ],
            env,
        });
    }

    /// Stop all active [`ComputerBridge`] listeners (e.g., when disabling Computer-Use or shutting down).
    pub(crate) fn stop_bridges(&self) {
        self.bridges.lock().clear();
    }

    /// Sync runtime `ComputerUseSettings` into `ComputerManager` and the shortcut setting.
    pub(crate) fn sync_settings(&self, paths: &OlliePaths, settings: &ComputerUseSettings) {
        let cfg = computer_config_from_settings(paths, settings);
        self.inner.manager.update_config(cfg);
        let shortcut_changed = {
            let mut slot = self.inner.emergency_stop_shortcut.write();
            if *slot != settings.emergency_stop_shortcut {
                *slot = settings.emergency_stop_shortcut.clone();
                true
            } else {
                false
            }
        };
        if shortcut_changed && self.inner.control_status().active {
            self.inner.publish_control_status(false);
        }
    }

    /// Prune expired/excess screenshots according to retention policy.
    pub(crate) fn prune_screenshots(&self) {
        if let Err(err) = self.inner.manager.prune_screenshots() {
            warn!(error = %err, "failed to prune computer screenshots");
        }
    }

    /// Register a local running turn so bridge connections from `workspace_root` dynamically map
    /// to `(thread_id, turn_id)` and release the exclusive lease automatically when dropped.
    #[cfg(test)]
    pub(crate) fn register_active_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        workspace_root: &Path,
        turn_cancel: CancellationToken,
    ) -> ComputerTurnGuard {
        self.register_turn(thread_id, turn_id, workspace_root, turn_cancel, false)
    }

    pub(crate) fn register_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
        workspace_root: &Path,
        turn_cancel: CancellationToken,
        builtin: bool,
    ) -> ComputerTurnGuard {
        let cancel_flag = CancelFlag::new();
        if turn_cancel.is_cancelled() {
            cancel_flag.cancel();
        }
        let canonical_cwd = canonicalize_lossy(workspace_root);
        self.inner.manager.reset_takeover(thread_id);

        self.inner.active_turns.lock().insert(
            thread_id.to_string(),
            ActiveTurn {
                thread_id: thread_id.to_string(),
                turn_id: turn_id.to_string(),
                canonical_cwd,
                builtin,
                cancel_flag: cancel_flag.clone(),
                turn_cancel: turn_cancel.clone(),
            },
        );

        let cancel_forwarder = tokio::runtime::Handle::try_current().ok().map(|handle| {
            let inner = Arc::clone(&self.inner);
            let tid = thread_id.to_string();
            let cf = cancel_flag;
            let tc = turn_cancel;
            handle
                .spawn(async move {
                    tc.cancelled().await;
                    cf.cancel();
                    inner.cancel_thread(&tid);
                })
                .abort_handle()
        });

        ComputerTurnGuard {
            inner: Arc::clone(&self.inner),
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            cancel_forwarder,
        }
    }

    pub(crate) fn reset_takeover(&self, thread_id: &str) {
        self.inner.manager.reset_takeover(thread_id);
    }

    pub(crate) fn cancel_thread(&self, thread_id: &str) {
        self.inner.cancel_thread(thread_id);
    }

    /// Load before registering an active local turn, including turns that
    /// never opened the scope picker (Arena, background sends and forks).
    pub(crate) fn restore_thread_scope(&self, store: &ollie_storage::OllieStore, thread_id: &str) {
        if self.inner.scopes.read().contains_key(thread_id) {
            return;
        }
        let scope = store.thread_computer_scope(thread_id).unwrap_or_else(|error| {
            warn!(%thread_id, %error, "Desktop scope unavailable, pausing control");
            ThreadComputerScope::Paused
        });
        self.inner.scopes.write().entry(thread_id.to_owned()).or_insert(scope);
    }

    pub(crate) fn validate_scope(&self, scope: &ThreadComputerScope) -> OllieResult<()> {
        if matches!(scope, ThreadComputerScope::LockedApp { app_name } if app_name.trim().is_empty()) {
            return Err(OllieError::InvalidInput("Select an application first".into()));
        }
        if !self.inner.window_lock_valid(scope) {
            return Err(OllieError::InvalidInput(
                "Window is no longer available. Select a window again.".into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn set_thread_scope(
        &self,
        thread_id: &str,
        scope: ThreadComputerScope,
    ) {
        self.inner.scopes.write().insert(thread_id.to_owned(), scope.clone());
        if matches!(scope, ThreadComputerScope::Paused) {
            self.inner.release_paused_thread(thread_id);
        }
    }

    pub(crate) fn remove_thread_scope(&self, thread_id: &str) {
        self.inner.cua.reset(thread_id);
        self.inner.scopes.write().remove(thread_id);
        self.inner.manager.reset_session(thread_id);
    }

    pub(crate) fn get_control_status(&self) -> ComputerControlStatus {
        self.inner.control_status()
    }

    pub(crate) fn emergency_stop(&self) -> Vec<String> {
        self.inner.emergency_stop()
    }

    pub(crate) fn shutdown(&self) {
        self.stop_bridges();
        let _ = self.inner.emergency_stop();
        let shortcut = self.emergency_stop_shortcut();
        let _ = self
            .inner
            .bridge
            .sync_computer_emergency_shortcut(&shortcut, false);
    }
}

// =============================================================================
// OllieEngine Public Computer-Use IPC Methods
// =============================================================================

impl OllieEngine {
    /// Initialize Computer-Use background housekeeping at desktop startup:
    /// syncs settings, registers/unregisters the global emergency-stop shortcut via
    /// [`HostBridge`], and prunes expired/excess cached screenshots.
    pub fn start_computer_use(&self) {
        let settings = self.store.get_settings().unwrap_or_default();
        self.computer
            .sync_settings(&self.paths, &settings.computer_use);
        let _ = self.bridge.sync_computer_emergency_shortcut(
            &settings.computer_use.emergency_stop_shortcut,
            settings.computer_use.enabled,
        );
        self.computer.prune_screenshots();
    }

    pub(crate) fn apply_computer_settings_update(
        &self,
        previous: Option<&AppSettings>,
        saved: &AppSettings,
    ) {
        if previous.is_none_or(|p| p.computer_use != saved.computer_use) {
            if previous.is_some_and(|p| p.computer_use.driver != saved.computer_use.driver) {
                self.emergency_stop_computer();
                self.computer.inner.manager.reset_sessions();
            }
            self.computer.inner.cua.configure(saved.computer_use.driver);
        }
        self.computer
            .sync_settings(&self.paths, &saved.computer_use);
        let shortcut_changed = previous.is_none_or(|p| {
            p.computer_use.enabled != saved.computer_use.enabled
                || p.computer_use.emergency_stop_shortcut
                    != saved.computer_use.emergency_stop_shortcut
        });
        if shortcut_changed {
            let _ = self.bridge.sync_computer_emergency_shortcut(
                &saved.computer_use.emergency_stop_shortcut,
                saved.computer_use.enabled,
            );
        }

        if !saved.computer_use.enabled {
            self.computer.stop_bridges();
            let stopped = self.emergency_stop_computer();
            if !stopped.is_empty() {
                tracing::info!(
                    stopped_threads = ?stopped,
                    "Stopped active computer-controlling turns after Computer-Use was disabled"
                );
            }
        }
    }

    /// Non-intrusive OS permission, display, shortcut, and screenshot cache diagnostic probe.
    pub async fn probe_computer_doctor(&self) -> OllieResult<ComputerDoctorStatus> {
        let manager = self.computer.manager();
        let shortcut = self.computer.emergency_stop_shortcut();
        let shortcut_registered = self.bridge.is_computer_shortcut_registered();
        let report = tokio::task::spawn_blocking(move || manager.probe_doctor())
            .await
            .map_err(|err| OllieError::Config(format!("computer doctor task failed: {err}")))?;
        Ok(to_doctor_status(report, self.computer.inner.cua.available(), shortcut, shortcut_registered))
    }

    /// Request OS Screen Recording or Accessibility permission (must only be triggered by
    /// explicit user interaction in Settings) and return the refreshed doctor status.
    pub async fn request_computer_permission(
        &self,
        kind: &str,
    ) -> OllieResult<ComputerDoctorStatus> {
        let parsed_kind = PermissionKind::from_str(kind)
            .map_err(|err| OllieError::InvalidInput(err.to_string()))?;
        let manager = self.computer.manager();
        let shortcut = self.computer.emergency_stop_shortcut();
        let shortcut_registered = self.bridge.is_computer_shortcut_registered();
        let report = tokio::task::spawn_blocking(move || manager.request_permission(parsed_kind))
            .await
            .map_err(|err| {
                OllieError::Config(format!("computer permission request task failed: {err}"))
            })?
            .map_err(|err| OllieError::Config(err.to_string()))?;
        Ok(to_doctor_status(report, self.computer.inner.cua.available(), shortcut, shortcut_registered))
    }

    /// List visible desktop windows annotated with `blocked_reason` for the Composer target picker.
    pub async fn list_desktop_windows(&self) -> OllieResult<Vec<DesktopWindowInfo>> {
        let manager = self.computer.manager();
        let windows = tokio::task::spawn_blocking(move || {
            manager.list_windows(&ComputerScope::FullDesktop, None, true)
        })
        .await
        .map_err(|err| OllieError::Config(format!("list desktop windows task failed: {err}")))?
        .map_err(|err| OllieError::Config(err.to_string()))?;
        Ok(windows.into_iter().map(to_desktop_window_info).collect())
    }

    /// Load the durable restriction even if no desktop tool was used this session.
    pub fn get_thread_computer_scope(&self, thread_id: &str) -> ThreadComputerScope {
        self.computer.restore_thread_scope(&self.store, thread_id);
        self.computer.inner.thread_scope(thread_id)
    }

    /// Update the persistent Computer-Use scope for `thread_id` and emit
    /// [`EngineEvent::ThreadComputerScopeChanged`] without altering CLI MCP signatures.
    pub fn set_thread_computer_scope(
        &self,
        thread_id: &str,
        scope: ThreadComputerScope,
    ) -> OllieResult<ThreadComputerScope> {
        let tid = thread_id.trim();
        if tid.is_empty() {
            return Err(OllieError::InvalidInput(
                "thread_id cannot be empty".to_string(),
            ));
        }
        self.computer.validate_scope(&scope)?;
        {
            // Keep durable and active policy in the same order for racing
            // IPC requests. A failed write must never grant a wider scope.
            let mut scopes = self.computer.inner.scopes.write();
            self.store.save_thread_computer_scope(tid, &scope)?;
            if scopes.get(tid) != Some(&scope) {
                self.computer.inner.cua.reset(tid);
                self.computer.inner.manager.reset_session(tid);
            }
            scopes.insert(tid.to_owned(), scope.clone());
        }
        if matches!(scope, ThreadComputerScope::Paused) {
            self.computer.inner.release_paused_thread(tid);
        }
        self.emit(EngineEvent::ThreadComputerScopeChanged {
            thread_id: tid.to_string(),
            scope: scope.clone(),
        });
        Ok(scope)
    }

    /// Return the live exclusive lease and queue status for HUD pill / UI indicators.
    pub fn get_computer_control_status(&self) -> ComputerControlStatus {
        self.computer.get_control_status()
    }

    /// Immediately release all held desktop inputs, revoke active leases and FIFO waiters,
    /// hide the HUD pill, cancel every affected computer-controlling turn, and return the
    /// stopped thread IDs.
    pub fn emergency_stop_computer(&self) -> Vec<String> {
        let stopped = self.computer.emergency_stop();
        for tid in &stopped {
            let _ = self.cancel_turn(tid);
        }
        stopped
    }

    /// Delete all cached Computer-Use screenshots on disk and return the deleted file count.
    pub async fn clear_computer_screenshots(&self) -> OllieResult<u32> {
        let manager = self.computer.manager();
        let deleted = tokio::task::spawn_blocking(move || manager.clear_screenshots())
            .await
            .map_err(|err| {
                OllieError::Config(format!("clear computer screenshots task failed: {err}"))
            })?
            .map_err(|err| OllieError::Config(err.to_string()))?;
        Ok(u32::try_from(deleted).unwrap_or(u32::MAX))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::keep_awake::KeepAwakeController;
    use ollie_agents::{compute_mcp_signature, AgentRuntime};
    use ollie_computer::{MockAction, MockPlatformBackend, MockPlatformState};
    use ollie_core::{KeepAwakeMode, OlliePaths};
    use ollie_mcp::ToolRegistry;
    use ollie_storage::OllieStore;
    use serde_json::json;
    use std::sync::atomic::AtomicBool;
    use tempfile::TempDir;

    struct RecordingBridge {
        events: Mutex<Vec<EngineEvent>>,
        hud_statuses: Mutex<Vec<ComputerControlStatus>>,
        hud_hidden_calls: Mutex<Vec<bool>>,
        click_ripples: Mutex<Vec<(i32, i32, String, u8)>>,
        shortcut_syncs: Mutex<Vec<(String, bool)>>,
        shortcut_registered: AtomicBool,
    }

    impl RecordingBridge {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(Vec::new()),
                hud_statuses: Mutex::new(Vec::new()),
                hud_hidden_calls: Mutex::new(Vec::new()),
                click_ripples: Mutex::new(Vec::new()),
                shortcut_syncs: Mutex::new(Vec::new()),
                shortcut_registered: AtomicBool::new(false),
            })
        }
    }

    impl HostBridge for RecordingBridge {
        fn emit_event(&self, event: &EngineEvent) {
            self.events.lock().push(event.clone());
        }
        fn notify(&self, _title: &str, _body: &str) {}
        fn update_tray(
            &self,
            _running_turns: usize,
            _pending_approvals: usize,
            _mode: KeepAwakeMode,
            _active: bool,
        ) {
        }
        fn set_computer_hud(&self, status: &ComputerControlStatus) {
            self.hud_statuses.lock().push(status.clone());
        }
        fn set_computer_hud_hidden_for_capture(&self, hidden: bool) {
            self.hud_hidden_calls.lock().push(hidden);
        }
        fn show_computer_click_ripple(
            &self,
            logical_x: i32,
            logical_y: i32,
            button: &str,
            clicks: u8,
        ) {
            self.click_ripples
                .lock()
                .push((logical_x, logical_y, button.to_string(), clicks));
        }
        fn sync_computer_emergency_shortcut(&self, shortcut: &str, enabled: bool) -> bool {
            self.shortcut_syncs
                .lock()
                .push((shortcut.to_string(), enabled));
            self.shortcut_registered.store(enabled, Ordering::SeqCst);
            enabled
        }
        fn is_computer_shortcut_registered(&self) -> bool {
            self.shortcut_registered.load(Ordering::SeqCst)
        }
    }

    fn sample_window(id: u32, app: &str, title: &str) -> WindowInfo {
        WindowInfo {
            window_id: id,
            app_name: app.to_string(),
            process_name: app.to_string(),
            pid: 1000 + id,
            title: title.to_string(),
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

    fn make_mock_coordinator() -> (
        TempDir,
        OlliePaths,
        Arc<MockPlatformBackend>,
        Arc<RecordingBridge>,
        Arc<ComputerCoordinator>,
    ) {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        let state = MockPlatformState {
            windows: vec![sample_window(10, "Safari", "Ollie Docs")],
            ..Default::default()
        };
        let backend = Arc::new(MockPlatformBackend::with_state(state));
        let bridge = RecordingBridge::new();
        let settings = ComputerUseSettings {
            enabled: true,
            ..ComputerUseSettings::default()
        };
        let coord = Arc::new(ComputerCoordinator::with_backend(
            &paths,
            &settings,
            bridge.clone(),
            Arc::new(EngineEventHub::new()),
            backend.clone(),
            Duration::from_millis(0),
        ));
        // These coordinator-only tests use synthetic thread IDs without SQLite.
        for id in ["thr_a", "thr_b", "thr_c", "thr_p", "thr_r"] {
            coord.set_thread_scope(id, ThreadComputerScope::FullDesktop);
        }
        (tmp, paths, backend, bridge, coord)
    }

    #[test]
    fn stale_window_checks_cannot_restore_access_after_pause_or_target_switch() {
        let (_tmp, _paths, _backend, _bridge, coord) = make_mock_coordinator();
        let locked = ThreadComputerScope::LockedWindow {
            window_id: 10,
            pid: 1010,
            app_name: "Safari".into(),
            title: "Ollie Docs".into(),
        };
        for replacement in [
            ThreadComputerScope::Paused,
            ThreadComputerScope::LockedApp { app_name: "Notes".into() },
        ] {
            coord.set_thread_scope("thr_a", locked.clone());
            let observed = coord.inner.thread_scope("thr_a");
            assert_eq!(observed, locked);
            // Deterministically interleave a scope change after the initial
            // read. The old window still exists and passes OS validation.
            coord.set_thread_scope("thr_a", replacement.clone());
            assert!(coord.inner.window_lock_valid(&observed));
            assert_eq!(
                coord.inner.checked_window_scope("thr_a", observed.clone()),
                ThreadComputerScope::Paused
            );
            assert!(coord.inner.lock_lease_for_scope("thr_a", &observed).is_err());
            assert_eq!(coord.inner.thread_scope("thr_a"), replacement);
            assert!(!coord.get_control_status().active);
        }
    }

    #[tokio::test]
    async fn scopes_survive_restart_and_window_locks_fail_closed_when_reused() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("scope.sqlite");
        let backend = Arc::new(MockPlatformBackend::with_state(MockPlatformState {
            windows: vec![sample_window(10, "Safari", "Docs")],
            ..Default::default()
        }));
        let bridge = RecordingBridge::new();
        let reopen = || OllieEngine::new_with_computer_backend(
            OlliePaths::new(tmp.path()),
            Arc::new(OllieStore::open(&db_path).unwrap()),
            Arc::new(AgentRuntime::new()),
            Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto)),
            bridge.clone(),
            backend.clone(),
        );
        let locked_app = ThreadComputerScope::LockedApp { app_name: "Safari".into() };
        let locked_window = ThreadComputerScope::LockedWindow {
            window_id: 10,
            pid: 1010,
            app_name: "Safari".into(),
            title: "Docs".into(),
        };
        let engine = reopen();
        let app = engine.create_thread_with_scope(Default::default(), locked_app.clone()).unwrap();
        let paused = engine.create_thread(Default::default()).unwrap();
        engine.set_thread_computer_scope(&paused.thread_id, ThreadComputerScope::Paused).unwrap();
        let window = engine.create_thread_with_scope(Default::default(), locked_window.clone()).unwrap();
        assert_eq!(engine.get_thread_computer_scope(&window.thread_id), locked_window);
        let child = engine.store.fork_thread(&app.thread_id, None).unwrap();
        drop(engine);

        let engine = reopen();
        assert_eq!(engine.get_thread_computer_scope(&app.thread_id), locked_app);
        assert_eq!(engine.get_thread_computer_scope(&child.thread_id), locked_app);
        assert_eq!(engine.get_thread_computer_scope(&paused.thread_id), ThreadComputerScope::Paused);
        assert_eq!(engine.get_thread_computer_scope(&window.thread_id), ThreadComputerScope::Paused);
        assert_eq!(engine.get_thread_computer_scope("missing"), ThreadComputerScope::Paused);
        assert!(engine.set_thread_computer_scope("missing", ThreadComputerScope::FullDesktop).is_err());
        assert_eq!(engine.get_thread_computer_scope("missing"), ThreadComputerScope::Paused);

        engine.set_thread_computer_scope(&window.thread_id, locked_window.clone()).unwrap();
        let _turn = engine.computer.register_active_turn(
            &window.thread_id, "turn", tmp.path(), CancellationToken::new(),
        );
        let provider = CoordinatorLeaseProvider {
            inner: Arc::clone(&engine.computer.inner),
            cwd: Some(tmp.path().to_owned()),
            builtin: None,
        };
        assert_eq!(provider.resolve_context().await.unwrap().scope, to_computer_scope(&locked_window));
        backend.state.lock().windows[0].pid += 1;
        assert_eq!(provider.resolve_context().await.unwrap().scope, ComputerScope::Paused);
        assert!(provider.acquire_interactive("ollie_tool_computer_click").await.is_err());
        assert!(bridge.events.lock().iter().any(|ev| matches!(ev,
            EngineEvent::ThreadComputerScopeChanged {thread_id, scope: ThreadComputerScope::Paused}
                if thread_id == &window.thread_id
        )));
        let total = engine.store.list_threads(None, true).unwrap().len();
        assert!(engine.create_thread_with_scope(Default::default(), locked_window.clone()).is_err());
        assert_eq!(engine.store.list_threads(None, true).unwrap().len(), total);
        backend.state.lock().windows[0].pid = 1010;
        assert_eq!(engine.get_thread_computer_scope(&window.thread_id), ThreadComputerScope::Paused);
        engine.set_thread_computer_scope(&window.thread_id, locked_window).unwrap();
        backend.state.lock().windows.clear();
        assert_eq!(engine.get_thread_computer_scope(&window.thread_id), ThreadComputerScope::Paused);
        drop(_turn);
        assert!(provider.resolve_context().await.is_err());
    }

    #[tokio::test]
    async fn mcp_signature_stays_100_percent_invariant_across_scope_changes() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open_in_memory().unwrap());
        let agents = Arc::new(AgentRuntime::new());
        let keep_awake = Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto));
        let bridge = RecordingBridge::new();
        let backend = Arc::new(MockPlatformBackend::with_state(MockPlatformState {
            windows: vec![sample_window(10, "Safari", "Docs")],
            ..Default::default()
        }));
        let engine = OllieEngine::new_with_computer_backend(paths, store, agents, keep_awake, bridge.clone(), backend);
        let tid = engine.create_thread(Default::default()).unwrap().thread_id;

        let mut settings = engine.store.get_settings().unwrap();
        settings.browser_use.enabled = false;
        settings.computer_use.enabled = true;
        settings.prototype_use.enabled = false;
        engine.update_settings(settings).unwrap();

        let servers_initial = engine.resolve_turn_mcp_servers(AgentExecutionMode::Auto);
        assert_eq!(servers_initial.len(), 1);
        assert_eq!(servers_initial[0].id, BUILTIN_COMPUTER_MCP_ID);
        assert_eq!(servers_initial[0].args[0], "mcp-stdio");
        assert_eq!(servers_initial[0].args[1], "--computer-bridge");
        assert!(servers_initial[0]
            .env
            .contains_key(ollie_mcp::COMPUTER_BRIDGE_TOKEN_FILE_ENV));
        assert!(!servers_initial[0]
            .env
            .contains_key(ollie_mcp::COMPUTER_BRIDGE_SESSION_ENV));
        let tok_path = PathBuf::from(&servers_initial[0].env[ollie_mcp::COMPUTER_BRIDGE_TOKEN_FILE_ENV]);
        assert!(tok_path.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&tok_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let sig_initial = compute_mcp_signature(&servers_initial);

        // Switch thread scope across all variants -> MCP server & signature MUST NOT change!
        for scope in [
            ThreadComputerScope::LockedWindow {
                window_id: 10,
                pid: 1010,
                app_name: "Safari".into(),
                title: "Docs".into(),
            },
            ThreadComputerScope::LockedApp {
                app_name: "Figma".into(),
            },
            ThreadComputerScope::Paused,
            ThreadComputerScope::FullDesktop,
        ] {
            let returned = engine
                .set_thread_computer_scope(&tid, scope.clone())
                .unwrap();
            assert_eq!(returned, scope);
            assert_eq!(engine.get_thread_computer_scope(&tid), scope);

            let servers_after = engine.resolve_turn_mcp_servers(AgentExecutionMode::Auto);
            assert_eq!(servers_after, servers_initial);
            assert_eq!(compute_mcp_signature(&servers_after), sig_initial);
        }

        // Different execution mode gets its own distinct bridge endpoint & token
        let servers_plan = engine.resolve_turn_mcp_servers(AgentExecutionMode::Plan);
        assert_eq!(servers_plan.len(), 1);
        assert_ne!(servers_plan[0].args[2], servers_initial[0].args[2]);
        assert_ne!(servers_plan[0].env, servers_initial[0].env);

        // Verify ThreadComputerScopeChanged events were emitted
        let scope_events = bridge
            .events
            .lock()
            .iter()
            .filter(|ev| matches!(ev, EngineEvent::ThreadComputerScopeChanged { .. }))
            .count();
        assert_eq!(scope_events, 4);
    }

    #[tokio::test]
    async fn fifo_computer_lease_queues_concurrent_turns_allows_readonly_and_releases_on_turn_drop() {
        let (tmp, _paths, _backend, bridge, coord) = make_mock_coordinator();
        let cwd_a = tmp.path().join("ws_a");
        let cwd_b = tmp.path().join("ws_b");
        let cwd_c = tmp.path().join("ws_c");
        std::fs::create_dir_all(&cwd_a).unwrap();
        std::fs::create_dir_all(&cwd_b).unwrap();
        std::fs::create_dir_all(&cwd_c).unwrap();

        let guard_a = coord.register_active_turn("thr_a", "turn_a", &cwd_a, CancellationToken::new());
        let guard_b = coord.register_active_turn("thr_b", "turn_b", &cwd_b, CancellationToken::new());
        let guard_c = coord.register_active_turn("thr_c", "turn_c", &cwd_c, CancellationToken::new());

        let make_reg = |cwd: PathBuf| {
            let mut reg = ToolRegistry::new();
            reg.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd))));
            Arc::new(reg)
        };
        let reg_a = make_reg(cwd_a);
        let reg_b = make_reg(cwd_b);
        let reg_c = make_reg(cwd_c);

        // Turn A takes screenshot (read-only: does NOT acquire lease, hides/restores HUD)
        let shot_a = reg_a
            .call_tool("ollie_tool_computer_screenshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!shot_a.is_error);
        assert!(!coord.get_control_status().active);
        assert_eq!(*bridge.hud_hidden_calls.lock(), vec![true, false]);

        // Turn A executes first interactive tool -> acquires turn-level exclusive lease
        let focus_a = reg_a
            .call_tool(
                "ollie_tool_computer_focus_window",
                json!({ "window_id": 10 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!focus_a.is_error);
        let status_a = coord.get_control_status();
        assert!(status_a.active);
        assert_eq!(status_a.thread_id.as_deref(), Some("thr_a"));
        assert_eq!(status_a.target_app.as_deref(), Some("Safari"));
        assert_eq!(status_a.queued_count, 0);

        // Turn B read-only observation runs CONCURRENTLY without blocking on Turn A's lease!
        let win_b = tokio::time::timeout(
            Duration::from_millis(500),
            reg_b.call_tool("ollie_tool_computer_windows", json!({}), AgentExecutionMode::Auto),
        )
        .await
        .expect("read-only tool must not block on active lease")
        .unwrap();
        assert!(!win_b.is_error);

        // Turn A's second interactive call proceeds immediately without re-queuing
        let click_a = reg_a
            .call_tool(
                "ollie_tool_computer_click",
                json!({ "x": 300, "y": 200 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!click_a.is_error);

        // Turn B and Turn C both call interactive tools -> queued in strict FIFO order [B, C]
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let reg_b_task = Arc::clone(&reg_b);
        let order_b = Arc::clone(&order);
        let task_b = tokio::spawn(async move {
            let res = reg_b_task
                .call_tool(
                    "ollie_tool_computer_focus_window",
                    json!({ "window_id": 10 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap();
            assert!(!res.is_error, "Turn B focus failed: {res:?}");
            order_b.lock().push("B");
        });

        // Wait until B is visibly queued before spawning C so FIFO order is deterministic
        tokio::time::timeout(Duration::from_secs(2), async {
            while coord.get_control_status().queued_count < 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        let reg_c_task = Arc::clone(&reg_c);
        let order_c = Arc::clone(&order);
        let task_c = tokio::spawn(async move {
            let res = reg_c_task
                .call_tool(
                    "ollie_tool_computer_focus_window",
                    json!({ "window_id": 10 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap();
            assert!(!res.is_error, "Turn C focus failed: {res:?}");
            order_c.lock().push("C");
        });

        tokio::time::timeout(Duration::from_secs(2), async {
            while coord.get_control_status().queued_count < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(coord.get_control_status().queued_count, 2);
        assert!(order.lock().is_empty());

        // Dropping Turn A's guard releases lease -> Turn B acquires next!
        drop(guard_a);
        tokio::time::timeout(Duration::from_secs(2), task_b)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(*order.lock(), vec!["B"]);
        assert_eq!(coord.get_control_status().thread_id.as_deref(), Some("thr_b"));
        assert_eq!(coord.get_control_status().queued_count, 1);

        // Dropping Turn B's guard releases lease -> Turn C acquires next!
        drop(guard_b);
        tokio::time::timeout(Duration::from_secs(2), task_c)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(*order.lock(), vec!["B", "C"]);
        assert_eq!(coord.get_control_status().thread_id.as_deref(), Some("thr_c"));
        assert_eq!(coord.get_control_status().queued_count, 0);

        // Dropping Turn C's guard returns control status to inactive
        drop(guard_c);
        let final_status = coord.get_control_status();
        assert!(!final_status.active);
        assert_eq!(final_status.thread_id, None);
        assert_eq!(final_status.queued_count, 0);
        assert!(!bridge.hud_statuses.lock().last().unwrap().active);
    }

    #[tokio::test]
    async fn emergency_stop_releases_inputs_revokes_leases_and_cancels_active_turns() {
        let (tmp, _paths, backend, bridge, coord) = make_mock_coordinator();
        let cwd_a = tmp.path().join("ws_a");
        let cwd_b = tmp.path().join("ws_b");
        std::fs::create_dir_all(&cwd_a).unwrap();
        std::fs::create_dir_all(&cwd_b).unwrap();

        let cancel_a = CancellationToken::new();
        let cancel_b = CancellationToken::new();
        let _guard_a = coord.register_active_turn("thr_a", "turn_a", &cwd_a, cancel_a.clone());
        let _guard_b = coord.register_active_turn("thr_b", "turn_b", &cwd_b, cancel_b.clone());

        let mut reg_a = ToolRegistry::new();
        reg_a.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd_a))));
        let mut reg_b = ToolRegistry::new();
        reg_b.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd_b))));
        let reg_a = Arc::new(reg_a);
        let reg_b = Arc::new(reg_b);

        // Turn A acquires lease and starts a long computer_wait
        let reg_a_wait = Arc::clone(&reg_a);
        let wait_task = tokio::spawn(async move {
            reg_a_wait
                .call_tool(
                    "ollie_tool_computer_wait",
                    json!({ "duration_ms": 15_000 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap()
        });

        tokio::time::timeout(Duration::from_secs(2), async {
            while !coord.get_control_status().active {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        // Turn B queues behind Turn A
        let reg_b_wait = Arc::clone(&reg_b);
        let queued_task = tokio::spawn(async move {
            reg_b_wait
                .call_tool(
                    "ollie_tool_computer_focus_window",
                    json!({ "window_id": 10 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap()
        });

        tokio::time::timeout(Duration::from_secs(2), async {
            while coord.get_control_status().queued_count < 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        // Trigger emergency stop!
        let stopped = coord.emergency_stop();
        assert_eq!(stopped, vec!["thr_a".to_string(), "thr_b".to_string()]);
        assert!(cancel_a.is_cancelled());
        assert!(cancel_b.is_cancelled());

        // Both active wait and queued interactive call must abort immediately with isError=true
        let wait_out = tokio::time::timeout(Duration::from_secs(2), wait_task)
            .await
            .unwrap()
            .unwrap();
        assert!(wait_out.is_error, "expected cancelled wait error: {wait_out:?}");

        let queued_out = tokio::time::timeout(Duration::from_secs(2), queued_task)
            .await
            .unwrap()
            .unwrap();
        assert!(queued_out.is_error, "expected cancelled queued call error: {queued_out:?}");

        // Backend received ReleaseAllInputs and HUD was reset to inactive
        assert!(backend.actions().contains(&MockAction::ReleaseAllInputs));
        let status = coord.get_control_status();
        assert!(!status.active);
        assert_eq!(status.queued_count, 0);
        assert!(!bridge.hud_statuses.lock().last().unwrap().active);
    }

    #[tokio::test]
    async fn paused_scope_refuses_screenshots_and_interactive_calls_dynamically() {
        let (tmp, _paths, _backend, _bridge, coord) = make_mock_coordinator();
        let cwd = tmp.path().join("ws_paused");
        std::fs::create_dir_all(&cwd).unwrap();

        let _guard = coord.register_active_turn("thr_p", "turn_p", &cwd, CancellationToken::new());
        let mut reg = ToolRegistry::new();
        reg.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd))));

        // Initially FullDesktop: screenshot succeeds
        let ok_shot = reg
            .call_tool("ollie_tool_computer_screenshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!ok_shot.is_error);

        // Dynamically switch to Paused without recreating suite or bridge
        coord.set_thread_scope("thr_p", ThreadComputerScope::Paused);

        let paused_shot = reg
            .call_tool("ollie_tool_computer_screenshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(paused_shot.is_error);

        let paused_click = reg
            .call_tool(
                "ollie_tool_computer_click",
                json!({ "x": 100, "y": 100 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(paused_click.is_error);
        assert!(!coord.get_control_status().active);
    }

    #[tokio::test]
    async fn engine_computer_ipc_methods_emergency_stop_and_shortcut_sync_work() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open_in_memory().unwrap());
        let agents = Arc::new(AgentRuntime::new());
        let keep_awake = Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto));
        let bridge = RecordingBridge::new();
        let state = MockPlatformState {
            windows: vec![sample_window(77, "Figma", "Canvas")],
            ..Default::default()
        };
        let backend = Arc::new(MockPlatformBackend::with_state(state));
        let engine = OllieEngine::new_with_computer_backend(
            paths.clone(),
            store,
            agents,
            keep_awake,
            bridge.clone(),
            backend.clone(),
        );

        // 1. start_computer_use syncs disabled shortcut by default
        engine.start_computer_use();
        assert!(!bridge.is_computer_shortcut_registered());
        let doc_disabled = engine.probe_computer_doctor().await.unwrap();
        assert!(!doc_disabled.shortcut_registered);
        assert!(doc_disabled.supported);

        // 2. Enabling Computer-Use via update_settings registers the shortcut
        let mut settings = engine.store.get_settings().unwrap();
        settings.computer_use.enabled = true;
        settings.computer_use.emergency_stop_shortcut = "Alt+Shift+Escape".to_string();
        engine.update_settings(settings).unwrap();
        assert!(bridge.is_computer_shortcut_registered());
        let doc_enabled = engine.probe_computer_doctor().await.unwrap();
        assert!(doc_enabled.shortcut_registered);
        assert_eq!(doc_enabled.emergency_stop_shortcut, "Alt+Shift+Escape");

        // 3. list_desktop_windows returns mapped DesktopWindowInfo
        let windows = engine.list_desktop_windows().await.unwrap();
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].window_id, 77);
        assert_eq!(windows[0].app_name, "Figma");

        // 4. request_computer_permission validates input and succeeds on valid kinds
        assert!(matches!(
            engine.request_computer_permission("not_a_perm").await,
            Err(OllieError::InvalidInput(_))
        ));
        let granted_doc = engine
            .request_computer_permission("accessibility")
            .await
            .unwrap();
        assert!(granted_doc.accessibility_granted);

        // 5. clear_computer_screenshots removes files and returns u32 count
        let shots_dir = paths.computer_screenshots_dir();
        std::fs::create_dir_all(&shots_dir).unwrap();
        std::fs::write(shots_dir.join("shot-1.jpg"), [0xFF, 0xD8, 0xFF, 0xD9]).unwrap();
        std::fs::write(shots_dir.join("shot-2.jpg"), [0xFF, 0xD8, 0xFF, 0xD9]).unwrap();
        assert_eq!(engine.clear_computer_screenshots().await.unwrap(), 2);
        assert_eq!(engine.clear_computer_screenshots().await.unwrap(), 0);

        // 6. emergency_stop_computer cancels an active scheduled turn & releases inputs
        let ws = tmp.path().join("active-thread-ws");
        std::fs::create_dir_all(&ws).unwrap();
        let tid = engine.create_thread(Default::default()).unwrap().thread_id;
        let sched_lease = engine.scheduler.acquire(&tid).await.unwrap();
        let _turn_guard = engine.computer.register_active_turn(
            &tid,
            "turn_live",
            &ws,
            sched_lease.cancel.clone(),
        );
        let mut reg = ToolRegistry::new();
        reg.register_suite(Box::new(engine.computer.make_suite_for_cwd(Some(ws))));
        let focus = reg
            .call_tool(
                "ollie_tool_computer_focus_window",
                json!({ "window_id": 77 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!focus.is_error);
        assert!(engine.get_computer_control_status().active);
        assert_eq!(
            engine.get_computer_control_status().thread_id.as_deref(),
            Some(tid.as_str())
        );

        let stopped = engine.emergency_stop_computer();
        assert_eq!(stopped, vec![tid.clone()]);
        assert!(
            sched_lease.cancel.is_cancelled(),
            "emergency_stop_computer must cancel the scheduler lease of the controlling turn"
        );
        assert!(!engine.get_computer_control_status().active);
        assert!(backend.actions().contains(&MockAction::ReleaseAllInputs));
    }

    #[tokio::test]
    async fn pause_while_in_flight_defers_lease_handoff_until_active_call_finishes() {
        let (tmp, _paths, backend, _bridge, coord) = make_mock_coordinator();
        let cwd_a = tmp.path().join("ws_pause_a");
        let cwd_b = tmp.path().join("ws_pause_b");
        std::fs::create_dir_all(&cwd_a).unwrap();
        std::fs::create_dir_all(&cwd_b).unwrap();

        let _guard_a =
            coord.register_active_turn("thr_a", "turn_a", &cwd_a, CancellationToken::new());
        let _guard_b =
            coord.register_active_turn("thr_b", "turn_b", &cwd_b, CancellationToken::new());

        let mut reg_a = ToolRegistry::new();
        reg_a.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd_a))));
        let mut reg_b = ToolRegistry::new();
        reg_b.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd_b))));
        let reg_a = Arc::new(reg_a);
        let reg_b = Arc::new(reg_b);

        // Turn A starts an in-flight interactive call (`computer_wait` for 250ms)
        let reg_a_task = Arc::clone(&reg_a);
        let task_a = tokio::spawn(async move {
            reg_a_task
                .call_tool(
                    "ollie_tool_computer_wait",
                    json!({ "duration_ms": 250 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap()
        });

        tokio::time::timeout(Duration::from_secs(2), async {
            while !coord.get_control_status().active {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        // Turn B queues behind Turn A
        let reg_b_task = Arc::clone(&reg_b);
        let task_b = tokio::spawn(async move {
            reg_b_task
                .call_tool(
                    "ollie_tool_computer_focus_window",
                    json!({ "window_id": 10 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap()
        });

        tokio::time::timeout(Duration::from_secs(2), async {
            while coord.get_control_status().queued_count < 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        // Pause Turn A while its interactive call is STILL in-flight!
        coord.set_thread_scope("thr_a", ThreadComputerScope::Paused);

        // Wait briefly and verify Turn B has NOT preempted Turn A mid-call
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(
            !task_a.is_finished(),
            "Turn A should still be executing its in-flight call"
        );
        assert!(
            !task_b.is_finished(),
            "Turn B must not acquire the lease concurrently with Turn A's in-flight call"
        );
        assert_eq!(
            coord.get_control_status().thread_id.as_deref(),
            Some("thr_a")
        );

        // Once Turn A's in-flight call completes, finish_in_flight_call releases the lease and
        // hands off to Turn B immediately (even though `_guard_a` is still alive!)
        let out_a = tokio::time::timeout(Duration::from_secs(2), task_a)
            .await
            .unwrap()
            .unwrap();
        assert!(!out_a.is_error);

        let out_b = tokio::time::timeout(Duration::from_secs(2), task_b)
            .await
            .unwrap()
            .unwrap();
        assert!(!out_b.is_error);
        assert_eq!(
            coord.get_control_status().thread_id.as_deref(),
            Some("thr_b")
        );
        assert_eq!(coord.get_control_status().queued_count, 0);
        assert!(backend.actions().contains(&MockAction::ReleaseAllInputs));
    }

    #[tokio::test]
    async fn click_feedback_hook_forwards_clicks_to_host_bridge_ripple() {
        let (tmp, _paths, backend, bridge, coord) = make_mock_coordinator();
        backend.set_ax_tree(
            10,
            vec![ollie_computer::AccessibilityNode {
                role: "button".to_string(),
                title: "Submit".to_string(),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 400,
                y: 300,
                width: 80,
                height: 40,
                depth: 1,
                ax_path: vec![0, 1],
            }],
        );
        backend.state.lock().ax_click_succeeds = true;

        let cwd = tmp.path().join("ws_ripple");
        std::fs::create_dir_all(&cwd).unwrap();
        let _guard =
            coord.register_active_turn("thr_r", "turn_r", &cwd, CancellationToken::new());

        let mut reg = ToolRegistry::new();
        reg.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd))));

        // 1. Establish viewport & perform physical right double-click
        let shot = reg
            .call_tool("ollie_tool_computer_screenshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!shot.is_error);

        let right_click = reg
            .call_tool(
                "ollie_tool_computer_click",
                json!({ "x": 320, "y": 200, "button": "right", "clicks": 2 }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!right_click.is_error, "right click failed: {right_click:?}");

        // 2. Snapshot + silent AX ref click also fires click ripple at element center (440, 320)
        let snap = reg
            .call_tool("ollie_tool_computer_snapshot", json!({}), AgentExecutionMode::Auto)
            .await
            .unwrap();
        assert!(!snap.is_error, "snapshot failed: {snap:?}");

        let ax_click = reg
            .call_tool(
                "ollie_tool_computer_click",
                json!({ "ref": "u1" }),
                AgentExecutionMode::Auto,
            )
            .await
            .unwrap();
        assert!(!ax_click.is_error, "ax click failed: {ax_click:?}");

        let ripples = bridge.click_ripples.lock().clone();
        assert_eq!(ripples.len(), 2, "expected 2 click ripples: {ripples:?}");
        assert_eq!(ripples[0].2, "right");
        assert_eq!(ripples[0].3, 2);
        assert_eq!(ripples[1], (440, 320, "left".to_string(), 1));
    }

    #[tokio::test]
    async fn turn_end_restore_previous_focus_skips_silent_ax_and_restores_on_turn_drop() {
        let (tmp, paths, backend, _bridge, coord) = make_mock_coordinator();
        // Enable restore_previous_focus in Native mode
        let settings = ComputerUseSettings {
            enabled: true,
            driver: ollie_core::ComputerDriver::Native,
            restore_previous_focus: true,
            ..Default::default()
        };
        coord.sync_settings(&paths, &settings);

        // Two apps: user's original app (Editor, pid 200, focused) and target app (Feishu, pid 300)
        {
            let mut st = backend.state.lock();
            st.windows = vec![
                WindowInfo {
                    window_id: 20,
                    app_name: "Editor".to_string(),
                    process_name: "Editor".to_string(),
                    pid: 200,
                    title: "Code".to_string(),
                    display_id: Some(1),
                    x: 0,
                    y: 0,
                    width: 1440,
                    height: 900,
                    is_focused: true,
                    is_minimized: false,
                    blocked_reason: None,
                },
                WindowInfo {
                    window_id: 30,
                    app_name: "飞书".to_string(),
                    process_name: "com.electron.lark".to_string(),
                    pid: 300,
                    title: "飞书".to_string(),
                    display_id: Some(1),
                    x: 0,
                    y: 0,
                    width: 1440,
                    height: 900,
                    is_focused: false,
                    is_minimized: false,
                    blocked_reason: None,
                },
            ];
            st.ax_click_succeeds = true;
        }
        backend.set_ax_tree(
            30,
            vec![ollie_computer::AccessibilityNode {
                role: "button".to_string(),
                title: "搜索".to_string(),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 100,
                y: 100,
                width: 80,
                height: 30,
                depth: 1,
                ax_path: vec![0, 0],
            }],
        );

        let cwd = tmp.path().join("ws_restore");
        std::fs::create_dir_all(&cwd).unwrap();
        coord.set_thread_scope("thr_ax", ThreadComputerScope::FullDesktop);
        coord.set_thread_scope("thr_fg", ThreadComputerScope::FullDesktop);
        let mut reg = ToolRegistry::new();
        reg.register_suite(Box::new(coord.make_suite_for_cwd(Some(cwd.clone()))));

        // 1. Silent AX click alone never preempts focus and does NOT call activate_pid on drop
        {
            let _guard = coord.register_active_turn(
                "thr_ax",
                "turn_ax",
                &cwd,
                CancellationToken::new(),
            );
            let snap = reg
                .call_tool("ollie_tool_computer_snapshot", json!({ "window_id": 30 }), AgentExecutionMode::Auto)
                .await
                .unwrap();
            assert!(!snap.is_error);
            let click = reg
                .call_tool("ollie_tool_computer_click", json!({ "ref": "u1" }), AgentExecutionMode::Auto)
                .await
                .unwrap();
            assert!(!click.is_error);
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(
            backend.state.lock().activated_pids.is_empty(),
            "silent AX must not trigger activate_pid"
        );

        // 2. Foreground focus_window keeps Feishu focused during the turn and restores pid 200 on drop
        {
            let _guard = coord.register_active_turn(
                "thr_fg",
                "turn_fg",
                &cwd,
                CancellationToken::new(),
            );
            let focus = reg
                .call_tool(
                    "ollie_tool_computer_focus_window",
                    json!({ "window_id": 30 }),
                    AgentExecutionMode::Auto,
                )
                .await
                .unwrap();
            assert!(!focus.is_error);
            // Mid-turn: focus must stay on Feishu (NOT bounced back to Editor!)
            assert_eq!(backend.frontmost_pid(), Some(300));
            assert!(backend.state.lock().activated_pids.is_empty());
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while !backend.state.lock().activated_pids.contains(&200) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("expected turn-end focus restoration back to origin pid 200");
        assert_eq!(backend.frontmost_pid(), Some(200));
    }

    #[tokio::test]
    async fn cancel_thread_defers_lease_release_until_in_flight_call_completes_and_publishes_to_hub() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        let backend = Arc::new(MockPlatformBackend::with_state(MockPlatformState {
            windows: vec![sample_window(10, "Safari", "Ollie Docs")],
            ..Default::default()
        }));
        let bridge = RecordingBridge::new();
        let event_hub = Arc::new(EngineEventHub::new());
        let mut hub_rx = event_hub.subscribe();
        let settings = ComputerUseSettings {
            enabled: true,
            ..ComputerUseSettings::default()
        };
        let coord = Arc::new(ComputerCoordinator::with_backend(
            &paths,
            &settings,
            bridge.clone(),
            Arc::clone(&event_hub),
            backend,
            Duration::from_millis(0),
        ));
        coord.set_thread_scope("thr_a", ThreadComputerScope::FullDesktop);
        coord.set_thread_scope("thr_b", ThreadComputerScope::FullDesktop);

        let cwd_a = tmp.path().join("ws_a");
        let cwd_b = tmp.path().join("ws_b");
        std::fs::create_dir_all(&cwd_a).unwrap();
        std::fs::create_dir_all(&cwd_b).unwrap();

        let _turn_a = coord.register_active_turn("thr_a", "turn_a", &cwd_a, CancellationToken::new());
        let _turn_b = coord.register_active_turn("thr_b", "turn_b", &cwd_b, CancellationToken::new());

        let provider_a = CoordinatorLeaseProvider {
            inner: Arc::clone(&coord.inner),
            cwd: Some(cwd_a),
            builtin: None,
        };
        let provider_b = CoordinatorLeaseProvider {
            inner: Arc::clone(&coord.inner),
            cwd: Some(cwd_b),
            builtin: None,
        };

        // Thread A holds the lease with an in-flight interactive call.
        let (_ctx_a, call_guard_a) = provider_a.acquire_interactive("click").await.unwrap();
        // Verify EventHub received ComputerControlChanged(active = true) (M11)
        let (_, ev) = hub_rx.try_recv().expect("ComputerControlChanged in hub");
        assert!(matches!(ev, EngineEvent::ComputerControlChanged { status } if status.active));

        // Thread B queues behind Thread A.
        let task_b = tokio::spawn(async move { provider_b.acquire_interactive("click").await });
        tokio::time::timeout(Duration::from_secs(2), async {
            while coord.get_control_status().queued_count < 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        // Cancel Thread A while its OS call is STILL in flight (M12):
        // holder MUST NOT be cleared and Thread B MUST NOT acquire until `call_guard_a` drops!
        coord.cancel_thread("thr_a");
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !task_b.is_finished(),
            "Thread B must not acquire lease while Thread A still has an in-flight OS call"
        );
        assert_eq!(
            coord.get_control_status().thread_id.as_deref(),
            Some("thr_a")
        );

        // Once Thread A's in-flight call drops its guard, deferred release hands the lease to Thread B.
        drop(call_guard_a);
        let (_ctx_b, call_guard_b) = tokio::time::timeout(Duration::from_secs(2), task_b)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            coord.get_control_status().thread_id.as_deref(),
            Some("thr_b")
        );
        drop(call_guard_b);
    }
}

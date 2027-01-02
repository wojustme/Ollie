//! Cross-platform OS sleep prevention controller.
//!
//! - macOS: manages a child `caffeinate -i` process cleanly, terminating on disable or drop.
//! - Windows 11: maintains a dedicated power-state thread calling `SetThreadExecutionState`
//!   with `ES_CONTINUOUS | ES_SYSTEM_REQUIRED` so execution state stays pinned to one OS thread.
//! - Other platforms: tracks logical active state safely as a no-op.

use ollie_core::KeepAwakeMode;
use parking_lot::Mutex;

#[cfg(target_os = "macos")]
use std::process::{Child, Command, Stdio};
#[cfg(target_os = "macos")]
use tracing::warn;

#[cfg(windows)]
use std::sync::mpsc;

#[derive(Debug)]
struct KeepAwakeInner {
    mode: KeepAwakeMode,
    running_turns: usize,
    pending_gates: usize,
    on_battery: bool,
    remote_control_enabled: bool,
    remote_keep_awake_on_ac: bool,
    remote_keep_awake_on_battery_when_busy: bool,
    active: bool,
    #[cfg(target_os = "macos")]
    caffeinate_child: Option<Child>,
    #[cfg(windows)]
    win_tx: Option<mpsc::SyncSender<bool>>,
}

/// Thread-safe controller managing OS keep-awake assertions according to [`KeepAwakeMode`].
pub struct KeepAwakeController {
    inner: Mutex<KeepAwakeInner>,
    /// Allows unit tests to exercise state transitions without spawning OS processes.
    simulate_only: bool,
}

impl KeepAwakeController {
    /// Create a live OS keep-awake controller initialized to `initial_mode`.
    pub fn new(initial_mode: KeepAwakeMode) -> Self {
        let controller = Self {
            inner: Mutex::new(KeepAwakeInner {
                mode: initial_mode,
                running_turns: 0,
                pending_gates: 0,
                on_battery: false,
                remote_control_enabled: false,
                remote_keep_awake_on_ac: true,
                remote_keep_awake_on_battery_when_busy: true,
                active: false,
                #[cfg(target_os = "macos")]
                caffeinate_child: None,
                #[cfg(windows)]
                win_tx: None,
            }),
            simulate_only: false,
        };
        controller.reconcile();
        controller
    }

    /// Create a no-OS-side-effect controller for deterministic unit tests.
    #[cfg(test)]
    pub fn new_simulated(initial_mode: KeepAwakeMode) -> Self {
        let controller = Self {
            inner: Mutex::new(KeepAwakeInner {
                mode: initial_mode,
                running_turns: 0,
                pending_gates: 0,
                on_battery: false,
                remote_control_enabled: false,
                remote_keep_awake_on_ac: true,
                remote_keep_awake_on_battery_when_busy: true,
                active: false,
                #[cfg(target_os = "macos")]
                caffeinate_child: None,
                #[cfg(windows)]
                win_tx: None,
            }),
            simulate_only: true,
        };
        controller.reconcile();
        controller
    }

    /// Current configured mode (`Auto` / `On` / `Off`).
    pub fn mode(&self) -> KeepAwakeMode {
        self.inner.lock().mode
    }

    /// Whether keep-awake is currently active.
    pub fn is_active(&self) -> bool {
        self.inner.lock().active
    }

    /// Update mode and reconcile OS sleep prevention.
    /// Returns `(changed, active)` where `changed` is true if mode or active state changed.
    pub fn set_mode(&self, mode: KeepAwakeMode) -> (bool, bool) {
        let mode_changed = {
            let mut st = self.inner.lock();
            let changed = st.mode != mode;
            st.mode = mode;
            changed
        };
        let (active_changed, active) = self.reconcile();
        (mode_changed || active_changed, active)
    }

    /// Update active running turn count and reconcile OS sleep prevention.
    /// Returns `(active_changed, active)`.
    pub fn set_running_turns(&self, running_turns: usize) -> (bool, bool) {
        {
            let mut st = self.inner.lock();
            st.running_turns = running_turns;
        }
        self.reconcile()
    }

    /// Update remote-control power inputs (running turns, pending gates, AC/battery state,
    /// and remote control policy flags) and reconcile OS sleep prevention.
    pub fn update_activity_and_power(
        &self,
        running_turns: usize,
        pending_gates: usize,
        on_battery: bool,
    ) -> (bool, bool) {
        {
            let mut st = self.inner.lock();
            st.running_turns = running_turns;
            st.pending_gates = pending_gates;
            st.on_battery = on_battery;
        }
        self.reconcile()
    }

    /// Configure remote-control sleep policy (AC always keep-awake, battery only while busy).
    pub fn set_remote_control_policy(
        &self,
        enabled: bool,
        keep_awake_on_ac: bool,
        keep_awake_on_battery_when_busy: bool,
        on_battery: bool,
    ) -> (bool, bool) {
        {
            let mut st = self.inner.lock();
            st.remote_control_enabled = enabled;
            st.remote_keep_awake_on_ac = keep_awake_on_ac;
            st.remote_keep_awake_on_battery_when_busy = keep_awake_on_battery_when_busy;
            st.on_battery = on_battery;
        }
        self.reconcile()
    }

    /// Immediately disable OS keep-awake (used on application shutdown and `Drop`).
    pub fn disable(&self) {
        let mut st = self.inner.lock();
        st.running_turns = 0;
        st.pending_gates = 0;
        st.remote_control_enabled = false;
        st.mode = KeepAwakeMode::Off;
        if st.active {
            st.active = false;
            if !self.simulate_only {
                deactivate_os(&mut st);
            }
        }
    }

    fn reconcile(&self) -> (bool, bool) {
        let mut st = self.inner.lock();
        let desired = desired_active_with_remote(
            st.mode,
            st.running_turns,
            st.pending_gates,
            st.on_battery,
            st.remote_control_enabled,
            st.remote_keep_awake_on_ac,
            st.remote_keep_awake_on_battery_when_busy,
        );
        if desired == st.active {
            return (false, st.active);
        }

        st.active = desired;
        if !self.simulate_only {
            if desired {
                activate_os(&mut st);
            } else {
                deactivate_os(&mut st);
            }
        }
        (true, st.active)
    }
}

impl Drop for KeepAwakeController {
    fn drop(&mut self) {
        let st = self.inner.get_mut();
        if st.active && !self.simulate_only {
            deactivate_os(st);
        }
        #[cfg(windows)]
        {
            st.win_tx.take();
        }
        st.active = false;
    }
}

/// Pure policy evaluation: should keep-awake be active for `(mode, running_turns)`?
pub fn desired_active(mode: KeepAwakeMode, running_turns: usize) -> bool {
    match mode {
        KeepAwakeMode::Off => false,
        KeepAwakeMode::On => true,
        KeepAwakeMode::Auto => running_turns > 0,
    }
}

/// Extended policy evaluation incorporating LAN remote-control AC/battery rules.
pub fn desired_active_with_remote(
    mode: KeepAwakeMode,
    running_turns: usize,
    pending_gates: usize,
    on_battery: bool,
    remote_enabled: bool,
    remote_keep_awake_on_ac: bool,
    remote_keep_awake_on_battery_when_busy: bool,
) -> bool {
    if desired_active(mode, running_turns) {
        return true;
    }
    if !remote_enabled || mode == KeepAwakeMode::Off {
        return false;
    }
    if !on_battery && remote_keep_awake_on_ac {
        return true;
    }
    if on_battery && remote_keep_awake_on_battery_when_busy && (running_turns > 0 || pending_gates > 0)
    {
        return true;
    }
    false
}

#[cfg(target_os = "macos")]
fn activate_os(st: &mut KeepAwakeInner) {
    if st.caffeinate_child.is_some() {
        return;
    }
    let pid = std::process::id().to_string();
    match Command::new("caffeinate")
        .args(["-i", "-w", &pid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => {
            st.caffeinate_child = Some(child);
        }
        Err(err) => {
            warn!(error = %err, "failed to spawn macOS caffeinate process");
        }
    }
}

#[cfg(target_os = "macos")]
fn deactivate_os(st: &mut KeepAwakeInner) {
    if let Some(mut child) = st.caffeinate_child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(windows)]
fn activate_os(st: &mut KeepAwakeInner) {
    if let Some(ref tx) = st.win_tx {
        let _ = tx.send(true);
        return;
    }
    // Only a single state change needs to wait for the power helper.
    let (tx, rx) = mpsc::sync_channel::<bool>(1);
    let spawn_res = std::thread::Builder::new()
        .name("ollie-keep-awake".to_string())
        .spawn(move || {
            use windows_sys::Win32::System::Power::{
                SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
            };
            while let Ok(enable) = rx.recv() {
                let flags = if enable {
                    ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                } else {
                    ES_CONTINUOUS
                };
                // SAFETY: `SetThreadExecutionState` is a thread-local Win32 power API taking a
                // bitmask of valid `EXECUTION_STATE` flags with no pointer dereferences.
                unsafe {
                    SetThreadExecutionState(flags);
                }
            }
            // Clear execution state before exiting the helper thread.
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS);
            }
        });
    if spawn_res.is_ok() {
        let _ = tx.send(true);
        st.win_tx = Some(tx);
    }
}

#[cfg(windows)]
fn deactivate_os(st: &mut KeepAwakeInner) {
    if let Some(ref tx) = st.win_tx {
        let _ = tx.send(false);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn activate_os(_st: &mut KeepAwakeInner) {}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn deactivate_os(_st: &mut KeepAwakeInner) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_mode_tracks_running_turns() {
        let ctrl = KeepAwakeController::new_simulated(KeepAwakeMode::Auto);
        assert!(!ctrl.is_active());

        let (changed, active) = ctrl.set_running_turns(1);
        assert!(changed);
        assert!(active);

        let (changed2, active2) = ctrl.set_running_turns(2);
        assert!(!changed2);
        assert!(active2);

        let (changed3, active3) = ctrl.set_running_turns(0);
        assert!(changed3);
        assert!(!active3);
    }

    #[test]
    fn explicit_on_and_off_override_running_turns() {
        let ctrl = KeepAwakeController::new_simulated(KeepAwakeMode::Off);
        assert!(!ctrl.is_active());
        assert_eq!(ctrl.set_running_turns(3), (false, false));

        assert_eq!(ctrl.set_mode(KeepAwakeMode::On), (true, true));
        assert_eq!(ctrl.set_running_turns(0), (false, true));

        assert_eq!(ctrl.set_mode(KeepAwakeMode::Auto), (true, false));
        assert_eq!(ctrl.set_running_turns(1), (true, true));

        ctrl.disable();
        assert!(!ctrl.is_active());
        assert_eq!(ctrl.mode(), KeepAwakeMode::Off);
    }
}

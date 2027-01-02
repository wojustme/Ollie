//! macOS 13.5+ desktop automation backend using CoreGraphics, ApplicationServices (TCC/AX),
//! AppKit (`NSRunningApplication` / `NSWorkspace`), `xcap`, and `enigo`.

use std::collections::{HashMap, HashSet};
use std::ffi::{c_int, c_void};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use core_foundation::array::{
    CFArrayGetCount, CFArrayGetTypeID, CFArrayGetValueAtIndex, CFArrayRef,
};
use core_foundation::base::{CFGetTypeID, CFRelease, CFRetain, CFTypeID, CFTypeRef, TCFType};
use core_foundation::boolean::{CFBoolean, CFBooleanGetTypeID};
use core_foundation::dictionary::{
    CFDictionary, CFDictionaryGetTypeID, CFDictionaryGetValue, CFDictionaryRef,
};
use core_foundation::number::{CFNumber, CFNumberGetTypeID};
use core_foundation::string::{CFString, CFStringGetTypeID, CFStringRef};
use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField,
};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGRect, CGSize};
use enigo::{Direction, Enigo, Keyboard, Settings};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use parking_lot::Mutex;

use crate::config::{
    CaptureRegion, DisplayInfo, KeyModifier, MouseButton, PermissionKind, ScrollDirection,
    WindowInfo,
};
use crate::error::{ComputerError, ComputerResult};
use crate::input::KeySpec;
use crate::platform::enigo_common::{map_key, release_common_inputs, scroll_with_enigo};
use crate::platform::{PermissionStatus, PlatformBackend, RawCapture};
use crate::snapshot::{AccessibilityNode, SnapshotOptions};

const CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
const CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const CG_NULL_WINDOW_ID: u32 = 0;
/// Bounded wait when dispatching Carbon/HIToolbox TIS lookups onto the macOS main queue.
/// Prevents deadlocking headless CLI/test processes where no main run loop is pumping GCD.
const MAIN_QUEUE_DISPATCH_TIMEOUT: Duration = Duration::from_secs(2);

#[repr(C)]
struct DispatchQueueS {
    _private: [u8; 0],
}

type DispatchQueueT = *mut DispatchQueueS;
type DispatchFunctionT = extern "C" fn(*mut c_void);

extern "C" {
    static mut _dispatch_main_q: DispatchQueueS;
    fn dispatch_async_f(queue: DispatchQueueT, context: *mut c_void, work: DispatchFunctionT);
    fn pthread_main_np() -> c_int;
}

struct MainQueueTask<F, T> {
    work: F,
    cancelled: Arc<AtomicBool>,
    tx: mpsc::SyncSender<std::thread::Result<T>>,
}

extern "C" fn run_main_queue_task<F, T>(ctx: *mut c_void)
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let task = unsafe { Box::from_raw(ctx.cast::<MainQueueTask<F, T>>()) };
    if task.cancelled.load(Ordering::Acquire) {
        return;
    }
    let result = catch_unwind(AssertUnwindSafe(task.work));
    let _ = task.tx.send(result);
}

fn is_main_thread() -> bool {
    unsafe { pthread_main_np() != 0 }
}

/// Run a closure on the macOS main dispatch queue and wait up to `timeout` for its result.
///
/// Carbon/HIToolbox Text Input Source (`TIS*`) APIs assert `dispatch_assert_queue(main_queue)`
/// and terminate the process with `SIGTRAP` when invoked from background worker threads
/// (such as `tokio-rt-worker`).
fn run_on_main_queue_sync<T, F>(timeout: Duration, f: F) -> ComputerResult<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    if is_main_thread() {
        return Ok(f());
    }

    let cancelled = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::sync_channel(1);
    let task = Box::new(MainQueueTask {
        work: f,
        cancelled: Arc::clone(&cancelled),
        tx,
    });
    let ctx = Box::into_raw(task).cast::<c_void>();

    unsafe {
        let main_q: DispatchQueueT = std::ptr::addr_of_mut!(_dispatch_main_q);
        dispatch_async_f(main_q, ctx, run_main_queue_task::<F, T>);
    }

    match rx.recv_timeout(timeout) {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(_)) => Err(ComputerError::InputFailed(
            "macOS main-queue input task panicked unexpectedly.".to_string(),
        )),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            cancelled.store(true, Ordering::Release);
            Err(ComputerError::InputFailed(
                "Timed out dispatching macOS keyboard layout lookup to the main queue (no active main run loop)."
                    .to_string(),
            ))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(ComputerError::InputFailed(
            "macOS main-queue input task exited before returning a result.".to_string(),
        )),
    }
}

/// Resolve any layout-dependent `enigo::Key::Unicode` into a concrete `Key::Other(CGKeyCode)`
/// on the macOS main dispatch queue so `enigo::Enigo::key` never invokes Carbon/HIToolbox
/// `TIS*` APIs from a background `tokio-rt-worker` thread.
fn resolve_key_for_macos(key: enigo::Key) -> ComputerResult<enigo::Key> {
    let enigo::Key::Unicode(c) = key else {
        return Ok(key);
    };
    if c == '\0' {
        return Ok(key);
    }

    let keycode = run_on_main_queue_sync(MAIN_QUEUE_DISPATCH_TIMEOUT, move || {
        core_graphics::event::CGKeyCode::try_from(enigo::Key::Unicode(c))
    })?
    .map_err(|()| {
        ComputerError::InputFailed(format!(
            "Failed to resolve macOS virtual keycode for character '{c}'."
        ))
    })?;

    Ok(enigo::Key::Other(u32::from(keycode)))
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect) -> bool;
}

const K_AX_ERROR_SUCCESS: i32 = 0;
const K_AX_VALUE_TYPE_CG_POINT: u32 = 1;
const K_AX_VALUE_TYPE_CG_SIZE: u32 = 2;
/// Maximum drift (in logical px) allowed between snapshot center and live element center
/// before refusing a silent AX action in favor of safe physical fallback.
const AX_RELOOKUP_MAX_DRIFT_PX: i32 = 120;
/// Non-interactive click-through click-ripple overlay window title created by Ollie Desktop.
const OLLIE_CLICK_RIPPLE_TITLE: &str = "Ollie Click Feedback";

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    static kAXTrustedCheckOptionPrompt: CFStringRef;

    fn AXUIElementGetTypeID() -> CFTypeID;
    fn AXUIElementGetPid(element: CFTypeRef, pid: *mut i32) -> i32;
    fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
    fn AXUIElementCreateSystemWide() -> CFTypeRef;
    fn AXUIElementCopyElementAtPosition(
        system: CFTypeRef, x: f32, y: f32, element: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementCopyAttributeValue(
        element: CFTypeRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementIsAttributeSettable(
        element: CFTypeRef,
        attribute: CFStringRef,
        settable: *mut u8,
    ) -> i32;
    fn AXUIElementPerformAction(element: CFTypeRef, action: CFStringRef) -> i32;
    fn AXUIElementSetAttributeValue(
        element: CFTypeRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> i32;
    fn AXValueGetTypeID() -> CFTypeID;
    fn AXValueGetValue(value: CFTypeRef, the_type: u32, value_ptr: *mut c_void) -> u8;
}

/// Non-interactive Window Server system chrome that should not intercept window hit-testing.
const IGNORED_WINDOW_SERVER_NAMES: &[&str] = &[
    "StatusIndicator",
    "Menubar",
    "Wallpaper",
    "Desktop",
    "Cursor",
    "BackstopMenubar",
];

/// Security/overlay owners whose windows above layer 0 must still be visible to `SafetyGuard`.
const HIGH_LAYER_SECURITY_OWNERS: &[&str] = &[
    "SecurityAgent",
    "UniversalAccessAuthWarn",
    "CoreServicesUIAgent",
    "AuthorizationHostHelper",
    "UserNotificationCenter",
    "LocalAuthenticationRemoteUI",
];

#[derive(Debug, Clone)]
struct RawCgWindow {
    window_id: u32,
    pid: u32,
    owner_name: String,
    title: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    layer: i32,
    alpha: f64,
}

#[derive(Debug, Default)]
struct PointerState {
    last_pos: Option<(i32, i32)>,
    held_button: Option<MouseButton>,
    active_modifiers: CGEventFlags,
}

pub struct MacosBackend {
    enigo: Mutex<Option<Enigo>>,
    pointer: Mutex<PointerState>,
}

impl MacosBackend {
    pub fn new() -> Self {
        Self {
            enigo: Mutex::new(None),
            pointer: Mutex::new(PointerState::default()),
        }
    }

    fn ensure_accessibility_trusted(&self) -> ComputerResult<()> {
        if !unsafe { AXIsProcessTrusted() } {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::Accessibility,
                detail: "macOS Accessibility permission is required to synthesize mouse and keyboard input. Grant access in System Settings -> Privacy & Security -> Accessibility.".to_string(),
            });
        }
        Ok(())
    }

    fn wait_for_cursor_arrival(&self, target_x: i32, target_y: i32, max_wait: Duration) {
        let deadline = Instant::now() + max_wait;
        loop {
            if let Ok(actual) = self.cursor_position() {
                if cursor_within_tolerance(actual, (target_x, target_y)) {
                    return;
                }
            }
            if Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn with_enigo<T, F>(&self, f: F) -> ComputerResult<T>
    where
        F: FnOnce(&mut Enigo) -> ComputerResult<T>,
    {
        self.ensure_accessibility_trusted()?;

        let mut guard = self.enigo.lock();
        if guard.is_none() {
            let settings = Settings {
                release_keys_when_dropped: true,
                open_prompt_to_get_permissions: false,
                independent_of_keyboard_state: true,
                ..Settings::default()
            };
            let instance = Enigo::new(&settings).map_err(|err| match err {
                enigo::NewConError::NoPermission => ComputerError::PermissionDenied {
                    permission: PermissionKind::Accessibility,
                    detail: "macOS Accessibility permission denied while initializing input driver."
                        .to_string(),
                },
                other => {
                    ComputerError::InputFailed(format!("Failed to initialize enigo on macOS: {other}"))
                }
            })?;
            *guard = Some(instance);
        }

        let enigo = guard.as_mut().expect("enigo initialized above");
        f(enigo)
    }

    fn ensure_screen_recording(&self) -> ComputerResult<()> {
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::ScreenRecording,
                detail: "macOS Screen Recording permission is required to capture screenshots. Grant access in System Settings -> Privacy & Security -> Screen Recording (and restart Ollie if newly granted).".to_string(),
            });
        }
        Ok(())
    }

    fn enumerate_cg_windows(&self) -> Vec<RawCgWindow> {
        let mut results = Vec::new();
        unsafe {
            let array_ref = CGWindowListCopyWindowInfo(
                CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                CG_NULL_WINDOW_ID,
            );
            if array_ref.is_null() {
                return results;
            }
            let count = CFArrayGetCount(array_ref);
            let dict_type_id = CFDictionaryGetTypeID();
            for i in 0..count {
                let raw_ptr = CFArrayGetValueAtIndex(array_ref, i);
                if raw_ptr.is_null() || CFGetTypeID(raw_ptr) != dict_type_id {
                    continue;
                }
                if let Some(win) = parse_cg_window_dict(raw_ptr as CFDictionaryRef) {
                    results.push(win);
                }
            }
            CFRelease(array_ref as CFTypeRef);
        }
        results
    }

    fn build_window_infos(&self, for_hit_test: bool) -> Vec<WindowInfo> {
        let raw_windows = self.enumerate_cg_windows();
        let displays = self.list_displays().unwrap_or_default();
        let frontmost_pid = frontmost_app_pid();
        let self_pid = std::process::id();
        build_window_infos_from_raw(
            raw_windows,
            &displays,
            frontmost_pid,
            self_pid,
            for_hit_test,
            lookup_process_identifier,
        )
    }
}

fn build_window_infos_from_raw<F>(
    raw_windows: Vec<RawCgWindow>,
    displays: &[DisplayInfo],
    frontmost_pid: Option<u32>,
    self_pid: u32,
    for_hit_test: bool,
    mut lookup_proc: F,
) -> Vec<WindowInfo>
where
    F: FnMut(u32, &str) -> String,
{
    // Track normal titled layer-0 windows per PID so transparent same-bounds overlays
    // (e.g. Feishu/Lark full-screen watermark layers) and tiny helper strips do not
    // steal `is_focused` or shadow the real main window in `list_windows`.
    let mut titled_layer0_by_pid: HashMap<u32, Vec<(i32, i32, u32, u32)>> = HashMap::new();
    let mut pids_with_titled_window: HashSet<u32> = HashSet::new();
    if !for_hit_test {
        for raw in &raw_windows {
            if raw.alpha <= 0.01 || raw.layer != 0 || raw.title.trim().is_empty() {
                continue;
            }
            if raw.width < 100 || raw.height < 100 {
                continue;
            }
            if matches!(
                raw.owner_name.as_str(),
                "Dock" | "Control Center" | "SystemUIServer" | "Window Server" | "WindowManager"
            ) {
                continue;
            }
            pids_with_titled_window.insert(raw.pid);
            titled_layer0_by_pid
                .entry(raw.pid)
                .or_default()
                .push((raw.x, raw.y, raw.width, raw.height));
        }
    }

    let mut proc_cache: HashMap<u32, String> = HashMap::new();
    let mut assigned_focus = false;
    let mut out = Vec::with_capacity(raw_windows.len());

    for raw in raw_windows {
        if raw.alpha <= 0.01 {
            continue;
        }
        if raw.owner_name == "Window Server"
            && (IGNORED_WINDOW_SERVER_NAMES.contains(&raw.title.as_str())
                || raw.title.is_empty())
        {
            continue;
        }

        let is_high_layer_security = raw.layer > 0
            && HIGH_LAYER_SECURITY_OWNERS
                .iter()
                .any(|owner| raw.owner_name.eq_ignore_ascii_case(owner));
        let is_self_click_ripple =
            raw.layer > 0 && raw.pid == self_pid && raw.title == OLLIE_CLICK_RIPPLE_TITLE;
        let is_self_high_layer_overlay =
            raw.layer > 0 && raw.pid == self_pid && !is_self_click_ripple;

        if for_hit_test {
            if raw.layer < 0 || raw.width <= 1 || raw.height <= 1 || is_self_click_ripple {
                continue;
            }
            let is_high_layer_guarded = is_high_layer_security || is_self_high_layer_overlay;
            // Skip invisible desktop/Dock background sheets on layer > 0 unless interactive/security/self
            if raw.layer > 0
                && !is_high_layer_guarded
                && matches!(
                    raw.owner_name.as_str(),
                    "Dock" | "Control Center" | "SystemUIServer" | "WindowManager"
                )
            {
                continue;
            }
        } else {
            // `list_windows` and `frontmost_window` only track normal layer-0 windows plus
            // high-layer OS security modals. Excluding Ollie's own non-focusable layer > 0
            // overlays (status-bar `Item-0`, floating HUD, click-ripple) prevents
            // `frontmost_window()` from falling back to `ollie_self` when `NSWorkspace`
            // transiently reports no layer-0 match, while Ollie's main layer-0 window and
            // hit-test guards remain fully protected.
            if raw.width < 20 || raw.height < 20 {
                continue;
            }
            if raw.layer != 0 && !is_high_layer_security {
                continue;
            }
            if matches!(
                raw.owner_name.as_str(),
                "Dock" | "Control Center" | "SystemUIServer" | "Window Server" | "WindowManager"
            ) && !is_high_layer_security
            {
                continue;
            }
            if raw.layer == 0 && raw.title.trim().is_empty() {
                if let Some(titled_bounds) = titled_layer0_by_pid.get(&raw.pid) {
                    let is_thin_strip = raw.width < 60 || raw.height < 60;
                    let shadows_titled_window = titled_bounds.iter().any(|&(tx, ty, tw, th)| {
                        (raw.x - tx).abs() <= 4
                            && (raw.y - ty).abs() <= 4
                            && raw.width.abs_diff(tw) <= 4
                            && raw.height.abs_diff(th) <= 4
                    });
                    if is_thin_strip || shadows_titled_window {
                        continue;
                    }
                }
            }
        }

        let process_name = proc_cache
            .entry(raw.pid)
            .or_insert_with(|| lookup_proc(raw.pid, &raw.owner_name))
            .clone();

        let cx = raw.x.saturating_add((raw.width / 2) as i32);
        let cy = raw.y.saturating_add((raw.height / 2) as i32);
        let display_id = displays
            .iter()
            .find(|d| d.contains_point(cx, cy))
            .map(|d| d.display_id);

        // High-layer OS security modals (SecurityAgent, TCC, LocalAuthentication) hold
        // effective focus even when NSWorkspace still reports the underlying layer-0 app;
        // mark the topmost security overlay focused so `frontmost_window()` fails closed.
        // For normal apps that have a titled window, skip untitled helper windows when
        // assigning focus so focus lands on the app's real main window.
        let skip_untitled_focus = !for_hit_test
            && !is_high_layer_security
            && raw.layer == 0
            && raw.title.trim().is_empty()
            && pids_with_titled_window.contains(&raw.pid);
        let is_focused = if !assigned_focus
            && !skip_untitled_focus
            && (is_high_layer_security
                || (raw.layer == 0 && frontmost_pid.is_some_and(|fp| fp == raw.pid)))
        {
            assigned_focus = true;
            true
        } else {
            false
        };

        out.push(WindowInfo {
            window_id: raw.window_id,
            app_name: raw.owner_name,
            process_name,
            pid: raw.pid,
            title: raw.title,
            display_id,
            x: raw.x,
            y: raw.y,
            width: raw.width,
            height: raw.height,
            is_focused,
            is_minimized: false,
            blocked_reason: None,
        });
    }

    if !assigned_focus {
        if let Some(fp) = frontmost_pid {
            if let Some(win) = out.iter_mut().find(|w| w.pid == fp) {
                win.is_focused = true;
            }
        }
    }

    out
}

/// Returns `true` only when `s` looks like a reverse-DNS macOS bundle identifier
/// (e.g., `com.apple.Safari`, `com.electron.lark`), avoiding misclassifying app names
/// containing version dots or `.app` suffixes (e.g., `Blender 4.2`, `Safari.app`, `App.2.0`).
fn is_reverse_dns_bundle_id(s: &str) -> bool {
    if s.is_empty()
        || s.chars().any(char::is_whitespace)
        || s.to_ascii_lowercase().ends_with(".app")
    {
        return false;
    }
    let segments: Vec<&str> = s.split('.').collect();
    if segments.len() < 2 {
        return false;
    }
    if !segments.iter().all(|seg| {
        !seg.is_empty()
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    }) {
        return false;
    }
    let first = segments[0];
    if !first.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        || first.chars().all(|c| c.is_ascii_digit())
    {
        return false;
    }
    // Reject version-like names where every segment after the first is purely numeric (e.g. "App.2.0").
    if segments[1..]
        .iter()
        .all(|seg| seg.chars().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    true
}

fn select_frontmost_window(windows: &[WindowInfo]) -> Option<WindowInfo> {
    windows
        .iter()
        .find(|w| w.is_focused)
        .or_else(|| windows.first())
        .cloned()
}

impl PlatformBackend for MacosBackend {
    fn platform_name(&self) -> &'static str {
        "macos"
    }

    fn is_supported(&self) -> bool {
        true
    }

    fn check_permissions(&self) -> PermissionStatus {
        let screen_recording_granted = unsafe { CGPreflightScreenCaptureAccess() };
        let accessibility_granted = unsafe { AXIsProcessTrusted() };
        PermissionStatus {
            supported: true,
            platform: "macos",
            screen_recording_granted,
            accessibility_granted,
            needs_restart_after_grant: !screen_recording_granted,
        }
    }

    fn request_permission(&self, kind: PermissionKind) -> ComputerResult<PermissionStatus> {
        match kind {
            PermissionKind::ScreenRecording => {
                let _ = unsafe { CGRequestScreenCaptureAccess() };
            }
            PermissionKind::Accessibility => {
                unsafe {
                    let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
                    let value = CFBoolean::true_value();
                    let options = CFDictionary::from_CFType_pairs(&[(key, value)]);
                    let _ = AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
                }
            }
        }
        Ok(self.check_permissions())
    }

    fn list_displays(&self) -> ComputerResult<Vec<DisplayInfo>> {
        let monitors = xcap::Monitor::all()
            .map_err(|err| ComputerError::CaptureFailed(format!("Failed to list displays: {err}")))?;
        let mut displays = Vec::with_capacity(monitors.len());
        for m in monitors {
            let display_id = m.id().unwrap_or(0);
            let name = m
                .name()
                .unwrap_or_else(|_| format!("Display {display_id}"));
            let x = m.x().unwrap_or(0);
            let y = m.y().unwrap_or(0);
            let width = m.width().unwrap_or(0);
            let height = m.height().unwrap_or(0);
            let scale_factor = f64::from(m.scale_factor().unwrap_or(1.0)).max(1.0);
            let is_primary = m.is_primary().unwrap_or(false);
            if width > 0 && height > 0 {
                displays.push(DisplayInfo {
                    display_id,
                    name,
                    x,
                    y,
                    width,
                    height,
                    scale_factor,
                    is_primary,
                });
            }
        }
        Ok(displays)
    }

    fn list_windows(&self) -> ComputerResult<Vec<WindowInfo>> {
        Ok(self.build_window_infos(false))
    }

    fn frontmost_window(&self) -> ComputerResult<Option<WindowInfo>> {
        let windows = self.build_window_infos(false);
        Ok(select_frontmost_window(&windows))
    }

    fn window_at_point(&self, x: i32, y: i32) -> ComputerResult<Option<WindowInfo>> {
        let windows = self.build_window_infos(true);
        Ok(windows.into_iter().find(|w| w.contains_point(x, y)))
    }

    fn recovery_point_matches(&self, target: &WindowInfo, x: i32, y: i32) -> ComputerResult<bool> {
        let windows = self.build_window_infos(true);
        Ok(matches_recovery_stack(&windows, target, x, y, || {
            ax_point_belongs_to_window(target, x, y).unwrap_or(false)
        }))
    }

    fn frontmost_pid(&self) -> Option<u32> {
        frontmost_app_pid()
    }

    fn activate_pid(&self, pid: u32) -> ComputerResult<()> {
        if let Some(app) =
            NSRunningApplication::runningApplicationWithProcessIdentifier(pid as i32)
        {
            #[allow(deprecated)]
            let _ =
                app.activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
        }
        Ok(())
    }

    fn launch_app(&self, app_or_bundle: &str) -> ComputerResult<()> {
        let trimmed = app_or_bundle.trim();
        if trimmed.is_empty()
            || trimmed.len() > 128
            || trimmed.starts_with(['-', '.'])
            || trimmed.contains(['/', '\\', ':', '\0', '\r', '\n'])
        {
            return Err(ComputerError::InvalidArgument(
                "Invalid application name or bundle ID.".into(),
            ));
        }
        let mut cmd = std::process::Command::new("/usr/bin/open");
        if is_reverse_dns_bundle_id(trimmed) {
            cmd.arg("-b").arg(trimmed);
        } else {
            cmd.arg("-a").arg(trimmed);
        }
        let status = cmd.status().map_err(|e| {
            ComputerError::InputFailed(format!("Failed to invoke /usr/bin/open: {e}"))
        })?;
        if !status.success() {
            return Err(ComputerError::WindowNotFound(format!(
                "Could not launch or restore application '{trimmed}'."
            )));
        }
        Ok(())
    }

    fn focus_window(&self, window: &WindowInfo) -> ComputerResult<()> {
        let pid = window.pid as i32;
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid).ok_or_else(
            || {
                ComputerError::WindowNotFound(format!(
                    "No running macOS application for pid {} ('{}')",
                    window.pid, window.app_name
                ))
            },
        )?;

        #[allow(deprecated)]
        let activated =
            app.activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
        let ax_trusted = unsafe { AXIsProcessTrusted() };
        if !activated {
            tracing::debug!(
                pid = window.pid,
                app = %window.app_name,
                "NSRunningApplication::activateWithOptions returned false; attempting AX frontmost + raise"
            );
            if ax_trusted {
                try_ax_set_frontmost(pid);
            }
        }

        // Best-effort AX window raise for multi-window apps when Accessibility is granted
        if ax_trusted {
            try_ax_raise_window(pid, &window.title);
        }

        // Wait synchronously (up to ~400ms) for macOS WindowServer to actually switch
        // the frontmost application so subsequent clicks/keystrokes never land on Ollie.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(400);
        let mut retried = false;
        while frontmost_app_pid() != Some(window.pid) {
            let now = std::time::Instant::now();
            if now >= deadline {
                tracing::debug!(
                    pid = window.pid,
                    app = %window.app_name,
                    frontmost = ?frontmost_app_pid(),
                    "timed out waiting for macOS target app to become frontmost"
                );
                break;
            }
            if !retried
                && deadline.saturating_duration_since(now) <= std::time::Duration::from_millis(260)
            {
                retried = true;
                #[allow(deprecated)]
                let _ = app
                    .activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
                if ax_trusted {
                    try_ax_set_frontmost(pid);
                    try_ax_raise_window(pid, &window.title);
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }

        if frontmost_app_pid() == Some(window.pid) {
            // Brief settle for Cocoa/Electron key window & first responder activation.
            std::thread::sleep(std::time::Duration::from_millis(30));
        }

        Ok(())
    }

    fn capture_display(
        &self,
        display_id: Option<u32>,
        region: Option<CaptureRegion>,
    ) -> ComputerResult<RawCapture> {
        self.ensure_screen_recording()?;

        let monitors = xcap::Monitor::all()
            .map_err(|err| ComputerError::CaptureFailed(format!("Failed to list displays: {err}")))?;
        let monitor = match display_id {
            Some(id) => monitors
                .into_iter()
                .find(|m| m.id().ok() == Some(id))
                .ok_or_else(|| {
                    ComputerError::CaptureFailed(format!("Display {id} not found"))
                })?,
            None => monitors
                .into_iter()
                .find(|m| m.is_primary().unwrap_or(false))
                .or_else(|| xcap::Monitor::all().ok()?.into_iter().next())
                .ok_or_else(|| ComputerError::CaptureFailed("No active display found".into()))?,
        };

        let mon_id = monitor.id().unwrap_or(0);
        let mon_name = monitor
            .name()
            .unwrap_or_else(|_| format!("Display {mon_id}"));
        let mon_x = monitor.x().unwrap_or(0);
        let mon_y = monitor.y().unwrap_or(0);
        let mon_w = monitor.width().unwrap_or(0);
        let mon_h = monitor.height().unwrap_or(0);

        if let Some(reg) = region {
            reg.validate()?;
            if reg.x < 0
                || reg.y < 0
                || (reg.x as u32).saturating_add(reg.width) > mon_w
                || (reg.y as u32).saturating_add(reg.height) > mon_h
            {
                return Err(ComputerError::OutOfBounds {
                    x: f64::from(reg.x),
                    y: f64::from(reg.y),
                    width: mon_w,
                    height: mon_h,
                });
            }
            let image = monitor
                .capture_region(reg.x as u32, reg.y as u32, reg.width, reg.height)
                .map_err(|err| {
                    ComputerError::CaptureFailed(format!(
                        "Failed to capture display {mon_id} region: {err}"
                    ))
                })?;
            Ok(RawCapture {
                image,
                logical_x: mon_x.saturating_add(reg.x),
                logical_y: mon_y.saturating_add(reg.y),
                logical_width: reg.width,
                logical_height: reg.height,
                display_id: Some(mon_id),
                window_id: None,
                target_label: format!("display {mon_id} ({mon_name}) region"),
            })
        } else {
            let image = monitor.capture_image().map_err(|err| {
                ComputerError::CaptureFailed(format!("Failed to capture display {mon_id}: {err}"))
            })?;
            Ok(RawCapture {
                image,
                logical_x: mon_x,
                logical_y: mon_y,
                logical_width: mon_w,
                logical_height: mon_h,
                display_id: Some(mon_id),
                window_id: None,
                target_label: format!("display {mon_id} ({mon_name})"),
            })
        }
    }

    fn capture_window(&self, window_id: u32) -> ComputerResult<RawCapture> {
        self.ensure_screen_recording()?;

        let windows = xcap::Window::all()
            .map_err(|err| ComputerError::CaptureFailed(format!("Failed to list windows: {err}")))?;
        let win = windows
            .into_iter()
            .find(|w| w.id().ok() == Some(window_id))
            .ok_or_else(|| ComputerError::WindowNotFound(format!("window #{window_id}")))?;

        let logical_x = win.x().unwrap_or(0);
        let logical_y = win.y().unwrap_or(0);
        let logical_width = win.width().unwrap_or(0);
        let logical_height = win.height().unwrap_or(0);
        let app_name = win.app_name().unwrap_or_default();
        let title = win.title().unwrap_or_default();
        let display_id = win.current_monitor().ok().and_then(|m| m.id().ok());

        let image = win.capture_image().map_err(|err| {
            ComputerError::CaptureFailed(format!("Failed to capture window #{window_id}: {err}"))
        })?;

        Ok(RawCapture {
            image,
            logical_x,
            logical_y,
            logical_width,
            logical_height,
            display_id,
            window_id: Some(window_id),
            target_label: format!("window {window_id} ({app_name} - {title})"),
        })
    }

    fn cursor_position(&self) -> ComputerResult<(i32, i32)> {
        let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
            .map_err(|()| ComputerError::InputFailed("Failed to create CGEventSource".into()))?;
        let event = CGEvent::new(source)
            .map_err(|()| ComputerError::InputFailed("Failed to query cursor CGEvent".into()))?;
        let loc = event.location();
        Ok((loc.x.round() as i32, loc.y.round() as i32))
    }

    fn mouse_move(&self, x: i32, y: i32) -> ComputerResult<()> {
        self.ensure_accessibility_trusted()?;
        let (held, flags) = {
            let state = self.pointer.lock();
            (state.held_button, state.active_modifiers)
        };
        let (event_type, cg_button) = pointer_move_event_type(held);
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|()| {
            ComputerError::InputFailed("Failed to create CGEventSource for mouse_move".to_string())
        })?;
        let point = CGPoint::new(f64::from(x), f64::from(y));
        post_cg_mouse_event(&source, event_type, point, cg_button, flags, 0)?;
        self.pointer.lock().last_pos = Some((x, y));
        self.wait_for_cursor_arrival(x, y, Duration::from_millis(30));
        Ok(())
    }

    fn mouse_down(&self, button: MouseButton) -> ComputerResult<()> {
        self.ensure_accessibility_trusted()?;
        let (pos_opt, flags) = {
            let state = self.pointer.lock();
            (state.last_pos, state.active_modifiers)
        };
        let (x, y) = match pos_opt {
            Some(pos) => pos,
            None => self.cursor_position()?,
        };
        let (down_type, _, cg_button) = cg_mouse_event_types(button);
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|()| {
            ComputerError::InputFailed("Failed to create CGEventSource for mouse_down".to_string())
        })?;
        post_cg_mouse_event(
            &source,
            down_type,
            CGPoint::new(f64::from(x), f64::from(y)),
            cg_button,
            flags,
            1,
        )?;
        let mut state = self.pointer.lock();
        state.last_pos = Some((x, y));
        state.held_button = Some(button);
        Ok(())
    }

    fn mouse_up(&self, button: MouseButton) -> ComputerResult<()> {
        self.ensure_accessibility_trusted()?;
        let (pos_opt, flags) = {
            let state = self.pointer.lock();
            (state.last_pos, state.active_modifiers)
        };
        let (x, y) = match pos_opt {
            Some(pos) => pos,
            None => self.cursor_position()?,
        };
        let (_, up_type, cg_button) = cg_mouse_event_types(button);
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|()| {
            ComputerError::InputFailed("Failed to create CGEventSource for mouse_up".to_string())
        })?;
        post_cg_mouse_event(
            &source,
            up_type,
            CGPoint::new(f64::from(x), f64::from(y)),
            cg_button,
            flags,
            1,
        )?;
        let mut state = self.pointer.lock();
        state.last_pos = Some((x, y));
        if state.held_button == Some(button) {
            state.held_button = None;
        }
        Ok(())
    }

    fn mouse_click(&self, x: i32, y: i32, button: MouseButton, clicks: u8) -> ComputerResult<()> {
        self.ensure_accessibility_trusted()?;
        let count = clicks.clamp(1, 3);
        let flags = self.pointer.lock().active_modifiers;
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|()| {
            ComputerError::InputFailed("Failed to create CGEventSource for click".to_string())
        })?;
        let point = CGPoint::new(f64::from(x), f64::from(y));
        let (down_type, up_type, cg_button) = cg_mouse_event_types(button);

        // Move cursor explicitly to `(x, y)` and wait for WindowServer convergence before
        // pressing so hover-dependent UIs (Electron/Feishu) hit-test the target and
        // subsequent takeover checks see the cursor settled at `(x, y)`.
        post_cg_mouse_event(&source, CGEventType::MouseMoved, point, cg_button, flags, 0)?;
        self.wait_for_cursor_arrival(x, y, Duration::from_millis(30));
        std::thread::sleep(Duration::from_millis(8));

        for click_state in 1..=count {
            post_cg_mouse_event(&source, down_type, point, cg_button, flags, i64::from(click_state))?;
            std::thread::sleep(Duration::from_millis(12));
            post_cg_mouse_event(&source, up_type, point, cg_button, flags, i64::from(click_state))?;
            if click_state < count {
                std::thread::sleep(Duration::from_millis(15));
            }
        }

        {
            let mut state = self.pointer.lock();
            state.last_pos = Some((x, y));
            state.held_button = None;
        }
        self.wait_for_cursor_arrival(x, y, Duration::from_millis(40));
        Ok(())
    }

    fn mouse_scroll(&self, direction: ScrollDirection, amount: i32) -> ComputerResult<()> {
        self.with_enigo(|enigo| scroll_with_enigo(enigo, direction, amount))
    }

    fn key_down(&self, key: KeySpec) -> ComputerResult<()> {
        let mapped = resolve_key_for_macos(map_key(key)?)?;
        self.with_enigo(|enigo| {
            enigo
                .key(mapped, Direction::Press)
                .map_err(|err| ComputerError::InputFailed(format!("key_down failed: {err}")))
        })?;
        if let KeySpec::Modifier(modifier) = key {
            self.pointer
                .lock()
                .active_modifiers
                .insert(modifier_to_cg_flag(modifier));
        }
        Ok(())
    }

    fn key_up(&self, key: KeySpec) -> ComputerResult<()> {
        let mapped = resolve_key_for_macos(map_key(key)?)?;
        if let KeySpec::Modifier(modifier) = key {
            self.pointer
                .lock()
                .active_modifiers
                .remove(modifier_to_cg_flag(modifier));
        }
        self.with_enigo(|enigo| {
            enigo
                .key(mapped, Direction::Release)
                .map_err(|err| ComputerError::InputFailed(format!("key_up failed: {err}")))
        })
    }

    fn key_tap(&self, key: KeySpec) -> ComputerResult<()> {
        let mapped = resolve_key_for_macos(map_key(key)?)?;
        self.with_enigo(|enigo| {
            enigo
                .key(mapped, Direction::Click)
                .map_err(|err| ComputerError::InputFailed(format!("key_tap failed: {err}")))
        })
    }

    fn type_text(&self, text: &str) -> ComputerResult<()> {
        if text.is_empty() {
            return Ok(());
        }
        self.with_enigo(|enigo| {
            enigo
                .text(text)
                .map_err(|err| ComputerError::InputFailed(format!("type_text failed: {err}")))
        })
    }

    fn release_all_inputs(&self) -> ComputerResult<()> {
        let (held, pos) = {
            let mut state = self.pointer.lock();
            state.active_modifiers = CGEventFlags::CGEventFlagNull;
            (state.held_button.take(), state.last_pos)
        };
        if let Some(button) = held {
            if let Some((x, y)) = pos.or_else(|| self.cursor_position().ok()) {
                if let Ok(source) = CGEventSource::new(CGEventSourceStateID::HIDSystemState) {
                    let (_, up_type, cg_button) = cg_mouse_event_types(button);
                    let _ = post_cg_mouse_event(
                        &source,
                        up_type,
                        CGPoint::new(f64::from(x), f64::from(y)),
                        cg_button,
                        CGEventFlags::CGEventFlagNull,
                        1,
                    );
                }
            }
        }
        let mut guard = self.enigo.lock();
        if let Some(enigo) = guard.as_mut() {
            release_common_inputs(enigo);
        }
        Ok(())
    }

    fn capture_accessibility_tree(
        &self,
        window: &WindowInfo,
        opts: &SnapshotOptions,
    ) -> ComputerResult<Vec<AccessibilityNode>> {
        if !unsafe { AXIsProcessTrusted() } {
            return Err(ComputerError::PermissionDenied {
                permission: PermissionKind::Accessibility,
                detail: "macOS Accessibility permission is required to read the native accessibility tree. Grant access in System Settings -> Privacy & Security -> Accessibility.".to_string(),
            });
        }

        let Some(win_el) = find_ax_window_for(window) else {
            return Ok(Vec::new());
        };

        let max_elements = opts.clamped_max_elements();
        let max_depth = opts.clamped_max_depth();
        let deadline = Instant::now() + Duration::from_millis(opts.clamped_timeout_ms());

        let mut collector = AxTreeCollector::new(max_elements);
        let mut path = Vec::with_capacity(max_depth);
        walk_macos_ax_children(
            win_el.as_ptr(),
            1,
            max_depth,
            deadline,
            &mut path,
            &mut collector,
        );
        Ok(collector.into_nodes())
    }

    fn focused_element_role(&self, window: &WindowInfo) -> Option<String> {
        if !unsafe { AXIsProcessTrusted() } {
            return None;
        }
        let app_el = unsafe {
            OwnedCFType::from_create(AXUIElementCreateApplication(window.pid as i32))
        }?;
        let focused = ax_copy_attr(app_el.as_ptr(), "AXFocusedUIElement").or_else(|| {
            let sys = unsafe { OwnedCFType::from_create(AXUIElementCreateSystemWide()) }?;
            let el = ax_copy_attr(sys.as_ptr(), "AXFocusedUIElement")?;
            let mut pid: i32 = 0;
            let status = unsafe { AXUIElementGetPid(el.as_ptr(), &mut pid) };
            if status == K_AX_ERROR_SUCCESS && pid == window.pid as i32 {
                Some(el)
            } else {
                None
            }
        })?;

        let role = ax_get_string(focused.as_ptr(), "AXRole").unwrap_or_default();
        let subrole = ax_get_string(focused.as_ptr(), "AXSubrole");
        if is_macos_secure_role(&role, subrole.as_deref()) {
            return Some("secure_textfield".to_string());
        }
        if ax_get_bool(focused.as_ptr(), "AXEditable") == Some(true) {
            return Some(
                map_macos_role(&role, subrole.as_deref())
                    .unwrap_or("editable")
                    .to_string(),
            );
        }
        if let Some(mapped) = map_macos_role(&role, subrole.as_deref()) {
            return Some(mapped.to_string());
        }
        if role == "AXWebArea" {
            return Some("webarea".to_string());
        }
        let trimmed = role.trim().trim_start_matches("AX").to_ascii_lowercase();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }

    fn ax_perform_click(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
    ) -> ComputerResult<bool> {
        if !unsafe { AXIsProcessTrusted() } || node.ax_path.is_empty() {
            return Ok(false);
        }
        let Some(target) = resolve_macos_ax_node(window, node) else {
            return Ok(false);
        };
        if ax_get_bool(target.as_ptr(), "AXEnabled") == Some(false) {
            return Ok(false);
        }
        let press_action = CFString::new("AXPress");
        let status = unsafe {
            AXUIElementPerformAction(target.as_ptr(), press_action.as_concrete_TypeRef())
        };
        Ok(status == K_AX_ERROR_SUCCESS)
    }

    fn ax_set_value(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
        text: &str,
    ) -> ComputerResult<bool> {
        if node.is_secure || !unsafe { AXIsProcessTrusted() } || node.ax_path.is_empty() {
            return Ok(false);
        }
        let Some(target) = resolve_macos_ax_node(window, node) else {
            return Ok(false);
        };
        // Live security verification: NEVER programmatically mutate a secure password field.
        let live_role = ax_get_string(target.as_ptr(), "AXRole").unwrap_or_default();
        let live_subrole = ax_get_string(target.as_ptr(), "AXSubrole");
        if is_macos_secure_role(&live_role, live_subrole.as_deref()) {
            return Ok(false);
        }
        if ax_get_bool(target.as_ptr(), "AXEnabled") == Some(false) {
            return Ok(false);
        }

        let value_attr = CFString::new("AXValue");
        let mut settable: u8 = 0;
        let check_status = unsafe {
            AXUIElementIsAttributeSettable(
                target.as_ptr(),
                value_attr.as_concrete_TypeRef(),
                &mut settable,
            )
        };
        if check_status != K_AX_ERROR_SUCCESS || settable == 0 {
            return Ok(false);
        }

        // Best-effort focus before setting value so apps committing on focus/change react properly.
        let focused_attr = CFString::new("AXFocused");
        let _ = unsafe {
            AXUIElementSetAttributeValue(
                target.as_ptr(),
                focused_attr.as_concrete_TypeRef(),
                CFBoolean::true_value().as_concrete_TypeRef() as CFTypeRef,
            )
        };

        let cf_text = CFString::new(text);
        let set_status = unsafe {
            AXUIElementSetAttributeValue(
                target.as_ptr(),
                value_attr.as_concrete_TypeRef(),
                cf_text.as_concrete_TypeRef() as CFTypeRef,
            )
        };
        Ok(set_status == K_AX_ERROR_SUCCESS)
    }
}

/// RAII wrapper owning a `+1` retained CoreFoundation object reference.
struct OwnedCFType(CFTypeRef);

impl OwnedCFType {
    /// Take ownership of a `+1` reference returned by Create/Copy CF/AX APIs.
    unsafe fn from_create(ptr: CFTypeRef) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(ptr))
        }
    }

    /// Retain a borrowed reference returned by Get CF APIs (e.g., `CFArrayGetValueAtIndex`).
    unsafe fn from_get(ptr: CFTypeRef) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            CFRetain(ptr);
            Some(Self(ptr))
        }
    }

    fn as_ptr(&self) -> CFTypeRef {
        self.0
    }
}

impl Drop for OwnedCFType {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CFRelease(self.0);
            }
        }
    }
}

fn ax_copy_attr(el: CFTypeRef, attr: &str) -> Option<OwnedCFType> {
    if el.is_null() {
        return None;
    }
    let cf_attr = CFString::new(attr);
    let mut val: CFTypeRef = std::ptr::null();
    let status = unsafe { AXUIElementCopyAttributeValue(el, cf_attr.as_concrete_TypeRef(), &mut val) };
    if status != K_AX_ERROR_SUCCESS {
        if !val.is_null() {
            unsafe { CFRelease(val) };
        }
        return None;
    }
    unsafe { OwnedCFType::from_create(val) }
}

fn ax_get_string(el: CFTypeRef, attr: &str) -> Option<String> {
    let val = ax_copy_attr(el, attr)?;
    unsafe {
        if CFGetTypeID(val.as_ptr()) != CFStringGetTypeID() {
            return None;
        }
        let s = CFString::wrap_under_get_rule(val.as_ptr() as CFStringRef);
        Some(s.to_string())
    }
}

fn ax_get_string_or_number(el: CFTypeRef, attr: &str) -> Option<String> {
    let val = ax_copy_attr(el, attr)?;
    unsafe {
        let tid = CFGetTypeID(val.as_ptr());
        if tid == CFStringGetTypeID() {
            let s = CFString::wrap_under_get_rule(val.as_ptr() as CFStringRef);
            Some(s.to_string())
        } else if tid == CFNumberGetTypeID() {
            let num = CFNumber::wrap_under_get_rule(val.as_ptr().cast());
            num.to_f64().map(|f| {
                if (f.fract()).abs() < 1e-6 {
                    format!("{}", f.round() as i64)
                } else {
                    format!("{f:.2}")
                }
            })
        } else {
            None
        }
    }
}

fn ax_get_bool(el: CFTypeRef, attr: &str) -> Option<bool> {
    let val = ax_copy_attr(el, attr)?;
    unsafe {
        if CFGetTypeID(val.as_ptr()) != CFBooleanGetTypeID() {
            return None;
        }
        let b = CFBoolean::wrap_under_get_rule(val.as_ptr().cast());
        Some(bool::from(b))
    }
}

fn ax_get_point(el: CFTypeRef, attr: &str) -> Option<(i32, i32)> {
    let val = ax_copy_attr(el, attr)?;
    unsafe {
        if CFGetTypeID(val.as_ptr()) != AXValueGetTypeID() {
            return None;
        }
        let mut pt = CGPoint::new(0.0, 0.0);
        let ok = AXValueGetValue(
            val.as_ptr(),
            K_AX_VALUE_TYPE_CG_POINT,
            (&mut pt as *mut CGPoint).cast::<c_void>(),
        );
        if ok == 0 || !pt.x.is_finite() || !pt.y.is_finite() {
            return None;
        }
        Some((pt.x.round() as i32, pt.y.round() as i32))
    }
}

fn ax_get_size(el: CFTypeRef, attr: &str) -> Option<(u32, u32)> {
    let val = ax_copy_attr(el, attr)?;
    unsafe {
        if CFGetTypeID(val.as_ptr()) != AXValueGetTypeID() {
            return None;
        }
        let mut sz = CGSize::new(0.0, 0.0);
        let ok = AXValueGetValue(
            val.as_ptr(),
            K_AX_VALUE_TYPE_CG_SIZE,
            (&mut sz as *mut CGSize).cast::<c_void>(),
        );
        if ok == 0 || !sz.width.is_finite() || !sz.height.is_finite() || sz.width < 0.0 || sz.height < 0.0 {
            return None;
        }
        Some((sz.width.round() as u32, sz.height.round() as u32))
    }
}

fn ax_get_children(el: CFTypeRef) -> Vec<OwnedCFType> {
    let Some(arr_val) = ax_copy_attr(el, "AXChildren") else {
        return Vec::new();
    };
    unsafe {
        if CFGetTypeID(arr_val.as_ptr()) != CFArrayGetTypeID() {
            return Vec::new();
        }
        let arr = arr_val.as_ptr() as CFArrayRef;
        let count = CFArrayGetCount(arr);
        if count <= 0 {
            return Vec::new();
        }
        let ax_el_tid = AXUIElementGetTypeID();
        let mut children = Vec::with_capacity(count as usize);
        for i in 0..count {
            let item = CFArrayGetValueAtIndex(arr, i) as CFTypeRef;
            if !item.is_null() && CFGetTypeID(item) == ax_el_tid {
                if let Some(owned) = OwnedCFType::from_get(item) {
                    children.push(owned);
                }
            }
        }
        children
    }
}

fn ax_get_child_at(el: CFTypeRef, idx: usize) -> Option<OwnedCFType> {
    let arr_val = ax_copy_attr(el, "AXChildren")?;
    unsafe {
        if CFGetTypeID(arr_val.as_ptr()) != CFArrayGetTypeID() {
            return None;
        }
        let arr = arr_val.as_ptr() as CFArrayRef;
        let count = CFArrayGetCount(arr);
        if (idx as isize) >= count {
            return None;
        }
        let item = CFArrayGetValueAtIndex(arr, idx as isize) as CFTypeRef;
        if item.is_null() || CFGetTypeID(item) != AXUIElementGetTypeID() {
            return None;
        }
        OwnedCFType::from_get(item)
    }
}

// WindowServer may put a full-window watermark above Feishu. Geometry alone
// cannot distinguish a transparent layer from an input-blocking modal.
fn matches_recovery_stack(
    windows: &[WindowInfo], target: &WindowInfo, x: i32, y: i32,
    ax_matches: impl FnOnce() -> bool,
) -> bool {
    let mut covered = false;
    for w in windows.iter().filter(|w| w.contains_point(x, y)) {
        if w.pid != target.pid { return false; }
        if w.window_id == target.window_id { return !covered || ax_matches(); }
        if !matches!(target.process_name.to_ascii_lowercase().as_str(),
            "com.electron.lark" | "com.bytedance.lark" | "feishu" | "lark")
            || target.title.is_empty() || !w.title.trim().is_empty()
            || (w.x,w.y,w.width,w.height) != (target.x,target.y,target.width,target.height)
        {
            return false;
        }
        covered = true;
    }
    false
}

fn ax_point_belongs_to_window(target: &WindowInfo, x: i32, y: i32) -> Option<bool> {
    let system = unsafe { OwnedCFType::from_create(AXUIElementCreateSystemWide()) }?;
    let mut raw = std::ptr::null();
    let status = unsafe {
        AXUIElementCopyElementAtPosition(system.as_ptr(), x as f32, y as f32, &mut raw)
    };
    if status != K_AX_ERROR_SUCCESS { return None; }
    let element = unsafe { OwnedCFType::from_create(raw) }?;
    let actual = ax_copy_attr(element.as_ptr(), "AXWindow")?;
    let expected = find_ax_window_for(target)?;
    Some(ax_get_string(actual.as_ptr(), "AXTitle")? == target.title
        && unsafe { core_foundation::base::CFEqual(actual.as_ptr(), expected.as_ptr()) != 0 })
}

fn ensure_electron_ax_enabled(pid: u32, app_el: CFTypeRef) {
    static ENABLED_PIDS: std::sync::LazyLock<Mutex<HashSet<u32>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let newly_enabled = {
        let mut guard = ENABLED_PIDS.lock();
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(pid)
    };
    if newly_enabled {
        // Electron/Chromium apps suppress internal DOM accessibility trees by default
        // until AXManualAccessibility or AXEnhancedUserInterface is enabled on the app.
        for attr in ["AXManualAccessibility", "AXEnhancedUserInterface"] {
            let cf_attr = CFString::new(attr);
            let _ = unsafe {
                AXUIElementSetAttributeValue(
                    app_el,
                    cf_attr.as_concrete_TypeRef(),
                    CFBoolean::true_value().as_concrete_TypeRef() as CFTypeRef,
                )
            };
        }
        std::thread::sleep(Duration::from_millis(35));
    }
}

fn find_ax_window_for(window: &WindowInfo) -> Option<OwnedCFType> {
    let app_el = unsafe { OwnedCFType::from_create(AXUIElementCreateApplication(window.pid as i32)) }?;
    ensure_electron_ax_enabled(window.pid, app_el.as_ptr());

    if let Some(wins_val) = ax_copy_attr(app_el.as_ptr(), "AXWindows") {
        unsafe {
            if CFGetTypeID(wins_val.as_ptr()) == CFArrayGetTypeID() {
                let arr = wins_val.as_ptr() as CFArrayRef;
                let count = CFArrayGetCount(arr);
                let ax_el_tid = AXUIElementGetTypeID();

                let mut best: Option<(i64, OwnedCFType)> = None;
                for i in 0..count {
                    let item = CFArrayGetValueAtIndex(arr, i) as CFTypeRef;
                    if item.is_null() || CFGetTypeID(item) != ax_el_tid {
                        continue;
                    }
                    let Some(candidate) = OwnedCFType::from_get(item) else {
                        continue;
                    };
                    let title = ax_get_string(candidate.as_ptr(), "AXTitle").unwrap_or_default();
                    let pos = ax_get_point(candidate.as_ptr(), "AXPosition");
                    let size = ax_get_size(candidate.as_ptr(), "AXSize");

                    let mut score: i64 = 0;
                    if let (Some((wx, wy)), Some((ww, wh))) = (pos, size) {
                        score += (i64::from(wx) - i64::from(window.x)).abs()
                            + (i64::from(wy) - i64::from(window.y)).abs()
                            + (i64::from(ww) - i64::from(window.width)).abs()
                            + (i64::from(wh) - i64::from(window.height)).abs();
                    } else {
                        score += 5_000;
                    }
                    if !window.title.is_empty() && title == window.title {
                        score -= 10_000;
                    } else if !window.title.is_empty()
                        && !title.is_empty()
                        && title.contains(&window.title)
                    {
                        score -= 2_000;
                    }

                    let is_better = best.as_ref().map(|(s, _)| score < *s).unwrap_or(true);
                    if is_better {
                        best = Some((score, candidate));
                    }
                }
                if let Some((_, win_el)) = best {
                    return Some(win_el);
                }
            }
        }
    }

    // Fallback: AXFocusedWindow or AXMainWindow
    for attr in ["AXFocusedWindow", "AXMainWindow"] {
        if let Some(win_el) = ax_copy_attr(app_el.as_ptr(), attr) {
            if unsafe { CFGetTypeID(win_el.as_ptr()) == AXUIElementGetTypeID() } {
                return Some(win_el);
            }
        }
    }
    None
}

fn is_macos_secure_role(role: &str, subrole: Option<&str>) -> bool {
    role == "AXSecureTextField" || subrole == Some("AXSecureTextField")
}

fn map_macos_role(role: &str, subrole: Option<&str>) -> Option<&'static str> {
    if is_macos_secure_role(role, subrole) {
        return Some("secure_textfield");
    }
    match role {
        "AXButton" => Some("button"),
        "AXTextField" => Some("textfield"),
        "AXTextArea" => Some("textarea"),
        "AXCheckBox" => Some("checkbox"),
        "AXRadioButton" => {
            if subrole == Some("AXTabButton") {
                Some("tab")
            } else {
                Some("radio")
            }
        }
        "AXPopUpButton" => Some("popup_button"),
        "AXComboBox" => Some("combobox"),
        "AXMenuItem" => Some("menuitem"),
        "AXMenuButton" => Some("menubutton"),
        "AXLink" => Some("link"),
        "AXTab" => Some("tab"),
        "AXTabGroup" => Some("tabgroup"),
        "AXSlider" => Some("slider"),
        "AXRow" => Some("row"),
        "AXCell" => Some("cell"),
        "AXStaticText" => Some("text"),
        _ => None,
    }
}

fn should_read_macos_value(normalized_role: &str) -> bool {
    matches!(
        normalized_role,
        "textfield" | "textarea" | "combobox" | "slider"
    )
}

const MAX_AX_VISITED_NODES: usize = 4_500;

fn is_editable_ax_role(role: &str) -> bool {
    matches!(
        role,
        "textfield" | "textarea" | "secure_textfield" | "combobox"
    )
}

fn is_passive_ax_role(role: &str) -> bool {
    matches!(role, "text" | "row" | "cell" | "tabgroup")
}

fn is_numeric_badge_noise(title: &str) -> bool {
    let trimmed = title.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 8
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'/' | b'+' | b'.' | b','))
}

/// Three-tier accessibility node collector that prevents left-column static text
/// (e.g. unread badges and long chat lists in 3-column Electron apps) from starving
/// right-column editable inputs (`textfield` / `textarea`) and action buttons.
struct AxTreeCollector {
    max_elements: usize,
    text_budget: usize,
    visited: usize,
    next_seq: usize,
    total_seen: usize,
    editable: Vec<(usize, AccessibilityNode)>,
    interactive: Vec<(usize, AccessibilityNode)>,
    passive: Vec<(usize, AccessibilityNode)>,
}

impl AxTreeCollector {
    fn new(max_elements: usize) -> Self {
        let text_budget = if max_elements <= 16 {
            max_elements
        } else {
            ((max_elements * 2) / 5).max(16).min(max_elements)
        };
        Self {
            max_elements,
            text_budget,
            visited: 0,
            next_seq: 0,
            total_seen: 0,
            editable: Vec::new(),
            interactive: Vec::with_capacity(max_elements.min(256)),
            passive: Vec::with_capacity(text_budget.min(128)),
        }
    }

    fn should_stop(&self) -> bool {
        self.visited >= MAX_AX_VISITED_NODES
    }

    fn push(&mut self, node: AccessibilityNode) {
        let seq = self.next_seq;
        self.next_seq += 1;

        if is_editable_ax_role(&node.role) {
            self.total_seen += 1;
            if self.editable.len() <= self.max_elements {
                self.editable.push((seq, node));
            }
        } else if is_passive_ax_role(&node.role) {
            if node.role == "text"
                && self.passive.len() >= 12
                && is_numeric_badge_noise(&node.title)
            {
                return;
            }
            self.total_seen += 1;
            if self.passive.len() < self.text_budget {
                self.passive.push((seq, node));
            }
        } else {
            self.total_seen += 1;
            // Keep a modest tail buffer so bottom-right action buttons (e.g. Send) survive
            // even when a window has more than `max_elements` buttons.
            let cap = self.max_elements.saturating_mul(2).max(self.max_elements + 1);
            if self.interactive.len() < cap {
                self.interactive.push((seq, node));
            }
        }
    }

    fn into_nodes(self) -> Vec<AccessibilityNode> {
        let max = self.max_elements;
        let mut selected: Vec<(usize, AccessibilityNode)> = Vec::with_capacity(max + 1);
        let mut overflow_sample: Option<AccessibilityNode> = None;

        // Tier 0: always include editable inputs first.
        for (seq, node) in self.editable {
            if selected.len() < max {
                selected.push((seq, node));
            } else if overflow_sample.is_none() {
                overflow_sample = Some(node);
            }
        }

        // Tier 1: fill interactive controls; if they exceed remaining slots, keep head + tail
        // so both top/left navigation and bottom-right action controls are represented.
        let rem_for_interactive = max.saturating_sub(selected.len());
        if self.interactive.len() <= rem_for_interactive {
            selected.extend(self.interactive);
        } else if rem_for_interactive > 0 {
            let head_keep = (rem_for_interactive * 3) / 4;
            let tail_keep = rem_for_interactive - head_keep;
            let split_tail = self.interactive.len().saturating_sub(tail_keep);
            for (idx, item) in self.interactive.into_iter().enumerate() {
                if idx < head_keep || idx >= split_tail {
                    selected.push(item);
                } else if overflow_sample.is_none() {
                    overflow_sample = Some(item.1);
                }
            }
        } else if overflow_sample.is_none() {
            overflow_sample = self.interactive.into_iter().next().map(|(_, n)| n);
        }

        // Tier 2: fill remaining budget with passive labels/text up to text_budget.
        let rem_for_passive = max.saturating_sub(selected.len()).min(self.text_budget);
        for (idx, item) in self.passive.into_iter().enumerate() {
            if idx < rem_for_passive {
                selected.push(item);
            } else if overflow_sample.is_none() {
                overflow_sample = Some(item.1);
            }
        }

        // Restore exact DFS document order so tree indentation and spatial flow stay natural.
        selected.sort_by_key(|(seq, _)| *seq);
        let mut out: Vec<AccessibilityNode> = selected.into_iter().map(|(_, n)| n).collect();

        // Preserve `build_snapshot_output`'s `raw_nodes.len() > max_elements` truncation signal.
        if self.total_seen > max && out.len() == max {
            if let Some(extra) = overflow_sample.or_else(|| out.last().cloned()) {
                out.push(extra);
            }
        }
        out
    }
}

fn walk_macos_ax_children(
    parent: CFTypeRef,
    depth: usize,
    max_depth: usize,
    deadline: Instant,
    path: &mut Vec<usize>,
    collector: &mut AxTreeCollector,
) {
    if depth > max_depth || collector.should_stop() || Instant::now() >= deadline {
        return;
    }

    let children = ax_get_children(parent);
    for (idx, child) in children.into_iter().enumerate() {
        if collector.should_stop() || Instant::now() >= deadline {
            break;
        }
        collector.visited += 1;
        path.push(idx);

        let role = ax_get_string(child.as_ptr(), "AXRole").unwrap_or_default();
        let subrole = ax_get_string(child.as_ptr(), "AXSubrole");
        let is_secure = is_macos_secure_role(&role, subrole.as_deref());

        if let Some(norm_role) = map_macos_role(&role, subrole.as_deref()) {
            let (x, y) = ax_get_point(child.as_ptr(), "AXPosition").unwrap_or((0, 0));
            let (width, height) = ax_get_size(child.as_ptr(), "AXSize").unwrap_or((0, 0));

            let has_bounds = width > 0 && height > 0;
            let mut title = ax_get_string(child.as_ptr(), "AXTitle")
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    ax_get_string(child.as_ptr(), "AXDescription")
                        .filter(|s| !s.trim().is_empty())
                })
                .or_else(|| {
                    ax_get_string(child.as_ptr(), "AXHelp").filter(|s| !s.trim().is_empty())
                })
                .unwrap_or_default();

            // Strict security: NEVER read AXValue for secure password fields.
            let value = if is_secure {
                None
            } else if norm_role == "text" {
                if title.is_empty() {
                    title = ax_get_string(child.as_ptr(), "AXValue").unwrap_or_default();
                }
                None
            } else if should_read_macos_value(norm_role) {
                ax_get_string_or_number(child.as_ptr(), "AXValue")
                    .filter(|s| !s.is_empty())
            } else {
                None
            };

            let include = match norm_role {
                "text" => has_bounds && !title.trim().is_empty(),
                "row" | "cell" | "tabgroup" => has_bounds && !title.trim().is_empty(),
                "menuitem" => has_bounds || !title.trim().is_empty(),
                _ => has_bounds,
            };

            if include {
                let enabled = ax_get_bool(child.as_ptr(), "AXEnabled").unwrap_or(true);
                let focused = ax_get_bool(child.as_ptr(), "AXFocused").unwrap_or(false);
                let mut node = AccessibilityNode {
                    role: norm_role.to_string(),
                    title,
                    value,
                    enabled,
                    focused,
                    is_secure,
                    x,
                    y,
                    width,
                    height,
                    depth,
                    ax_path: path.clone(),
                };
                node.sanitize_security();
                collector.push(node);
            }
        }

        // Recurse into children (including AXWebArea, AXGroup, AXScrollArea, AXRow, AXCell, AXTabGroup, etc.)
        if depth < max_depth && !collector.should_stop() && Instant::now() < deadline {
            walk_macos_ax_children(
                child.as_ptr(),
                depth + 1,
                max_depth,
                deadline,
                path,
                collector,
            );
        }

        path.pop();
    }
}

fn resolve_macos_ax_node(window: &WindowInfo, node: &AccessibilityNode) -> Option<OwnedCFType> {
    let mut current = find_ax_window_for(window)?;
    for &idx in &node.ax_path {
        current = ax_get_child_at(current.as_ptr(), idx)?;
    }

    // Sanity check role & bounds to guard against stale tree mutations before silent action.
    let live_role = ax_get_string(current.as_ptr(), "AXRole").unwrap_or_default();
    let live_subrole = ax_get_string(current.as_ptr(), "AXSubrole");
    if let Some(mapped) = map_macos_role(&live_role, live_subrole.as_deref()) {
        if !node.role.is_empty() && mapped != node.role {
            return None;
        }
    }
    if node.width > 0 && node.height > 0 {
        if let (Some((lx, ly)), Some((lw, lh))) = (
            ax_get_point(current.as_ptr(), "AXPosition"),
            ax_get_size(current.as_ptr(), "AXSize"),
        ) {
            let live_cx = lx.saturating_add((lw / 2) as i32);
            let live_cy = ly.saturating_add((lh / 2) as i32);
            if (live_cx - node.center_x()).abs() > AX_RELOOKUP_MAX_DRIFT_PX
                || (live_cy - node.center_y()).abs() > AX_RELOOKUP_MAX_DRIFT_PX
            {
                return None;
            }
        }
    }

    Some(current)
}

fn frontmost_app_pid() -> Option<u32> {
    let workspace = NSWorkspace::sharedWorkspace();
    let app = workspace.frontmostApplication()?;
    let pid = app.processIdentifier();
    u32::try_from(pid).ok()
}

fn lookup_process_identifier(pid: u32, fallback_owner: &str) -> String {
    if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid as i32) {
        if let Some(bundle_id) = app.bundleIdentifier() {
            let s = bundle_id.to_string();
            if !s.is_empty() {
                return s;
            }
        }
        if let Some(exec_url) = app.executableURL() {
            if let Some(name) = exec_url.lastPathComponent() {
                let s = name.to_string();
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }
    fallback_owner.to_string()
}

fn try_ax_set_frontmost(pid: i32) {
    unsafe {
        let app_el = AXUIElementCreateApplication(pid);
        if app_el.is_null() {
            return;
        }
        let frontmost_attr = CFString::new("AXFrontmost");
        let _ = AXUIElementSetAttributeValue(
            app_el,
            frontmost_attr.as_concrete_TypeRef(),
            CFBoolean::true_value().as_concrete_TypeRef() as CFTypeRef,
        );
        CFRelease(app_el);
    }
}

fn try_ax_raise_window(pid: i32, expected_title: &str) {
    unsafe {
        let app_el = AXUIElementCreateApplication(pid);
        if app_el.is_null() {
            return;
        }
        let windows_attr = CFString::new("AXWindows");
        let title_attr = CFString::new("AXTitle");
        let raise_action = CFString::new("AXRaise");
        let main_attr = CFString::new("AXMain");

        let mut windows_val: CFTypeRef = std::ptr::null();
        let status =
            AXUIElementCopyAttributeValue(app_el, windows_attr.as_concrete_TypeRef(), &mut windows_val);
        if status == 0 && !windows_val.is_null() {
            if CFGetTypeID(windows_val) == CFArrayGetTypeID() {
                let arr = windows_val as CFArrayRef;
                let count = CFArrayGetCount(arr);
                let string_type_id = CFStringGetTypeID();
                for i in 0..count {
                    let win_el = CFArrayGetValueAtIndex(arr, i) as CFTypeRef;
                    if win_el.is_null() {
                        continue;
                    }
                    let matches_title = if expected_title.is_empty() {
                        i == 0
                    } else {
                        let mut title_val: CFTypeRef = std::ptr::null();
                        let t_status = AXUIElementCopyAttributeValue(
                            win_el,
                            title_attr.as_concrete_TypeRef(),
                            &mut title_val,
                        );
                        if t_status == 0 && !title_val.is_null() {
                            if CFGetTypeID(title_val) == string_type_id {
                                // Owns +1 retain from Copy rule and releases on drop.
                                let cf_title =
                                    CFString::wrap_under_create_rule(title_val as CFStringRef);
                                cf_title == expected_title
                            } else {
                                CFRelease(title_val);
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if matches_title {
                        let _ = AXUIElementSetAttributeValue(
                            win_el,
                            main_attr.as_concrete_TypeRef(),
                            CFBoolean::true_value().as_concrete_TypeRef() as CFTypeRef,
                        );
                        let _ =
                            AXUIElementPerformAction(win_el, raise_action.as_concrete_TypeRef());
                        break;
                    }
                }
            }
            CFRelease(windows_val);
        }
        CFRelease(app_el);
    }
}

unsafe fn dict_get_value(dict: CFDictionaryRef, key: &str) -> Option<*const c_void> {
    let cf_key = CFString::new(key);
    let val = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast());
    if val.is_null() {
        None
    } else {
        Some(val)
    }
}

unsafe fn dict_get_i32(dict: CFDictionaryRef, key: &str) -> Option<i32> {
    let val = dict_get_value(dict, key)?;
    if CFGetTypeID(val) != CFNumberGetTypeID() {
        return None;
    }
    let num = CFNumber::wrap_under_get_rule(val.cast());
    num.to_i32()
}

fn cg_mouse_event_types(button: MouseButton) -> (CGEventType, CGEventType, CGMouseButton) {
    match button {
        MouseButton::Left => (
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
        ),
        MouseButton::Right => (
            CGEventType::RightMouseDown,
            CGEventType::RightMouseUp,
            CGMouseButton::Right,
        ),
        MouseButton::Middle => (
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseUp,
            CGMouseButton::Center,
        ),
    }
}

fn modifier_to_cg_flag(modifier: KeyModifier) -> CGEventFlags {
    match modifier {
        KeyModifier::Meta => CGEventFlags::CGEventFlagCommand,
        KeyModifier::Ctrl => CGEventFlags::CGEventFlagControl,
        KeyModifier::Alt => CGEventFlags::CGEventFlagAlternate,
        KeyModifier::Shift => CGEventFlags::CGEventFlagShift,
    }
}

fn pointer_move_event_type(held: Option<MouseButton>) -> (CGEventType, CGMouseButton) {
    match held {
        Some(MouseButton::Left) => (CGEventType::LeftMouseDragged, CGMouseButton::Left),
        Some(MouseButton::Right) => (CGEventType::RightMouseDragged, CGMouseButton::Right),
        Some(MouseButton::Middle) => (CGEventType::OtherMouseDragged, CGMouseButton::Center),
        None => (CGEventType::MouseMoved, CGMouseButton::Left),
    }
}

fn cursor_within_tolerance(actual: (i32, i32), target: (i32, i32)) -> bool {
    (actual.0 - target.0).abs() <= 2 && (actual.1 - target.1).abs() <= 2
}

fn post_cg_mouse_event(
    source: &CGEventSource,
    event_type: CGEventType,
    point: CGPoint,
    cg_button: CGMouseButton,
    flags: CGEventFlags,
    click_state: i64,
) -> ComputerResult<()> {
    let event = CGEvent::new_mouse_event(source.clone(), event_type, point, cg_button).map_err(
        |()| ComputerError::InputFailed("Failed to create CGEvent mouse event".to_string()),
    )?;
    if click_state > 0 {
        event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, click_state);
    }
    if !flags.is_empty() {
        event.set_flags(flags);
    }
    event.post(CGEventTapLocation::HID);
    Ok(())
}

unsafe fn dict_get_f64(dict: CFDictionaryRef, key: &str) -> Option<f64> {
    let val = dict_get_value(dict, key)?;
    if CFGetTypeID(val) != CFNumberGetTypeID() {
        return None;
    }
    let num = CFNumber::wrap_under_get_rule(val.cast());
    num.to_f64()
}

unsafe fn dict_get_string(dict: CFDictionaryRef, key: &str) -> Option<String> {
    let val = dict_get_value(dict, key)?;
    if CFGetTypeID(val) != CFStringGetTypeID() {
        return None;
    }
    let s = CFString::wrap_under_get_rule(val.cast());
    Some(s.to_string())
}

unsafe fn parse_cg_window_dict(dict: CFDictionaryRef) -> Option<RawCgWindow> {
    let window_id = dict_get_i32(dict, "kCGWindowNumber")? as u32;
    let pid = dict_get_i32(dict, "kCGWindowOwnerPID").unwrap_or(0) as u32;
    let owner_name = dict_get_string(dict, "kCGWindowOwnerName").unwrap_or_default();
    let title = dict_get_string(dict, "kCGWindowName").unwrap_or_default();
    let layer = dict_get_i32(dict, "kCGWindowLayer").unwrap_or(0);
    let alpha = dict_get_f64(dict, "kCGWindowAlpha").unwrap_or(1.0);

    let bounds_val = dict_get_value(dict, "kCGWindowBounds")?;
    if CFGetTypeID(bounds_val) != CFDictionaryGetTypeID() {
        return None;
    }
    let bounds_dict = bounds_val as CFDictionaryRef;
    let mut rect = CGRect::default();
    if !CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut rect) {
        return None;
    }

    if rect.size.width <= 0.0 || rect.size.height <= 0.0 {
        return None;
    }

    Some(RawCgWindow {
        window_id,
        pid,
        owner_name,
        title,
        x: rect.origin.x.round() as i32,
        y: rect.origin.y.round() as i32,
        width: rect.size.width.round() as u32,
        height: rect.size.height.round() as u32,
        layer,
        alpha,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_win(
        window_id: u32,
        pid: u32,
        owner_name: &str,
        title: &str,
        bounds: (i32, i32, u32, u32),
        layer: i32,
    ) -> RawCgWindow {
        let (x, y, width, height) = bounds;
        RawCgWindow {
            window_id,
            pid,
            owner_name: owner_name.to_string(),
            title: title.to_string(),
            x,
            y,
            width,
            height,
            layer,
            alpha: 1.0,
        }
    }

    fn primary_display() -> Vec<DisplayInfo> {
        vec![DisplayInfo {
            display_id: 1,
            name: "Built-in Retina Display".to_string(),
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            scale_factor: 2.0,
            is_primary: true,
        }]
    }

    #[test]
    fn frontmost_window_skips_ollie_high_layer_tray_and_hud_overlays() {
        let self_pid = 78068;
        let raw = vec![
            raw_win(1069, self_pid, "Ollie", "Item-0", (846, 0, 38, 24), 25),
            raw_win(1077, self_pid, "Ollie", "Ollie Computer Control", (540, 44, 360, 44), 3),
            raw_win(1078, self_pid, "Ollie", OLLIE_CLICK_RIPPLE_TITLE, (657, 623, 72, 72), 4),
            raw_win(893, 24816, "微信", "微信", (280, 130, 880, 640), 0),
            raw_win(1068, self_pid, "Ollie", "Ollie", (30, 25, 1380, 875), 0),
        ];

        // Even when NSWorkspace.frontmostApplication() transiently misses a layer-0 match,
        // frontmost_window() must pick the topmost real layer-0 window (WeChat), never Ollie's
        // menu-bar Item-0 or floating HUD overlay.
        let windows = build_window_infos_from_raw(
            raw,
            &primary_display(),
            None,
            self_pid,
            false,
            |_, owner| owner.to_string(),
        );
        let ids: Vec<u32> = windows.iter().map(|w| w.window_id).collect();
        assert_eq!(ids, vec![893, 1068]);

        let frontmost = select_frontmost_window(&windows).expect("frontmost window");
        assert_eq!(frontmost.window_id, 893);
        assert_eq!(frontmost.app_name, "微信");
    }

    #[test]
    fn frontmost_window_still_fails_closed_for_ollie_main_window_and_security_modals() {
        let self_pid = 78068;
        let raw_ollie_top = vec![
            raw_win(1069, self_pid, "Ollie", "Item-0", (846, 0, 38, 24), 25),
            raw_win(1068, self_pid, "Ollie", "Ollie", (30, 25, 1380, 875), 0),
            raw_win(893, 24816, "微信", "微信", (280, 130, 880, 640), 0),
        ];
        let windows = build_window_infos_from_raw(
            raw_ollie_top,
            &primary_display(),
            Some(self_pid),
            self_pid,
            false,
            |_, owner| owner.to_string(),
        );
        let frontmost = select_frontmost_window(&windows).expect("frontmost window");
        assert_eq!(frontmost.window_id, 1068);
        assert!(frontmost.is_focused);

        let raw_sec = vec![
            raw_win(55, 900, "SecurityAgent", "Auth", (500, 300, 420, 240), 1000),
            raw_win(893, 24816, "微信", "微信", (280, 130, 880, 640), 0),
        ];
        let sec_windows = build_window_infos_from_raw(
            raw_sec,
            &primary_display(),
            Some(24816),
            self_pid,
            false,
            |_, owner| owner.to_string(),
        );
        let sec_frontmost = select_frontmost_window(&sec_windows).expect("security modal");
        assert_eq!(sec_frontmost.window_id, 55);
        assert!(sec_frontmost.is_focused);
    }

    #[test]
    fn hit_test_guards_ollie_hud_and_tray_but_skips_click_through_ripple() {
        let self_pid = 78068;
        let raw = vec![
            raw_win(1069, self_pid, "Ollie", "Item-0", (846, 0, 38, 24), 25),
            raw_win(1077, self_pid, "Ollie", "Ollie Computer Control", (540, 44, 360, 44), 3),
            raw_win(1078, self_pid, "Ollie", OLLIE_CLICK_RIPPLE_TITLE, (657, 623, 72, 72), 4),
            raw_win(893, 24816, "微信", "微信", (280, 130, 880, 640), 0),
        ];

        let hit_windows = build_window_infos_from_raw(
            raw,
            &primary_display(),
            Some(24816),
            self_pid,
            true,
            |_, owner| owner.to_string(),
        );
        let ids: Vec<u32> = hit_windows.iter().map(|w| w.window_id).collect();
        assert_eq!(ids, vec![1069, 1077, 893]);
    }

    #[test]
    fn recovery_needs_independent_ax_proof_for_feishu_watermarks() {
        let raw = vec![
            raw_win(10688, 6688, "飞书", "", (0, 33, 1728, 1084), 0),
            raw_win(11205, 6688, "飞书", "", (0, 33, 1728, 1084), 0),
            raw_win(10686, 6688, "飞书", "飞书", (0, 33, 1728, 1084), 0),
        ];
        let mut stack = build_window_infos_from_raw(
            raw, &primary_display(), Some(6688), 99999, true, |_, _| "com.electron.lark".into(),
        );
        let win = stack[2].clone();
        let test = |stack: &[WindowInfo], ax| matches_recovery_stack(stack, &win, 100, 100, || ax);
        assert!(test(&stack, true));
        assert!(!test(&stack, false));
        stack[1].pid = 777;
        assert!(!test(&stack, true));
        stack[1].pid = 6688;
        stack[1].title = "Confirm".into();
        assert!(!test(&stack, true));
        stack[1].title.clear();
        stack[1].width = 420;
        assert!(!test(&stack, true));
    }

    #[test]
    fn list_windows_skips_same_bounds_untitled_watermark_overlay_and_thin_strips_and_focuses_main_window() {
        let self_pid = 78068;
        let feishu_pid = 4200;
        let untitled_only_pid = 4300;
        let raw = vec![
            // Watermark overlay sitting above Feishu's titled main window with identical bounds
            raw_win(7264, feishu_pid, "飞书", "", (0, 33, 1728, 1084), 0),
            // Thin untitled helper strip for Feishu
            raw_win(187, feishu_pid, "飞书", "", (0, 0, 1728, 33), 0),
            // Legitimate smaller untitled modal/popover for Feishu (different bounds)
            raw_win(901, feishu_pid, "飞书", "", (400, 200, 500, 320), 0),
            // Real Feishu main window
            raw_win(198, feishu_pid, "飞书", "飞书", (0, 33, 1728, 1084), 0),
            // Unrelated app with only an untitled window must still be kept
            raw_win(505, untitled_only_pid, "MinimalApp", "", (100, 100, 640, 480), 0),
        ];

        let windows = build_window_infos_from_raw(
            raw,
            &primary_display(),
            Some(feishu_pid),
            self_pid,
            false,
            |_, owner| owner.to_string(),
        );
        let ids: Vec<u32> = windows.iter().map(|w| w.window_id).collect();
        assert_eq!(ids, vec![901, 198, 505]);

        let frontmost = select_frontmost_window(&windows).expect("frontmost window");
        assert_eq!(frontmost.window_id, 198);
        assert_eq!(frontmost.title, "飞书");
        assert!(frontmost.is_focused);
    }

    #[test]
    fn pointer_helpers_map_modifiers_drag_events_and_arrival_tolerance() {
        assert_eq!(
            modifier_to_cg_flag(KeyModifier::Meta),
            CGEventFlags::CGEventFlagCommand
        );
        assert_eq!(
            modifier_to_cg_flag(KeyModifier::Ctrl),
            CGEventFlags::CGEventFlagControl
        );
        assert_eq!(
            modifier_to_cg_flag(KeyModifier::Alt),
            CGEventFlags::CGEventFlagAlternate
        );
        assert_eq!(
            modifier_to_cg_flag(KeyModifier::Shift),
            CGEventFlags::CGEventFlagShift
        );

        assert_eq!(
            pointer_move_event_type(None).0 as u32,
            CGEventType::MouseMoved as u32
        );
        assert_eq!(
            pointer_move_event_type(Some(MouseButton::Left)).0 as u32,
            CGEventType::LeftMouseDragged as u32
        );
        assert_eq!(
            pointer_move_event_type(Some(MouseButton::Right)).0 as u32,
            CGEventType::RightMouseDragged as u32
        );
        assert_eq!(
            pointer_move_event_type(Some(MouseButton::Middle)).0 as u32,
            CGEventType::OtherMouseDragged as u32
        );

        assert!(cursor_within_tolerance((100, 200), (100, 200)));
        assert!(cursor_within_tolerance((102, 198), (100, 200)));
        assert!(!cursor_within_tolerance((103, 200), (100, 200)));
    }

    #[test]
    fn ascii_char_keys_bypass_tis_on_background_thread() {
        use core_graphics::event::{CGKeyCode, KeyCode};

        let samples: &[(char, CGKeyCode)] = &[
            ('a', KeyCode::ANSI_A),
            ('A', KeyCode::ANSI_A),
            ('l', KeyCode::ANSI_L),
            ('t', KeyCode::ANSI_T),
            ('w', KeyCode::ANSI_W),
            ('z', KeyCode::ANSI_Z),
            ('0', KeyCode::ANSI_0),
            ('9', KeyCode::ANSI_9),
            ('-', KeyCode::ANSI_MINUS),
            ('=', KeyCode::ANSI_EQUAL),
            ('+', KeyCode::ANSI_KEYPAD_PLUS),
            ('[', KeyCode::ANSI_LEFT_BRACKET),
            (']', KeyCode::ANSI_RIGHT_BRACKET),
            ('\\', KeyCode::ANSI_BACKSLASH),
            (';', KeyCode::ANSI_SEMICOLON),
            ('\'', KeyCode::ANSI_QUOTE),
            (',', KeyCode::ANSI_COMMA),
            ('.', KeyCode::ANSI_PERIOD),
            ('/', KeyCode::ANSI_SLASH),
            ('`', KeyCode::ANSI_GRAVE),
        ];

        // Execute on a dedicated worker thread to prove we never call HIToolbox/TIS
        // off the main thread for standard ASCII shortcut keys.
        let handle = std::thread::spawn(move || {
            assert!(!is_main_thread());

            for &(ch, expected_code) in samples {
                let mapped = map_key(KeySpec::Char(ch)).expect("map_key");
                assert_eq!(
                    mapped,
                    enigo::Key::Other(u32::from(expected_code)),
                    "char '{ch}' should map directly to ANSI keycode"
                );
                let resolved = resolve_key_for_macos(mapped).expect("resolve_key_for_macos");
                assert_eq!(resolved, mapped);
                assert_eq!(CGKeyCode::try_from(resolved), Ok(expected_code));
            }

            let space = map_key(KeySpec::Char(' ')).expect("space");
            assert_eq!(space, enigo::Key::Space);
            assert_eq!(resolve_key_for_macos(space).expect("resolve space"), space);

            // Layout-dependent / non-ANSI chars still fall back to Key::Unicode so Layer 2
            // resolves them on the macOS main queue.
            assert_eq!(
                map_key(KeySpec::Char('é')).expect("unicode fallback"),
                enigo::Key::Unicode('é')
            );
            assert_eq!(
                map_key(KeySpec::Char('?')).expect("shifted punctuation fallback"),
                enigo::Key::Unicode('?')
            );
        });

        handle.join().expect("background thread should not panic or trap");
    }

    #[test]
    fn main_queue_task_trampoline_handles_success_cancel_and_panic() {
        fn invoke<F, T>(task: MainQueueTask<F, T>)
        where
            F: FnOnce() -> T + Send + 'static,
            T: Send + 'static,
        {
            let ctx = Box::into_raw(Box::new(task)).cast::<c_void>();
            run_main_queue_task::<F, T>(ctx);
        }

        // Normal execution
        let cancelled = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::sync_channel(1);
        invoke(MainQueueTask {
            work: || 42usize,
            cancelled,
            tx,
        });
        assert_eq!(rx.recv().unwrap().unwrap(), 42usize);

        // Cancelled task must skip execution
        let ran = Arc::new(AtomicBool::new(false));
        let ran_clone = Arc::clone(&ran);
        let cancelled = Arc::new(AtomicBool::new(true));
        let (tx, rx) = mpsc::sync_channel(1);
        invoke(MainQueueTask {
            work: move || {
                ran_clone.store(true, Ordering::SeqCst);
                1usize
            },
            cancelled,
            tx,
        });
        assert!(!ran.load(Ordering::SeqCst));
        assert!(rx.try_recv().is_err());

        // Panic inside task must be caught instead of unwinding across extern "C"
        let cancelled = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::sync_channel(1);
        invoke(MainQueueTask {
            work: || -> usize { panic!("boom") },
            cancelled,
            tx,
        });
        assert!(rx.recv().unwrap().is_err());
    }

    #[test]
    fn main_queue_dispatch_times_out_cleanly_without_run_loop() {
        let handle = std::thread::spawn(|| {
            assert!(!is_main_thread());
            let err = run_on_main_queue_sync(Duration::from_millis(40), || 123usize)
                .expect_err("background thread without main run loop should time out cleanly");
            assert!(
                matches!(err, ComputerError::InputFailed(ref msg) if msg.contains("main queue")),
                "unexpected error: {err:?}"
            );
        });
        handle.join().expect("worker thread should finish cleanly");
    }

    #[test]
    fn ax_tree_collector_protects_right_column_inputs_and_buttons_from_left_column_static_text() {
        let mut collector = AxTreeCollector::new(200);
        // Simulate 240 left-column static texts + unread numeric badges
        for i in 0..240 {
            let title = if i % 4 == 0 {
                format!("{}", 10 + i)
            } else {
                format!("群聊名称 {i}")
            };
            collector.push(AccessibilityNode {
                role: "text".to_string(),
                title,
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 100,
                y: 100 + i * 20,
                width: 120,
                height: 16,
                depth: 8,
                ax_path: vec![0, i as usize],
            });
        }
        // Simulate 35 left/mid navigation buttons
        for i in 0..35 {
            collector.push(AccessibilityNode {
                role: "button".to_string(),
                title: format!("NavBtn {i}"),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 50,
                y: 50 + i * 24,
                width: 60,
                height: 24,
                depth: 8,
                ax_path: vec![1, i as usize],
            });
        }
        // Right-column composer textarea & Send button appearing AFTER 275 earlier nodes
        collector.push(AccessibilityNode {
            role: "textarea".to_string(),
            title: "沟通时请保持公开可接受".to_string(),
            value: None,
            enabled: true,
            focused: false,
            is_secure: false,
            x: 800,
            y: 900,
            width: 900,
            height: 80,
            depth: 20,
            ax_path: vec![2, 0],
        });
        collector.push(AccessibilityNode {
            role: "button".to_string(),
            title: "发送".to_string(),
            value: None,
            enabled: true,
            focused: false,
            is_secure: false,
            x: 1700,
            y: 940,
            width: 60,
            height: 30,
            depth: 20,
            ax_path: vec![2, 1],
        });

        let nodes = collector.into_nodes();
        // 80 static text cap + 35 nav buttons + 1 textarea + 1 Send button = 117 (cleanly bounded!)
        assert_eq!(nodes.len(), 117, "expected 117 kept nodes, got {}", nodes.len());
        assert!(
            nodes
                .iter()
                .any(|n| n.role == "textarea" && n.title == "沟通时请保持公开可接受"),
            "right-column composer textarea must survive 240 left-column static texts"
        );
        assert!(
            nodes
                .iter()
                .any(|n| n.role == "button" && n.title == "发送"),
            "right-column Send button must survive 240 left-column static texts"
        );
        let text_count = nodes.iter().filter(|n| n.role == "text").count();
        assert_eq!(text_count, 80, "static text must be capped at 40% (80)");

        // Even when interactive buttons alone exceed max_elements, editable + tail Send button survive
        let mut dense = AxTreeCollector::new(200);
        for i in 0..250 {
            dense.push(AccessibilityNode {
                role: "button".to_string(),
                title: format!("Btn {i}"),
                value: None,
                enabled: true,
                focused: false,
                is_secure: false,
                x: 50,
                y: 50 + i * 10,
                width: 60,
                height: 20,
                depth: 8,
                ax_path: vec![0, i as usize],
            });
        }
        dense.push(AccessibilityNode {
            role: "textarea".to_string(),
            title: "沟通时请保持公开可接受".to_string(),
            value: None,
            enabled: true,
            focused: false,
            is_secure: false,
            x: 800,
            y: 900,
            width: 900,
            height: 80,
            depth: 20,
            ax_path: vec![2, 0],
        });
        dense.push(AccessibilityNode {
            role: "button".to_string(),
            title: "发送".to_string(),
            value: None,
            enabled: true,
            focused: false,
            is_secure: false,
            x: 1700,
            y: 940,
            width: 60,
            height: 30,
            depth: 20,
            ax_path: vec![2, 1],
        });
        let dense_nodes = dense.into_nodes();
        assert!(dense_nodes.len() > 200, "expected truncation signal when > 200 buttons");
        let dense_visible = &dense_nodes[..200];
        assert!(dense_visible.iter().any(|n| n.role == "textarea"));
        assert!(dense_visible.iter().any(|n| n.title == "发送"));
    }

    #[test]
    fn reverse_dns_bundle_id_classifier_distinguishes_app_names_and_bundle_ids() {
        for bundle in [
            "com.apple.Safari",
            "com.electron.lark",
            "com.bytedance.lark",
            "com.1password.1password",
            "dev.warp.Warp-Stable",
            "io.mpv",
            "org.mozilla.firefox",
        ] {
            assert!(
                is_reverse_dns_bundle_id(bundle),
                "expected '{bundle}' to be classified as a bundle ID"
            );
        }

        for app_name in [
            "Safari",
            "Safari.app",
            "Google Chrome.app",
            "Blender 4.2",
            "Python 3.11",
            "App.2.0",
            "4.2",
            "123.abc",
            "com..empty",
            "飞书",
            "com.apple.Safari ",
        ] {
            assert!(
                !is_reverse_dns_bundle_id(app_name),
                "expected '{app_name}' NOT to be classified as a bundle ID"
            );
        }
    }
}

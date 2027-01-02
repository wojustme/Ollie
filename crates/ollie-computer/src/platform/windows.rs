//! Windows 11 x64 desktop automation backend using Win32 (`windows-sys`), `xcap`, and `enigo`.
//!
//! Includes:
//! - UIPI elevation detection (`OpenProcessToken` + `GetTokenInformation(TokenElevation)`)
//! - Top-window hit testing (`WindowFromPoint` + `GetAncestor(GA_ROOT)`)
//! - Multi-monitor / heterogeneous-DPI absolute pointer movement via `SendInput` + `MOUSEEVENTF_VIRTUALDESK`
//! - Process executable name lookup (`QueryFullProcessImageNameW`) for reliable denylist classification

use std::ffi::c_void;
use std::mem::size_of;
use std::path::Path;
use std::ptr::null_mut;
use std::time::{Duration, Instant};

use enigo::{Direction, Enigo, Keyboard, Mouse, Settings};
use parking_lot::Mutex;
use windows::core::BSTR;
use windows::Win32::Foundation::{
    HWND as WinHwnd, RPC_E_CHANGED_MODE, S_FALSE, S_OK,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    self as uia, CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationTreeWalker, IUIAutomationValuePattern, UIA_InvokePatternId, UIA_ValuePatternId,
    UIA_CONTROLTYPE_ID,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE, HWND, POINT, RECT,
};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows_sys::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetAncestor, GetCursorPos, GetForegroundWindow, GetSystemMetrics,
    GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, SetForegroundWindow,
    ShowWindow, WindowFromPoint, GA_ROOT, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE,
};

use crate::config::{
    CaptureRegion, DisplayInfo, MouseButton, PermissionKind, ScrollDirection, WindowInfo,
};
use crate::error::{ComputerError, ComputerResult};
use crate::input::KeySpec;
use crate::platform::enigo_common::{
    map_button, map_key, release_common_inputs, scroll_with_enigo,
};
use crate::platform::{PermissionStatus, PlatformBackend, RawCapture};
use crate::snapshot::{AccessibilityNode, SnapshotOptions};

const UIA_RELOOKUP_MAX_DRIFT_PX: i32 = 120;

/// RAII guard for COM initialization on the current thread.
struct ComInitGuard {
    should_uninit: bool,
}

impl ComInitGuard {
    fn enter() -> ComputerResult<Self> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            // Thread already initialized COM in another apartment (e.g., STA); safe to proceed
            // without calling CoUninitialize.
            Ok(Self {
                should_uninit: false,
            })
        } else {
            Err(ComputerError::InputFailed(format!(
                "CoInitializeEx failed for UIAutomation: 0x{:08x}",
                hr.0 as u32
            )))
        }
    }
}

impl Drop for ComInitGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub struct WindowsBackend {
    enigo: Mutex<Option<Enigo>>,
}

impl WindowsBackend {
    pub fn new() -> Self {
        Self {
            enigo: Mutex::new(None),
        }
    }

    fn with_enigo<T, F>(&self, f: F) -> ComputerResult<T>
    where
        F: FnOnce(&mut Enigo) -> ComputerResult<T>,
    {
        let mut guard = self.enigo.lock();
        if guard.is_none() {
            let settings = Settings {
                release_keys_when_dropped: true,
                open_prompt_to_get_permissions: false,
                ..Settings::default()
            };
            let instance = Enigo::new(&settings).map_err(|err| {
                ComputerError::InputFailed(format!("Failed to initialize enigo on Windows: {err}"))
            })?;
            *guard = Some(instance);
        }
        let enigo = guard.as_mut().expect("enigo initialized above");
        f(enigo)
    }
}

impl PlatformBackend for WindowsBackend {
    fn platform_name(&self) -> &'static str {
        "windows"
    }

    fn is_supported(&self) -> bool {
        true
    }

    fn check_permissions(&self) -> PermissionStatus {
        PermissionStatus {
            supported: true,
            platform: "windows",
            screen_recording_granted: true,
            accessibility_granted: true,
            needs_restart_after_grant: false,
        }
    }

    fn request_permission(&self, _kind: PermissionKind) -> ComputerResult<PermissionStatus> {
        Ok(self.check_permissions())
    }

    fn list_displays(&self) -> ComputerResult<Vec<DisplayInfo>> {
        let monitors = xcap::Monitor::all().map_err(|err| {
            ComputerError::CaptureFailed(format!("Failed to list Windows displays: {err}"))
        })?;
        let mut out = Vec::with_capacity(monitors.len());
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
                out.push(DisplayInfo {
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
        Ok(out)
    }

    fn list_windows(&self) -> ComputerResult<Vec<WindowInfo>> {
        let windows = xcap::Window::all().map_err(|err| {
            ComputerError::CaptureFailed(format!("Failed to list Windows windows: {err}"))
        })?;
        let mut out = Vec::with_capacity(windows.len());
        for w in windows {
            let is_minimized = w.is_minimized().unwrap_or(false);
            if is_minimized {
                continue;
            }
            let width = w.width().unwrap_or(0);
            let height = w.height().unwrap_or(0);
            if width < 20 || height < 20 {
                continue;
            }
            let window_id = w.id().unwrap_or(0);
            let pid = w.pid().unwrap_or(0);
            let raw_app_name = w.app_name().unwrap_or_default();
            let process_name = query_process_exe_name(pid).unwrap_or_else(|| raw_app_name.clone());
            let app_name = normalize_windows_app_name(&raw_app_name, &process_name);
            let title = w.title().unwrap_or_default();
            let hwnd = window_id as usize as HWND;
            let (x, y, width, height) = query_hwnd_bounds(hwnd)
                .filter(|&(_, _, bw, bh)| bw >= 20 && bh >= 20)
                .unwrap_or_else(|| (w.x().unwrap_or(0), w.y().unwrap_or(0), width, height));
            let display_id = w
                .current_monitor()
                .ok()
                .and_then(|m| m.id().ok())
                .or_else(|| monitor_id_for_rect(x, y, width, height));
            out.push(WindowInfo {
                window_id,
                app_name,
                process_name,
                pid,
                title,
                display_id,
                x,
                y,
                width,
                height,
                is_focused: w.is_focused().unwrap_or(false),
                is_minimized: false,
                blocked_reason: None,
            });
        }
        Ok(out)
    }

    fn frontmost_window(&self) -> ComputerResult<Option<WindowInfo>> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            return Ok(None);
        }
        Ok(window_info_from_hwnd(hwnd, true))
    }

    fn window_at_point(&self, x: i32, y: i32) -> ComputerResult<Option<WindowInfo>> {
        let hwnd = unsafe { WindowFromPoint(POINT { x, y }) };
        if hwnd.is_null() {
            return Ok(None);
        }
        let root = unsafe {
            let ancestor = GetAncestor(hwnd, GA_ROOT);
            if ancestor.is_null() {
                hwnd
            } else {
                ancestor
            }
        };
        let fg = unsafe { GetForegroundWindow() };
        Ok(window_info_from_hwnd(root, root == fg))
    }

    fn is_window_elevated(&self, window: &WindowInfo) -> ComputerResult<bool> {
        if window.pid == 0 || window.pid == std::process::id() {
            return Ok(false);
        }
        Ok(is_pid_elevated_above_self(window.pid))
    }

    fn focus_window(&self, window: &WindowInfo) -> ComputerResult<()> {
        if self.is_window_elevated(window)? {
            return Err(ComputerError::UipiElevated {
                app_name: window.app_name.clone(),
                pid: window.pid,
            });
        }
        let hwnd = window.window_id as usize as HWND;
        if hwnd.is_null() {
            return Err(ComputerError::WindowNotFound(format!(
                "Invalid HWND for window #{}",
                window.window_id
            )));
        }
        unsafe {
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            BringWindowToTop(hwnd);
            if SetForegroundWindow(hwnd) == 0 {
                // Work around Windows Foreground Lock by briefly attaching to the foreground thread.
                let fg = GetForegroundWindow();
                let fg_tid = if fg.is_null() {
                    0
                } else {
                    GetWindowThreadProcessId(fg, null_mut())
                };
                let cur_tid = GetCurrentThreadId();
                let attached = fg_tid != 0
                    && fg_tid != cur_tid
                    && AttachThreadInput(cur_tid, fg_tid, 1) != 0;
                BringWindowToTop(hwnd);
                let _ = SetForegroundWindow(hwnd);
                if attached {
                    let _ = AttachThreadInput(cur_tid, fg_tid, 0);
                }
            }
        }
        Ok(())
    }

    fn capture_display(
        &self,
        display_id: Option<u32>,
        region: Option<CaptureRegion>,
    ) -> ComputerResult<RawCapture> {
        let monitors = xcap::Monitor::all().map_err(|err| {
            ComputerError::CaptureFailed(format!("Failed to list Windows displays: {err}"))
        })?;
        let monitor = match display_id {
            Some(id) => monitors
                .into_iter()
                .find(|m| m.id().ok() == Some(id))
                .ok_or_else(|| ComputerError::CaptureFailed(format!("Display {id} not found")))?,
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
                        "Failed to capture Windows display {mon_id} region: {err}"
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
                ComputerError::CaptureFailed(format!(
                    "Failed to capture Windows display {mon_id}: {err}"
                ))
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
        let windows = xcap::Window::all().map_err(|err| {
            ComputerError::CaptureFailed(format!("Failed to list Windows windows: {err}"))
        })?;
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
            ComputerError::CaptureFailed(format!(
                "Failed to capture Windows window #{window_id}: {err}"
            ))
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
        let mut pt = POINT { x: 0, y: 0 };
        let ok = unsafe { GetCursorPos(&mut pt) };
        if ok == 0 {
            return Err(ComputerError::InputFailed(
                "GetCursorPos failed on Windows".to_string(),
            ));
        }
        Ok((pt.x, pt.y))
    }

    fn mouse_move(&self, x: i32, y: i32) -> ComputerResult<()> {
        move_mouse_virtual_desktop(x, y)
    }

    fn mouse_down(&self, button: MouseButton) -> ComputerResult<()> {
        self.with_enigo(|enigo| {
            enigo
                .button(map_button(button), Direction::Press)
                .map_err(|err| ComputerError::InputFailed(format!("mouse_down failed: {err}")))
        })
    }

    fn mouse_up(&self, button: MouseButton) -> ComputerResult<()> {
        self.with_enigo(|enigo| {
            enigo
                .button(map_button(button), Direction::Release)
                .map_err(|err| ComputerError::InputFailed(format!("mouse_up failed: {err}")))
        })
    }

    fn mouse_click(&self, x: i32, y: i32, button: MouseButton, clicks: u8) -> ComputerResult<()> {
        move_mouse_virtual_desktop(x, y)?;
        self.with_enigo(|enigo| {
            let mapped = map_button(button);
            for _ in 0..clicks.clamp(1, 3) {
                enigo
                    .button(mapped, Direction::Click)
                    .map_err(|err| ComputerError::InputFailed(format!("mouse_click failed: {err}")))?;
            }
            Ok(())
        })
    }

    fn mouse_scroll(&self, direction: ScrollDirection, amount: i32) -> ComputerResult<()> {
        self.with_enigo(|enigo| scroll_with_enigo(enigo, direction, amount))
    }

    fn key_down(&self, key: KeySpec) -> ComputerResult<()> {
        let mapped = map_key(key)?;
        self.with_enigo(|enigo| {
            enigo
                .key(mapped, Direction::Press)
                .map_err(|err| ComputerError::InputFailed(format!("key_down failed: {err}")))
        })
    }

    fn key_up(&self, key: KeySpec) -> ComputerResult<()> {
        let mapped = map_key(key)?;
        self.with_enigo(|enigo| {
            enigo
                .key(mapped, Direction::Release)
                .map_err(|err| ComputerError::InputFailed(format!("key_up failed: {err}")))
        })
    }

    fn key_tap(&self, key: KeySpec) -> ComputerResult<()> {
        let mapped = map_key(key)?;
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
        let _com = ComInitGuard::enter()?;
        let automation: IUIAutomation = unsafe {
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|err| {
                ComputerError::CaptureFailed(format!("Failed to initialize UIAutomation: {err}"))
            })?
        };
        let hwnd = WinHwnd(window.window_id as usize as *mut c_void);
        if hwnd.0.is_null() {
            return Err(ComputerError::WindowNotFound(format!(
                "Invalid HWND for window #{}",
                window.window_id
            )));
        }
        let root = unsafe { automation.ElementFromHandle(hwnd) }.map_err(|err| {
            ComputerError::WindowNotFound(format!(
                "UIAutomation ElementFromHandle failed for window #{}: {err}",
                window.window_id
            ))
        })?;
        let walker = unsafe { automation.ControlViewWalker() }.map_err(|err| {
            ComputerError::CaptureFailed(format!("UIAutomation ControlViewWalker failed: {err}"))
        })?;

        let max_elements = opts.clamped_max_elements();
        let max_depth = opts.clamped_max_depth();
        let deadline = Instant::now() + Duration::from_millis(opts.clamped_timeout_ms());

        let mut out = Vec::with_capacity(max_elements.min(256));
        let mut path = Vec::with_capacity(max_depth);
        walk_uia_children(
            &walker,
            &root,
            1,
            max_depth,
            max_elements,
            deadline,
            &mut path,
            &mut out,
        );
        Ok(out)
    }

    fn ax_perform_click(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
    ) -> ComputerResult<bool> {
        if node.ax_path.is_empty() {
            return Ok(false);
        }
        let Ok(_com) = ComInitGuard::enter() else {
            return Ok(false);
        };
        let Some(target) = resolve_uia_node(window, node) else {
            return Ok(false);
        };
        if let Ok(enabled) = unsafe { target.CurrentIsEnabled() } {
            if !enabled.as_bool() {
                return Ok(false);
            }
        }
        let Ok(invoke) =
            (unsafe { target.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) })
        else {
            return Ok(false);
        };
        Ok(unsafe { invoke.Invoke() }.is_ok())
    }

    fn ax_set_value(
        &self,
        window: &WindowInfo,
        node: &AccessibilityNode,
        text: &str,
    ) -> ComputerResult<bool> {
        if node.is_secure || node.ax_path.is_empty() {
            return Ok(false);
        }
        let Ok(_com) = ComInitGuard::enter() else {
            return Ok(false);
        };
        let Some(target) = resolve_uia_node(window, node) else {
            return Ok(false);
        };
        // Live password-field check: NEVER programmatically read or set password fields via UIA.
        if unsafe { target.CurrentIsPassword() }
            .map(|b| b.as_bool())
            .unwrap_or(false)
        {
            return Ok(false);
        }
        if let Ok(enabled) = unsafe { target.CurrentIsEnabled() } {
            if !enabled.as_bool() {
                return Ok(false);
            }
        }
        let Ok(value_pattern) =
            (unsafe { target.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) })
        else {
            return Ok(false);
        };
        if unsafe { value_pattern.CurrentIsReadOnly() }
            .map(|b| b.as_bool())
            .unwrap_or(true)
        {
            return Ok(false);
        }
        let bstr = BSTR::from(text);
        Ok(unsafe { value_pattern.SetValue(&bstr) }.is_ok())
    }
}

fn map_uia_control_type(ct: UIA_CONTROLTYPE_ID, is_password: bool) -> Option<&'static str> {
    if is_password {
        return Some("secure_textfield");
    }
    match ct {
        uia::UIA_ButtonControlTypeId => Some("button"),
        uia::UIA_EditControlTypeId => Some("textfield"),
        uia::UIA_CheckBoxControlTypeId => Some("checkbox"),
        uia::UIA_RadioButtonControlTypeId => Some("radio"),
        uia::UIA_ComboBoxControlTypeId => Some("combobox"),
        uia::UIA_MenuItemControlTypeId => Some("menuitem"),
        uia::UIA_HyperlinkControlTypeId => Some("link"),
        uia::UIA_TabItemControlTypeId => Some("tab"),
        uia::UIA_TabControlTypeId => Some("tabgroup"),
        uia::UIA_SliderControlTypeId => Some("slider"),
        uia::UIA_DataItemControlTypeId
        | uia::UIA_ListItemControlTypeId
        | uia::UIA_TreeItemControlTypeId => Some("row"),
        uia::UIA_TextControlTypeId => Some("text"),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_uia_children(
    walker: &IUIAutomationTreeWalker,
    parent: &IUIAutomationElement,
    depth: usize,
    max_depth: usize,
    max_elements: usize,
    deadline: Instant,
    path: &mut Vec<usize>,
    out: &mut Vec<AccessibilityNode>,
) {
    if depth > max_depth || out.len() > max_elements || Instant::now() >= deadline {
        return;
    }

    let mut current = unsafe { walker.GetFirstChildElement(parent) }.ok();
    let mut idx = 0usize;

    while let Some(child) = current {
        if out.len() > max_elements || Instant::now() >= deadline {
            break;
        }
        path.push(idx);

        let is_secure = unsafe { child.CurrentIsPassword() }
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let control_type = unsafe { child.CurrentControlType() }.ok();

        if let Some(norm_role) = control_type.and_then(|ct| map_uia_control_type(ct, is_secure)) {
            let rect = unsafe { child.CurrentBoundingRectangle() }.ok();
            let (x, y, width, height) = if let Some(r) = rect {
                (
                    r.left,
                    r.top,
                    r.right.saturating_sub(r.left).max(0) as u32,
                    r.bottom.saturating_sub(r.top).max(0) as u32,
                )
            } else {
                (0, 0, 0, 0)
            };
            let has_bounds = width > 0 && height > 0;
            let title = unsafe { child.CurrentName() }
                .map(|b| b.to_string())
                .unwrap_or_default();

            // Strict security: NEVER read CurrentValue when CurrentIsPassword is true.
            let value = if is_secure {
                None
            } else if matches!(norm_role, "textfield" | "combobox" | "slider") {
                unsafe { child.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
                    .ok()
                    .and_then(|vp| unsafe { vp.CurrentValue() }.ok())
                    .map(|b| b.to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            };

            let include = match norm_role {
                "text" | "row" | "tabgroup" => has_bounds && !title.trim().is_empty(),
                "menuitem" => has_bounds || !title.trim().is_empty(),
                _ => has_bounds,
            };

            if include {
                let enabled = unsafe { child.CurrentIsEnabled() }
                    .map(|b| b.as_bool())
                    .unwrap_or(true);
                let focused = unsafe { child.CurrentHasKeyboardFocus() }
                    .map(|b| b.as_bool())
                    .unwrap_or(false);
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
                out.push(node);
            }
        }

        if depth < max_depth && out.len() <= max_elements && Instant::now() < deadline {
            walk_uia_children(
                walker,
                &child,
                depth + 1,
                max_depth,
                max_elements,
                deadline,
                path,
                out,
            );
        }

        path.pop();
        idx += 1;
        current = unsafe { walker.GetNextSiblingElement(&child) }.ok();
    }
}

fn resolve_uia_node(window: &WindowInfo, node: &AccessibilityNode) -> Option<IUIAutomationElement> {
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
    let hwnd = WinHwnd(window.window_id as usize as *mut c_void);
    if hwnd.0.is_null() {
        return None;
    }
    let mut current = unsafe { automation.ElementFromHandle(hwnd) }.ok()?;
    let walker = unsafe { automation.ControlViewWalker() }.ok()?;

    for &target_idx in &node.ax_path {
        let mut child = unsafe { walker.GetFirstChildElement(&current) }.ok()?;
        for _ in 0..target_idx {
            child = unsafe { walker.GetNextSiblingElement(&child) }.ok()?;
        }
        current = child;
    }

    // Sanity check control type & bounding box before silent UIA invocation.
    let live_secure = unsafe { current.CurrentIsPassword() }
        .map(|b| b.as_bool())
        .unwrap_or(false);
    if let Ok(ct) = unsafe { current.CurrentControlType() } {
        if let Some(mapped) = map_uia_control_type(ct, live_secure) {
            if !node.role.is_empty() && mapped != node.role {
                return None;
            }
        }
    }
    if node.width > 0 && node.height > 0 {
        if let Ok(r) = unsafe { current.CurrentBoundingRectangle() } {
            let lw = r.right.saturating_sub(r.left).max(0) as u32;
            let lh = r.bottom.saturating_sub(r.top).max(0) as u32;
            let live_cx = r.left.saturating_add((lw / 2) as i32);
            let live_cy = r.top.saturating_add((lh / 2) as i32);
            if (live_cx - node.center_x()).abs() > UIA_RELOOKUP_MAX_DRIFT_PX
                || (live_cy - node.center_y()).abs() > UIA_RELOOKUP_MAX_DRIFT_PX
            {
                return None;
            }
        }
    }

    Some(current)
}

/// Move pointer across the entire Windows virtual desktop (including negative multi-monitor offsets
/// and heterogeneous DPI displays) using `SendInput` + `MOUSEEVENTF_VIRTUALDESK`.
fn move_mouse_virtual_desktop(x: i32, y: i32) -> ComputerResult<()> {
    let v_x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let v_y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let v_w = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let v_h = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };

    if v_w <= 1 || v_h <= 1 {
        return Err(ComputerError::InputFailed(
            "Windows virtual screen dimensions unavailable".to_string(),
        ));
    }

    let denom_x = i64::from(v_w - 1);
    let denom_y = i64::from(v_h - 1);
    let norm_x = (((i64::from(x) - i64::from(v_x)) * 65535 + denom_x / 2) / denom_x)
        .clamp(0, 65535) as i32;
    let norm_y = (((i64::from(y) - i64::from(v_y)) * 65535 + denom_y / 2) / denom_y)
        .clamp(0, 65535) as i32;

    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: norm_x,
                dy: norm_y,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    let sent = unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) };
    if sent != 1 {
        return Err(ComputerError::InputFailed(
            "SendInput failed to move Windows cursor".to_string(),
        ));
    }
    Ok(())
}

fn is_handle_elevated(process_handle: HANDLE) -> Option<bool> {
    let mut token: HANDLE = null_mut();
    let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return None;
    }
    let _token_guard = HandleGuard(token);

    let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 0 };
    let mut returned_len = 0u32;
    let info_ok = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            (&mut elevation as *mut TOKEN_ELEVATION).cast::<c_void>(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned_len,
        )
    };
    if info_ok == 0 {
        return None;
    }
    Some(elevation.TokenIsElevated != 0)
}

/// Returns `true` when target `pid` is elevated while Ollie itself is running non-elevated (UIPI blocked).
fn is_pid_elevated_above_self(pid: u32) -> bool {
    let self_elevated = is_handle_elevated(unsafe { GetCurrentProcess() }).unwrap_or(false);
    if self_elevated {
        return false;
    }

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        let err = unsafe { GetLastError() };
        return err == ERROR_ACCESS_DENIED;
    }
    let _proc_guard = HandleGuard(handle);

    match is_handle_elevated(handle) {
        Some(elevated) => elevated,
        None => unsafe { GetLastError() == ERROR_ACCESS_DENIED },
    }
}

fn query_process_exe_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let _guard = HandleGuard(handle);

    let mut buf = [0u16; 1024];
    let mut size = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) };
    if ok == 0 || size == 0 {
        return None;
    }
    let full = String::from_utf16_lossy(&buf[..size as usize]);
    let base = Path::new(&full)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&full)
        .to_string();
    if base.is_empty() {
        None
    } else {
        Some(base)
    }
}

fn exe_stem(name: &str) -> String {
    let trimmed = name.trim();
    trimmed
        .strip_suffix(".exe")
        .or_else(|| trimmed.strip_suffix(".EXE"))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

fn normalize_windows_app_name(raw_app_name: &str, process_name: &str) -> String {
    let stem = exe_stem(process_name);
    if !stem.is_empty() {
        stem
    } else {
        raw_app_name.trim().to_string()
    }
}

fn query_hwnd_bounds(hwnd: HWND) -> Option<(i32, i32, u32, u32)> {
    if hwnd.is_null() {
        return None;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let dwm_hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&mut rect as *mut RECT).cast::<c_void>(),
            size_of::<RECT>() as u32,
        )
    };
    if dwm_hr != 0 {
        let ok = unsafe { GetWindowRect(hwnd, &mut rect) };
        if ok == 0 {
            return None;
        }
    }
    let width = rect.right.saturating_sub(rect.left).max(0) as u32;
    let height = rect.bottom.saturating_sub(rect.top).max(0) as u32;
    Some((rect.left, rect.top, width, height))
}

fn monitor_id_for_rect(x: i32, y: i32, width: u32, height: u32) -> Option<u32> {
    let cx = i64::from(x) + i64::from(width / 2);
    let cy = i64::from(y) + i64::from(height / 2);
    let monitors = xcap::Monitor::all().ok()?;
    monitors.into_iter().find_map(|m| {
        let mx = i64::from(m.x().ok()?);
        let my = i64::from(m.y().ok()?);
        let mw = i64::from(m.width().ok()?);
        let mh = i64::from(m.height().ok()?);
        if cx >= mx && cx < mx + mw && cy >= my && cy < my + mh {
            m.id().ok()
        } else {
            None
        }
    })
}

fn window_info_from_hwnd(hwnd: HWND, is_focused: bool) -> Option<WindowInfo> {
    if hwnd.is_null() {
        return None;
    }
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
    }

    let mut title_buf = [0u16; 512];
    let title_len = unsafe { GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32) };
    let title = if title_len > 0 {
        String::from_utf16_lossy(&title_buf[..title_len as usize])
    } else {
        String::new()
    };

    let (x, y, width, height) = query_hwnd_bounds(hwnd).unwrap_or((0, 0, 0, 0));
    let process_name = query_process_exe_name(pid).unwrap_or_default();
    let app_name = normalize_windows_app_name("", &process_name);
    let display_id = monitor_id_for_rect(x, y, width, height);

    Some(WindowInfo {
        window_id: hwnd as usize as u32,
        app_name,
        process_name,
        pid,
        title,
        display_id,
        x,
        y,
        width,
        height,
        is_focused,
        is_minimized: unsafe { IsIconic(hwnd) != 0 },
        blocked_reason: None,
    })
}

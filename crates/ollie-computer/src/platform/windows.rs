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

use enigo::{Direction, Enigo, Keyboard, Mouse, Settings};
use parking_lot::Mutex;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE, HWND, POINT, RECT,
};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_QUERY_LIMITED_INFORMATION,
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
            let app_name = w.app_name().unwrap_or_default();
            let process_name = query_process_exe_name(pid).unwrap_or_else(|| app_name.clone());
            let title = w.title().unwrap_or_default();
            let display_id = w.current_monitor().ok().and_then(|m| m.id().ok());
            out.push(WindowInfo {
                window_id,
                app_name,
                process_name,
                pid,
                title,
                display_id,
                x: w.x().unwrap_or(0),
                y: w.y().unwrap_or(0),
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
            let _ = SetForegroundWindow(hwnd);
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
        unsafe {
            GetWindowRect(hwnd, &mut rect);
        }
    }

    let width = rect.right.saturating_sub(rect.left).max(0) as u32;
    let height = rect.bottom.saturating_sub(rect.top).max(0) as u32;
    let process_name = query_process_exe_name(pid).unwrap_or_default();
    let app_name = process_name
        .strip_suffix(".exe")
        .or_else(|| process_name.strip_suffix(".EXE"))
        .unwrap_or(&process_name)
        .to_string();

    Some(WindowInfo {
        window_id: hwnd as usize as u32,
        app_name,
        process_name,
        pid,
        title,
        display_id: None,
        x: rect.left,
        y: rect.top,
        width,
        height,
        is_focused,
        is_minimized: unsafe { IsIconic(hwnd) != 0 },
        blocked_reason: None,
    })
}

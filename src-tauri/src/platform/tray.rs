//! Native Tauri v2 System Tray icon, bilingual dynamic status summary, keep-awake toggle, and window focus.

use ollie_core::KeepAwakeMode;
use parking_lot::Mutex;
use std::sync::Arc;
use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::engine::OllieEngine;

const TRAY_ID: &str = "ollie-tray";
const MENU_SHOW_ID: &str = "tray_show";
const MENU_NEW_CHAT_ID: &str = "tray_new_chat";
const MENU_APPROVALS_ID: &str = "tray_approvals";
const MENU_STATUS_ID: &str = "tray_status";
const MENU_KEEP_AWAKE_ID: &str = "tray_keep_awake";
const MENU_EMERGENCY_STOP_ID: &str = "tray_emergency_stop";
const MENU_QUIT_ID: &str = "tray_quit";

#[derive(Clone, Copy)]
struct TraySnapshot {
    running_turns: usize,
    pending_approvals: usize,
    mode: KeepAwakeMode,
    active: bool,
}

/// Live handle to system tray menu items so the engine can update status, locale & keep-awake labels dynamically.
pub struct TrayController {
    app_handle: AppHandle<Wry>,
    show_item: MenuItem<Wry>,
    new_chat_item: MenuItem<Wry>,
    approvals_item: MenuItem<Wry>,
    status_item: MenuItem<Wry>,
    keep_awake_item: MenuItem<Wry>,
    emergency_stop_item: MenuItem<Wry>,
    quit_item: MenuItem<Wry>,
    locale: Mutex<String>,
    snapshot: Mutex<TraySnapshot>,
}

impl TrayController {
    /// Update the dynamic status summary, keep-awake toggle label, and tray tooltip.
    pub fn update(
        &self,
        running_turns: usize,
        pending_approvals: usize,
        mode: KeepAwakeMode,
        active: bool,
    ) {
        let snap = TraySnapshot {
            running_turns,
            pending_approvals,
            mode,
            active,
        };
        *self.snapshot.lock() = snap;
        self.render(snap, &self.locale.lock());
    }

    /// Re-render tray labels immediately when the user switches UI language.
    pub fn set_locale(&self, locale: &str) {
        {
            let mut guard = self.locale.lock();
            if guard.as_str() == locale {
                return;
            }
            locale.clone_into(&mut guard);
        }
        let snap = *self.snapshot.lock();
        self.render(snap, locale);
    }

    fn render(&self, snap: TraySnapshot, locale: &str) {
        let zh = locale.starts_with("zh");
        let show_label = if zh { "显示 Ollie" } else { "Show Ollie" };
        let new_chat_label = if zh { "新建对话" } else { "New Chat" };
        let approvals_label = if snap.pending_approvals > 0 {
            if zh {
                format!("查看待处理 ({})", snap.pending_approvals)
            } else {
                format!("Review Approvals ({})", snap.pending_approvals)
            }
        } else if zh {
            "审批与提问".to_string()
        } else {
            "Approvals & Questions".to_string()
        };
        let stop_label = if zh {
            "急停桌面操控"
        } else {
            "Emergency Stop Computer-Use"
        };
        let quit_label = if zh { "退出 Ollie" } else { "Quit Ollie" };
        let status_label = format_tray_status_localized(
            snap.running_turns,
            snap.pending_approvals,
            locale,
        );
        let keep_awake_label =
            format_keep_awake_label_localized(snap.mode, snap.active, locale);
        let _ = self.show_item.set_text(show_label);
        let _ = self.new_chat_item.set_text(new_chat_label);
        let _ = self.approvals_item.set_text(&approvals_label);
        let _ = self.status_item.set_text(&status_label);
        let _ = self.keep_awake_item.set_text(&keep_awake_label);
        let _ = self.emergency_stop_item.set_text(stop_label);
        let _ = self.quit_item.set_text(quit_label);
        if let Some(tray) = self.app_handle.tray_by_id(TRAY_ID) {
            let tooltip = format!("Ollie — {status_label}");
            let _ = tray.set_tooltip(Some(&tooltip));
        }
    }
}

/// Format the concise running/approval status summary for tray menu and tooltip.
pub fn format_tray_status(running_turns: usize, pending_approvals: usize) -> String {
    format!("Running: {running_turns} | Approvals: {pending_approvals}")
}

pub fn format_tray_status_localized(
    running_turns: usize,
    pending_approvals: usize,
    locale: &str,
) -> String {
    if locale.starts_with("zh") {
        format!("运行中: {running_turns} | 待处理: {pending_approvals}")
    } else {
        format_tray_status(running_turns, pending_approvals)
    }
}

/// Format the keep-awake menu item label.
pub fn format_keep_awake_label(mode: KeepAwakeMode, active: bool) -> String {
    let mode_str = match mode {
        KeepAwakeMode::Auto => "Auto",
        KeepAwakeMode::On => "On",
        KeepAwakeMode::Off => "Off",
    };
    let state_str = if active { "Active" } else { "Idle" };
    format!("Keep Awake: {mode_str} ({state_str})")
}

pub fn format_keep_awake_label_localized(
    mode: KeepAwakeMode,
    active: bool,
    locale: &str,
) -> String {
    if locale.starts_with("zh") {
        let mode_str = match mode {
            KeepAwakeMode::Auto => "自动",
            KeepAwakeMode::On => "常开",
            KeepAwakeMode::Off => "关闭",
        };
        let state_str = if active { "生效中" } else { "空闲" };
        format!("防休眠: {mode_str}（{state_str}）")
    } else {
        format_keep_awake_label(mode, active)
    }
}

/// Cycle `KeepAwakeMode` on tray menu click (`Auto -> On -> Off -> Auto`).
pub fn next_keep_awake_mode(mode: KeepAwakeMode) -> KeepAwakeMode {
    match mode {
        KeepAwakeMode::Auto => KeepAwakeMode::On,
        KeepAwakeMode::On => KeepAwakeMode::Off,
        KeepAwakeMode::Off => KeepAwakeMode::Auto,
    }
}

/// Reveal, unminimize, and focus the primary `"main"` desktop window.
pub fn show_main_window(app: &AppHandle<Wry>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Build and attach Ollie's native system tray icon and menu.
pub fn setup_tray(
    app: &AppHandle<Wry>,
    engine: Arc<OllieEngine>,
    initial_locale: &str,
) -> tauri::Result<TrayController> {
    let initial_mode = engine.keep_awake_mode();
    let initial_active = engine.keep_awake_active();
    let zh = initial_locale.starts_with("zh");

    let show_item = MenuItem::with_id(
        app,
        MENU_SHOW_ID,
        if zh { "显示 Ollie" } else { "Show Ollie" },
        true,
        None::<&str>,
    )?;
    let new_chat_item = MenuItem::with_id(
        app,
        MENU_NEW_CHAT_ID,
        if zh { "新建对话" } else { "New Chat" },
        true,
        None::<&str>,
    )?;
    let approvals_item = MenuItem::with_id(
        app,
        MENU_APPROVALS_ID,
        if zh { "审批与提问" } else { "Approvals & Questions" },
        true,
        None::<&str>,
    )?;
    let status_item = MenuItem::with_id(
        app,
        MENU_STATUS_ID,
        format_tray_status_localized(0, 0, initial_locale),
        false,
        None::<&str>,
    )?;
    let keep_awake_item = MenuItem::with_id(
        app,
        MENU_KEEP_AWAKE_ID,
        format_keep_awake_label_localized(initial_mode, initial_active, initial_locale),
        true,
        None::<&str>,
    )?;
    let emergency_stop_item = MenuItem::with_id(
        app,
        MENU_EMERGENCY_STOP_ID,
        if zh {
            "急停桌面操控"
        } else {
            "Emergency Stop Computer-Use"
        },
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(
        app,
        MENU_QUIT_ID,
        if zh { "退出 Ollie" } else { "Quit Ollie" },
        true,
        None::<&str>,
    )?;

    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &show_item,
            &new_chat_item,
            &approvals_item,
            &sep1,
            &status_item,
            &keep_awake_item,
            &emergency_stop_item,
            &sep2,
            &quit_item,
        ])
        .build()?;

    let engine_menu = Arc::clone(&engine);
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(format!(
            "Ollie — {}",
            format_tray_status_localized(0, 0, initial_locale)
        ))
        .show_menu_on_left_click(false)
        .on_menu_event(move |app_handle, event| match event.id().as_ref() {
            MENU_SHOW_ID => show_main_window(app_handle),
            MENU_NEW_CHAT_ID => {
                show_main_window(app_handle);
                let _ = app_handle.emit("ollie://menu", "new_chat");
            }
            MENU_APPROVALS_ID => {
                show_main_window(app_handle);
                let _ = app_handle.emit("ollie://menu", "approvals");
            }
            MENU_KEEP_AWAKE_ID => {
                let next = next_keep_awake_mode(engine_menu.keep_awake_mode());
                let _ = engine_menu.set_keep_awake_mode(next);
            }
            MENU_EMERGENCY_STOP_ID => {
                let _ = engine_menu.emergency_stop_computer();
            }
            MENU_QUIT_ID => {
                engine_menu.mark_quitting();
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;

    Ok(TrayController {
        app_handle: app.clone(),
        show_item,
        new_chat_item,
        approvals_item,
        status_item,
        keep_awake_item,
        emergency_stop_item,
        quit_item,
        locale: Mutex::new(initial_locale.to_string()),
        snapshot: Mutex::new(TraySnapshot {
            running_turns: 0,
            pending_approvals: 0,
            mode: initial_mode,
            active: initial_active,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_formatting_and_mode_cycle() {
        assert_eq!(format_tray_status(2, 1), "Running: 2 | Approvals: 1");
        assert_eq!(
            format_keep_awake_label(KeepAwakeMode::Auto, true),
            "Keep Awake: Auto (Active)"
        );
        assert_eq!(next_keep_awake_mode(KeepAwakeMode::Auto), KeepAwakeMode::On);
        assert_eq!(next_keep_awake_mode(KeepAwakeMode::On), KeepAwakeMode::Off);
        assert_eq!(next_keep_awake_mode(KeepAwakeMode::Off), KeepAwakeMode::Auto);
    }
}

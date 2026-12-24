//! Native Tauri v2 System Tray icon, dynamic status summary, keep-awake toggle, and window focus.

use ollie_core::KeepAwakeMode;
use std::sync::Arc;
use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::engine::OllieEngine;

const TRAY_ID: &str = "ollie-tray";
const MENU_SHOW_ID: &str = "tray_show";
const MENU_STATUS_ID: &str = "tray_status";
const MENU_KEEP_AWAKE_ID: &str = "tray_keep_awake";
const MENU_QUIT_ID: &str = "tray_quit";

/// Live handle to system tray menu items so the engine can update status & keep-awake labels dynamically.
pub struct TrayController {
    app_handle: AppHandle<Wry>,
    status_item: MenuItem<Wry>,
    keep_awake_item: MenuItem<Wry>,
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
        let status_label = format_tray_status(running_turns, pending_approvals);
        let keep_awake_label = format_keep_awake_label(mode, active);
        let _ = self.status_item.set_text(&status_label);
        let _ = self.keep_awake_item.set_text(&keep_awake_label);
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
) -> tauri::Result<TrayController> {
    let initial_mode = engine.keep_awake_mode();
    let initial_active = engine.keep_awake_active();

    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, "Show Ollie", true, None::<&str>)?;
    let status_item = MenuItem::with_id(
        app,
        MENU_STATUS_ID,
        format_tray_status(0, 0),
        false,
        None::<&str>,
    )?;
    let keep_awake_item = MenuItem::with_id(
        app,
        MENU_KEEP_AWAKE_ID,
        format_keep_awake_label(initial_mode, initial_active),
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "Quit Ollie", true, None::<&str>)?;

    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &show_item,
            &sep1,
            &status_item,
            &keep_awake_item,
            &sep2,
            &quit_item,
        ])
        .build()?;

    let engine_menu = Arc::clone(&engine);
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Ollie — Running: 0 | Approvals: 0")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app_handle, event| match event.id().as_ref() {
            MENU_SHOW_ID => show_main_window(app_handle),
            MENU_KEEP_AWAKE_ID => {
                let next = next_keep_awake_mode(engine_menu.keep_awake_mode());
                let _ = engine_menu.set_keep_awake_mode(next);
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
        status_item,
        keep_awake_item,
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

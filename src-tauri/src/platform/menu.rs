//! Native macOS Application Menu bar wiring (`File`, `Edit`, `View`, `Window`)
//! that forwards workspace shortcuts cleanly to the frontend via `ollie://menu`.

#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use tauri::{
    menu::{MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder},
    AppHandle, Emitter, Wry,
};

#[cfg(target_os = "macos")]
const MENU_EVENT: &str = "ollie://menu";

#[cfg(target_os = "macos")]
static MENU_HANDLER_REGISTERED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub fn update_app_menu_locale(app: &AppHandle<Wry>, locale: &str) -> tauri::Result<()> {
    setup_app_menu(app, locale)
}

#[cfg(target_os = "macos")]
pub fn setup_app_menu(app: &AppHandle<Wry>, locale: &str) -> tauri::Result<()> {
    let zh = locale.starts_with("zh");

    let settings_item = MenuItem::with_id(
        app,
        "menu_settings",
        if zh { "应用设置…" } else { "Settings…" },
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let app_submenu = SubmenuBuilder::new(app, "Ollie")
        .item(&PredefinedMenuItem::about(app, None, None)?)
        .separator()
        .item(&settings_item)
        .separator()
        .item(&PredefinedMenuItem::services(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;

    let new_chat = MenuItem::with_id(
        app,
        "menu_new_chat",
        if zh { "新建对话" } else { "New Chat" },
        true,
        Some("CmdOrCtrl+N"),
    )?;
    let new_project = MenuItem::with_id(
        app,
        "menu_new_project",
        if zh { "新建项目…" } else { "New Project…" },
        true,
        None::<&str>,
    )?;
    let file_submenu = SubmenuBuilder::new(app, if zh { "文件" } else { "File" })
        .item(&new_chat)
        .item(&new_project)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, if zh { "编辑" } else { "Edit" })
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let toggle_sidebar = MenuItem::with_id(
        app,
        "menu_toggle_sidebar",
        if zh { "展开/收起侧边栏" } else { "Toggle Sidebar" },
        true,
        None::<&str>,
    )?;
    let toggle_diff = MenuItem::with_id(
        app,
        "menu_toggle_diff",
        if zh { "展开/收起变更分栏" } else { "Toggle Split Diff" },
        true,
        Some("CmdOrCtrl+D"),
    )?;
    let search = MenuItem::with_id(
        app,
        "menu_search",
        if zh { "全局搜索…" } else { "Search Threads…" },
        true,
        Some("CmdOrCtrl+Shift+F"),
    )?;
    let command_palette = MenuItem::with_id(
        app,
        "menu_command_palette",
        if zh { "命令面板…" } else { "Command Palette…" },
        true,
        Some("CmdOrCtrl+K"),
    )?;
    let view_submenu = SubmenuBuilder::new(app, if zh { "视图" } else { "View" })
        .item(&toggle_sidebar)
        .item(&toggle_diff)
        .separator()
        .item(&search)
        .item(&command_palette)
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, None)?)
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, if zh { "窗口" } else { "Window" })
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
        ])
        .build()?;

    app.set_menu(menu)?;
    if !MENU_HANDLER_REGISTERED.swap(true, Ordering::SeqCst) {
        app.on_menu_event(|app_handle, event| {
            let action = match event.id().as_ref() {
                "menu_settings" => Some("settings"),
                "menu_new_chat" => Some("new_chat"),
                "menu_new_project" => Some("new_project"),
                "menu_toggle_sidebar" => Some("toggle_sidebar"),
                "menu_toggle_diff" => Some("toggle_diff"),
                "menu_search" => Some("search"),
                "menu_command_palette" => Some("command_palette"),
                _ => None,
            };
            if let Some(action) = action {
                crate::platform::tray::show_main_window(app_handle);
                let _ = app_handle.emit(MENU_EVENT, action);
            }
        });
    }

    Ok(())
}

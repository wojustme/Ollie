//! Native OS action IPC commands (IDE launch and file manager reveal).

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn open_in_ide(
    engine: State<'_, Arc<OllieEngine>>,
    path: String,
    ide_id: Option<String>,
) -> Result<(), IpcError> {
    engine
        .open_in_ide(&path, ide_id.as_deref())
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn reveal_in_file_manager(
    engine: State<'_, Arc<OllieEngine>>,
    path: String,
) -> Result<(), IpcError> {
    engine.reveal_in_file_manager(&path).map_err(err_to_ipc)
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), IpcError> {
    let trimmed = url.trim();
    if trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
    {
        return Err(IpcError::invalid_input("Only valid http:// or https:// URLs can be opened"));
    }
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("/usr/bin/open");
        c.arg(trimmed);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler")
            .arg(trimmed)
            .creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(trimmed);
        c
    };
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to open browser: {e}"))?;
    Ok(())
}

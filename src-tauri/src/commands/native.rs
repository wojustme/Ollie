//! Native OS action IPC commands (IDE launch and file manager reveal).

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn open_in_ide(
    engine: State<'_, Arc<OllieEngine>>,
    path: String,
    ide_id: Option<String>,
) -> Result<(), String> {
    engine
        .open_in_ide(&path, ide_id.as_deref())
        .map_err(err_to_string)
}

#[tauri::command]
pub fn reveal_in_file_manager(
    engine: State<'_, Arc<OllieEngine>>,
    path: String,
) -> Result<(), String> {
    engine.reveal_in_file_manager(&path).map_err(err_to_string)
}

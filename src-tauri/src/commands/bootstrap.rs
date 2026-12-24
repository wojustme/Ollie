//! Bootstrap, settings, and keep-awake IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{AppSettings, BootstrapState, KeepAwakeMode};
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeStatus {
    pub active: bool,
    pub mode: KeepAwakeMode,
}

#[tauri::command]
pub fn bootstrap_state(engine: State<'_, Arc<OllieEngine>>) -> Result<BootstrapState, String> {
    engine.bootstrap_state().map_err(err_to_string)
}

#[tauri::command]
pub fn update_settings(
    engine: State<'_, Arc<OllieEngine>>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    engine.update_settings(settings).map_err(err_to_string)
}

#[tauri::command]
pub fn set_keep_awake_mode(
    engine: State<'_, Arc<OllieEngine>>,
    mode: KeepAwakeMode,
) -> Result<KeepAwakeStatus, String> {
    let (active, mode) = engine.set_keep_awake_mode(mode).map_err(err_to_string)?;
    Ok(KeepAwakeStatus { active, mode })
}

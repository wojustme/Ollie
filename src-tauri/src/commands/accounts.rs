//! BYOS isolated account pool and login terminal IPC commands.

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::{ByosAccount, CreateAccountInput};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn create_account(
    engine: State<'_, Arc<OllieEngine>>,
    input: CreateAccountInput,
) -> Result<ByosAccount, IpcError> {
    engine.create_account(input).map_err(err_to_ipc)
}

#[tauri::command]
pub fn update_account(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
    label: Option<String>,
    priority: Option<i32>,
    enabled: Option<bool>,
) -> Result<ByosAccount, IpcError> {
    engine
        .update_account(&account_id, label, priority, enabled)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn clear_account_cooldown(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<ByosAccount, IpcError> {
    engine
        .clear_account_cooldown(&account_id)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn delete_account(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<(), IpcError> {
    engine.delete_account(&account_id).map_err(err_to_ipc)
}

#[tauri::command]
pub fn launch_account_login_terminal(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<(), IpcError> {
    engine
        .launch_account_login_terminal(&account_id)
        .map_err(err_to_ipc)
}

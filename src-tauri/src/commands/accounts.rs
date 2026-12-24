//! BYOS isolated account pool and login terminal IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{ByosAccount, CreateAccountInput};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn create_account(
    engine: State<'_, Arc<OllieEngine>>,
    input: CreateAccountInput,
) -> Result<ByosAccount, String> {
    engine.create_account(input).map_err(err_to_string)
}

#[tauri::command]
pub fn update_account(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
    label: Option<String>,
    priority: Option<i32>,
    enabled: Option<bool>,
) -> Result<ByosAccount, String> {
    engine
        .update_account(&account_id, label, priority, enabled)
        .map_err(err_to_string)
}

#[tauri::command]
pub fn clear_account_cooldown(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<ByosAccount, String> {
    engine
        .clear_account_cooldown(&account_id)
        .map_err(err_to_string)
}

#[tauri::command]
pub fn delete_account(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<(), String> {
    engine.delete_account(&account_id).map_err(err_to_string)
}

#[tauri::command]
pub fn launch_account_login_terminal(
    engine: State<'_, Arc<OllieEngine>>,
    account_id: String,
) -> Result<(), String> {
    engine
        .launch_account_login_terminal(&account_id)
        .map_err(err_to_string)
}

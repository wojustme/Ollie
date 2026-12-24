//! Agent Doctor and custom CLI agent registry IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{AgentDoctorItem, CustomAgentConfig};
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub async fn run_agent_doctor(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<Vec<AgentDoctorItem>, String> {
    Ok(engine.run_agent_doctor().await)
}

#[tauri::command]
pub fn upsert_custom_agent(
    engine: State<'_, Arc<OllieEngine>>,
    config: CustomAgentConfig,
) -> Result<CustomAgentConfig, String> {
    engine.upsert_custom_agent(config).map_err(err_to_string)
}

#[tauri::command]
pub fn delete_custom_agent(
    engine: State<'_, Arc<OllieEngine>>,
    agent_id: String,
) -> Result<(), String> {
    engine
        .delete_custom_agent(&agent_id)
        .map_err(err_to_string)
}

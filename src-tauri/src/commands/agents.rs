//! Agent Doctor and custom CLI agent registry IPC commands.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{
    AgentDoctorItem, AgentModelDescriptor, BrowserDoctorStatus, ChromeExtensionCheckReport,
    CurrentChromeStatus, CustomAgentConfig,
};
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshAgentModelsResponse {
    pub agent_id: String,
    pub models: Vec<AgentModelDescriptor>,
    pub supported_efforts: Vec<String>,
    pub supported_speeds: Vec<String>,
    pub live: bool,
}

#[tauri::command]
pub async fn run_agent_doctor(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<Vec<AgentDoctorItem>, String> {
    Ok(engine.run_agent_doctor().await)
}

#[tauri::command]
pub async fn refresh_agent_models(
    engine: State<'_, Arc<OllieEngine>>,
    agent_id: String,
    force: Option<bool>,
) -> Result<RefreshAgentModelsResponse, String> {
    let res = engine
        .refresh_agent_models(&agent_id, force.unwrap_or(false))
        .await
        .map_err(err_to_string)?;
    Ok(RefreshAgentModelsResponse {
        agent_id,
        models: res.models,
        supported_efforts: res.supported_efforts,
        supported_speeds: res.supported_speeds,
        live: res.live,
    })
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

#[tauri::command]
pub async fn probe_browser_doctor(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<BrowserDoctorStatus, String> {
    engine.probe_browser_doctor().await.map_err(err_to_string)
}

#[tauri::command]
pub async fn close_managed_browser(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<BrowserDoctorStatus, String> {
    engine.close_managed_browser().await.map_err(err_to_string)
}

#[tauri::command]
pub async fn connect_current_chrome(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<CurrentChromeStatus, String> {
    engine.connect_current_chrome().await.map_err(err_to_string)
}

#[tauri::command]
pub async fn current_chrome_status(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<CurrentChromeStatus, String> {
    engine.current_chrome_status().await.map_err(err_to_string)
}

#[tauri::command]
pub async fn select_chrome_tab(
    engine: State<'_, Arc<OllieEngine>>,
    target_id: Option<String>,
) -> Result<CurrentChromeStatus, String> {
    engine.select_chrome_tab(target_id).await.map_err(err_to_string)
}

#[tauri::command]
pub fn disconnect_current_chrome(engine: State<'_, Arc<OllieEngine>>) -> CurrentChromeStatus {
    engine.disconnect_current_chrome()
}

#[tauri::command]
pub async fn reconnect_chrome_extension(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<CurrentChromeStatus, String> {
    engine
        .reconnect_chrome_extension()
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub fn prepare_chrome_extension_dir(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<String, String> {
    engine
        .prepare_chrome_extension_dir()
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn check_chrome_extension(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ChromeExtensionCheckReport, String> {
    engine.check_chrome_extension().await.map_err(err_to_string)
}

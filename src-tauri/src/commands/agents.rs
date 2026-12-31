//! Agent Doctor and custom CLI agent registry IPC commands.

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::{
    AgentDoctorItem, AgentModelDescriptor, BrowserDoctorStatus, ChromeExtensionCheckReport,
    CurrentChromeStatus, CustomAgentConfig,
};
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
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
) -> Result<Vec<AgentDoctorItem>, IpcError> {
    Ok(engine.run_agent_doctor().await)
}

#[tauri::command]
pub async fn refresh_agent_models(
    engine: State<'_, Arc<OllieEngine>>,
    agent_id: String,
    force: Option<bool>,
) -> Result<RefreshAgentModelsResponse, IpcError> {
    let res = engine
        .refresh_agent_models(&agent_id, force.unwrap_or(false))
        .await
        .map_err(err_to_ipc)?;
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
) -> Result<CustomAgentConfig, IpcError> {
    engine.upsert_custom_agent(config).map_err(err_to_ipc)
}

#[tauri::command]
pub fn delete_custom_agent(
    engine: State<'_, Arc<OllieEngine>>,
    agent_id: String,
) -> Result<(), IpcError> {
    engine
        .delete_custom_agent(&agent_id)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn probe_browser_doctor(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<BrowserDoctorStatus, IpcError> {
    engine.probe_browser_doctor().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn close_managed_browser(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<BrowserDoctorStatus, IpcError> {
    engine.close_managed_browser().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn connect_current_chrome(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<CurrentChromeStatus, IpcError> {
    engine.connect_current_chrome().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn current_chrome_status(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<CurrentChromeStatus, IpcError> {
    engine.current_chrome_status().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn select_chrome_tab(
    engine: State<'_, Arc<OllieEngine>>,
    target_id: Option<String>,
) -> Result<CurrentChromeStatus, IpcError> {
    engine.select_chrome_tab(target_id).await.map_err(err_to_ipc)
}

#[tauri::command]
pub fn disconnect_current_chrome(engine: State<'_, Arc<OllieEngine>>) -> CurrentChromeStatus {
    engine.disconnect_current_chrome()
}

#[tauri::command]
pub async fn reconnect_chrome_extension(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<CurrentChromeStatus, IpcError> {
    engine
        .reconnect_chrome_extension()
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn prepare_chrome_extension_dir(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<String, IpcError> {
    engine
        .prepare_chrome_extension_dir()
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn check_chrome_extension(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ChromeExtensionCheckReport, IpcError> {
    engine.check_chrome_extension().await.map_err(err_to_ipc)
}

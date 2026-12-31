//! Computer-Use desktop automation IPC commands matching `src/ipc/commands.ts` 1:1.

use ollie_core::IpcError;
use crate::commands::err_to_ipc;
use crate::engine::OllieEngine;
use ollie_core::{
    ComputerControlStatus, ComputerDoctorStatus, DesktopWindowInfo, ThreadComputerScope,
};
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmergencyStopResult {
    pub stopped_thread_ids: Vec<String>,
}

#[cfg_attr(feature = "bindings", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearScreenshotsResult {
    pub deleted_count: u32,
}

#[tauri::command]
pub async fn list_computer_activity(
    engine: State<'_, Arc<OllieEngine>>,
    before: Option<(i64, i64)>,
    limit: usize,
) -> Result<Vec<ollie_core::ComputerActivity>, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.computer_activity(before, limit))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn probe_computer_doctor(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ComputerDoctorStatus, IpcError> {
    engine.probe_computer_doctor().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn request_computer_permission(
    engine: State<'_, Arc<OllieEngine>>,
    kind: String,
) -> Result<ComputerDoctorStatus, IpcError> {
    engine
        .request_computer_permission(&kind)
        .await
        .map_err(err_to_ipc)
}

#[tauri::command]
pub async fn list_desktop_windows(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<Vec<DesktopWindowInfo>, IpcError> {
    engine.list_desktop_windows().await.map_err(err_to_ipc)
}

#[tauri::command]
pub async fn get_thread_computer_scope(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> Result<ThreadComputerScope, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.get_thread_computer_scope(&thread_id))
        .await
        .map_err(IpcError::internal)
}

#[tauri::command]
pub async fn set_thread_computer_scope(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    scope: ThreadComputerScope,
) -> Result<ThreadComputerScope, IpcError> {
    let engine = Arc::clone(engine.inner());
    tokio::task::spawn_blocking(move || engine.set_thread_computer_scope(&thread_id, scope))
        .await
        .map_err(IpcError::internal)?
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn get_computer_control_status(
    engine: State<'_, Arc<OllieEngine>>,
) -> ComputerControlStatus {
    engine.get_computer_control_status()
}

#[tauri::command]
pub fn emergency_stop_computer(engine: State<'_, Arc<OllieEngine>>) -> EmergencyStopResult {
    EmergencyStopResult {
        stopped_thread_ids: engine.emergency_stop_computer(),
    }
}

#[tauri::command]
pub async fn clear_computer_screenshots(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ClearScreenshotsResult, IpcError> {
    let deleted_count = engine
        .clear_computer_screenshots()
        .await
        .map_err(err_to_ipc)?;
    Ok(ClearScreenshotsResult { deleted_count })
}

#[cfg(test)]
mod tests {
    use super::{ClearScreenshotsResult, EmergencyStopResult};

    #[test]
    fn result_payloads_serialize_with_exact_camel_case_contract() {
        let stop_json = serde_json::to_value(EmergencyStopResult {
            stopped_thread_ids: vec!["thr_1".to_string(), "thr_2".to_string()],
        })
        .expect("serialize EmergencyStopResult");
        assert_eq!(
            stop_json,
            serde_json::json!({ "stoppedThreadIds": ["thr_1", "thr_2"] })
        );

        let clear_json = serde_json::to_value(ClearScreenshotsResult { deleted_count: 7 })
            .expect("serialize ClearScreenshotsResult");
        assert_eq!(clear_json, serde_json::json!({ "deletedCount": 7 }));
    }
}

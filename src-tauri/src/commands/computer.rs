//! Computer-Use desktop automation IPC commands matching `src/ipc/commands.ts` 1:1.

use crate::commands::err_to_string;
use crate::engine::OllieEngine;
use ollie_core::{
    ComputerControlStatus, ComputerDoctorStatus, DesktopWindowInfo, ThreadComputerScope,
};
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmergencyStopResult {
    pub stopped_thread_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearScreenshotsResult {
    pub deleted_count: u32,
}

#[tauri::command]
pub async fn probe_computer_doctor(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<ComputerDoctorStatus, String> {
    engine.probe_computer_doctor().await.map_err(err_to_string)
}

#[tauri::command]
pub async fn request_computer_permission(
    engine: State<'_, Arc<OllieEngine>>,
    kind: String,
) -> Result<ComputerDoctorStatus, String> {
    engine
        .request_computer_permission(&kind)
        .await
        .map_err(err_to_string)
}

#[tauri::command]
pub async fn list_desktop_windows(
    engine: State<'_, Arc<OllieEngine>>,
) -> Result<Vec<DesktopWindowInfo>, String> {
    engine.list_desktop_windows().await.map_err(err_to_string)
}

#[tauri::command]
pub fn get_thread_computer_scope(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
) -> ThreadComputerScope {
    engine.get_thread_computer_scope(&thread_id)
}

#[tauri::command]
pub fn set_thread_computer_scope(
    engine: State<'_, Arc<OllieEngine>>,
    thread_id: String,
    scope: ThreadComputerScope,
) -> Result<ThreadComputerScope, String> {
    engine
        .set_thread_computer_scope(&thread_id, scope)
        .map_err(err_to_string)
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
) -> Result<ClearScreenshotsResult, String> {
    let deleted_count = engine
        .clear_computer_screenshots()
        .await
        .map_err(err_to_string)?;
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

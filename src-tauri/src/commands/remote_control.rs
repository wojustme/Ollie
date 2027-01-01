//! Desktop Tauri IPC commands for LAN Mobile Remote Control (`Settings -> Remote Control`).

use crate::commands::err_to_ipc;
use ollie_control::RemoteControlService;
use ollie_control_protocol::{
    DeviceCapabilities, DeviceScope, PairingInvite, RemoteControlSettings, RemoteControlStatus,
    RemoteDeviceRecord,
};
use ollie_core::IpcError;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub fn get_remote_control_status(
    remote: State<'_, Arc<RemoteControlService>>,
) -> Result<RemoteControlStatus, IpcError> {
    remote.status().map_err(err_to_ipc)
}

#[tauri::command]
pub async fn set_remote_control_enabled(
    remote: State<'_, Arc<RemoteControlService>>,
    enabled: bool,
) -> Result<RemoteControlStatus, IpcError> {
    let svc = Arc::clone(remote.inner());
    if enabled {
        svc.start_from_settings().await.map_err(err_to_ipc)
    } else {
        svc.stop().map_err(err_to_ipc)
    }
}

#[tauri::command]
pub fn update_remote_control_settings(
    remote: State<'_, Arc<RemoteControlService>>,
    settings: RemoteControlSettings,
) -> Result<RemoteControlStatus, IpcError> {
    remote.update_settings(settings).map_err(err_to_ipc)
}

#[tauri::command]
pub fn create_remote_pairing_invite(
    remote: State<'_, Arc<RemoteControlService>>,
) -> Result<PairingInvite, IpcError> {
    remote.create_pairing_invite().map_err(err_to_ipc)
}

#[tauri::command]
pub fn cancel_remote_pairing_invite(
    remote: State<'_, Arc<RemoteControlService>>,
) -> Result<(), IpcError> {
    remote.cancel_pairing_invite();
    Ok(())
}

#[tauri::command]
pub fn confirm_remote_pairing(
    remote: State<'_, Arc<RemoteControlService>>,
    request_id: String,
    scope: Option<DeviceScope>,
    capabilities: Option<DeviceCapabilities>,
) -> Result<RemoteDeviceRecord, IpcError> {
    remote
        .confirm_pairing_request(&request_id, scope, capabilities)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn reject_remote_pairing(
    remote: State<'_, Arc<RemoteControlService>>,
    request_id: String,
) -> Result<(), IpcError> {
    remote.reject_pairing_request(&request_id).map_err(err_to_ipc)
}

#[tauri::command]
pub fn update_remote_device(
    remote: State<'_, Arc<RemoteControlService>>,
    device_id: String,
    display_name: Option<String>,
    scope: Option<DeviceScope>,
    capabilities: Option<DeviceCapabilities>,
) -> Result<RemoteDeviceRecord, IpcError> {
    remote
        .update_device(&device_id, display_name, scope, capabilities)
        .map_err(err_to_ipc)
}

#[tauri::command]
pub fn revoke_remote_device(
    remote: State<'_, Arc<RemoteControlService>>,
    device_id: String,
) -> Result<RemoteDeviceRecord, IpcError> {
    remote.revoke_device(&device_id).map_err(err_to_ipc)
}

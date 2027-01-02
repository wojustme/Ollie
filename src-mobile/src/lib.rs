//! Thin Tauri v2 Mobile Host (iOS & Android) for Ollie LAN Remote Control.

pub mod client;
mod prototype_preview;
pub mod qr_scanner;

use client::{LanControlClient, MobileConnectionState, PinnedHostTarget};
use ollie_control_protocol::mdns::DiscoveredLanHost;
use ollie_control_protocol::{
    parse_pairing_qr_uri, ControlResponse, MobilePlatform, OllieHostRef, ParsedPairingQr,
    RemoteError, RemoteRequestPayload, StaticKeypair,
};
use qr_scanner::{NativeQrScanOutcome, PendingDeepLink};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Emitter, Manager, State};

fn current_mobile_platform() -> MobilePlatform {
    #[cfg(target_os = "ios")]
    {
        MobilePlatform::Ios
    }
    #[cfg(target_os = "android")]
    {
        MobilePlatform::Android
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        MobilePlatform::Unknown
    }
}

#[tauri::command]
fn mobile_connection_state(client: State<'_, Arc<LanControlClient>>) -> MobileConnectionState {
    client.state()
}

#[tauri::command]
fn mobile_device_fingerprint(client: State<'_, Arc<LanControlClient>>) -> String {
    client.device_fingerprint()
}

#[tauri::command]
async fn mobile_discover_lan_hosts(
    client: State<'_, Arc<LanControlClient>>,
    timeout_ms: Option<u64>,
) -> Result<Vec<DiscoveredLanHost>, RemoteError> {
    Ok(client.discover_hosts(timeout_ms.unwrap_or(1500)).await)
}

#[tauri::command]
fn mobile_parse_pairing_qr(qr_uri: String) -> Result<ParsedPairingQr, RemoteError> {
    parse_pairing_qr_uri(&qr_uri).map_err(|e| RemoteError {
        code: ollie_control_protocol::RemoteErrorCode::InvalidInput,
        message: e.to_string(),
    })
}

#[tauri::command]
async fn mobile_pair_with_qr(
    client: State<'_, Arc<LanControlClient>>,
    qr_uri: String,
) -> Result<MobileConnectionState, RemoteError> {
    client.inner().pair_with_qr(&qr_uri).await
}

#[tauri::command]
async fn mobile_pair_with_pin(
    client: State<'_, Arc<LanControlClient>>,
    endpoint: String,
    host_pubkey_b64: String,
    dynamic_pin: String,
) -> Result<MobileConnectionState, RemoteError> {
    client
        .inner()
        .pair_with_pin(&endpoint, &host_pubkey_b64, &dynamic_pin)
        .await
}

#[tauri::command]
async fn mobile_connect_pinned_host(
    client: State<'_, Arc<LanControlClient>>,
    host: OllieHostRef,
    endpoints: Vec<String>,
) -> Result<MobileConnectionState, RemoteError> {
    client.inner().connect_pinned(host, &endpoints).await
}

#[tauri::command]
async fn mobile_resume_connection(
    client: State<'_, Arc<LanControlClient>>,
) -> Result<MobileConnectionState, RemoteError> {
    Ok(client.inner().resume_connection().await)
}

#[tauri::command]
fn mobile_disconnect(client: State<'_, Arc<LanControlClient>>) {
    client.disconnect();
}

#[tauri::command]
fn mobile_forget_pinned_host(client: State<'_, Arc<LanControlClient>>) {
    client.forget_pinned_host();
}

#[tauri::command]
async fn mobile_rpc(
    client: State<'_, Arc<LanControlClient>>,
    request_id: String,
    payload: RemoteRequestPayload,
) -> Result<ControlResponse, RemoteError> {
    client.inner().call(request_id, payload).await
}

#[tauri::command]
async fn mobile_scan_qr_native() -> NativeQrScanOutcome {
    qr_scanner::scan_qr_native().await
}

#[tauri::command]
fn mobile_take_pending_deep_link(pending: State<'_, PendingDeepLink>) -> Option<String> {
    pending.take()
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PersistedMobileKey {
    private_key_b64: String,
    public_key_b64: String,
}

fn harden_sensitive_file(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
            eprintln!(
                "warn: failed to set 0600 permissions on {}: {err}",
                path.display()
            );
        }
    }
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    {
        // Best-effort Apple backup exclusion (`com.apple.metadata:com_apple_backup_excludeItem`)
        // using Darwin's standard libSystem `setxattr` so private key / pinned host material
        // is excluded from iCloud / Time Machine backups without extra native crates.
        use std::ffi::{c_char, c_int, c_void, CString};
        use std::os::unix::ffi::OsStrExt;
        extern "C" {
            fn setxattr(
                path: *const c_char,
                name: *const c_char,
                value: *const c_void,
                size: usize,
                position: u32,
                options: c_int,
            ) -> c_int;
        }
        // Binary plist encoding of NSString `"com.apple.backupd"`.
        const EXCLUDE_PLIST: &[u8] = b"bplist00_\x10\x11com.apple.backupd\x08\x00\x00\x00\x00\x00\x00\x01\x01\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x1c";
        if let (Ok(c_path), Ok(c_name)) = (
            CString::new(path.as_os_str().as_bytes()),
            CString::new("com.apple.metadata:com_apple_backup_excludeItem"),
        ) {
            // SAFETY: both pointers are valid NUL-terminated C strings and EXCLUDE_PLIST is valid for its length.
            let rc = unsafe {
                setxattr(
                    c_path.as_ptr(),
                    c_name.as_ptr(),
                    EXCLUDE_PLIST.as_ptr().cast::<c_void>(),
                    EXCLUDE_PLIST.len(),
                    0,
                    0,
                )
            };
            if rc != 0 {
                eprintln!(
                    "warn: failed to mark {} excluded from backup (os error {})",
                    path.display(),
                    std::io::Error::last_os_error()
                );
            }
        }
    }
}

fn write_sensitive_file_atomic(path: &std::path::Path, contents: &[u8]) -> std::io::Result<()> {
    use std::fs::OpenOptions;
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("missing parent directory"))?;
    std::fs::create_dir_all(parent)?;
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("ollie"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    file.write_all(contents)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp_path, path)?;
    harden_sensitive_file(path);
    Ok(())
}

fn load_or_create_mobile_keypair_at(path: &std::path::Path) -> StaticKeypair {
    if path.is_file() {
        harden_sensitive_file(path);
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(saved) = serde_json::from_str::<PersistedMobileKey>(&raw) {
                if let Ok(kp) =
                    StaticKeypair::from_b64(&saved.private_key_b64, &saved.public_key_b64)
                {
                    return kp;
                }
            }
        }
    }
    let kp = StaticKeypair::generate().expect("failed to generate mobile Noise IK identity");
    let saved = PersistedMobileKey {
        private_key_b64: kp.private_key_b64(),
        public_key_b64: kp.public_key_b64(),
    };
    if let Ok(json) = serde_json::to_vec(&saved) {
        if let Err(err) = write_sensitive_file_atomic(path, &json) {
            eprintln!(
                "warn: failed to persist mobile Noise IK identity at {}: {err}",
                path.display()
            );
        }
    }
    kp
}

fn load_or_create_mobile_keypair(app: &tauri::App) -> StaticKeypair {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("mobile_noise_identity.json");
        return load_or_create_mobile_keypair_at(&path);
    }
    StaticKeypair::generate().expect("failed to generate mobile Noise IK identity")
}

fn pinned_host_path(app: &tauri::App) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("mobile_pinned_host.json"))
}

fn load_pinned_host(path: &PathBuf) -> Option<PinnedHostTarget> {
    if path.is_file() {
        harden_sensitive_file(path);
    }
    let raw = std::fs::read_to_string(path).ok()?;
    let saved: PinnedHostTarget = serde_json::from_str(&raw).ok()?;
    if saved.endpoints.is_empty() {
        return None;
    }
    Some(saved)
}

fn save_or_clear_pinned_host(path: &PathBuf, target: Option<PinnedHostTarget>) {
    match target {
        Some(saved) => {
            if let Ok(json) = serde_json::to_vec(&saved) {
                if let Err(err) = write_sensitive_file_atomic(path, &json) {
                    eprintln!(
                        "warn: failed to persist pinned host at {}: {err}",
                        path.display()
                    );
                }
            }
        }
        None => {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("ollie-prototype", |_ctx, req| {
            prototype_preview::response(&req)
        })
        .setup(|app| {
            let handle_ev = app.handle().clone();
            let handle_st = app.handle().clone();
            let keypair = load_or_create_mobile_keypair(app);
            let pinned_path = pinned_host_path(app);
            let initial_pinned = pinned_path.as_ref().and_then(load_pinned_host);
            let pinned_path_cb = pinned_path.clone();

            let client = LanControlClient::with_pinned_store(
                keypair,
                current_mobile_platform(),
                "OllieMobile".to_owned(),
                Arc::new(move |ev| {
                    let _ = handle_ev.emit("ollie-mobile://event", ev);
                }),
                Arc::new(move |st| {
                    let _ = handle_st.emit("ollie-mobile://state", st);
                }),
                Arc::new(move |target| {
                    if let Some(ref path) = pinned_path_cb {
                        save_or_clear_pinned_host(path, target);
                    }
                }),
            );
            if let Some(saved) = initial_pinned {
                let client_boot = Arc::clone(&client);
                tauri::async_runtime::spawn(async move {
                    client_boot.restore_pinned_host(saved);
                });
            }
            app.manage(client);
            app.manage(PendingDeepLink::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mobile_connection_state,
            mobile_device_fingerprint,
            mobile_discover_lan_hosts,
            mobile_parse_pairing_qr,
            mobile_pair_with_qr,
            mobile_pair_with_pin,
            mobile_connect_pinned_host,
            mobile_resume_connection,
            mobile_disconnect,
            mobile_forget_pinned_host,
            mobile_rpc,
            mobile_scan_qr_native,
            mobile_take_pending_deep_link,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Ollie Mobile application")
        .run(|app_handle, event| {
            #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
            if let tauri::RunEvent::Opened { urls } = event {
                for url in urls {
                    qr_scanner::handle_opened_url(app_handle, url.as_str());
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
            let _ = (app_handle, event);
        });
}

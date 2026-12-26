//! Ollie Chrome Extension Bridge (`com.ollie.browser_bridge`):
//! - Bundled MV3 extension materialization and in-place atomic updates under
//!   `<OLLIE_HOME>/browser/chrome-extension/`
//! - Cross-platform Native Messaging Host manifest registration for installed
//!   Chromium-family browsers (macOS, Windows 11, Linux) without creating
//!   directories for uninstalled browsers
//! - Private local IPC listener (`ExtensionBridgeServer`) over Unix domain socket
//!   (`0o700` dir) / Windows Named Pipe (`reject_remote_clients(true)`) with
//!   `0o600` auth token descriptor (`<OLLIE_HOME>/browser/extension-bridge.json`)
//! - Headless Chrome Native Messaging Host relay (`run_chrome_native_host`) with
//!   4-byte native-endian `u32` framing and 512 KiB chunking/reassembly up to 32 MiB.

use crate::OllieEngine;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::Utc;
use ollie_browser::CdpClient;
use ollie_core::{OllieError, OlliePaths, OllieResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};
use uuid::Uuid;

/// Chrome Native Messaging Host identifier registered with Chromium browsers.
pub const NATIVE_MESSAGING_HOST_NAME: &str = "com.ollie.browser_bridge";

/// Deterministic 32-character Chrome Extension ID derived from the bundled
/// extension's `manifest.json` RSA-2048 public `"key"`.
pub const BUILTIN_EXTENSION_ID: &str = "ibljclceabclpfcnffhfimhpcbcddmon";

const EXTENSION_PROTOCOL_VERSION: u32 = 1;
const EXTENSION_STAMP_FILE: &str = ".ollie-bundle-stamp";

/// Pre-base64 threshold above which Native Messaging frames are split into chunks.
/// `512 * 1024 - 2` (`524,286`) is an exact multiple of 3 bytes so base64 slices have
/// no interior `=` padding and are compatible with both per-chunk and concatenated
/// base64 reassemblers while staying around ~683 KiB (< Chrome's 1 MiB limit).
pub const NATIVE_CHUNK_THRESHOLD_BYTES: usize = 512 * 1024;
const NATIVE_CHUNK_RAW_SLICE_BYTES: usize = 512 * 1024 - 2;

/// Maximum reassembled UTF-8 JSON payload size (32 MiB) to support full-page Retina screenshots.
pub const MAX_REASSEMBLED_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_CHUNKS_PER_MESSAGE: usize = 1024;
const MAX_INFLIGHT_CHUNK_STREAMS: usize = 32;
const CHUNK_STREAM_TTL: Duration = Duration::from_secs(60);

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(60);
const AUTH_TIMEOUT: Duration = Duration::from_secs(3);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_IPC_LINE_BYTES: usize = MAX_REASSEMBLED_MESSAGE_BYTES + 256 * 1024;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Bundled runtime assets from `extensions/ollie-chrome/` embedded directly in the binary.
const BUNDLED_EXTENSION_FILES: &[(&str, &[u8])] = &[
    (
        "manifest.json",
        include_bytes!("../../../extensions/ollie-chrome/manifest.json"),
    ),
    (
        "_locales/en/messages.json",
        include_bytes!("../../../extensions/ollie-chrome/_locales/en/messages.json"),
    ),
    (
        "_locales/zh_CN/messages.json",
        include_bytes!("../../../extensions/ollie-chrome/_locales/zh_CN/messages.json"),
    ),
    (
        "icons/icon-16.png",
        include_bytes!("../../../extensions/ollie-chrome/icons/icon-16.png"),
    ),
    (
        "icons/icon-32.png",
        include_bytes!("../../../extensions/ollie-chrome/icons/icon-32.png"),
    ),
    (
        "icons/icon-48.png",
        include_bytes!("../../../extensions/ollie-chrome/icons/icon-48.png"),
    ),
    (
        "icons/icon-128.png",
        include_bytes!("../../../extensions/ollie-chrome/icons/icon-128.png"),
    ),
    (
        "src/protocol.js",
        include_bytes!("../../../extensions/ollie-chrome/src/protocol.js"),
    ),
    (
        "src/cdp-router.js",
        include_bytes!("../../../extensions/ollie-chrome/src/cdp-router.js"),
    ),
    (
        "src/background.js",
        include_bytes!("../../../extensions/ollie-chrome/src/background.js"),
    ),
    (
        "src/popup.html",
        include_bytes!("../../../extensions/ollie-chrome/src/popup.html"),
    ),
    (
        "src/popup.css",
        include_bytes!("../../../extensions/ollie-chrome/src/popup.css"),
    ),
    (
        "src/popup.js",
        include_bytes!("../../../extensions/ollie-chrome/src/popup.js"),
    ),
];

/// Native Messaging Host JSON manifest written for Chromium browsers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeMessagingManifest {
    pub name: String,
    pub description: String,
    pub path: String,
    #[serde(rename = "type")]
    pub host_type: String,
    pub allowed_origins: Vec<String>,
}

/// Private local IPC descriptor persisted at `<OLLIE_HOME>/browser/extension-bridge.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionBridgeDescriptor {
    pub address: String,
    pub auth_token: String,
    pub pid: u32,
}

/// Validate a 32-character Chromium extension ID (`a`..=`p`).
pub fn is_valid_extension_id(id: &str) -> bool {
    let trimmed = id.trim();
    trimmed.len() == 32 && trimmed.bytes().all(|b| matches!(b, b'a'..=b'p'))
}

/// Build the deduplicated list of allowed `chrome-extension://<id>/` origins
/// starting with [`BUILTIN_EXTENSION_ID`] followed by validated custom IDs.
pub fn allowed_extension_origins(custom_extension_ids: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut origins = Vec::new();
    let builtin = BUILTIN_EXTENSION_ID.to_ascii_lowercase();
    if is_valid_extension_id(&builtin) && seen.insert(builtin.clone()) {
        origins.push(format!("chrome-extension://{builtin}/"));
    }
    for raw in custom_extension_ids {
        let normalized = raw.trim().to_ascii_lowercase();
        if is_valid_extension_id(&normalized) && seen.insert(normalized.clone()) {
            origins.push(format!("chrome-extension://{normalized}/"));
        }
    }
    origins
}

/// Construct the Native Messaging Host manifest payload for `executable_path`.
pub fn build_native_messaging_manifest(
    executable_path: &Path,
    custom_extension_ids: &[String],
) -> NativeMessagingManifest {
    NativeMessagingManifest {
        name: NATIVE_MESSAGING_HOST_NAME.to_string(),
        description: "Ollie Desktop Chrome Extension Bridge".to_string(),
        path: executable_path.to_string_lossy().into_owned(),
        host_type: "stdio".to_string(),
        allowed_origins: allowed_extension_origins(custom_extension_ids),
    }
}

// =============================================================================
// Bundled Extension Sync
// =============================================================================

/// Materialize or update the bundled Chrome extension in `<OLLIE_HOME>/browser/chrome-extension/`.
pub fn sync_bundled_extension(paths: &OlliePaths) -> OllieResult<PathBuf> {
    sync_extension_files(&paths.browser_extension_dir(), BUNDLED_EXTENSION_FILES)
}

/// Atomically sync `files` into `target_dir`, removing stale files while keeping
/// the directory in-place so Chrome's unpacked extension registration remains valid.
pub fn sync_extension_files(target_dir: &Path, files: &[(&str, &[u8])]) -> OllieResult<PathBuf> {
    fs::create_dir_all(target_dir)?;

    let mut sorted: Vec<(&str, &[u8])> = files.to_vec();
    sorted.sort_by_key(|(rel, _)| *rel);

    let digest = compute_bundle_digest(&sorted);
    let stamp_path = target_dir.join(EXTENSION_STAMP_FILE);

    let stamp_matches = fs::read_to_string(&stamp_path)
        .map(|s| s.trim() == digest)
        .unwrap_or(false);
    let all_files_intact = stamp_matches
        && sorted.iter().all(|(rel, expected)| {
            let p = target_dir.join(rel);
            fs::read(&p).map(|b| b.as_slice() == *expected).unwrap_or(false)
        });

    if all_files_intact {
        return Ok(target_dir.to_path_buf());
    }

    let mut expected_rel_paths: BTreeSet<PathBuf> = BTreeSet::new();
    expected_rel_paths.insert(PathBuf::from(EXTENSION_STAMP_FILE));

    for (rel, bytes) in &sorted {
        let rel_path = sanitize_relative_bundle_path(rel)?;
        let full_path = target_dir.join(&rel_path);
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let unchanged = fs::read(&full_path)
            .map(|existing| existing.as_slice() == *bytes)
            .unwrap_or(false);
        if !unchanged {
            write_file_atomic(&full_path, bytes, false)?;
        }
        expected_rel_paths.insert(rel_path);
    }

    prune_stale_entries(target_dir, target_dir, &expected_rel_paths)?;
    write_file_atomic(&stamp_path, digest.as_bytes(), false)?;

    Ok(target_dir.to_path_buf())
}

fn sanitize_relative_bundle_path(rel: &str) -> OllieResult<PathBuf> {
    let mut normalized = PathBuf::new();
    for component in Path::new(rel).components() {
        match component {
            std::path::Component::Normal(part) => normalized.push(part),
            _ => {
                return Err(OllieError::Config(format!(
                    "Invalid bundled extension relative path: {rel}"
                )));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err(OllieError::Config(
            "Empty bundled extension relative path".into(),
        ));
    }
    Ok(normalized)
}

fn compute_bundle_digest(sorted_files: &[(&str, &[u8])]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(env!("CARGO_PKG_VERSION").as_bytes());
    hasher.update(b"\0");
    hasher.update(BUILTIN_EXTENSION_ID.as_bytes());
    hasher.update(b"\0");
    for (rel, bytes) in sorted_files {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
        hasher.update(b"\0");
    }
    hex::encode(hasher.finalize())
}

fn prune_stale_entries(
    root: &Path,
    dir: &Path,
    expected_files: &BTreeSet<PathBuf>,
) -> OllieResult<()> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if file_type.is_dir() {
            prune_stale_entries(root, &path, expected_files)?;
            let is_empty = fs::read_dir(&path)
                .map(|mut it| it.next().is_none())
                .unwrap_or(false);
            if is_empty {
                let _ = fs::remove_dir(&path);
            }
        } else if !expected_files.contains(rel) {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

// =============================================================================
// Native Messaging Host Registration (macOS, Windows 11, Linux)
// =============================================================================

const MACOS_CHROMIUM_APP_SUPPORT_DIRS: &[&str] = &[
    "Google/Chrome",
    "Google/Chrome Beta",
    "Google/Chrome Canary",
    "Chromium",
    "Microsoft Edge",
    "BraveSoftware/Brave-Browser",
    "Arc/User Data",
];

const LINUX_CHROMIUM_CONFIG_DIRS: &[&str] = &[
    ".config/google-chrome",
    ".config/google-chrome-beta",
    ".config/google-chrome-unstable",
    ".config/chromium",
    ".config/microsoft-edge",
    ".config/BraveSoftware/Brave-Browser",
];

const WINDOWS_VENDOR_KEY_SPECS: &[(&str, &str, bool)] = &[
    (
        r"Software\Google\Chrome",
        r"HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ollie.browser_bridge",
        true,
    ),
    (
        r"Software\Microsoft\Edge",
        r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.ollie.browser_bridge",
        false,
    ),
    (
        r"Software\BraveSoftware\Brave-Browser",
        r"HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.ollie.browser_bridge",
        false,
    ),
    (
        r"Software\Chromium",
        r"HKCU\Software\Chromium\NativeMessagingHosts\com.ollie.browser_bridge",
        false,
    ),
];

/// Write Native Messaging Host manifests for all installed Chromium browsers under
/// `home_dir/Library/Application Support/...` on macOS. Never creates missing parent dirs.
pub fn sync_macos_native_messaging_manifests(
    home_dir: &Path,
    executable_path: &Path,
    custom_extension_ids: &[String],
) -> OllieResult<Vec<PathBuf>> {
    let manifest = build_native_messaging_manifest(executable_path, custom_extension_ids);
    let content = serde_json::to_vec_pretty(&manifest)?;
    let app_support = home_dir.join("Library").join("Application Support");
    let mut written = Vec::new();

    for rel in MACOS_CHROMIUM_APP_SUPPORT_DIRS {
        let browser_parent = app_support.join(rel);
        if !browser_parent.is_dir() {
            continue;
        }
        let hosts_dir = browser_parent.join("NativeMessagingHosts");
        fs::create_dir_all(&hosts_dir)?;
        let manifest_path = hosts_dir.join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"));
        write_if_changed_atomic(&manifest_path, &content, false)?;
        written.push(manifest_path);
    }

    Ok(written)
}

/// Write Native Messaging Host manifests for installed Chromium browsers on Linux.
pub fn sync_linux_native_messaging_manifests(
    home_dir: &Path,
    executable_path: &Path,
    custom_extension_ids: &[String],
) -> OllieResult<Vec<PathBuf>> {
    let manifest = build_native_messaging_manifest(executable_path, custom_extension_ids);
    let content = serde_json::to_vec_pretty(&manifest)?;
    let mut written = Vec::new();

    for rel in LINUX_CHROMIUM_CONFIG_DIRS {
        let browser_parent = home_dir.join(rel);
        if !browser_parent.is_dir() {
            continue;
        }
        let hosts_dir = browser_parent.join("NativeMessagingHosts");
        fs::create_dir_all(&hosts_dir)?;
        let manifest_path = hosts_dir.join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"));
        write_if_changed_atomic(&manifest_path, &content, false)?;
        written.push(manifest_path);
    }

    Ok(written)
}

/// Write the Windows Native Messaging Host manifest file under
/// `<OLLIE_HOME>/browser/native-messaging/com.ollie.browser_bridge.json`.
pub fn write_windows_native_messaging_manifest(
    paths: &OlliePaths,
    executable_path: &Path,
    custom_extension_ids: &[String],
) -> OllieResult<PathBuf> {
    let dir = paths.browser_native_messaging_dir();
    fs::create_dir_all(&dir)?;
    let manifest = build_native_messaging_manifest(executable_path, custom_extension_ids);
    let content = serde_json::to_vec_pretty(&manifest)?;
    let manifest_path = dir.join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"));
    write_if_changed_atomic(&manifest_path, &content, false)?;
    Ok(manifest_path)
}

/// Compute which Windows HKCU registry keys should point to `manifest_path`,
/// always including Google Chrome and any additional detected Chromium vendors.
pub fn windows_native_messaging_registry_targets(
    existing_vendor_subkeys: &[&str],
) -> Vec<&'static str> {
    let existing: BTreeSet<String> = existing_vendor_subkeys
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    WINDOWS_VENDOR_KEY_SPECS
        .iter()
        .filter(|(vendor, _, always)| *always || existing.contains(&vendor.to_ascii_lowercase()))
        .map(|(_, reg_key, _)| *reg_key)
        .collect()
}

#[cfg(windows)]
fn register_windows_hkcu_manifests(manifest_path: &Path) -> OllieResult<usize> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let manifest_str = manifest_path.to_string_lossy().into_owned();
    let mut existing_vendors = Vec::new();
    for (vendor, _, always) in WINDOWS_VENDOR_KEY_SPECS {
        if *always {
            continue;
        }
        let hkcu_exists = Command::new("reg.exe")
            .args(["query", &format!(r"HKCU\{vendor}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        let hklm_exists = !hkcu_exists
            && Command::new("reg.exe")
                .args(["query", &format!(r"HKLM\{vendor}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
        if hkcu_exists || hklm_exists {
            existing_vendors.push(*vendor);
        }
    }

    let targets = windows_native_messaging_registry_targets(&existing_vendors);
    let mut registered = 0usize;
    for key in targets {
        let status = Command::new("reg.exe")
            .args([
                "add",
                key,
                "/ve",
                "/t",
                "REG_SZ",
                "/d",
                &manifest_str,
                "/f",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()?;
        if status.success() {
            registered += 1;
        }
    }
    Ok(registered)
}

/// Register Native Messaging Host manifests for the current platform using explicit
/// `home_dir` and `executable_path` (so tests never touch the user's real home directory).
pub fn sync_native_messaging_manifests(
    paths: &OlliePaths,
    home_dir: &Path,
    executable_path: &Path,
    custom_extension_ids: &[String],
) -> OllieResult<usize> {
    #[cfg(target_os = "macos")]
    {
        let _ = paths;
        let written =
            sync_macos_native_messaging_manifests(home_dir, executable_path, custom_extension_ids)?;
        Ok(written.len())
    }
    #[cfg(windows)]
    {
        let _ = home_dir;
        let manifest_path =
            write_windows_native_messaging_manifest(paths, executable_path, custom_extension_ids)?;
        register_windows_hkcu_manifests(&manifest_path)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = paths;
        let written =
            sync_linux_native_messaging_manifests(home_dir, executable_path, custom_extension_ids)?;
        Ok(written.len())
    }
}

fn write_if_changed_atomic(path: &Path, content: &[u8], owner_only: bool) -> OllieResult<()> {
    if fs::read(path)
        .map(|existing| existing.as_slice() == content)
        .unwrap_or(false)
    {
        return Ok(());
    }
    write_file_atomic(path, content, owner_only)
}

fn write_file_atomic(path: &Path, content: &[u8], owner_only: bool) -> OllieResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| OllieError::Config(format!("Path has no parent: {}", path.display())))?;
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("tmp");
    let tmp = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = fs::OpenOptions::new();
        opts.create_new(true).write(true);
        if owner_only {
            opts.mode(0o600);
        } else {
            opts.mode(0o644);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(content)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = owner_only;
        let mut f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)?;
        f.write_all(content)?;
        f.sync_all()?;
    }

    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(path);
        if let Err(retry_err) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(OllieError::Io(retry_err));
        }
        debug!(%err, path = %path.display(), "Recovered atomic rename after removing existing file");
    }
    Ok(())
}

// =============================================================================
// Native Messaging Framing & Chunking / Reassembly
// =============================================================================

/// Read one Chrome Native Messaging frame (4-byte native-endian `u32` length + payload) synchronously.
pub fn read_native_message<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    let first = reader.read(&mut len_buf[..1])?;
    if first == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut len_buf[1..])?;
    let len = u32::from_ne_bytes(len_buf) as usize;
    if len == 0 || len > MAX_REASSEMBLED_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid Native Messaging frame length: {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    Ok(Some(buf))
}

/// Write one Chrome Native Messaging frame (4-byte native-endian `u32` length + payload) synchronously.
pub fn write_native_message<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    let len = u32::try_from(payload.len()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Native Messaging payload exceeds u32::MAX",
        )
    })?;
    writer.write_all(&len.to_ne_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

/// Read one Chrome Native Messaging frame asynchronously.
pub async fn read_native_message_async<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    let first = reader.read(&mut len_buf[..1]).await?;
    if first == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut len_buf[1..]).await?;
    let len = u32::from_ne_bytes(len_buf) as usize;
    if len == 0 || len > MAX_REASSEMBLED_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid Native Messaging frame length: {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

/// Write one Chrome Native Messaging frame asynchronously.
pub async fn write_native_message_async<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
) -> io::Result<()> {
    let len = u32::try_from(payload.len()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Native Messaging payload exceeds u32::MAX",
        )
    })?;
    writer.write_all(&len.to_ne_bytes()).await?;
    writer.write_all(payload).await?;
    writer.flush().await
}

/// Encode a UTF-8 JSON message into one or more Native Messaging frames.
///
/// Messages larger than [`NATIVE_CHUNK_THRESHOLD_BYTES`] (512 KiB) are split into
/// `{ type: "chunk", id, index, total, encoding: "base64", data }` envelopes, each
/// under ~683 KiB so Chrome's 1 MiB Native Messaging limit is never exceeded.
pub fn encode_native_frames(message: &str) -> io::Result<Vec<String>> {
    let bytes = message.as_bytes();
    if bytes.len() > MAX_REASSEMBLED_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "Message size {} exceeds maximum {} bytes",
                bytes.len(),
                MAX_REASSEMBLED_MESSAGE_BYTES
            ),
        ));
    }
    if bytes.len() <= NATIVE_CHUNK_THRESHOLD_BYTES {
        return Ok(vec![message.to_string()]);
    }

    let id = Uuid::new_v4().to_string();
    let total = bytes.len().div_ceil(NATIVE_CHUNK_RAW_SLICE_BYTES);
    let mut frames = Vec::with_capacity(total);
    for (index, slice) in bytes.chunks(NATIVE_CHUNK_RAW_SLICE_BYTES).enumerate() {
        let encoded = STANDARD.encode(slice);
        let frame = json!({
            "type": "chunk",
            "id": id,
            "index": index,
            "total": total,
            "encoding": "base64",
            "data": encoded,
        });
        frames.push(frame.to_string());
    }
    Ok(frames)
}

struct InFlightChunkStream {
    total: usize,
    parts: BTreeMap<usize, String>,
    accumulated_b64_bytes: usize,
    created_at: Instant,
}

/// Reassembles `{ type: "chunk", ... }` streams while passing non-chunk JSON messages through.
#[derive(Default)]
pub struct ChunkReassembler {
    streams: HashMap<String, InFlightChunkStream>,
    order: VecDeque<String>,
}

impl ChunkReassembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Accept one JSON text message. Returns `Ok(Some(complete_json))` when a complete
    /// message is ready, or `Ok(None)` when waiting for remaining chunks.
    pub fn accept_message(&mut self, text: &str) -> io::Result<Option<String>> {
        self.evict_expired();

        let value: Value = serde_json::from_str(text).map_err(|err| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Invalid JSON frame: {err}"),
            )
        })?;
        if value.get("type").and_then(Value::as_str) != Some("chunk") {
            return Ok(Some(text.to_string()));
        }

        let id = value
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid chunk id"))?
            .to_string();
        let encoding = value
            .get("encoding")
            .and_then(Value::as_str)
            .unwrap_or("");
        if encoding != "base64" {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Unsupported chunk encoding: {encoding}"),
            ));
        }
        let total = value
            .get("total")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .filter(|&t| (1..=MAX_CHUNKS_PER_MESSAGE).contains(&t))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid chunk total"))?;
        let index = value
            .get("index")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .filter(|&i| i < total)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid chunk index"))?;
        let data = value
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Missing chunk data"))?
            .to_string();

        if !self.streams.contains_key(&id) {
            while self.streams.len() >= MAX_INFLIGHT_CHUNK_STREAMS {
                if let Some(oldest) = self.order.pop_front() {
                    self.streams.remove(&oldest);
                } else {
                    break;
                }
            }
            self.order.push_back(id.clone());
            self.streams.insert(
                id.clone(),
                InFlightChunkStream {
                    total,
                    parts: BTreeMap::new(),
                    accumulated_b64_bytes: 0,
                    created_at: Instant::now(),
                },
            );
        }

        let complete = {
            let stream = self.streams.get_mut(&id).expect("stream inserted");
            if stream.total != total {
                self.streams.remove(&id);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Mismatched chunk total for existing stream",
                ));
            }
            if stream.parts.contains_key(&index) {
                self.streams.remove(&id);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Duplicate chunk index",
                ));
            }
            stream.accumulated_b64_bytes = stream.accumulated_b64_bytes.saturating_add(data.len());
            // Base64 expands 3 bytes -> 4 chars (+ tiny padding). Reject early if clearly oversized.
            let max_b64 = MAX_REASSEMBLED_MESSAGE_BYTES.div_ceil(3) * 4 + 1024;
            if stream.accumulated_b64_bytes > max_b64 {
                self.streams.remove(&id);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Reassembled chunk stream exceeds 32 MiB limit",
                ));
            }
            stream.parts.insert(index, data);
            stream.parts.len() == stream.total
        };

        if !complete {
            return Ok(None);
        }

        let stream = self.streams.remove(&id).expect("stream complete");
        let decoded = decode_chunk_parts(&stream.parts)?;
        if decoded.len() > MAX_REASSEMBLED_MESSAGE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Reassembled message exceeds 32 MiB limit",
            ));
        }
        let reassembled = String::from_utf8(decoded).map_err(|err| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Reassembled payload is not valid UTF-8: {err}"),
            )
        })?;
        Ok(Some(reassembled))
    }

    fn evict_expired(&mut self) {
        let now = Instant::now();
        self.streams
            .retain(|_, s| now.duration_since(s.created_at) < CHUNK_STREAM_TTL);
        self.order.retain(|id| self.streams.contains_key(id));
    }
}

/// Support both per-chunk base64 encoding (decoded independently and concatenated)
/// and whole-payload base64 sliced across chunks.
fn decode_chunk_parts(parts: &BTreeMap<usize, String>) -> io::Result<Vec<u8>> {
    let mut per_chunk = Vec::new();
    let mut per_chunk_ok = true;
    for chunk in parts.values() {
        match STANDARD.decode(chunk.as_bytes()) {
            Ok(bytes) => {
                if per_chunk.len().saturating_add(bytes.len()) > MAX_REASSEMBLED_MESSAGE_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Reassembled message exceeds 32 MiB limit",
                    ));
                }
                per_chunk.extend_from_slice(&bytes);
            }
            Err(_) => {
                per_chunk_ok = false;
                break;
            }
        }
    }
    if per_chunk_ok {
        return Ok(per_chunk);
    }

    let mut joined = String::new();
    for chunk in parts.values() {
        joined.push_str(chunk);
    }
    STANDARD.decode(joined.as_bytes()).map_err(|err| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid base64 in chunk payload: {err}"),
        )
    })
}

// =============================================================================
// Bounded Line Reader for Private Local IPC
// =============================================================================

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(pos) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "IPC line exceeded maximum length",
                ));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            break;
        }
        if buf.len().saturating_add(available.len()) > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "IPC line exceeded maximum length",
            ));
        }
        buf.extend_from_slice(available);
        let consumed = available.len();
        reader.consume(consumed);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    let line = String::from_utf8(buf).map_err(|err| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("IPC line is not valid UTF-8: {err}"),
        )
    })?;
    Ok(Some(line))
}

fn compact_single_line_json(text: &str) -> io::Result<String> {
    if !text.contains('\n') && !text.contains('\r') {
        return Ok(text.to_string());
    }
    let value: Value = serde_json::from_str(text).map_err(|err| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid JSON message: {err}"),
        )
    })?;
    serde_json::to_string(&value)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))
}

// =============================================================================
// Private Local IPC Listener (`ExtensionBridgeServer`) & Runtime State
// =============================================================================

pub(crate) struct ExtensionBridgeServer {
    address: String,
    auth_token: String,
    descriptor_path: PathBuf,
    _lifetime: watch::Sender<()>,
    #[cfg(unix)]
    _directory: tempfile::TempDir,
}

impl ExtensionBridgeServer {
    pub(crate) fn start(
        paths: &OlliePaths,
        engine: Weak<OllieEngine>,
        handle: &tokio::runtime::Handle,
    ) -> io::Result<Self> {
        let _enter = handle.enter();

        #[cfg(unix)]
        let (directory, address, listener) = {
            use std::os::unix::fs::PermissionsExt;
            let directory = tempfile::Builder::new()
                .prefix("ollie-ext-")
                .permissions(fs::Permissions::from_mode(0o700))
                .tempdir_in("/tmp")?;
            let path = directory.path().join("bridge.sock");
            let listener = tokio::net::UnixListener::bind(&path)?;
            (directory, path.to_string_lossy().into_owned(), listener)
        };

        #[cfg(windows)]
        let (address, mut listener) = {
            let address = format!(r"\\.\pipe\ollie_ext_{}", Uuid::new_v4().simple());
            let listener = tokio::net::windows::named_pipe::ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&address)?;
            (address, listener)
        };

        let auth_token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let descriptor = ExtensionBridgeDescriptor {
            address: address.clone(),
            auth_token: auth_token.clone(),
            pid: std::process::id(),
        };
        let descriptor_path = paths.browser_extension_bridge_path();
        let descriptor_bytes = serde_json::to_vec_pretty(&descriptor)
            .map_err(|e| io::Error::other(e.to_string()))?;
        write_file_atomic(&descriptor_path, &descriptor_bytes, true)
            .map_err(|e| io::Error::other(e.to_string()))?;

        let (lifetime, mut stop) = watch::channel(());
        let expected_token = auth_token.clone();
        #[cfg(windows)]
        let pipe_name = address.clone();

        handle.spawn(async move {
            loop {
                #[cfg(unix)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    res = listener.accept() => match res {
                        Ok((stream, _)) => stream,
                        Err(err) => {
                            warn!(error = %err, "Extension bridge listener accept failed");
                            break;
                        }
                    },
                };

                #[cfg(windows)]
                let stream = tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    res = listener.connect() => {
                        if let Err(err) = res {
                            warn!(error = %err, "Extension bridge named pipe connect failed");
                            break;
                        }
                        let next = match tokio::net::windows::named_pipe::ServerOptions::new()
                            .reject_remote_clients(true)
                            .create(&pipe_name)
                        {
                            Ok(next) => next,
                            Err(err) => {
                                warn!(error = %err, "Failed creating next named pipe instance");
                                break;
                            }
                        };
                        std::mem::replace(&mut listener, next)
                    },
                };

                let engine_weak = engine.clone();
                let expected = expected_token.clone();
                let conn_stop = stop.clone();
                tokio::spawn(async move {
                    serve_extension_connection(stream, engine_weak, expected, conn_stop).await;
                });
            }
        });

        info!(address = %address, "Started Chrome extension bridge listener");
        Ok(Self {
            address,
            auth_token,
            descriptor_path,
            _lifetime: lifetime,
            #[cfg(unix)]
            _directory: directory,
        })
    }

    #[cfg(test)]
    pub(crate) fn address(&self) -> &str {
        &self.address
    }
}

impl Drop for ExtensionBridgeServer {
    fn drop(&mut self) {
        // Only remove extension-bridge.json if it still points to this server instance.
        let owned = fs::read_to_string(&self.descriptor_path)
            .ok()
            .and_then(|s| serde_json::from_str::<ExtensionBridgeDescriptor>(&s).ok())
            .is_some_and(|d| d.auth_token == self.auth_token && d.address == self.address);
        if owned {
            let _ = fs::remove_file(&self.descriptor_path);
        }
    }
}

static NEXT_EXTENSION_CONN_ID: AtomicU64 = AtomicU64::new(1);

async fn serve_extension_connection(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    engine_weak: Weak<OllieEngine>,
    expected_token: String,
    mut stop: watch::Receiver<()>,
) {
    let (read_half, mut writer) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);

    // 1. Authenticate local relay process using the 0o600 bridge token.
    let auth_line = match tokio::time::timeout(AUTH_TIMEOUT, read_bounded_line(&mut reader, 256))
        .await
    {
        Ok(Ok(Some(line))) => line,
        _ => return,
    };
    if auth_line != expected_token {
        warn!("Rejected unauthenticated connection on Chrome extension bridge");
        return;
    }

    let Some(engine) = engine_weak.upgrade() else {
        return;
    };

    // If user manually paused extension auto-connect or disabled it, notify offline cleanly
    // so Chrome does not show a false green "ON" badge while paused.
    if engine.is_extension_auto_connect_blocked() {
        let _ = write_json_line(&mut writer, &json!({ "type": "status", "state": "desktop_offline" }))
            .await;
        return;
    }

    // 2. Handshake: read `hello` and reply with `welcome`.
    let hello_line = match tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        read_bounded_line(&mut reader, 64 * 1024),
    )
    .await
    {
        Ok(Ok(Some(line))) => line,
        _ => return,
    };
    let hello: Value = match serde_json::from_str(&hello_line) {
        Ok(v) => v,
        Err(_) => return,
    };
    if hello.get("type").and_then(Value::as_str) != Some("hello") {
        return;
    }
    let proto_version = hello
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if proto_version != u64::from(EXTENSION_PROTOCOL_VERSION) {
        warn!(proto_version, "Unsupported Chrome extension protocol version");
        return;
    }
    let extension_version = hello
        .get("extensionVersion")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let (locale, group_new_tabs) = engine.extension_config_snapshot();
    let welcome = json!({
        "type": "welcome",
        "protocolVersion": EXTENSION_PROTOCOL_VERSION,
        "desktopVersion": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "locale": locale,
        "groupNewTabs": group_new_tabs,
    });
    if write_json_line(&mut writer, &welcome).await.is_err() {
        return;
    }

    // 3. Create channel-backed CdpClient and register with OllieEngine's ChromeSession.
    let conn_id = NEXT_EXTENSION_CONN_ID.fetch_add(1, Ordering::SeqCst);
    let (cdp_out_tx, mut cdp_out_rx) = mpsc::channel::<String>(256);
    let (cdp_in_tx, cdp_in_rx) = mpsc::channel::<String>(256);
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<Value>(32);

    let client = CdpClient::from_channels(
        format!("extension://{NATIVE_MESSAGING_HOST_NAME}"),
        cdp_out_tx,
        cdp_in_rx,
    );

    if !engine.activate_extension_connection(conn_id, client, extension_version, ctrl_tx) {
        // E.g. RemoteDebugging is currently active or engine became paused during handshake.
        let _ = write_json_line(&mut writer, &json!({ "type": "status", "state": "desktop_offline" }))
            .await;
        return;
    }

    // Fetch live tabs & emit `ChromeStatusChanged` asynchronously AFTER entering the I/O pump.
    let engine_refresh = Arc::clone(&engine);
    tokio::spawn(async move {
        engine_refresh.emit_extension_connected_status(conn_id).await;
    });

    // 4. Bidirectional CDP + heartbeat + config pump.
    let mut reassembler = ChunkReassembler::new();
    let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume initial immediate tick
    let mut last_activity = Instant::now();

    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => {
                break;
            }
            line_res = read_bounded_line(&mut reader, MAX_IPC_LINE_BYTES) => {
                let Ok(Some(line)) = line_res else {
                    break;
                };
                if line.trim().is_empty() {
                    continue;
                }
                last_activity = Instant::now();
                let complete = match reassembler.accept_message(&line) {
                    Ok(Some(msg)) => msg,
                    Ok(None) => continue,
                    Err(err) => {
                        warn!(error = %err, "Invalid chunk on extension bridge");
                        continue;
                    }
                };
                let Ok(msg) = serde_json::from_str::<Value>(&complete) else {
                    continue;
                };
                match msg.get("type").and_then(Value::as_str) {
                    Some("cdp") => {
                        if let Some(payload) = msg.get("payload") {
                            let serialized = payload.to_string();
                            if cdp_in_tx.send(serialized).await.is_err() {
                                break;
                            }
                        }
                    }
                    Some("ping") => {
                        let ts = msg.get("ts").cloned().unwrap_or_else(|| json!(Utc::now().timestamp_millis()));
                        if write_json_line(&mut writer, &json!({ "type": "pong", "ts": ts })).await.is_err() {
                            break;
                        }
                    }
                    Some("pong") => {}
                    Some("config") => {
                        if let Some(group_tabs) = msg.get("groupNewTabs").and_then(Value::as_bool) {
                            engine.sync_extension_group_tabs_from_peer(group_tabs);
                        }
                    }
                    Some("hello") => {
                        let (loc, group) = engine.extension_config_snapshot();
                        let re_welcome = json!({
                            "type": "welcome",
                            "protocolVersion": EXTENSION_PROTOCOL_VERSION,
                            "desktopVersion": env!("CARGO_PKG_VERSION"),
                            "pid": std::process::id(),
                            "locale": loc,
                            "groupNewTabs": group,
                        });
                        if write_json_line(&mut writer, &re_welcome).await.is_err() {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            cdp_req = cdp_out_rx.recv() => {
                let Some(raw_cdp) = cdp_req else {
                    // CdpClient was disconnected by Ollie (e.g. user clicked Disconnect or shutdown).
                    break;
                };
                let Ok(payload) = serde_json::from_str::<Value>(&raw_cdp) else {
                    continue;
                };
                let envelope = json!({ "type": "cdp", "payload": payload });
                if write_json_line(&mut writer, &envelope).await.is_err() {
                    break;
                }
            }
            ctrl = ctrl_rx.recv() => {
                let Some(msg) = ctrl else {
                    break;
                };
                if write_json_line(&mut writer, &msg).await.is_err() {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if last_activity.elapsed() > HEARTBEAT_TIMEOUT {
                    warn!(conn_id, "Chrome extension bridge heartbeat timed out");
                    break;
                }
                let ping = json!({ "type": "ping", "ts": Utc::now().timestamp_millis() });
                if write_json_line(&mut writer, &ping).await.is_err() {
                    break;
                }
            }
        }
    }

    drop(cdp_in_tx);
    engine.on_extension_disconnected(conn_id);
}

async fn write_json_line<W: AsyncWrite + Unpin>(writer: &mut W, value: &Value) -> io::Result<()> {
    let serialized = serde_json::to_string(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    writer.write_all(serialized.as_bytes()).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await
}

/// Engine-owned runtime state for the Chrome extension bridge listener and native host registration.
pub(crate) struct ChromeExtensionRuntime {
    engine: Mutex<Option<Weak<OllieEngine>>>,
    runtime: Mutex<Option<tokio::runtime::Handle>>,
    server: Mutex<Option<ExtensionBridgeServer>>,
    home_dir: Mutex<Option<PathBuf>>,
    host_enabled: AtomicBool,
    native_host_installed: AtomicBool,
    paused: AtomicBool,
}

impl Default for ChromeExtensionRuntime {
    fn default() -> Self {
        Self {
            engine: Mutex::new(None),
            runtime: Mutex::new(None),
            server: Mutex::new(None),
            home_dir: Mutex::new(None),
            host_enabled: AtomicBool::new(false),
            native_host_installed: AtomicBool::new(false),
            paused: AtomicBool::new(false),
        }
    }
}

impl ChromeExtensionRuntime {
    pub(crate) fn attach_engine(&self, engine: Weak<OllieEngine>) {
        *self.engine.lock() = Some(engine);
    }

    pub(crate) fn engine_weak(&self) -> Option<Weak<OllieEngine>> {
        self.engine.lock().clone()
    }

    pub(crate) fn remember_runtime(&self) -> Option<tokio::runtime::Handle> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            *self.runtime.lock() = Some(handle.clone());
            return Some(handle);
        }
        self.runtime.lock().clone()
    }

    pub(crate) fn set_home_dir(&self, home: Option<PathBuf>) {
        *self.home_dir.lock() = home;
    }

    pub(crate) fn home_dir(&self) -> Option<PathBuf> {
        self.home_dir.lock().clone()
    }

    pub(crate) fn set_host_enabled(&self, enabled: bool) {
        self.host_enabled.store(enabled, Ordering::SeqCst);
    }

    pub(crate) fn is_host_enabled(&self) -> bool {
        self.host_enabled.load(Ordering::SeqCst)
    }

    pub(crate) fn set_native_host_installed(&self, installed: bool) {
        self.native_host_installed.store(installed, Ordering::SeqCst);
    }

    pub(crate) fn is_native_host_installed(&self) -> bool {
        self.native_host_installed.load(Ordering::SeqCst)
    }

    pub(crate) fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }

    pub(crate) fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub(crate) fn ensure_server_running(&self, paths: &OlliePaths) -> io::Result<()> {
        let mut guard = self.server.lock();
        if guard.is_some() {
            return Ok(());
        }
        let Some(engine) = self.engine_weak() else {
            return Ok(());
        };
        let Some(handle) = self.remember_runtime() else {
            return Ok(());
        };
        let server = ExtensionBridgeServer::start(paths, engine, &handle)?;
        *guard = Some(server);
        Ok(())
    }

    pub(crate) fn stop_server(&self) {
        let _ = self.server.lock().take();
    }

    #[cfg(test)]
    pub(crate) fn bridge_address(&self) -> Option<String> {
        self.server.lock().as_ref().map(|s| s.address().to_string())
    }
}

// =============================================================================
// Headless Native Host Relay (`run_chrome_native_host`)
// =============================================================================

#[cfg(unix)]
async fn connect_bridge(address: &str) -> io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(address).await
}

#[cfg(windows)]
async fn connect_bridge(
    address: &str,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    if !address.starts_with(r"\\.\pipe\ollie_ext_") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid Ollie extension bridge pipe address",
        ));
    }
    for _ in 0..50 {
        match ClientOptions::new().open(address) {
            Err(err) if err.raw_os_error() == Some(231) => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            result => return result,
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "Ollie extension bridge pipe busy",
    ))
}

/// Relay Native Messaging frames on `(stdin, stdout)` to the running Ollie Desktop
/// extension bridge described in `<OLLIE_HOME>/browser/extension-bridge.json`.
///
/// If Ollie Desktop is offline or unreachable, writes `{ "type": "status", "state": "desktop_offline" }`
/// in Native Messaging framing to `stdout` and returns `Ok(())`.
pub async fn relay_native_streams<R, W>(
    paths: &OlliePaths,
    mut stdin: R,
    mut stdout: W,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let descriptor_path = paths.browser_extension_bridge_path();
    let descriptor = fs::read_to_string(&descriptor_path)
        .ok()
        .and_then(|s| serde_json::from_str::<ExtensionBridgeDescriptor>(&s).ok());

    let Some(descriptor) = descriptor else {
        write_desktop_offline(&mut stdout).await?;
        return Ok(());
    };

    let stream = match connect_bridge(&descriptor.address).await {
        Ok(s) => s,
        Err(_) => {
            write_desktop_offline(&mut stdout).await?;
            return Ok(());
        }
    };

    let (ipc_read, mut ipc_write) = tokio::io::split(stream);
    let mut ipc_reader = BufReader::new(ipc_read);

    // Send authentication token line.
    if ipc_write
        .write_all(format!("{}\n", descriptor.auth_token).as_bytes())
        .await
        .is_err()
        || ipc_write.flush().await.is_err()
    {
        write_desktop_offline(&mut stdout).await?;
        return Ok(());
    }

    let mut reassembler = ChunkReassembler::new();

    let stdin_to_ipc = async {
        while let Some(raw_frame) = read_native_message_async(&mut stdin).await? {
            let text = String::from_utf8(raw_frame).map_err(|err| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Non-UTF-8 Native Messaging frame from Chrome: {err}"),
                )
            })?;
            let Some(complete) = reassembler.accept_message(&text)? else {
                continue;
            };
            let single_line = compact_single_line_json(&complete)?;
            ipc_write.write_all(single_line.as_bytes()).await?;
            ipc_write.write_all(b"\n").await?;
            ipc_write.flush().await?;
        }
        Ok::<(), io::Error>(())
    };

    let ipc_to_stdout = async {
        while let Some(line) = read_bounded_line(&mut ipc_reader, MAX_IPC_LINE_BYTES).await? {
            if line.trim().is_empty() {
                continue;
            }
            let frames = encode_native_frames(&line)?;
            for frame in frames {
                write_native_message_async(&mut stdout, frame.as_bytes()).await?;
            }
        }
        Ok::<(), io::Error>(())
    };

    tokio::select! {
        res = stdin_to_ipc => res,
        res = ipc_to_stdout => res,
    }
}

async fn write_desktop_offline<W: AsyncWrite + Unpin>(stdout: &mut W) -> io::Result<()> {
    let msg = json!({
        "type": "status",
        "state": "desktop_offline",
    })
    .to_string();
    write_native_message_async(stdout, msg.as_bytes()).await
}

/// Entry point invoked when `ollie-desktop` is launched by Chrome as a Native Messaging Host
/// (`chrome-extension://<id>/` or `--chrome-native-host`).
///
/// Never opens a GUI window, Dock icon, or SQLite database. Returns process exit code `0`
/// on clean EOF or `desktop_offline`.
pub fn run_chrome_native_host() -> i32 {
    let paths = match OlliePaths::resolve() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("ollie chrome-native-host: failed to resolve OlliePaths: {err}");
            let mut stdout = io::stdout().lock();
            let _ = write_native_message(
                &mut stdout,
                br#"{"type":"status","state":"desktop_offline"}"#,
            );
            return 0;
        }
    };

    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|runtime| {
            let res = runtime.block_on(relay_native_streams(
                &paths,
                tokio::io::stdin(),
                tokio::io::stdout(),
            ));
            // Stdin read thread may still be blocked after Desktop disconnects.
            runtime.shutdown_background();
            res
        });

    match result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("ollie chrome-native-host: relay ended with error: {err}");
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::keep_awake::KeepAwakeController;
    use crate::HostBridge;
    use ollie_agents::AgentRuntime;
    use ollie_core::{
        AgentExecutionMode, ChromeConnectionSource, ChromeConnectionState, EngineEvent,
        KeepAwakeMode,
    };
    use ollie_storage::OllieStore;
    use tempfile::TempDir;

    struct ExtTestBridge {
        events: Mutex<Vec<EngineEvent>>,
    }

    impl ExtTestBridge {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(Vec::new()),
            })
        }
    }

    impl HostBridge for ExtTestBridge {
        fn emit_event(&self, event: &EngineEvent) {
            self.events.lock().push(event.clone());
        }

        fn notify(&self, _title: &str, _body: &str) {}

        fn update_tray(
            &self,
            _running_turns: usize,
            _pending_approvals: usize,
            _mode: KeepAwakeMode,
            _active: bool,
        ) {
        }
    }

    fn make_ext_test_engine() -> (TempDir, Arc<OllieEngine>, Arc<ExtTestBridge>) {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open_in_memory().unwrap());
        let agents = Arc::new(AgentRuntime::new());
        let keep_awake = Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto));
        let bridge = ExtTestBridge::new();
        let engine = OllieEngine::new(
            paths,
            store,
            agents,
            keep_awake,
            bridge.clone() as Arc<dyn HostBridge>,
        );
        (tmp, engine, bridge)
    }

    #[test]
    fn native_messaging_u32_framing_roundtrip_and_eof() {
        let mut buf = Vec::new();
        let msg1 = br#"{"type":"hello","protocolVersion":1}"#;
        let msg2 = br#"{"type":"ping","ts":123456}"#;
        write_native_message(&mut buf, msg1).unwrap();
        write_native_message(&mut buf, msg2).unwrap();

        assert_eq!(&buf[..4], &(msg1.len() as u32).to_ne_bytes());

        let mut cursor = io::Cursor::new(buf);
        assert_eq!(read_native_message(&mut cursor).unwrap().as_deref(), Some(msg1.as_slice()));
        assert_eq!(read_native_message(&mut cursor).unwrap().as_deref(), Some(msg2.as_slice()));
        assert_eq!(read_native_message(&mut cursor).unwrap(), None);

        // Zero-length frame is rejected.
        let mut zero = io::Cursor::new(0u32.to_ne_bytes().to_vec());
        assert!(read_native_message(&mut zero).is_err());

        // Oversized length prefix (> 32 MiB) is rejected.
        let mut huge = io::Cursor::new(((MAX_REASSEMBLED_MESSAGE_BYTES + 1) as u32).to_ne_bytes().to_vec());
        assert!(read_native_message(&mut huge).is_err());
    }

    #[test]
    fn chunking_and_reassembly_roundtrip_above_one_mib_in_both_modes() {
        // Construct a ~1.6 MiB JSON payload simulating a Retina PNG screenshot response.
        let big_data = "A".repeat(1_600_000);
        let original = json!({
            "type": "cdp",
            "payload": {
                "id": 9,
                "result": { "data": big_data }
            }
        })
        .to_string();
        assert!(original.len() > 1_048_576);

        let frames = encode_native_frames(&original).unwrap();
        assert!(frames.len() >= 3);
        for frame in &frames {
            // Every chunk frame must fit comfortably under Chrome's 1 MiB Native Messaging limit.
            assert!(
                frame.len() < 800 * 1024,
                "chunk frame len {} too large",
                frame.len()
            );
            let parsed: Value = serde_json::from_str(frame).unwrap();
            assert_eq!(parsed["type"], "chunk");
            assert_eq!(parsed["encoding"], "base64");
        }

        // Reassemble out-of-order to verify index ordering.
        let mut reassembler = ChunkReassembler::new();
        let mut result = None;
        for frame in frames.iter().rev() {
            if let Some(done) = reassembler.accept_message(frame).unwrap() {
                result = Some(done);
            }
        }
        assert_eq!(result.as_deref(), Some(original.as_str()));

        // Also verify compatibility with a sender that slices whole-message base64 at arbitrary boundaries.
        let whole_b64 = STANDARD.encode(original.as_bytes());
        let split1 = 100_001; // not a multiple of 4!
        let split2 = 900_003;
        let whole_chunks = [
            &whole_b64[..split1],
            &whole_b64[split1..split2],
            &whole_b64[split2..],
        ];
        let mut reassembler2 = ChunkReassembler::new();
        let mut result2 = None;
        for (i, part) in whole_chunks.iter().enumerate() {
            let env = json!({
                "type": "chunk",
                "id": "whole-b64-test",
                "index": i,
                "total": whole_chunks.len(),
                "encoding": "base64",
                "data": part,
            })
            .to_string();
            if let Some(done) = reassembler2.accept_message(&env).unwrap() {
                result2 = Some(done);
            }
        }
        assert_eq!(result2.as_deref(), Some(original.as_str()));

        // Duplicate chunk index is rejected.
        let mut bad = ChunkReassembler::new();
        let c0 = json!({
            "type": "chunk",
            "id": "dup",
            "index": 0,
            "total": 2,
            "encoding": "base64",
            "data": "YWJj"
        })
        .to_string();
        assert!(bad.accept_message(&c0).unwrap().is_none());
        assert!(bad.accept_message(&c0).is_err());
    }

    #[test]
    fn sync_extension_files_materializes_updates_and_prunes_stale_files() {
        let tmp = TempDir::new().unwrap();
        let ext_dir = tmp.path().join("chrome-extension");

        let v1: &[(&str, &[u8])] = &[
            ("manifest.json", br#"{"version":"1.0.0"}"#),
            ("src/background.js", b"console.log('v1');"),
            ("src/legacy.js", b"old"),
        ];
        sync_extension_files(&ext_dir, v1).unwrap();
        assert_eq!(
            fs::read_to_string(ext_dir.join("manifest.json")).unwrap(),
            r#"{"version":"1.0.0"}"#
        );
        assert!(ext_dir.join("src/legacy.js").is_file());

        // Upgrade removes stale `src/legacy.js` and updates `manifest.json` in place.
        let v2: &[(&str, &[u8])] = &[
            ("manifest.json", br#"{"version":"1.2.1"}"#),
            ("src/background.js", b"console.log('v2');"),
        ];
        sync_extension_files(&ext_dir, v2).unwrap();
        assert_eq!(
            fs::read_to_string(ext_dir.join("manifest.json")).unwrap(),
            r#"{"version":"1.2.1"}"#
        );
        assert_eq!(
            fs::read_to_string(ext_dir.join("src/background.js")).unwrap(),
            "console.log('v2');"
        );
        assert!(!ext_dir.join("src/legacy.js").exists());
    }

    #[test]
    fn native_host_manifest_generation_for_macos_and_windows_in_tempdir() {
        let tmp = TempDir::new().unwrap();
        let fake_home = tmp.path().join("home");
        let app_support = fake_home.join("Library").join("Application Support");
        fs::create_dir_all(app_support.join("Google/Chrome")).unwrap();
        fs::create_dir_all(app_support.join("Arc/User Data")).unwrap();
        // Deliberately do NOT create Brave or Edge directories.

        let exe = Path::new("/Applications/Ollie.app/Contents/MacOS/ollie-desktop");
        let custom_ids = vec![
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
            "not-a-valid-id".to_string(),
            "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC".to_string(),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(), // duplicate
        ];
        let written = sync_macos_native_messaging_manifests(&fake_home, exe, &custom_ids).unwrap();
        assert_eq!(written.len(), 2);

        let chrome_manifest_path = app_support
            .join("Google/Chrome/NativeMessagingHosts")
            .join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"));
        let arc_manifest_path = app_support
            .join("Arc/User Data/NativeMessagingHosts")
            .join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"));
        assert!(chrome_manifest_path.is_file());
        assert!(arc_manifest_path.is_file());
        assert!(!app_support.join("Microsoft Edge").exists());
        assert!(!app_support.join("BraveSoftware").exists());

        let parsed: NativeMessagingManifest =
            serde_json::from_str(&fs::read_to_string(&chrome_manifest_path).unwrap()).unwrap();
        assert_eq!(parsed.name, NATIVE_MESSAGING_HOST_NAME);
        assert_eq!(parsed.host_type, "stdio");
        assert_eq!(parsed.path, exe.to_string_lossy());
        assert_eq!(
            parsed.allowed_origins,
            vec![
                format!("chrome-extension://{BUILTIN_EXTENSION_ID}/"),
                "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/".to_string(),
                "chrome-extension://cccccccccccccccccccccccccccccccc/".to_string(),
            ]
        );

        // Windows manifest JSON & HKCU registry target selection.
        let paths = OlliePaths::new(tmp.path().join("ollie-win"));
        let win_exe = Path::new(r"C:\Program Files\Ollie\ollie-desktop.exe");
        let win_manifest =
            write_windows_native_messaging_manifest(&paths, win_exe, &custom_ids).unwrap();
        assert_eq!(
            win_manifest,
            paths
                .browser_native_messaging_dir()
                .join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"))
        );
        let win_parsed: NativeMessagingManifest =
            serde_json::from_str(&fs::read_to_string(&win_manifest).unwrap()).unwrap();
        assert_eq!(win_parsed.path, r"C:\Program Files\Ollie\ollie-desktop.exe");
        assert_eq!(win_parsed.allowed_origins, parsed.allowed_origins);

        // Chrome key is always registered; Edge only when vendor key exists.
        let targets_chrome_only = windows_native_messaging_registry_targets(&[]);
        assert_eq!(
            targets_chrome_only,
            vec![r"HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ollie.browser_bridge"]
        );
        let targets_with_edge =
            windows_native_messaging_registry_targets(&[r"Software\Microsoft\Edge"]);
        assert_eq!(
            targets_with_edge,
            vec![
                r"HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ollie.browser_bridge",
                r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.ollie.browser_bridge",
            ]
        );
    }

    #[tokio::test]
    async fn native_relay_reports_desktop_offline_when_bridge_unavailable() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("ollie-offline"));
        let (_in_tx, in_rx) = tokio::io::duplex(1024);
        let (out_tx, mut out_rx) = tokio::io::duplex(1024);

        relay_native_streams(&paths, in_rx, out_tx).await.unwrap();

        let frame = read_native_message_async(&mut out_rx).await.unwrap().unwrap();
        let val: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(val["type"], "status");
        assert_eq!(val["state"], "desktop_offline");
    }

    #[tokio::test]
    async fn extension_bridge_full_lifecycle_handshake_cdp_disconnect_lost_and_reconnect() {
        let (tmp, engine, bridge) = make_ext_test_engine();
        let fake_home = tmp.path().join("fake-home");
        #[cfg(target_os = "macos")]
        fs::create_dir_all(fake_home.join("Library/Application Support/Google/Chrome")).unwrap();
        #[cfg(all(unix, not(target_os = "macos")))]
        fs::create_dir_all(fake_home.join(".config/google-chrome")).unwrap();

        engine.start_chrome_extension_bridge_with_home(Some(fake_home));
        assert!(engine.paths.browser_extension_bridge_path().is_file());
        assert!(engine.chrome_ext.bridge_address().is_some());

        // Helper simulating Chrome launching the Native Host Relay over duplex stdin/stdout.
        let spawn_mock_extension = |paths: OlliePaths, expected_group_tabs: bool| {
            let (mut ext_to_host, host_stdin) = tokio::io::duplex(2 * 1024 * 1024);
            let (host_stdout, mut host_to_ext) = tokio::io::duplex(2 * 1024 * 1024);

            let relay_task = tokio::spawn(async move {
                let _ = relay_native_streams(&paths, host_stdin, host_stdout).await;
            });

            let ext_task = tokio::spawn(async move {
                // Send hello
                let hello = json!({
                    "type": "hello",
                    "protocolVersion": 1,
                    "extensionId": BUILTIN_EXTENSION_ID,
                    "extensionVersion": "1.2.1",
                    "browser": "chrome",
                })
                .to_string();
                write_native_message_async(&mut ext_to_host, hello.as_bytes())
                    .await
                    .unwrap();

                // Receive welcome
                let welcome_raw = read_native_message_async(&mut host_to_ext)
                    .await
                    .unwrap()
                    .unwrap();
                let welcome: Value = serde_json::from_slice(&welcome_raw).unwrap();
                assert_eq!(welcome["type"], "welcome");
                assert_eq!(welcome["protocolVersion"], 1);
                assert_eq!(welcome["groupNewTabs"], expected_group_tabs);

                let mut seen_config = Vec::new();
                let mut reassembler = ChunkReassembler::new();

                while let Ok(Some(raw)) = read_native_message_async(&mut host_to_ext).await {
                    let text = String::from_utf8(raw).unwrap();
                    let Some(complete) = reassembler.accept_message(&text).unwrap() else {
                        continue;
                    };
                    let msg: Value = serde_json::from_str(&complete).unwrap();
                    match msg.get("type").and_then(Value::as_str) {
                        Some("cdp") => {
                            let req = &msg["payload"];
                            let id = req["id"].as_u64().unwrap();
                            let method = req["method"].as_str().unwrap();
                            let result = match method {
                                "Target.getTargets" => json!({
                                    "targetInfos": [{
                                        "targetId": "tab-42",
                                        "type": "page",
                                        "title": "Logged In Portal",
                                        "url": "https://portal.example.com/home"
                                    }]
                                }),
                                _ => json!({}),
                            };
                            let resp = json!({
                                "type": "cdp",
                                "payload": { "id": id, "result": result }
                            })
                            .to_string();
                            for frame in encode_native_frames(&resp).unwrap() {
                                write_native_message_async(&mut ext_to_host, frame.as_bytes())
                                    .await
                                    .unwrap();
                            }
                        }
                        Some("ping") => {
                            let pong = json!({ "type": "pong", "ts": msg["ts"] }).to_string();
                            write_native_message_async(&mut ext_to_host, pong.as_bytes())
                                .await
                                .unwrap();
                        }
                        Some("config") => {
                            seen_config.push(msg);
                        }
                        _ => {}
                    }
                }
                seen_config
            });

            (relay_task, ext_task)
        };

        // 1. Connect mock extension via real bridge socket + real Native Host relay!
        let (relay1, ext1) = spawn_mock_extension(engine.paths.clone(), true);

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let st = engine.current_chrome_status().await.unwrap();
                if st.state == ChromeConnectionState::Connected {
                    assert_eq!(st.source, Some(ChromeConnectionSource::Extension));
                    assert_eq!(st.extension_version.as_deref(), Some("1.2.1"));
                    // Auto new tab in Ollie group is the default (`selected_target_id == None`).
                    assert_eq!(st.selected_target_id, None);
                    assert_eq!(st.tabs.len(), 1);
                    assert_eq!(st.tabs[0].target_id, "tab-42");
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("extension should auto-connect");

        // Even with selected_target_id == None, Extension mode injects ollie_browser MCP bridge!
        let servers = engine.resolve_turn_mcp_servers(AgentExecutionMode::Plan);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].args[1], "--browser-bridge");

        // Pin tab-42, then reset back to auto new tab (None).
        let pinned = engine
            .select_chrome_tab(Some("tab-42".into()))
            .await
            .unwrap();
        assert_eq!(pinned.selected_target_id.as_deref(), Some("tab-42"));
        let unpinned = engine.select_chrome_tab(None).await.unwrap();
        assert_eq!(unpinned.selected_target_id, None);

        // Updating locale / groupNewTabs sends a `config` frame over the live extension channel.
        let mut settings = engine.store.get_settings().unwrap();
        settings.locale = "en-US".into();
        settings.browser_use.extension_group_tabs = false;
        engine.update_settings(settings).unwrap();

        // 2. Unexpected drop (e.g. Chrome closed) -> fail-closed `Lost`, never falls back to managed Chrome!
        ext1.abort();
        relay1.abort();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if engine.current_chrome_status().await.unwrap().state
                    == ChromeConnectionState::Lost
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("unexpected drop should transition to Lost");
        assert!(engine
            .resolve_turn_mcp_servers(AgentExecutionMode::Auto)
            .is_empty());

        // 3. Extension reconnects -> automatically recovers from `Lost` to `Connected`!
        let (relay2, ext2) = spawn_mock_extension(engine.paths.clone(), false);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if engine.current_chrome_status().await.unwrap().state
                    == ChromeConnectionState::Connected
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("extension reconnect should recover from Lost");

        // 4. User clicks Disconnect -> pauses auto-connect, returns Disconnected (managed Chrome works).
        let disconnected = engine.disconnect_current_chrome();
        assert_eq!(disconnected.state, ChromeConnectionState::Disconnected);
        assert!(engine.chrome_ext.is_paused());
        let managed_servers = engine.resolve_turn_mcp_servers(AgentExecutionMode::Plan);
        assert_eq!(managed_servers.len(), 1);
        assert_ne!(managed_servers[0].args.get(1).map(String::as_str), Some("--browser-bridge"));
        let _ = tokio::time::timeout(Duration::from_secs(2), relay2).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), ext2).await;

        // While paused, a new relay receives desktop_offline cleanly.
        {
            let (_in_tx, in_rx) = tokio::io::duplex(1024);
            let (out_tx, mut out_rx) = tokio::io::duplex(1024);
            relay_native_streams(&engine.paths, in_rx, out_tx)
                .await
                .unwrap();
            let frame = read_native_message_async(&mut out_rx).await.unwrap().unwrap();
            let val: Value = serde_json::from_slice(&frame).unwrap();
            assert_eq!(val["state"], "desktop_offline");
        }

        // 5. User clicks Reconnect Extension -> clears pause, re-accepts extension connection!
        let _ = engine.reconnect_chrome_extension().await.unwrap();
        assert!(!engine.chrome_ext.is_paused());
        let (relay3, ext3) = spawn_mock_extension(engine.paths.clone(), false);
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if engine.current_chrome_status().await.unwrap().state
                    == ChromeConnectionState::Connected
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("extension should connect after reconnect_chrome_extension");

        // Verify ChromeStatusChanged events were emitted during transitions.
        let saw_connected = bridge.events.lock().iter().any(|ev| {
            matches!(
                ev,
                EngineEvent::ChromeStatusChanged { status }
                    if status.state == ChromeConnectionState::Connected
                        && status.source == Some(ChromeConnectionSource::Extension)
            )
        });
        let saw_lost = bridge.events.lock().iter().any(|ev| {
            matches!(
                ev,
                EngineEvent::ChromeStatusChanged { status }
                    if status.state == ChromeConnectionState::Lost
            )
        });
        assert!(saw_connected);
        assert!(saw_lost);

        // Clean shutdown removes extension-bridge.json.
        engine.shutdown().await;
        assert!(!engine.paths.browser_extension_bridge_path().exists());
        ext3.abort();
        relay3.abort();
    }

    #[tokio::test]
    async fn extension_bridge_handles_large_chunked_cdp_messages_and_settings_manifest_resync() {
        let (tmp, engine, _bridge) = make_ext_test_engine();
        let fake_home = tmp.path().join("fake-home");
        #[cfg(target_os = "macos")]
        fs::create_dir_all(fake_home.join("Library/Application Support/Google/Chrome")).unwrap();
        #[cfg(all(unix, not(target_os = "macos")))]
        fs::create_dir_all(fake_home.join(".config/google-chrome")).unwrap();

        engine.start_chrome_extension_bridge_with_home(Some(fake_home.clone()));

        // Verify prepare_chrome_extension_dir and custom_extension_ids resync into TempDir home.
        let dir = engine.prepare_chrome_extension_dir().unwrap();
        assert_eq!(PathBuf::from(&dir), engine.paths.browser_extension_dir());

        let custom_id = "dddddddddddddddddddddddddddddddd".to_string();
        let mut settings = engine.store.get_settings().unwrap();
        settings.browser_use.custom_extension_ids = vec![custom_id.clone()];
        engine.update_settings(settings.clone()).unwrap();

        #[cfg(target_os = "macos")]
        {
            let manifest_path = fake_home
                .join("Library/Application Support/Google/Chrome/NativeMessagingHosts")
                .join(format!("{NATIVE_MESSAGING_HOST_NAME}.json"));
            let manifest: NativeMessagingManifest =
                serde_json::from_str(&fs::read_to_string(manifest_path).unwrap()).unwrap();
            assert!(manifest
                .allowed_origins
                .contains(&format!("chrome-extension://{custom_id}/")));
        }

        // Launch relay + mock extension that echoes a >1.2 MiB Retina screenshot payload.
        let large_png_b64 = "R".repeat(1_250_000);
        let expected_png = large_png_b64.clone();
        let paths = engine.paths.clone();
        let (mut ext_to_host, host_stdin) = tokio::io::duplex(4 * 1024 * 1024);
        let (host_stdout, mut host_to_ext) = tokio::io::duplex(4 * 1024 * 1024);

        let relay_task = tokio::spawn(async move {
            let _ = relay_native_streams(&paths, host_stdin, host_stdout).await;
        });

        let ext_task = tokio::spawn(async move {
            let hello = json!({
                "type": "hello",
                "protocolVersion": 1,
                "extensionId": BUILTIN_EXTENSION_ID,
                "extensionVersion": "1.2.1",
                "browser": "chrome",
            })
            .to_string();
            write_native_message_async(&mut ext_to_host, hello.as_bytes())
                .await
                .unwrap();
            let _welcome = read_native_message_async(&mut host_to_ext)
                .await
                .unwrap()
                .unwrap();

            let mut reassembler = ChunkReassembler::new();
            while let Ok(Some(raw)) = read_native_message_async(&mut host_to_ext).await {
                assert!(
                    raw.len() < 1_048_576,
                    "host->ext Native Messaging frame must stay below 1 MiB, got {}",
                    raw.len()
                );
                let text = String::from_utf8(raw).unwrap();
                let Some(complete) = reassembler.accept_message(&text).unwrap() else {
                    continue;
                };
                let msg: Value = serde_json::from_str(&complete).unwrap();
                if msg.get("type").and_then(Value::as_str) == Some("cdp") {
                    let id = msg["payload"]["id"].as_u64().unwrap();
                    let method = msg["payload"]["method"].as_str().unwrap();
                    let result = match method {
                        "Target.getTargets" => json!({ "targetInfos": [] }),
                        "Page.captureScreenshot" => json!({
                            "data": large_png_b64,
                            "echoLen": msg["payload"]["params"]["big"].as_str().map(str::len).unwrap_or(0)
                        }),
                        _ => json!({}),
                    };
                    let resp = json!({
                        "type": "cdp",
                        "payload": { "id": id, "result": result }
                    })
                    .to_string();
                    for frame in encode_native_frames(&resp).unwrap() {
                        assert!(frame.len() < 1_048_576);
                        write_native_message_async(&mut ext_to_host, frame.as_bytes())
                            .await
                            .unwrap();
                    }
                }
            }
        });

        // Wait for extension to connect.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if engine.current_chrome_status().await.unwrap().state
                    == ChromeConnectionState::Connected
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("extension connected");

        // Grab active CdpClient and send a >700 KiB command (triggers host->ext chunking!)
        // and receive a >1.25 MiB response (triggers ext->host chunking!).
        let client = {
            let session = engine.chrome.lock();
            match &*session {
                crate::chrome::ChromeSession::Connected(active) => active.client_for_test(),
                _ => panic!("expected connected extension session"),
            }
        };
        let big_arg = "X".repeat(700_000);
        let res = client
            .send("Page.captureScreenshot", json!({ "big": big_arg }), None)
            .await
            .unwrap();
        assert_eq!(res["echoLen"], 700_000);
        assert_eq!(res["data"].as_str().unwrap(), expected_png.as_str());

        // Disabling extension_enabled in settings stops listener & disconnects extension session.
        settings.browser_use.extension_enabled = false;
        engine.update_settings(settings).unwrap();
        assert_eq!(
            engine.current_chrome_status().await.unwrap().state,
            ChromeConnectionState::Disconnected
        );
        assert!(!engine.paths.browser_extension_bridge_path().exists());

        ext_task.abort();
        relay_task.abort();
        engine.shutdown().await;
    }

    #[test]
    fn bundled_extension_materializes_all_13_files_and_matches_builtin_id() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        let dir = sync_bundled_extension(&paths).unwrap();
        assert_eq!(dir, paths.browser_extension_dir());

        assert_eq!(BUNDLED_EXTENSION_FILES.len(), 13);
        for (rel, expected_bytes) in BUNDLED_EXTENSION_FILES {
            let file_path = dir.join(rel);
            assert!(file_path.is_file(), "missing materialized file: {rel}");
            assert_eq!(fs::read(&file_path).unwrap().as_slice(), *expected_bytes);
        }

        // Verify manifest.json version matches workspace version and key derives BUILTIN_EXTENSION_ID.
        let manifest_text = fs::read_to_string(dir.join("manifest.json")).unwrap();
        let manifest: Value = serde_json::from_str(&manifest_text).unwrap();
        assert_eq!(manifest["version"], env!("CARGO_PKG_VERSION"));
        let key_b64 = manifest["key"].as_str().expect("manifest key present");
        let spki_der = STANDARD.decode(key_b64).expect("valid SPKI base64");
        let digest = Sha256::digest(&spki_der);
        let mut derived = String::with_capacity(32);
        for &byte in &digest[..16] {
            derived.push((b'a' + (byte >> 4)) as char);
            derived.push((b'a' + (byte & 0x0f)) as char);
        }
        assert_eq!(derived, BUILTIN_EXTENSION_ID);
    }

    #[tokio::test]
    async fn dual_mode_remote_debugging_not_hijacked_by_extension_and_survives_extension_disable() {
        let (tmp, engine, _bridge) = make_ext_test_engine();
        let fake_home = tmp.path().join("fake-home");
        engine.start_chrome_extension_bridge_with_home(Some(fake_home));

        // Put ChromeSession into `Connecting` (manual RemoteDebugging in progress).
        let pending = engine.connect_chrome_with(std::future::pending());
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("discovery should remain pending"),
            _ = tokio::task::yield_now() => (),
        }
        assert!(engine.is_extension_auto_connect_blocked());

        // An incoming extension relay while RemoteDebugging is connecting receives desktop_offline.
        let (_in_tx, in_rx) = tokio::io::duplex(1024);
        let (out_tx, mut out_rx) = tokio::io::duplex(1024);
        relay_native_streams(&engine.paths, in_rx, out_tx)
            .await
            .unwrap();
        let frame = read_native_message_async(&mut out_rx).await.unwrap().unwrap();
        let val: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(val["state"], "desktop_offline");

        // Disabling extension_enabled does not cancel an active RemoteDebugging session/connect.
        let mut settings = engine.store.get_settings().unwrap();
        settings.browser_use.extension_enabled = false;
        engine.update_settings(settings).unwrap();
        assert_eq!(
            engine.current_chrome_status().await.unwrap().state,
            ChromeConnectionState::Connecting
        );

        engine.disconnect_current_chrome();
        assert!(matches!(pending.await, Err(OllieError::Cancelled(_))));
        engine.shutdown().await;
    }
}

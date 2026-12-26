//! Authenticate attachment receipts before any snapshot, CLI process or model request.
use base64::Engine as _;
use ollie_core::{
    attachments::{validate_limits, MAX_FILE_BYTES},
    AttachmentRef, OllieError, OlliePaths, OllieResult,
};
use ollie_storage::OllieStore;
use std::path::Path;
use std::sync::Arc;

pub(super) async fn validate_attachments(
    paths: &OlliePaths,
    store: &Arc<OllieStore>,
    attachments: &[AttachmentRef],
) -> OllieResult<()> {
    if attachments.is_empty() {
        return Ok(());
    }
    validate_limits(attachments)?;
    let store = Arc::clone(store);
    let dir = paths.blobs_dir();
    let attachments = attachments.to_owned();
    tokio::task::spawn_blocking(move || store.validate_staged_attachments(&dir, &attachments))
        .await
        .map_err(|error| OllieError::Storage(error.to_string()))?
}

fn sniff_raster_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// Strictly sandboxed preview reader for staged raster image blobs inside `state/blobs`.
pub(super) fn read_staged_image_data_url(paths: &OlliePaths, raw_path: &str) -> OllieResult<String> {
    let blobs_root = std::fs::canonicalize(paths.blobs_dir())
        .map_err(|e| OllieError::NotFound(format!("blobs directory unavailable: {e}")))?;
    let target = std::fs::canonicalize(Path::new(raw_path))
        .map_err(|e| OllieError::NotFound(format!("attachment not found: {e}")))?;
    if !target.starts_with(&blobs_root) || !target.is_file() {
        return Err(OllieError::PermissionDenied(
            "preview path must reside inside staged attachments directory".into(),
        ));
    }
    let meta = std::fs::metadata(&target)?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(OllieError::InvalidInput("attachment exceeds preview limit".into()));
    }
    let bytes = std::fs::read(&target)?;
    let mime = sniff_raster_image_mime(&bytes)
        .ok_or_else(|| OllieError::InvalidInput("unsupported raster image format".into()))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

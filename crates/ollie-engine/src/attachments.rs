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

pub(crate) fn sniff_raster_image_mime(bytes: &[u8]) -> Option<&'static str> {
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

fn has_allowed_raster_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "webp" | "gif"
            )
        })
        .unwrap_or(false)
}

/// Strictly sandboxed preview reader for staged raster image blobs inside `state/blobs`
/// as well as captured raster screenshots inside `computer/screenshots` and `browser/screenshots`.
pub(super) fn read_staged_image_data_url(paths: &OlliePaths, raw_path: &str) -> OllieResult<String> {
    let blobs_root = std::fs::canonicalize(paths.blobs_dir()).ok();
    let computer_screenshots_root = std::fs::canonicalize(paths.computer_screenshots_dir()).ok();
    let browser_screenshots_root = std::fs::canonicalize(paths.browser_screenshots_dir()).ok();

    if blobs_root.is_none()
        && computer_screenshots_root.is_none()
        && browser_screenshots_root.is_none()
    {
        return Err(OllieError::NotFound(
            "attachment preview directories unavailable".into(),
        ));
    }

    let target = std::fs::canonicalize(Path::new(raw_path))
        .map_err(|e| OllieError::NotFound(format!("attachment not found: {e}")))?;

    let allowed_in_blobs = blobs_root
        .as_ref()
        .is_some_and(|root| target.starts_with(root));
    let allowed_in_screenshots = has_allowed_raster_extension(&target)
        && (computer_screenshots_root
            .as_ref()
            .is_some_and(|root| target.starts_with(root))
            || browser_screenshots_root
                .as_ref()
                .is_some_and(|root| target.starts_with(root)));

    if (!allowed_in_blobs && !allowed_in_screenshots) || !target.is_file() {
        return Err(OllieError::PermissionDenied(
            "preview path must reside inside staged attachments or screenshots directory".into(),
        ));
    }
    let meta = std::fs::metadata(&target)?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(OllieError::InvalidInput(
            "attachment exceeds preview limit".into(),
        ));
    }
    let bytes = std::fs::read(&target)?;
    let mime = sniff_raster_image_mime(&bytes)
        .ok_or_else(|| OllieError::InvalidInput("unsupported raster image format".into()))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    const MINIMAL_JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
    const MINIMAL_PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];

    #[test]
    fn allows_blobs_computer_and_browser_screenshots_and_blocks_traversal() {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        fs::create_dir_all(paths.computer_screenshots_dir()).unwrap();
        fs::create_dir_all(paths.browser_screenshots_dir()).unwrap();

        // 1. Staged blob (no extension required)
        let blob_path = paths.blobs_dir().join("sha256_blob_entry");
        fs::write(&blob_path, MINIMAL_PNG).unwrap();
        let blob_url = read_staged_image_data_url(&paths, blob_path.to_str().unwrap()).unwrap();
        assert!(blob_url.starts_with("data:image/png;base64,"));

        // 2. Computer screenshot (.jpg)
        let comp_shot = paths.computer_screenshots_dir().join("shot-123.jpg");
        fs::write(&comp_shot, MINIMAL_JPEG).unwrap();
        let comp_url = read_staged_image_data_url(&paths, comp_shot.to_str().unwrap()).unwrap();
        assert!(comp_url.starts_with("data:image/jpeg;base64,"));

        // 3. Browser screenshot (.png)
        let browser_shot = paths.browser_screenshots_dir().join("page-1.png");
        fs::write(&browser_shot, MINIMAL_PNG).unwrap();
        let browser_url =
            read_staged_image_data_url(&paths, browser_shot.to_str().unwrap()).unwrap();
        assert!(browser_url.starts_with("data:image/png;base64,"));

        // 4. Reject non-raster extension inside computer/screenshots even with JPEG magic bytes
        let sneaky_txt = paths.computer_screenshots_dir().join("secret.txt");
        fs::write(&sneaky_txt, MINIMAL_JPEG).unwrap();
        assert!(matches!(
            read_staged_image_data_url(&paths, sneaky_txt.to_str().unwrap()),
            Err(OllieError::PermissionDenied(_))
        ));

        // 5. Reject path traversal (`..`) escaping computer/screenshots to parent dir
        let escaped = paths.computer_dir().join("outside.jpg");
        fs::write(&escaped, MINIMAL_JPEG).unwrap();
        let traversal_raw = paths
            .computer_screenshots_dir()
            .join("..")
            .join("outside.jpg");
        assert!(matches!(
            read_staged_image_data_url(&paths, traversal_raw.to_str().unwrap()),
            Err(OllieError::PermissionDenied(_))
        ));

        // 6. Reject file completely outside Ollie home
        let external = tmp.path().join("external.png");
        fs::write(&external, MINIMAL_PNG).unwrap();
        assert!(matches!(
            read_staged_image_data_url(&paths, external.to_str().unwrap()),
            Err(OllieError::PermissionDenied(_))
        ));

        // 7. Reject invalid image content even with .jpg extension inside screenshots dir
        let bogus_jpg = paths.computer_screenshots_dir().join("not-really.jpg");
        fs::write(&bogus_jpg, b"plain text not jpeg").unwrap();
        assert!(matches!(
            read_staged_image_data_url(&paths, bogus_jpg.to_str().unwrap()),
            Err(OllieError::InvalidInput(_))
        ));
    }
}

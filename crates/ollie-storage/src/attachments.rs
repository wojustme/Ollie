//! Staging and validating immutable content-addressed blobs. Never trust paths in IPC.
use super::*;
use ollie_core::{
    attachments::{extension, mime_type, read_blob, read_bounded, validate_bytes, validate_limits},
    sha256_hex,
};
use std::io::Write;

fn invalid() -> OllieError {
    OllieError::InvalidInput(
        "Unknown or modified attachment. Attach the original file again.".into(),
    )
}

fn checked_dir(dir: &Path) -> OllieResult<()> {
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(invalid());
    }
    Ok(())
}

impl OllieStore {
    pub fn stage_attachment_blob(
        &self,
        blobs_dir: &Path,
        source_path: &Path,
    ) -> OllieResult<AttachmentRef> {
        let name = source_path
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
            .ok_or_else(|| OllieError::InvalidInput("Invalid attachment name".into()))?;
        let mime = mime_type(name);
        let data = read_bounded(source_path, mime)?;
        self.persist_attachment(blobs_dir, name, mime, &data)
    }

    pub fn stage_attachment_bytes(
        &self,
        blobs_dir: &Path,
        name: &str,
        data: &[u8],
    ) -> OllieResult<AttachmentRef> {
        // The WebView provides a display name only. Never interpret it as a path.
        if name.len() > 1024
            || matches!(name.trim(), "" | "." | "..")
            || name.contains(['/', '\\', ':', '\u{2028}', '\u{2029}'])
            || name.chars().any(char::is_control)
        {
            return Err(OllieError::InvalidInput("Invalid attachment name".into()));
        }
        let mime = mime_type(name);
        validate_bytes(mime, data)?;
        self.persist_attachment(blobs_dir, name, mime, data)
    }

    fn persist_attachment(
        &self,
        blobs_dir: &Path,
        name: &str,
        mime: &str,
        data: &[u8],
    ) -> OllieResult<AttachmentRef> {
        let sha256 = sha256_hex(data);
        let root = std::path::absolute(blobs_dir)?;
        fs::create_dir_all(&root)?;
        checked_dir(&root)?;
        let bucket = root.join(&sha256[..2]);
        fs::create_dir_all(&bucket)?;
        checked_dir(&bucket)?;
        let mut dest = bucket.join(&sha256);
        if let Some(ext) = extension(name) {
            dest.set_extension(ext);
        }
        let attachment = AttachmentRef {
            attachment_id: new_id("att"),
            name: name.into(),
            mime_type: mime.into(),
            path: dest.to_str().ok_or_else(invalid)?.into(),
            size_bytes: data.len() as u64,
        };

        // Publish atomically from a private file in the same bucket. Concurrent
        // staging of identical content must neither overwrite nor follow a link.
        if !dest.try_exists()? {
            let mut temp = tempfile::NamedTempFile::new_in(&bucket)?;
            temp.write_all(data)?;
            if let Err(e) = temp.persist_noclobber(&dest) {
                if e.error.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.error.into());
                }
                read_blob(&attachment)?;
            }
        } else {
            read_blob(&attachment)?;
        }

        self.conn.lock().execute(
            "INSERT INTO attachments (attachment_id, sha256, name, mime_type, path, size_bytes, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![attachment.attachment_id, sha256, attachment.name, attachment.mime_type,
                attachment.path, attachment.size_bytes, now_rfc3339()],
        ).map_err(storage_err)?;
        Ok(attachment)
    }

    pub fn validate_staged_attachments(
        &self,
        blobs_dir: &Path,
        files: &[AttachmentRef],
    ) -> OllieResult<()> {
        validate_limits(files)?;
        let root = std::path::absolute(blobs_dir)?;
        checked_dir(&root)?;
        for a in files {
            // Authenticate every field against the staging receipt before opening a path.
            let digest: String = self.conn.lock().query_row(
                "SELECT sha256 FROM attachments WHERE attachment_id=?1 AND name=?2 AND mime_type=?3
                    AND path=?4 AND size_bytes=?5",
                params![a.attachment_id, a.name, a.mime_type, a.path, a.size_bytes],
                |row| row.get(0),
            ).optional().map_err(storage_err)?.ok_or_else(invalid)?;
            let path = Path::new(&a.path);
            if path.parent().and_then(Path::parent) != Some(root.as_path())
                || path.file_stem().and_then(|s| s.to_str()) != Some(&digest)
            {
                return Err(invalid());
            }
            // The DB mutex has been released. Rehashing does not block other queries.
            read_blob(a)?;
        }
        Ok(())
    }
}

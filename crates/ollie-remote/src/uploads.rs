//! A stream owns its uploads. A disconnect, protocol error or normal exit removes them.
use crate::Result;
use base64::Engine as _;
use ollie_core::{attachments, sha256_hex, AttachmentRef};
use std::fs;
use tempfile::TempDir;

#[derive(Default)]
pub struct Uploads {
    dir: Option<TempDir>,
    digests: Vec<String>,
    files: Vec<AttachmentRef>,
    bytes: u64,
}

impl Uploads {
    pub fn stage(&mut self, name: String, digest: String, data: String) -> Result<()> {
        if self.files.len() >= attachments::MAX_FILES
            || name.is_empty()
            || name.len() > 1024
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
            || matches!(name.as_str(), "." | "..")
            || data.len() > (attachments::MAX_FILE_BYTES as usize).div_ceil(3) * 4
        {
            return Err("Invalid SSH attachment name, size or count".into());
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(data)?;
        let size_bytes = bytes.len() as u64;
        let mime = attachments::mime_type(&name);
        attachments::validate_bytes(mime, &bytes)?;
        if self.bytes + size_bytes > attachments::MAX_TURN_BYTES || sha256_hex(&bytes) != digest {
            return Err("SSH attachment size or checksum mismatch".into());
        }
        // Build the path from the verified content + a bounded ASCII extension only.
        // A distinct parent per attachment handles duplicate files and names.
        if self.dir.is_none() {
            self.dir = Some(tempfile::Builder::new().prefix("ollie-input-").tempdir()?);
        }
        let parent = self
            .dir
            .as_ref()
            .unwrap()
            .path()
            .join(self.files.len().to_string())
            .join(&digest[..2]);
        fs::create_dir_all(&parent)?;
        let mut path = parent.join(&digest);
        if let Some(ext) = attachments::extension(&name) {
            path.set_extension(ext);
        }
        fs::write(&path, bytes)?;
        self.files.push(AttachmentRef {
            attachment_id: ollie_core::new_id("att"),
            name,
            path: path.to_str().ok_or("Invalid SSH temp path")?.to_owned(),
            mime_type: mime.to_owned(),
            size_bytes,
        });
        self.bytes += size_bytes;
        self.digests.push(digest);
        Ok(())
    }

    pub fn take_files(&mut self, expected: &[String]) -> Result<Vec<AttachmentRef>> {
        if self.digests != expected {
            return Err("SSH attachment manifest mismatch".into());
        }
        attachments::validate_limits(&self.files)?;
        Ok(std::mem::take(&mut self.files))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn validates_and_removes_content_addressed_uploads() {
        let mut uploads = Uploads::default();
        let body = b"Hello!";
        let digest = sha256_hex(body);
        let data = base64::engine::general_purpose::STANDARD.encode(body);
        for name in ["../file", "dir\\test", "a\nfile", ".", "a.jpg"] {
            assert!(uploads
                .stage(name.into(), digest.clone(), data.clone())
                .is_err());
        }
        assert!(uploads
            .stage("a.txt".into(), "wrong".into(), data.clone())
            .is_err());
        for _ in 0..2 {
            uploads
                .stage("例子.TXT".into(), digest.clone(), data.clone())
                .unwrap();
        }
        assert!(uploads.take_files(&[]).is_err());
        let files = uploads.take_files(&[digest.clone(), digest]).unwrap();
        assert_ne!(files[0].path, files[1].path);
        for file in &files {
            assert_eq!(attachments::read_blob(file).unwrap(), body);
        }
        drop(uploads);
        assert!(!Path::new(&files[0].path).exists());
    }
}

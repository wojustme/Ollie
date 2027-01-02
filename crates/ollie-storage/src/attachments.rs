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
        let bucket = root.join(&sha256[..2]);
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

        // Hold `blob_lock` across blob publication and the DB receipt insert (always before
        // acquiring `conn`) so concurrent GC can never unlink a blob we are staging or reusing.
        let _blob_guard = self.blob_lock.lock();
        fs::create_dir_all(&root)?;
        checked_dir(&root)?;
        fs::create_dir_all(&bucket)?;
        checked_dir(&bucket)?;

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
            let digest: String = self.read_conn().query_row(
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

    /// Garbage-collect staged attachment rows and unreferenced blob files that are older than
    /// `min_age` and no longer referenced by any turn or queued pending message.
    ///
    /// Returns the number of orphaned attachment rows removed. If any turn or queued message JSON
    /// payload fails to parse, GC aborts conservatively and deletes nothing.
    pub fn gc_orphaned_attachments(
        &self,
        blobs_dir: &Path,
        min_age: std::time::Duration,
    ) -> OllieResult<usize> {
        self.gc_orphaned_attachments_inner(blobs_dir, min_age, || {})
    }

    fn gc_orphaned_attachments_inner(
        &self,
        blobs_dir: &Path,
        min_age: std::time::Duration,
        before_unlink: impl FnOnce(),
    ) -> OllieResult<usize> {
        let min_age_days = min_age.as_secs_f64() / 86_400.0;
        let (removed_count, unreferenced_candidates) = {
            let mut conn = self.conn.lock();
            let tx = conn.transaction().map_err(storage_err)?;

            let mut referenced_ids: HashSet<String> = HashSet::new();
            {
                let mut stmt = tx
                    .prepare("SELECT attachments_json FROM turns WHERE attachments_json != '[]'")
                    .map_err(storage_err)?;
                let rows = stmt
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(storage_err)?;
                for raw in rows {
                    let raw = raw.map_err(storage_err)?;
                    let parsed: Vec<AttachmentRef> = match serde_json::from_str(&raw) {
                        Ok(v) => v,
                        Err(err) => {
                            warn!(
                                error = %err,
                                "aborting attachment GC because a turn attachments_json row failed to parse"
                            );
                            return Ok(0);
                        }
                    };
                    for att in parsed {
                        referenced_ids.insert(att.attachment_id);
                    }
                }
            }
            {
                let mut stmt = tx
                    .prepare("SELECT payload FROM pending_messages")
                    .map_err(storage_err)?;
                let rows = stmt
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(storage_err)?;
                for raw in rows {
                    let raw = raw.map_err(storage_err)?;
                    let entry: ollie_core::QueueEntry = match serde_json::from_str(&raw) {
                        Ok(v) => v,
                        Err(err) => {
                            warn!(
                                error = %err,
                                "aborting attachment GC because a pending_messages payload failed to parse"
                            );
                            return Ok(0);
                        }
                    };
                    for att in entry.input.attachments {
                        referenced_ids.insert(att.attachment_id);
                    }
                }
            }

            let candidates: Vec<(String, String, String)> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT attachment_id, sha256, path FROM attachments
                         WHERE ?1 <= 0.0 OR julianday(created_at) <= julianday('now') - ?1",
                    )
                    .map_err(storage_err)?;
                let rows = stmt
                    .query_map([min_age_days], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    })
                    .map_err(storage_err)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(storage_err)?;
                rows
            };

            let mut removed_count = 0usize;
            let mut candidate_blobs: HashSet<(String, String)> = HashSet::new();
            for (attachment_id, sha256, path) in candidates {
                if referenced_ids.contains(&attachment_id) {
                    continue;
                }
                tx.execute(
                    "DELETE FROM attachments WHERE attachment_id = ?1",
                    params![attachment_id],
                )
                .map_err(storage_err)?;
                removed_count += 1;
                candidate_blobs.insert((sha256, path));
            }

            if removed_count == 0 {
                return Ok(0);
            }

            let still_referenced_paths: HashSet<String> = {
                let mut stmt = tx
                    .prepare("SELECT DISTINCT path FROM attachments")
                    .map_err(storage_err)?;
                let rows = stmt
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(storage_err)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(storage_err)?
                    .into_iter()
                    .collect();
                rows
            };

            tx.commit().map_err(storage_err)?;
            let unreferenced: Vec<(String, String)> = candidate_blobs
                .into_iter()
                .filter(|(_, path)| !still_referenced_paths.contains(path))
                .collect();
            (removed_count, unreferenced)
        };

        before_unlink();

        // Synchronize the final DB re-check and filesystem unlink under `blob_lock` (acquired
        // before `conn`) so a blob concurrently re-staged after Phase 1 is never unlinked.
        if !unreferenced_candidates.is_empty() {
            if let Ok(root) = std::path::absolute(blobs_dir) {
                let _blob_guard = self.blob_lock.lock();
                let to_unlink: Vec<PathBuf> = {
                    let conn = self.conn.lock();
                    let mut paths = Vec::new();
                    for (sha256, path) in unreferenced_candidates {
                        let re_referenced: bool = conn
                            .query_row(
                                "SELECT EXISTS(SELECT 1 FROM attachments WHERE sha256 = ?1 AND path = ?2)",
                                params![sha256, path],
                                |row| row.get(0),
                            )
                            .map_err(storage_err)?;
                        if !re_referenced {
                            paths.push(PathBuf::from(path));
                        }
                    }
                    paths
                };

                for path in to_unlink {
                    let Ok(abs_path) = std::path::absolute(&path) else {
                        continue;
                    };
                    if !abs_path.starts_with(&root) {
                        continue;
                    }
                    if fs::symlink_metadata(&abs_path)
                        .map(|m| m.file_type().is_file())
                        .unwrap_or(false)
                    {
                        if let Err(err) = fs::remove_file(&abs_path) {
                            warn!(path = %abs_path.display(), error = %err, "failed to remove orphaned attachment blob");
                        } else if let Some(parent) = abs_path.parent() {
                            if parent != root.as_path() {
                                let _ = fs::remove_dir(parent);
                            }
                        }
                    }
                }
            }
        }

        Ok(removed_count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::sample_turn;
    use std::time::Duration;

    #[test]
    fn gc_orphaned_attachments_preserves_referenced_and_shared_blobs_and_prunes_orphans() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blobs = tmp.path().join("blobs");
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(Default::default()).unwrap();

        let kept = store
            .stage_attachment_bytes(&blobs, "kept.txt", b"shared-content")
            .unwrap();
        let orphan_shared = store
            .stage_attachment_bytes(&blobs, "kept.txt", b"shared-content")
            .unwrap();
        let orphan_unique = store
            .stage_attachment_bytes(&blobs, "orphan.txt", b"unique-orphan-content")
            .unwrap();

        let mut turn = sample_turn(&thread.thread_id, 1, "check file", "ok");
        turn.attachments = vec![kept.clone()];
        store.create_turn(&turn).unwrap();

        // Respect min_age: brand-new orphans are kept when min_age is 1 hour.
        let removed_recent = store
            .gc_orphaned_attachments(&blobs, Duration::from_secs(3600))
            .unwrap();
        assert_eq!(removed_recent, 0);
        assert!(Path::new(&orphan_unique.path).exists());

        // With min_age = 0, both orphaned rows are pruned; shared blob stays on disk while unique blob is deleted.
        let removed = store
            .gc_orphaned_attachments(&blobs, Duration::ZERO)
            .unwrap();
        assert_eq!(removed, 2);
        assert!(Path::new(&kept.path).exists());
        assert_eq!(kept.path, orphan_shared.path);
        assert!(!Path::new(&orphan_unique.path).exists());
        store.validate_staged_attachments(&blobs, &[kept]).unwrap();
    }

    #[test]
    fn gc_preserves_content_addressed_blob_concurrently_restaged_before_unlink() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blobs = tmp.path().join("blobs");
        let store = OllieStore::open_in_memory().unwrap();

        let original = store
            .stage_attachment_bytes(&blobs, "doc.txt", b"restaged-identical-content")
            .unwrap();
        let mut restaged: Option<AttachmentRef> = None;

        // Simulate a concurrent re-stage of identical content landing right after GC's DB sweep
        // commits and before GC acquires `blob_lock` to unlink unreferenced files.
        let removed = store
            .gc_orphaned_attachments_inner(&blobs, Duration::ZERO, || {
                restaged = Some(
                    store
                        .stage_attachment_bytes(&blobs, "doc.txt", b"restaged-identical-content")
                        .unwrap(),
                );
            })
            .unwrap();

        let restaged = restaged.expect("restaged attachment must be created");
        assert_eq!(removed, 1);
        assert_eq!(original.path, restaged.path);
        assert!(
            Path::new(&restaged.path).exists(),
            "concurrently re-staged content-addressed blob must not be unlinked by GC"
        );
        store
            .validate_staged_attachments(&blobs, &[restaged])
            .unwrap();
    }
}

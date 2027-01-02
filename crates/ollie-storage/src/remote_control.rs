//! Persistent storage for paired mobile devices, idempotent remote request receipts,
//! remote-control settings, and authoritative per-thread queue control metadata.

use super::*;
use ollie_control_protocol::{
    DeviceCapabilities, DeviceScope, MobilePlatform, RemoteControlSettings, RemoteDeviceRecord,
    ThreadQueueState,
};
use ollie_core::QueueEntry;
use std::collections::HashMap;

const REMOTE_SETTINGS_KEY: &str = "remote_control_settings";

fn fail_closed_device_scope() -> DeviceScope {
    DeviceScope {
        all_local_projects: false,
        all_online_ssh_projects: false,
        project_ids: Vec::new(),
        excluded_project_ids: Vec::new(),
        allow_direct_chats: false,
    }
}

fn fail_closed_device_capabilities() -> DeviceCapabilities {
    DeviceCapabilities {
        read: false,
        send: false,
        approve_once: false,
        elevate_permissions: false,
        answer: false,
        control: false,
        manage_threads: false,
        workspace_actions: false,
        upload_attachments: false,
    }
}

fn validate_checked_queue_entry(thread_id: &str, entry: &QueueEntry) -> OllieResult<String> {
    if thread_id.trim().is_empty() || thread_id.starts_with("__draft__:") {
        return Err(OllieError::InvalidInput(
            "checked queue operations require a materialized thread id".into(),
        ));
    }
    let input = &entry.input;
    if entry.request_id.trim().is_empty()
        || input.thread_id != thread_id
        || entry.uncertain
        || input.edit_from_seq.is_some()
        || input
            .agent_id
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
        || input.model_id.is_none()
        || input.execution_mode.is_none()
        || (input.prompt.trim().is_empty() && input.attachments.is_empty())
    {
        return Err(OllieError::InvalidInput(
            "invalid queued message payload".into(),
        ));
    }
    Ok(serde_json::to_string(entry)?)
}

fn read_thread_queue_state_conn(conn: &Connection, thread_id: &str) -> OllieResult<ThreadQueueState> {
    let entries: Vec<QueueEntry> = {
        let mut stmt = conn
            .prepare("SELECT payload FROM pending_messages WHERE queue_key = ?1 ORDER BY position")
            .map_err(storage_err)?;
        let rows = stmt
            .query_map([thread_id], |row| row.get::<_, String>(0))
            .map_err(storage_err)?;
        rows.map(|r| Ok(serde_json::from_str(&r.map_err(storage_err)?)?))
            .collect::<OllieResult<Vec<_>>>()?
    };
    let meta: Option<(i64, Option<String>, i64)> = conn
        .query_row(
            "SELECT paused, editing_by, revision FROM thread_queue_control WHERE thread_id = ?1",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(storage_err)?;
    let (paused, editing_by, revision) = meta.unwrap_or((0, None, 0));
    Ok(ThreadQueueState {
        thread_id: thread_id.to_owned(),
        paused: paused != 0,
        editing_by,
        revision,
        entries,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteRequestReceipt {
    pub request_id: String,
    pub device_id: String,
    pub method: String,
    pub target_id: Option<String>,
    pub input_hash: String,
    pub status: String,
    pub result_json: Option<String>,
    pub error_code: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteRequestRegistration {
    New,
    Duplicate(Box<RemoteRequestReceipt>),
    Conflict { existing_method: String },
}

fn platform_to_str(platform: MobilePlatform) -> &'static str {
    match platform {
        MobilePlatform::Ios => "ios",
        MobilePlatform::Android => "android",
        MobilePlatform::Unknown => "unknown",
    }
}

fn platform_from_str(raw: &str) -> MobilePlatform {
    match raw {
        "ios" => MobilePlatform::Ios,
        "android" => MobilePlatform::Android,
        _ => MobilePlatform::Unknown,
    }
}

fn parse_device_row(row: &Row<'_>) -> rusqlite::Result<RemoteDeviceRecord> {
    let device_id: String = row.get(0)?;
    let scope_json: String = row.get(5)?;
    let caps_json: String = row.get(6)?;
    let scope: DeviceScope = match serde_json::from_str(&scope_json) {
        Ok(scope) => scope,
        Err(err) => {
            warn!(
                device_id = %device_id,
                error = %err,
                "failed to deserialize remote_devices.scope_json; applying fail-closed empty scope"
            );
            fail_closed_device_scope()
        }
    };
    let capabilities: DeviceCapabilities = match serde_json::from_str(&caps_json) {
        Ok(capabilities) => capabilities,
        Err(err) => {
            warn!(
                device_id = %device_id,
                error = %err,
                "failed to deserialize remote_devices.capabilities_json; applying fail-closed zero capabilities"
            );
            fail_closed_device_capabilities()
        }
    };
    Ok(RemoteDeviceRecord {
        device_id,
        device_pubkey_b64: row.get(1)?,
        device_fingerprint: row.get(2)?,
        display_name: row.get(3)?,
        platform: platform_from_str(&row.get::<_, String>(4)?),
        scope,
        capabilities,
        auth_version: row.get(7)?,
        created_at: row.get(8)?,
        last_seen_at: row.get(9)?,
        revoked_at: row.get(10)?,
        online: false,
        peer_addr: None,
    })
}

fn parse_request_row(row: &Row<'_>) -> rusqlite::Result<RemoteRequestReceipt> {
    Ok(RemoteRequestReceipt {
        request_id: row.get(0)?,
        device_id: row.get(1)?,
        method: row.get(2)?,
        target_id: row.get(3)?,
        input_hash: row.get(4)?,
        status: row.get(5)?,
        result_json: row.get(6)?,
        error_code: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

impl OllieStore {
    pub fn get_remote_control_settings(&self) -> OllieResult<RemoteControlSettings> {
        let conn = self.read_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                [REMOTE_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        match raw {
            Some(json) => Ok(serde_json::from_str(&json).unwrap_or_default()),
            None => Ok(RemoteControlSettings::default()),
        }
    }

    pub fn save_remote_control_settings(
        &self,
        settings: &RemoteControlSettings,
    ) -> OllieResult<RemoteControlSettings> {
        let json = serde_json::to_string(settings)?;
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO settings (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![REMOTE_SETTINGS_KEY, json, now_rfc3339()],
        )
        .map_err(storage_err)?;
        Ok(settings.clone())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_remote_device(
        &self,
        device_id: Option<&str>,
        device_pubkey_b64: &str,
        device_fingerprint: &str,
        display_name: &str,
        platform: MobilePlatform,
        scope: &DeviceScope,
        capabilities: &DeviceCapabilities,
    ) -> OllieResult<RemoteDeviceRecord> {
        let conn = self.conn.lock();
        let now = now_rfc3339();
        let scope_json = serde_json::to_string(scope)?;
        let caps_json = serde_json::to_string(capabilities)?;

        let existing: Option<(String, i64)> = conn
            .query_row(
                "SELECT device_id, auth_version FROM remote_devices WHERE device_pubkey_b64 = ?1",
                [device_pubkey_b64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(storage_err)?;

        let (id, auth_version) = match existing {
            Some((id, ver)) => (id, ver + 1),
            None => (
                device_id
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| new_id("mdev")),
                1,
            ),
        };

        conn.execute(
            "INSERT INTO remote_devices (
                device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, NULL)
             ON CONFLICT(device_pubkey_b64) DO UPDATE SET
                device_fingerprint = excluded.device_fingerprint,
                display_name = excluded.display_name,
                platform = excluded.platform,
                scope_json = excluded.scope_json,
                capabilities_json = excluded.capabilities_json,
                auth_version = excluded.auth_version,
                last_seen_at = excluded.last_seen_at,
                revoked_at = NULL",
            params![
                id,
                device_pubkey_b64,
                device_fingerprint,
                display_name.trim(),
                platform_to_str(platform),
                scope_json,
                caps_json,
                auth_version,
                now,
            ],
        )
        .map_err(storage_err)?;

        drop(conn);
        self.get_remote_device(&id)?
            .ok_or_else(|| OllieError::NotFound("remote device not found after upsert".into()))
    }

    pub fn list_remote_devices(
        &self,
        include_revoked: bool,
    ) -> OllieResult<Vec<RemoteDeviceRecord>> {
        let conn = self.read_conn();
        let sql = if include_revoked {
            "SELECT device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                    scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
             FROM remote_devices ORDER BY created_at DESC"
        } else {
            "SELECT device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                    scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
             FROM remote_devices WHERE revoked_at IS NULL ORDER BY created_at DESC"
        };
        let mut stmt = conn.prepare(sql).map_err(storage_err)?;
        let rows = stmt
            .query_map([], parse_device_row)
            .map_err(storage_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(storage_err)?);
        }
        Ok(out)
    }

    pub fn get_remote_device(&self, device_id: &str) -> OllieResult<Option<RemoteDeviceRecord>> {
        let conn = self.read_conn();
        conn.query_row(
            "SELECT device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                    scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
             FROM remote_devices WHERE device_id = ?1",
            [device_id],
            parse_device_row,
        )
        .optional()
        .map_err(storage_err)
    }

    pub fn get_remote_device_by_pubkey(
        &self,
        device_pubkey_b64: &str,
    ) -> OllieResult<Option<RemoteDeviceRecord>> {
        let conn = self.read_conn();
        conn.query_row(
            "SELECT device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                    scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
             FROM remote_devices WHERE device_pubkey_b64 = ?1",
            [device_pubkey_b64],
            parse_device_row,
        )
        .optional()
        .map_err(storage_err)
    }

    pub fn update_remote_device_auth(
        &self,
        device_id: &str,
        display_name: Option<&str>,
        scope: Option<&DeviceScope>,
        capabilities: Option<&DeviceCapabilities>,
    ) -> OllieResult<RemoteDeviceRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = tx
            .query_row(
                "SELECT device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                        scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
                 FROM remote_devices WHERE device_id = ?1",
                [device_id],
                parse_device_row,
            )
            .optional()
            .map_err(storage_err)?
            .ok_or_else(|| OllieError::NotFound(format!("remote device '{device_id}' not found")))?;
        if current.revoked_at.is_some() {
            return Err(OllieError::PermissionDenied(
                "cannot update a revoked device".into(),
            ));
        }
        let next_name = display_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&current.display_name);
        let next_scope = scope.unwrap_or(&current.scope);
        let next_caps = capabilities.unwrap_or(&current.capabilities);
        let scope_json = serde_json::to_string(next_scope)?;
        let caps_json = serde_json::to_string(next_caps)?;
        let next_version = current.auth_version + 1;

        let affected = tx
            .execute(
                "UPDATE remote_devices
                 SET display_name = ?2, scope_json = ?3, capabilities_json = ?4, auth_version = ?5
                 WHERE device_id = ?1 AND revoked_at IS NULL",
                params![device_id, next_name, scope_json, caps_json, next_version],
            )
            .map_err(storage_err)?;
        if affected != 1 {
            return Err(OllieError::PermissionDenied(
                "cannot update a concurrently revoked device".into(),
            ));
        }
        let updated = tx
            .query_row(
                "SELECT device_id, device_pubkey_b64, device_fingerprint, display_name, platform,
                        scope_json, capabilities_json, auth_version, created_at, last_seen_at, revoked_at
                 FROM remote_devices WHERE device_id = ?1",
                [device_id],
                parse_device_row,
            )
            .optional()
            .map_err(storage_err)?
            .ok_or_else(|| OllieError::NotFound(format!("remote device '{device_id}' not found")))?;
        tx.commit().map_err(storage_err)?;
        Ok(updated)
    }

    pub fn touch_remote_device_seen(&self, device_id: &str) -> OllieResult<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE remote_devices SET last_seen_at = ?2 WHERE device_id = ?1",
            params![device_id, now_rfc3339()],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    pub fn revoke_remote_device(&self, device_id: &str) -> OllieResult<RemoteDeviceRecord> {
        let now = now_rfc3339();
        let conn = self.conn.lock();
        let changed = conn
            .execute(
                "UPDATE remote_devices
                 SET revoked_at = COALESCE(revoked_at, ?2), auth_version = auth_version + 1
                 WHERE device_id = ?1",
                params![device_id, now],
            )
            .map_err(storage_err)?;
        drop(conn);
        if changed == 0 {
            return Err(OllieError::NotFound(format!(
                "remote device '{device_id}' not found"
            )));
        }
        self.get_remote_device(device_id)?
            .ok_or_else(|| OllieError::NotFound(format!("remote device '{device_id}' not found")))
    }

    /// Register a remote write request idempotently.
    /// - Returns `New` if inserted.
    /// - Returns `Duplicate(receipt)` if same `(request_id, device_id, method, input_hash)`.
    /// - Returns `Conflict` if same `request_id` was reused with different payload/device/method.
    pub fn register_remote_request(
        &self,
        request_id: &str,
        device_id: &str,
        method: &str,
        target_id: Option<&str>,
        input_hash: &str,
    ) -> OllieResult<RemoteRequestRegistration> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let existing: Option<RemoteRequestReceipt> = tx
            .query_row(
                "SELECT request_id, device_id, method, target_id, input_hash, status,
                        result_json, error_code, created_at, updated_at
                 FROM remote_requests WHERE request_id = ?1",
                [request_id],
                parse_request_row,
            )
            .optional()
            .map_err(storage_err)?;

        if let Some(rec) = existing {
            if rec.device_id == device_id && rec.method == method && rec.input_hash == input_hash {
                return Ok(RemoteRequestRegistration::Duplicate(Box::new(rec)));
            }
            return Ok(RemoteRequestRegistration::Conflict {
                existing_method: rec.method,
            });
        }

        let now = now_rfc3339();
        tx.execute(
            "INSERT INTO remote_requests (
                request_id, device_id, method, target_id, input_hash, status,
                result_json, error_code, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'accepted', NULL, NULL, ?6, ?6)",
            params![request_id, device_id, method, target_id, input_hash, now],
        )
        .map_err(storage_err)?;
        tx.commit().map_err(storage_err)?;
        Ok(RemoteRequestRegistration::New)
    }

    pub fn complete_remote_request(
        &self,
        request_id: &str,
        status: &str,
        result_json: Option<&str>,
        error_code: Option<&str>,
    ) -> OllieResult<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE remote_requests
             SET status = ?2, result_json = ?3, error_code = ?4, updated_at = ?5
             WHERE request_id = ?1",
            params![request_id, status, result_json, error_code, now_rfc3339()],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    pub fn get_remote_request(&self, request_id: &str) -> OllieResult<Option<RemoteRequestReceipt>> {
        let conn = self.read_conn();
        conn.query_row(
            "SELECT request_id, device_id, method, target_id, input_hash, status,
                    result_json, error_code, created_at, updated_at
             FROM remote_requests WHERE request_id = ?1",
            [request_id],
            parse_request_row,
        )
        .optional()
        .map_err(storage_err)
    }

    // =========================================================================
    // Authoritative Thread Queue Control (expectedRevision concurrency)
    // =========================================================================

    pub fn get_thread_queue_state(&self, thread_id: &str) -> OllieResult<ThreadQueueState> {
        let mut conn = self.read_conn();
        let tx = conn.transaction().map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    pub fn list_thread_queue_states(
        &self,
        thread_ids: &[String],
    ) -> OllieResult<Vec<ThreadQueueState>> {
        if thread_ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids_json = serde_json::to_string(thread_ids)?;
        let mut conn = self.read_conn();
        let tx = conn.transaction().map_err(storage_err)?;

        let mut entries_by_thread: HashMap<String, Vec<QueueEntry>> = HashMap::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT queue_key, payload
                     FROM pending_messages
                     WHERE queue_key IN (SELECT value FROM json_each(?1))
                     ORDER BY queue_key, position",
                )
                .map_err(storage_err)?;
            let rows = stmt
                .query_map([&ids_json], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(storage_err)?;
            for row in rows {
                let (key, payload) = row.map_err(storage_err)?;
                let entry: QueueEntry = serde_json::from_str(&payload)?;
                entries_by_thread.entry(key).or_default().push(entry);
            }
        }

        let mut meta_by_thread: HashMap<String, (bool, Option<String>, i64)> = HashMap::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT thread_id, paused, editing_by, revision
                     FROM thread_queue_control
                     WHERE thread_id IN (SELECT value FROM json_each(?1))",
                )
                .map_err(storage_err)?;
            let rows = stmt
                .query_map([&ids_json], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                })
                .map_err(storage_err)?;
            for row in rows {
                let (tid, paused, editing_by, revision) = row.map_err(storage_err)?;
                meta_by_thread.insert(tid, (paused, editing_by, revision));
            }
        }

        tx.commit().map_err(storage_err)?;

        let mut out = Vec::with_capacity(thread_ids.len());
        for tid in thread_ids {
            let entries = entries_by_thread.get(tid).cloned().unwrap_or_default();
            let (paused, editing_by, revision) =
                meta_by_thread.get(tid).cloned().unwrap_or((false, None, 0));
            if !entries.is_empty() || paused || editing_by.is_some() || revision > 0 {
                out.push(ThreadQueueState {
                    thread_id: tid.clone(),
                    paused,
                    editing_by,
                    revision,
                    entries,
                });
            }
        }
        Ok(out)
    }

    fn ensure_queue_revision_tx(
        tx: &Transaction<'_>,
        thread_id: &str,
        expected_revision: Option<i64>,
    ) -> OllieResult<i64> {
        let current: i64 = tx
            .query_row(
                "SELECT revision FROM thread_queue_control WHERE thread_id = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?
            .unwrap_or(0);
        if let Some(expected) = expected_revision {
            if current != expected {
                return Err(OllieError::InvalidInput(format!(
                    "queue revision conflict: expected {expected}, actual {current}"
                )));
            }
        }
        Ok(current)
    }

    pub fn set_thread_queue_paused(
        &self,
        thread_id: &str,
        paused: bool,
        expected_revision: Option<i64>,
    ) -> OllieResult<ThreadQueueState> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, expected_revision)?;
        let next_rev = current + 1;
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, ?2, NULL, ?3, ?4)
             ON CONFLICT(thread_id) DO UPDATE SET
                paused = excluded.paused,
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, i64::from(paused), next_rev, now_rfc3339()],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    pub fn set_thread_queue_editing(
        &self,
        thread_id: &str,
        editing_by: Option<&str>,
    ) -> OllieResult<ThreadQueueState> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, None)?;
        let next_rev = current + 1;
        let paused = editing_by.is_some();
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(thread_id) DO UPDATE SET
                paused = CASE WHEN excluded.editing_by IS NOT NULL THEN 1 ELSE thread_queue_control.paused END,
                editing_by = excluded.editing_by,
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, i64::from(paused), editing_by, next_rev, now_rfc3339()],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    /// Atomically validate `expected_revision`, enqueue a message, and bump queue revision.
    pub fn enqueue_checked(
        &self,
        thread_id: &str,
        entry: &QueueEntry,
        expected_revision: Option<i64>,
    ) -> OllieResult<ThreadQueueState> {
        let json = validate_checked_queue_entry(thread_id, entry)?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, expected_revision)?;
        let inserted = tx
            .execute(
                "INSERT INTO pending_messages(thread_id, request_id, position, payload, draft_project_id)
                 SELECT ?1, ?2, COALESCE((SELECT MAX(position) + 1 FROM pending_messages WHERE thread_id = ?1), 0), ?3, NULL
                 WHERE NOT EXISTS(SELECT 1 FROM message_receipts WHERE request_id = ?2)
                   AND NOT EXISTS(SELECT 1 FROM pending_messages WHERE request_id = ?2)",
                params![thread_id, entry.request_id, json],
            )
            .map_err(storage_err)?;
        if inserted != 1 {
            return Err(OllieError::InvalidInput(
                "message already queued or executed".into(),
            ));
        }
        let next_rev = current + 1;
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, 0, NULL, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, next_rev, now_rfc3339()],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    /// Atomically validate `expected_revision`, remove a queued message, and bump queue revision.
    /// Removing the last remaining message clears `paused` to match Desktop queue semantics.
    pub fn remove_queued_checked(
        &self,
        thread_id: &str,
        target_request_id: &str,
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, Some(expected_revision))?;
        let deleted = tx
            .execute(
                "DELETE FROM pending_messages WHERE queue_key = ?1 AND request_id = ?2",
                params![thread_id, target_request_id],
            )
            .map_err(storage_err)?;
        if deleted != 1 {
            return Err(OllieError::NotFound(
                "queued message not found or already dispatched".into(),
            ));
        }
        let remaining: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM pending_messages WHERE queue_key = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        let next_rev = current + 1;
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, 0, NULL, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                paused = CASE WHEN ?4 THEN 0 ELSE thread_queue_control.paused END,
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, next_rev, now_rfc3339(), remaining == 0],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    /// Atomically validate `expected_revision`, reorder queued messages, and bump queue revision.
    pub fn reorder_queued_checked(
        &self,
        thread_id: &str,
        request_ids: &[String],
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, Some(expected_revision))?;

        let existing: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT request_id FROM pending_messages WHERE queue_key = ?1 ORDER BY position")
                .map_err(storage_err)?;
            let rows = stmt
                .query_map([thread_id], |row| row.get::<_, String>(0))
                .map_err(storage_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(storage_err)?
        };
        if existing.len() != request_ids.len() || request_ids.is_empty() {
            return Err(OllieError::InvalidInput(
                "queue order mismatch; refresh queue state before reordering".into(),
            ));
        }
        let mut seen = HashSet::with_capacity(request_ids.len());
        let existing_set: HashSet<&str> = existing.iter().map(String::as_str).collect();
        for id in request_ids {
            if !seen.insert(id.as_str()) || !existing_set.contains(id.as_str()) {
                return Err(OllieError::InvalidInput(
                    "queue order mismatch; unknown or duplicate request id".into(),
                ));
            }
        }

        let end: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position), 0) FROM pending_messages WHERE queue_key = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        for (i, id) in request_ids.iter().enumerate() {
            let updated = tx
                .execute(
                    "UPDATE pending_messages SET position = ?3 WHERE queue_key = ?1 AND request_id = ?2",
                    params![thread_id, id, end + i as i64 + 1],
                )
                .map_err(storage_err)?;
            if updated != 1 {
                return Err(OllieError::InvalidInput(
                    "queue entry disappeared while reordering".into(),
                ));
            }
        }

        let next_rev = current + 1;
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, 0, NULL, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, next_rev, now_rfc3339()],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    /// Atomically validate `expected_revision`, replace an existing queued entry payload,
    /// and bump queue revision.
    pub fn replace_queued_checked(
        &self,
        thread_id: &str,
        entry: &QueueEntry,
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        let json = validate_checked_queue_entry(thread_id, entry)?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, Some(expected_revision))?;
        let existing_raw: Option<String> = tx
            .query_row(
                "SELECT payload FROM pending_messages WHERE queue_key = ?1 AND request_id = ?2",
                params![thread_id, entry.request_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        let Some(existing_raw) = existing_raw else {
            return Err(OllieError::NotFound(
                "queued message not found or already dispatched".into(),
            ));
        };
        let existing: QueueEntry = serde_json::from_str(&existing_raw)?;
        if existing.uncertain {
            return Err(OllieError::InvalidInput(
                "uncertain queued message cannot be edited".into(),
            ));
        }
        tx.execute(
            "UPDATE pending_messages SET payload = ?3 WHERE queue_key = ?1 AND request_id = ?2",
            params![thread_id, entry.request_id, json],
        )
        .map_err(storage_err)?;

        let next_rev = current + 1;
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, 0, NULL, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, next_rev, now_rfc3339()],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    /// Bump queue revision after an out-of-band queue mutation (such as `steer_queued`).
    /// Clears `paused` automatically when no queued entries remain; optionally sets `paused`
    /// when entries still remain.
    pub fn bump_thread_queue_revision(
        &self,
        thread_id: &str,
        pause_if_non_empty: bool,
    ) -> OllieResult<ThreadQueueState> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, None)?;
        let remaining: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM pending_messages WHERE queue_key = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        let next_rev = current + 1;
        let is_empty = remaining == 0;
        let initial_paused = i64::from(!is_empty && pause_if_non_empty);
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, ?2, NULL, ?3, ?4)
             ON CONFLICT(thread_id) DO UPDATE SET
                paused = CASE
                    WHEN ?5 THEN 0
                    WHEN ?6 THEN 1
                    ELSE thread_queue_control.paused
                END,
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![
                thread_id,
                initial_paused,
                next_rev,
                now_rfc3339(),
                is_empty,
                pause_if_non_empty,
            ],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(state)
    }

    /// Pause a thread's queue only when it currently has at least one queued entry.
    /// Returns `Ok(Some(state))` if paused, or `Ok(None)` if the queue is empty.
    pub fn pause_non_empty_thread_queue(
        &self,
        thread_id: &str,
    ) -> OllieResult<Option<ThreadQueueState>> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let remaining: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM pending_messages WHERE queue_key = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        if remaining == 0 {
            return Ok(None);
        }
        let current = Self::ensure_queue_revision_tx(&tx, thread_id, None)?;
        let next_rev = current + 1;
        tx.execute(
            "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
             VALUES (?1, 1, NULL, ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
                paused = 1,
                revision = excluded.revision,
                updated_at = excluded.updated_at",
            params![thread_id, next_rev, now_rfc3339()],
        )
        .map_err(storage_err)?;
        let state = read_thread_queue_state_conn(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(Some(state))
    }
}

#[cfg(test)]
mod remote_control_tests {
    use super::*;
    use ollie_core::SendMessageInput;

    #[test]
    fn remote_device_crud_and_revocation_bump_auth_version() {
        let store = OllieStore::open_in_memory().unwrap();
        let dev = store
            .upsert_remote_device(
                None,
                "pubkey_abc",
                "ollie:1122:3344:5566:7788",
                "iPhone 16 Pro",
                MobilePlatform::Ios,
                &DeviceScope::default(),
                &DeviceCapabilities::default(),
            )
            .unwrap();
        assert_eq!(dev.auth_version, 1);
        assert!(dev.revoked_at.is_none());

        let updated = store
            .update_remote_device_auth(&dev.device_id, Some("Work iPhone"), None, None)
            .unwrap();
        assert_eq!(updated.display_name, "Work iPhone");
        assert_eq!(updated.auth_version, 2);

        let revoked = store.revoke_remote_device(&dev.device_id).unwrap();
        assert!(revoked.revoked_at.is_some());
        assert_eq!(revoked.auth_version, 3);
        assert!(store.list_remote_devices(false).unwrap().is_empty());
        assert_eq!(store.list_remote_devices(true).unwrap().len(), 1);
    }

    #[test]
    fn remote_request_idempotency_detects_duplicates_and_payload_conflicts() {
        let store = OllieStore::open_in_memory().unwrap();
        assert_eq!(
            store
                .register_remote_request("req-1", "dev-a", "messages.send", Some("t1"), "hash-a")
                .unwrap(),
            RemoteRequestRegistration::New
        );
        store
            .complete_remote_request("req-1", "completed", Some("{\"turnId\":\"turn-1\"}"), None)
            .unwrap();

        match store
            .register_remote_request("req-1", "dev-a", "messages.send", Some("t1"), "hash-a")
            .unwrap()
        {
            RemoteRequestRegistration::Duplicate(rec) => {
                assert_eq!(rec.status, "completed");
                assert_eq!(rec.result_json.as_deref(), Some("{\"turnId\":\"turn-1\"}"));
            }
            other => panic!("expected duplicate, got {other:?}"),
        }

        match store
            .register_remote_request("req-1", "dev-a", "messages.send", Some("t1"), "hash-b")
            .unwrap()
        {
            RemoteRequestRegistration::Conflict { existing_method } => {
                assert_eq!(existing_method, "messages.send");
            }
            other => panic!("expected conflict, got {other:?}"),
        }
    }

    #[test]
    fn queue_control_enforces_expected_revision_optimistic_locking() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Queue Test".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();

        let entry = QueueEntry {
            request_id: "req-q1".into(),
            input: SendMessageInput {
                thread_id: thread.thread_id.clone(),
                prompt: "hello".into(),
                attachments: Vec::new(),
                agent_id: Some("codex".into()),
                model_id: Some(Some("gpt-5".into())),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
                allow_project_read: false,
                project_read_version: None,
                tool_grants: Vec::new(),
                ollie_skill: None,
                auto_review: false,
                edit_from_seq: None,
            },
            history_epoch: thread.history_epoch,
            project_id: None,
            worktree_path: None,
            worktree_branch: None,
            repo_root_path: None,
            worktree_policy: None,
            default_branch: None,
            ssh_identity: None,
            uncertain: false,
        };

        let st = store.enqueue_checked(&thread.thread_id, &entry, Some(0)).unwrap();
        assert_eq!(st.revision, 1);
        assert_eq!(st.entries.len(), 1);

        // Stale revision must fail
        assert!(store
            .set_thread_queue_paused(&thread.thread_id, true, Some(0))
            .is_err());

        let paused = store
            .set_thread_queue_paused(&thread.thread_id, true, Some(1))
            .unwrap();
        assert!(paused.paused);
        assert_eq!(paused.revision, 2);

        let after_rm = store
            .remove_queued_checked(&thread.thread_id, "req-q1", 2)
            .unwrap();
        assert!(after_rm.entries.is_empty());
        assert!(!after_rm.paused, "removing last queued item must clear paused");
        assert_eq!(after_rm.revision, 3);
    }

    #[test]
    fn queue_reorder_replace_and_pause_non_empty_match_desktop_semantics() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Queue Reorder Test".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();

        let make_entry = |id: &str, prompt: &str| QueueEntry {
            request_id: id.into(),
            input: SendMessageInput {
                thread_id: thread.thread_id.clone(),
                prompt: prompt.into(),
                attachments: Vec::new(),
                agent_id: Some("codex".into()),
                model_id: Some(Some("gpt-5".into())),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
                allow_project_read: false,
                project_read_version: None,
                tool_grants: Vec::new(),
                ollie_skill: None,
                auto_review: false,
                edit_from_seq: None,
            },
            history_epoch: thread.history_epoch,
            project_id: None,
            worktree_path: None,
            worktree_branch: None,
            repo_root_path: None,
            worktree_policy: None,
            default_branch: None,
            ssh_identity: None,
            uncertain: false,
        };

        // Empty queue pause is a no-op
        assert!(store
            .pause_non_empty_thread_queue(&thread.thread_id)
            .unwrap()
            .is_none());

        store
            .enqueue_checked(&thread.thread_id, &make_entry("q1", "first"), Some(0))
            .unwrap();
        store
            .enqueue_checked(&thread.thread_id, &make_entry("q2", "second"), Some(1))
            .unwrap();
        let st = store
            .enqueue_checked(&thread.thread_id, &make_entry("q3", "third"), Some(2))
            .unwrap();
        assert_eq!(st.revision, 3);

        // Stale revision or mismatched IDs rejected
        assert!(store
            .reorder_queued_checked(
                &thread.thread_id,
                &["q3".into(), "q1".into(), "q2".into()],
                2
            )
            .is_err());
        assert!(store
            .reorder_queued_checked(&thread.thread_id, &["q3".into(), "q1".into()], 3)
            .is_err());

        let reordered = store
            .reorder_queued_checked(
                &thread.thread_id,
                &["q3".into(), "q1".into(), "q2".into()],
                3,
            )
            .unwrap();
        assert_eq!(reordered.revision, 4);
        assert_eq!(
            reordered
                .entries
                .iter()
                .map(|e| e.request_id.as_str())
                .collect::<Vec<_>>(),
            vec!["q3", "q1", "q2"]
        );

        // Replace entry text
        let replaced = store
            .replace_queued_checked(&thread.thread_id, &make_entry("q1", "first edited"), 4)
            .unwrap();
        assert_eq!(replaced.revision, 5);
        assert_eq!(replaced.entries[1].input.prompt, "first edited");

        // Pause non-empty queue sets paused=true and bumps revision
        let paused = store
            .pause_non_empty_thread_queue(&thread.thread_id)
            .unwrap()
            .expect("non-empty queue should pause");
        assert!(paused.paused);
        assert_eq!(paused.revision, 6);
    }

    #[test]
    fn corrupted_device_json_fails_closed_with_zero_capabilities_and_empty_scope() {
        let store = OllieStore::open_in_memory().unwrap();
        let dev = store
            .upsert_remote_device(
                None,
                "pubkey_corrupt",
                "ollie:aaaa:bbbb:cccc:dddd",
                "Corrupted Device",
                MobilePlatform::Android,
                &DeviceScope::default(),
                &DeviceCapabilities::default(),
            )
            .unwrap();

        store
            .conn
            .lock()
            .execute(
                "UPDATE remote_devices SET scope_json = '{bad', capabilities_json = 'not-json' WHERE device_id = ?1",
                [&dev.device_id],
            )
            .unwrap();

        let loaded = store.get_remote_device(&dev.device_id).unwrap().unwrap();
        assert!(!loaded.scope.all_local_projects);
        assert!(!loaded.scope.all_online_ssh_projects);
        assert!(!loaded.scope.allow_direct_chats);
        assert!(loaded.scope.project_ids.is_empty());
        assert!(loaded.scope.excluded_project_ids.is_empty());
        assert!(!loaded.capabilities.read);
        assert!(!loaded.capabilities.send);
        assert!(!loaded.capabilities.approve_once);
        assert!(!loaded.capabilities.elevate_permissions);
        assert!(!loaded.capabilities.answer);
        assert!(!loaded.capabilities.control);
        assert!(!loaded.capabilities.manage_threads);
        assert!(!loaded.capabilities.workspace_actions);
        assert!(!loaded.capabilities.upload_attachments);

        // Desktop UI can still list and revoke the corrupted device.
        assert_eq!(store.list_remote_devices(false).unwrap().len(), 1);
        let revoked = store.revoke_remote_device(&dev.device_id).unwrap();
        assert!(revoked.revoked_at.is_some());
    }

    #[test]
    fn update_remote_device_auth_rejects_revoked_device_and_batches_queue_states() {
        let tmp = tempfile::TempDir::new().unwrap();
        let store = OllieStore::open(&tmp.path().join("remote.db")).unwrap();

        let dev = store
            .upsert_remote_device(
                None,
                "pubkey_rev",
                "ollie:1111:2222:3333:4444",
                "Phone",
                MobilePlatform::Ios,
                &DeviceScope::default(),
                &DeviceCapabilities::default(),
            )
            .unwrap();
        store.revoke_remote_device(&dev.device_id).unwrap();
        let err = store
            .update_remote_device_auth(&dev.device_id, Some("Renamed"), None, None)
            .unwrap_err();
        assert!(matches!(err, OllieError::PermissionDenied(_)));

        // File-backed read_conn (PRAGMA query_only = ON) must support transactional
        // get_thread_queue_state and batched list_thread_queue_states cleanly.
        let t1 = store.create_thread(CreateThreadInput::default()).unwrap();
        let t2 = store.create_thread(CreateThreadInput::default()).unwrap();
        let t3 = store.create_thread(CreateThreadInput::default()).unwrap();
        let make = |tid: &str, req: &str| QueueEntry {
            request_id: req.into(),
            input: SendMessageInput {
                thread_id: tid.into(),
                prompt: format!("msg {req}"),
                agent_id: Some("codex".into()),
                model_id: Some(Some("gpt-5".into())),
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            },
            history_epoch: 0,
            project_id: None,
            worktree_path: None,
            worktree_branch: None,
            repo_root_path: None,
            worktree_policy: None,
            default_branch: None,
            ssh_identity: None,
            uncertain: false,
        };
        store
            .enqueue_checked(&t1.thread_id, &make(&t1.thread_id, "r1"), Some(0))
            .unwrap();
        store
            .set_thread_queue_paused(&t2.thread_id, true, Some(0))
            .unwrap();

        let single = store.get_thread_queue_state(&t1.thread_id).unwrap();
        assert_eq!(single.revision, 1);
        assert_eq!(single.entries.len(), 1);

        let states = store
            .list_thread_queue_states(&[
                t1.thread_id.clone(),
                t2.thread_id.clone(),
                t3.thread_id.clone(),
            ])
            .unwrap();
        assert_eq!(states.len(), 2);
        assert_eq!(states[0].thread_id, t1.thread_id);
        assert_eq!(states[0].entries.len(), 1);
        assert_eq!(states[1].thread_id, t2.thread_id);
        assert!(states[1].paused);
    }

    #[test]
    fn checked_queue_mutations_enforce_queue_entry_payload_invariants() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let valid = QueueEntry {
            request_id: "req_valid".into(),
            input: SendMessageInput {
                thread_id: thread.thread_id.clone(),
                prompt: "hello".into(),
                agent_id: Some("codex".into()),
                model_id: Some(Some("gpt-5".into())),
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            },
            history_epoch: 0,
            project_id: None,
            worktree_path: None,
            worktree_branch: None,
            repo_root_path: None,
            worktree_policy: None,
            default_branch: None,
            ssh_identity: None,
            uncertain: false,
        };

        // Draft thread keys must be rejected.
        let mut draft_entry = valid.clone();
        draft_entry.input.thread_id = "__draft__:direct".into();
        assert!(store
            .enqueue_checked("__draft__:direct", &draft_entry, None)
            .is_err());

        // Each invariant violation is rejected on enqueue_checked.
        let bad_cases: [fn(&mut QueueEntry); 8] = [
            |e| e.request_id = "   ".into(),
            |e| e.input.thread_id = "thr_other".into(),
            |e| e.uncertain = true,
            |e| e.input.edit_from_seq = Some(1),
            |e| e.input.agent_id = Some(String::new()),
            |e| e.input.model_id = None,
            |e| e.input.execution_mode = None,
            |e| e.input.prompt = "   ".into(),
        ];
        for mutate in bad_cases {
            let mut bad = valid.clone();
            mutate(&mut bad);
            assert!(store
                .enqueue_checked(&thread.thread_id, &bad, Some(0))
                .is_err());
        }

        // Enqueue valid entry, then verify replace_queued_checked also enforces every invariant.
        store
            .enqueue_checked(&thread.thread_id, &valid, Some(0))
            .unwrap();
        for mutate in bad_cases {
            let mut bad = valid.clone();
            mutate(&mut bad);
            assert!(store
                .replace_queued_checked(&thread.thread_id, &bad, 1)
                .is_err());
        }
    }
}

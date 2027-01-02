use super::*;
use ollie_core::{
    PatchPrototype, PromotePrototypeResult, PrototypeRevision, PrototypeSummary, PublishPrototype,
    MAX_PROTOTYPES_PER_TURN, MAX_PROTOTYPE_BYTES, MAX_PROTOTYPE_REVISIONS, OLLIE_AGENT_ID,
};

const MAX_PROTOTYPE_PATCH_EDITS: usize = 256;

fn invalid(message: &str) -> OllieError {
    OllieError::InvalidInput(message.into())
}

fn validate_title(raw: &str) -> OllieResult<&str> {
    let title = raw.trim();
    if title.is_empty() || title.chars().count() > 120 || title.chars().any(char::is_control) {
        return Err(invalid(
            "Use a title up to 120 characters without control characters.",
        ));
    }
    Ok(title)
}

fn validate_html(html: &str) -> OllieResult<()> {
    if html.trim().is_empty() || html.len() > MAX_PROTOTYPE_BYTES || html.contains('\0') {
        return Err(invalid(
            "Use a complete HTML document up to 256 KiB.",
        ));
    }
    // Reject accidentally truncated code/tool output, not arbitrary HTML by
    // regex. Runtime isolation, rather than this check, enforces security.
    let lower = html.to_ascii_lowercase();
    if !lower.contains("<html")
        || !lower.contains("</html>")
        || !lower.contains("<body")
        || !lower.contains("</body>")
    {
        return Err(invalid(
            "Publish a complete self-contained HTML document with html and body closing tags.",
        ));
    }
    Ok(())
}

pub(crate) fn store_prototype_blob_tx(tx: &Transaction<'_>, html: &str) -> OllieResult<String> {
    let sha = ollie_core::sha256_hex(html.as_bytes());
    tx.execute(
        "INSERT OR IGNORE INTO prototype_blobs (sha256, html) VALUES (?1, ?2)",
        params![sha, html],
    )
    .map_err(storage_err)?;
    Ok(sha)
}

pub(crate) fn prune_unreferenced_prototype_blobs_tx(tx: &Transaction<'_>) -> OllieResult<usize> {
    tx.execute(
        "DELETE FROM prototype_blobs
         WHERE NOT EXISTS (
             SELECT 1 FROM prototype_revisions r WHERE r.blob_sha256 = prototype_blobs.sha256
         )",
        [],
    )
    .map_err(storage_err)
}

fn load_revision_blob_tx(
    tx: &Transaction<'_>,
    thread_id: &str,
    prototype_id: &str,
    version: u32,
) -> OllieResult<(String, String, Option<String>)> {
    tx.query_row(
        "SELECT r.title,
                CASE WHEN r.blob_sha256 IS NOT NULL THEN COALESCE(b.html, r.html) ELSE r.html END,
                r.blob_sha256
         FROM prototype_revisions r
         LEFT JOIN prototype_blobs b ON b.sha256 = r.blob_sha256
         WHERE r.thread_id = ?1 AND r.prototype_id = ?2 AND r.version = ?3",
        params![thread_id, prototype_id, version],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .map_err(storage_err)?
    .ok_or_else(|| OllieError::NotFound("Prototype version not found in this conversation.".into()))
}

fn summary(row: &Row<'_>) -> rusqlite::Result<PrototypeSummary> {
    Ok(PrototypeSummary {
        thread_id: row.get(0)?,
        prototype_id: row.get(1)?,
        version: row.get(2)?,
        turn_id: row.get(3)?,
        title: row.get(4)?,
        created_at: row.get(5)?,
        restored_from: row.get(6)?,
    })
}

impl OllieStore {
    /// Metadata only. `before` excludes superseded history while preparing an edit.
    pub fn list_prototypes(
        &self,
        thread_id: &str,
        before: Option<i64>,
    ) -> OllieResult<Vec<PrototypeSummary>> {
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare(
                "SELECT p.thread_id,p.prototype_id,p.version,p.turn_id,p.title,p.created_at,p.restored_from
             FROM prototype_revisions p JOIN turns t ON t.turn_id=p.turn_id
             WHERE p.thread_id=?1 AND (?2 IS NULL OR t.seq<?2)
             ORDER BY t.seq,p.prototype_id,p.version",
            )
            .map_err(storage_err)?;
        let result = stmt
            .query_map(params![thread_id, before], summary)
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err);
        result
    }

    pub fn get_prototype(
        &self,
        thread_id: &str,
        prototype_id: &str,
        version: u32,
    ) -> OllieResult<PrototypeRevision> {
        self.read_conn()
            .query_row(
                "SELECT r.thread_id,r.prototype_id,r.version,r.turn_id,r.title,r.created_at,r.restored_from,
                        CASE WHEN r.blob_sha256 IS NOT NULL THEN COALESCE(b.html, r.html) ELSE r.html END
                 FROM prototype_revisions r
                 LEFT JOIN prototype_blobs b ON b.sha256 = r.blob_sha256
                 WHERE r.thread_id=?1 AND r.prototype_id=?2 AND r.version=?3",
                params![thread_id, prototype_id, version],
                |row| {
                    Ok(PrototypeRevision {
                        summary: summary(row)?,
                        html: row.get(7)?,
                    })
                },
            )
            .optional()
            .map_err(storage_err)?
            .ok_or_else(|| {
                OllieError::NotFound("Prototype version not found in this conversation.".into())
            })
    }

    /// Append an exact copy bound to the latest completed turn that already owns
    /// this prototype (falling back to the latest completed non-review turn only
    /// if needed) so restoring never pollutes unrelated Q&A turns.
    pub fn restore_prototype(
        &self,
        thread_id: &str,
        prototype_id: &str,
        version: u32,
        base_version: u32,
    ) -> OllieResult<PrototypeSummary> {
        if version == 0 || version >= base_version {
            return Err(invalid("Choose an earlier prototype version."));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let item = tx.query_row(
            "INSERT INTO prototype_revisions
             (thread_id,prototype_id,version,turn_id,title,html,blob_sha256,created_at,restored_from)
             SELECT thread_id,prototype_id,?4+1,
                COALESCE(
                    (SELECT t.turn_id FROM prototype_revisions r JOIN turns t ON t.turn_id=r.turn_id
                     WHERE r.thread_id=?1 AND r.prototype_id=?2 AND t.status='completed' AND t.review_of_seq IS NULL
                     ORDER BY r.version DESC LIMIT 1),
                    (SELECT turn_id FROM turns
                     WHERE thread_id=?1 AND status='completed' AND review_of_seq IS NULL
                     ORDER BY seq DESC LIMIT 1),
                    (SELECT t.turn_id FROM prototype_revisions r JOIN turns t ON t.turn_id=r.turn_id
                     WHERE r.thread_id=?1 AND r.prototype_id=?2
                     ORDER BY r.version DESC LIMIT 1)
                ),
                title,html,blob_sha256,?5,version FROM prototype_revisions
             WHERE thread_id=?1 AND prototype_id=?2 AND version=?3
               AND ?4=(SELECT max(version) FROM prototype_revisions WHERE thread_id=?1 AND prototype_id=?2)
               AND NOT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND status IN ('running','pending'))
               AND (SELECT count(*) FROM prototype_revisions WHERE thread_id=?1) < ?6
             RETURNING thread_id,prototype_id,version,turn_id,title,created_at,restored_from",
            params![thread_id,prototype_id,version,base_version,now_rfc3339(),MAX_PROTOTYPE_REVISIONS], summary
        ).optional().map_err(storage_err)?.ok_or_else(|| invalid(
            "Cannot restore. Check the latest version, wait for pending turns and verify the 512-version limit."
        ))?;
        tx.commit().map_err(storage_err)?;
        Ok(item)
    }

    /// Host-bound scope, compare-and-append, and quota checks are one transaction.
    /// This never reads/writes a project, launches a process or fetches a URL.
    pub fn publish_prototype(
        &self,
        thread_id: &str,
        turn_id: &str,
        input: &PublishPrototype,
    ) -> OllieResult<PrototypeSummary> {
        let title = input.title.trim();
        if title.is_empty()
            || title.chars().count() > 120
            || title.chars().any(char::is_control)
            || input.html.trim().is_empty()
            || input.html.len() > MAX_PROTOTYPE_BYTES
            || input.html.contains('\0')
            || input.prototype_id.is_some() != input.base_version.is_some()
        {
            return Err(invalid("Use a title up to 120 characters and a complete HTML document up to 256 KiB. Updates require prototypeId and baseVersion."));
        }
        validate_html(&input.html)?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let running: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND turn_id=?2 AND status='running')",
            params![thread_id, turn_id], |r| r.get(0),
        ).map_err(storage_err)?;
        if !running {
            return Err(invalid("The owning turn is no longer running."));
        }
        let (total, in_turn): (usize, usize) = tx.query_row(
            "SELECT count(*),COALESCE(sum(turn_id=?2),0) FROM prototype_revisions WHERE thread_id=?1",
            params![thread_id, turn_id], |r| Ok((r.get(0)?, r.get(1)?)),
        ).map_err(storage_err)?;
        if total >= MAX_PROTOTYPE_REVISIONS || in_turn >= MAX_PROTOTYPES_PER_TURN {
            return Err(invalid(
                "Prototype limit reached (8 revisions per turn, 512 per conversation).",
            ));
        }
        let prototype_id = input
            .prototype_id
            .clone()
            .unwrap_or_else(|| new_id("proto"));
        let latest: Option<u32> = tx.query_row(
            "SELECT max(version) FROM prototype_revisions WHERE thread_id=?1 AND prototype_id=?2",
            params![thread_id, prototype_id], |r| r.get(0),
        ).map_err(storage_err)?;
        if latest != input.base_version {
            return Err(invalid("Prototype version changed or does not belong to this conversation. List/read the latest version before updating."));
        }
        let sha = store_prototype_blob_tx(&tx, &input.html)?;
        let item = PrototypeSummary {
            thread_id: thread_id.into(),
            turn_id: turn_id.into(),
            prototype_id,
            version: latest.unwrap_or(0) + 1,
            title: title.into(),
            created_at: now_rfc3339(),
            restored_from: None,
        };
        tx.execute(
            "INSERT INTO prototype_revisions
                (thread_id,prototype_id,version,turn_id,title,html,blob_sha256,created_at)
             VALUES (?1,?2,?3,?4,?5,'',?6,?7)",
            params![
                item.thread_id,
                item.prototype_id,
                item.version,
                item.turn_id,
                item.title,
                sha,
                item.created_at
            ],
        )
        .map_err(storage_err)?;
        tx.commit().map_err(storage_err)?;
        Ok(item)
    }

    /// Apply strict unique-match incremental edits onto the latest revision and
    /// append an immutable `base_version + 1` revision backed by `prototype_blobs`.
    pub fn patch_prototype(
        &self,
        thread_id: &str,
        turn_id: &str,
        input: &PatchPrototype,
    ) -> OllieResult<PrototypeSummary> {
        let prototype_id = input.prototype_id.trim();
        if prototype_id.is_empty() || input.base_version == 0 {
            return Err(invalid("Patch requires a valid prototypeId and baseVersion."));
        }
        if input.edits.is_empty() {
            return Err(invalid("Provide at least one edit to patch the prototype."));
        }
        if input.edits.len() > MAX_PROTOTYPE_PATCH_EDITS {
            return Err(invalid(&format!(
                "Too many edits in a single patch (maximum {MAX_PROTOTYPE_PATCH_EDITS})."
            )));
        }
        for (idx, edit) in input.edits.iter().enumerate() {
            if edit.old_text.is_empty() {
                return Err(invalid(&format!(
                    "Edit #{}: oldText must not be empty.",
                    idx + 1
                )));
            }
            if edit.old_text.len() > MAX_PROTOTYPE_BYTES
                || edit.new_text.len() > MAX_PROTOTYPE_BYTES
                || edit.new_text.contains('\0')
            {
                return Err(invalid(&format!(
                    "Edit #{}: edit text exceeds 256 KiB limit or contains NUL bytes.",
                    idx + 1
                )));
            }
        }
        let requested_title = match input.title.as_deref() {
            Some(raw) => Some(validate_title(raw)?.to_string()),
            None => None,
        };

        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let running: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND turn_id=?2 AND status='running')",
                params![thread_id, turn_id],
                |r| r.get(0),
            )
            .map_err(storage_err)?;
        if !running {
            return Err(invalid("The owning turn is no longer running."));
        }
        let (total, in_turn): (usize, usize) = tx
            .query_row(
                "SELECT count(*),COALESCE(sum(turn_id=?2),0) FROM prototype_revisions WHERE thread_id=?1",
                params![thread_id, turn_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(storage_err)?;
        if total >= MAX_PROTOTYPE_REVISIONS || in_turn >= MAX_PROTOTYPES_PER_TURN {
            return Err(invalid(
                "Prototype limit reached (8 revisions per turn, 512 per conversation).",
            ));
        }
        let latest: Option<u32> = tx
            .query_row(
                "SELECT max(version) FROM prototype_revisions WHERE thread_id=?1 AND prototype_id=?2",
                params![thread_id, prototype_id],
                |r| r.get(0),
            )
            .map_err(storage_err)?;
        if latest != Some(input.base_version) {
            return Err(invalid(
                "Prototype version changed or does not belong to this conversation. List/read the latest version before patching.",
            ));
        }

        let (base_title, mut html, _) =
            load_revision_blob_tx(&tx, thread_id, prototype_id, input.base_version)?;
        for (idx, edit) in input.edits.iter().enumerate() {
            let mut matches = html.match_indices(&edit.old_text);
            let Some((start, matched)) = matches.next() else {
                return Err(invalid(&format!(
                    "Edit #{}: oldText not found in prototype.",
                    idx + 1
                )));
            };
            if matches.next().is_some() {
                return Err(invalid(&format!(
                    "Edit #{}: oldText matched multiple locations; include more context.",
                    idx + 1
                )));
            }
            let new_len = html.len() - matched.len() + edit.new_text.len();
            if new_len > MAX_PROTOTYPE_BYTES {
                return Err(invalid("Use a complete HTML document up to 256 KiB."));
            }
            let mut updated = String::with_capacity(new_len);
            updated.push_str(&html[..start]);
            updated.push_str(&edit.new_text);
            updated.push_str(&html[start + matched.len()..]);
            html = updated;
        }
        validate_html(&html)?;

        let title = requested_title.unwrap_or(base_title);
        let sha = store_prototype_blob_tx(&tx, &html)?;
        let item = PrototypeSummary {
            thread_id: thread_id.into(),
            turn_id: turn_id.into(),
            prototype_id: prototype_id.into(),
            version: input.base_version + 1,
            title,
            created_at: now_rfc3339(),
            restored_from: None,
        };
        tx.execute(
            "INSERT INTO prototype_revisions
                (thread_id,prototype_id,version,turn_id,title,html,blob_sha256,created_at)
             VALUES (?1,?2,?3,?4,?5,'',?6,?7)",
            params![
                item.thread_id,
                item.prototype_id,
                item.version,
                item.turn_id,
                item.title,
                sha,
                item.created_at
            ],
        )
        .map_err(storage_err)?;
        tx.commit().map_err(storage_err)?;
        Ok(item)
    }

    /// Rename all revisions of a prototype in a thread and re-index search via triggers.
    pub fn rename_prototype(
        &self,
        thread_id: &str,
        prototype_id: &str,
        title: &str,
    ) -> OllieResult<PrototypeSummary> {
        let title = validate_title(title)?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let updated = tx
            .execute(
                "UPDATE prototype_revisions SET title = ?3
                 WHERE thread_id = ?1 AND prototype_id = ?2",
                params![thread_id, prototype_id, title],
            )
            .map_err(storage_err)?;
        if updated == 0 {
            return Err(OllieError::NotFound(
                "Prototype not found in this conversation.".into(),
            ));
        }
        let latest = tx
            .query_row(
                "SELECT thread_id,prototype_id,version,turn_id,title,created_at,restored_from
                 FROM prototype_revisions
                 WHERE thread_id = ?1 AND prototype_id = ?2
                 ORDER BY version DESC LIMIT 1",
                params![thread_id, prototype_id],
                summary,
            )
            .map_err(storage_err)?;
        tx.commit().map_err(storage_err)?;
        Ok(latest)
    }

    /// Delete all revisions of a prototype from a thread (refusing while turns are active),
    /// prune unreferenced blobs, and update search index via triggers.
    pub fn delete_prototype(
        &self,
        thread_id: &str,
        prototype_id: &str,
    ) -> OllieResult<usize> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let busy: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND status IN ('running','pending'))",
                params![thread_id],
                |r| r.get(0),
            )
            .map_err(storage_err)?;
        if busy {
            return Err(invalid(
                "Wait for running or pending turns to finish before deleting a prototype.",
            ));
        }
        let deleted = tx
            .execute(
                "DELETE FROM prototype_revisions WHERE thread_id = ?1 AND prototype_id = ?2",
                params![thread_id, prototype_id],
            )
            .map_err(storage_err)?;
        if deleted == 0 {
            return Err(OllieError::NotFound(
                "Prototype not found in this conversation.".into(),
            ));
        }
        prune_unreferenced_prototype_blobs_tx(&tx)?;
        tx.commit().map_err(storage_err)?;
        Ok(deleted)
    }

    /// Copy a saved prototype revision as V1 into another existing thread,
    /// reusing the deduplicated `prototype_blobs` entry.
    pub fn copy_prototype_to_thread(
        &self,
        source_thread_id: &str,
        prototype_id: &str,
        version: u32,
        target_thread_id: &str,
        target_turn_id: Option<&str>,
    ) -> OllieResult<PrototypeSummary> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let target_thread = get_thread_tx(&tx, target_thread_id)?;
        let (title, html, existing_sha) =
            load_revision_blob_tx(&tx, source_thread_id, prototype_id, version)?;
        let total: usize = tx
            .query_row(
                "SELECT count(*) FROM prototype_revisions WHERE thread_id = ?1",
                params![target_thread_id],
                |r| r.get(0),
            )
            .map_err(storage_err)?;
        if total >= MAX_PROTOTYPE_REVISIONS {
            return Err(invalid(
                "Target conversation reached the 512 prototype revision limit.",
            ));
        }
        let sha = match existing_sha {
            Some(sha) => sha,
            None => store_prototype_blob_tx(&tx, &html)?,
        };
        let now = now_rfc3339();
        let turn_id = if let Some(tid) = target_turn_id {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM turns WHERE thread_id = ?1 AND turn_id = ?2)",
                    params![target_thread_id, tid],
                    |r| r.get(0),
                )
                .map_err(storage_err)?;
            if !exists {
                return Err(OllieError::NotFound(
                    "Target turn not found in target conversation.".into(),
                ));
            }
            tid.to_string()
        } else if let Some(existing_turn) = tx
            .query_row(
                "SELECT turn_id FROM turns
                 WHERE thread_id = ?1 AND status = 'completed' AND review_of_seq IS NULL
                 ORDER BY seq DESC LIMIT 1",
                params![target_thread_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(storage_err)?
        {
            existing_turn
        } else {
            let next_seq: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM turns WHERE thread_id = ?1",
                    params![target_thread_id],
                    |r| r.get(0),
                )
                .map_err(storage_err)?;
            let seed = TurnRecord {
                turn_id: new_id("turn"),
                thread_id: target_thread.thread_id.clone(),
                seq: next_seq,
                agent_id: target_thread.active_agent_id.clone(),
                model_id: target_thread.active_model_id.clone(),
                requested_model_id: None,
                reasoning_effort: target_thread.reasoning_effort.clone(),
                inference_speed: target_thread.inference_speed.clone(),
                execution_mode: target_thread.execution_mode,
                prompt: format!("转入交互原型: {title} V{version}"),
                attachments: Vec::new(),
                steering_notes: Vec::new(),
                assistant_text: format!("已转入交互原型「{title}」(V{version})。"),
                reasoning_text: String::new(),
                tool_calls: Vec::new(),
                plan_items: Vec::new(),
                status: TurnStatus::Completed,
                error_message: None,
                pre_snapshot_ref: None,
                post_snapshot_ref: None,
                footprint: None,
                usage: None,
                context_mode: ContextExecutionMode::ReplayFolded,
                started_at: now.clone(),
                completed_at: Some(now.clone()),
                review_of_seq: None,
                handoff_from_agent_id: None,
            };
            insert_turn_tx(&tx, &seed)?;
            seed.turn_id
        };

        let item = PrototypeSummary {
            thread_id: target_thread_id.into(),
            turn_id,
            prototype_id: new_id("proto"),
            version: 1,
            title,
            created_at: now.clone(),
            restored_from: None,
        };
        tx.execute(
            "INSERT INTO prototype_revisions
                (thread_id,prototype_id,version,turn_id,title,html,blob_sha256,created_at)
             VALUES (?1,?2,?3,?4,?5,'',?6,?7)",
            params![
                item.thread_id,
                item.prototype_id,
                item.version,
                item.turn_id,
                item.title,
                sha,
                item.created_at
            ],
        )
        .map_err(storage_err)?;
        tx.execute(
            "UPDATE threads SET updated_at = ?2 WHERE thread_id = ?1",
            params![target_thread_id, now],
        )
        .map_err(storage_err)?;
        tx.commit().map_err(storage_err)?;
        Ok(item)
    }

    /// Promote a saved prototype revision into a brand-new project thread with a
    /// completed seed turn and V1 prototype revision sharing the deduplicated blob.
    pub fn promote_prototype_to_project(
        &self,
        source_thread_id: &str,
        prototype_id: &str,
        version: u32,
        project_id: &str,
        thread_title: Option<&str>,
    ) -> OllieResult<PromotePrototypeResult> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let source_thread = get_thread_tx(&tx, source_thread_id)?;
        let project = get_project_tx(&tx, project_id)?;
        let (proto_title, html, existing_sha) =
            load_revision_blob_tx(&tx, source_thread_id, prototype_id, version)?;
        let sha = match existing_sha {
            Some(sha) => sha,
            None => store_prototype_blob_tx(&tx, &html)?,
        };

        let now = now_rfc3339();
        let title = thread_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| proto_title.clone());
        let (active_agent_id, active_model_id, reasoning_effort, inference_speed) =
            if source_thread.active_agent_id == OLLIE_AGENT_ID {
                (
                    OLLIE_AGENT_ID.to_string(),
                    source_thread.active_model_id.clone(),
                    source_thread.reasoning_effort.clone(),
                    source_thread.inference_speed.clone(),
                )
            } else {
                (
                    project.default_agent_id.clone(),
                    project.default_model_id.clone(),
                    project.default_reasoning_effort.clone(),
                    project.default_inference_speed.clone(),
                )
            };
        let execution_mode = project
            .default_execution_mode
            .clamp_to_ceiling(project.max_execution_mode);

        let thread = ThreadRecord {
            thread_id: new_id("thr"),
            project_id: Some(project.project_id.clone()),
            title,
            status: ThreadStatus::Idle,
            active_agent_id,
            active_model_id,
            reasoning_effort,
            inference_speed,
            execution_mode,
            native_session_id: None,
            native_session_agent_id: None,
            history_epoch: 0,
            pinned: false,
            archived: false,
            worktree_path: None,
            worktree_branch: None,
            total_input_tokens: 0,
            total_output_tokens: 0,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        insert_thread_tx(&tx, &thread)?;

        let seed_turn = TurnRecord {
            turn_id: new_id("turn"),
            thread_id: thread.thread_id.clone(),
            seq: 1,
            agent_id: thread.active_agent_id.clone(),
            model_id: thread.active_model_id.clone(),
            requested_model_id: None,
            reasoning_effort: thread.reasoning_effort.clone(),
            inference_speed: thread.inference_speed.clone(),
            execution_mode: thread.execution_mode,
            prompt: format!("从单聊转入交互原型: {proto_title} V{version}"),
            attachments: Vec::new(),
            steering_notes: Vec::new(),
            assistant_text: format!(
                "已转入交互原型「{proto_title}」(V{version})。可在预览中继续微调，或点击「按原型实现」将其落地到当前项目。"
            ),
            reasoning_text: String::new(),
            tool_calls: Vec::new(),
            plan_items: Vec::new(),
            status: TurnStatus::Completed,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ContextExecutionMode::ReplayFolded,
            started_at: now.clone(),
            completed_at: Some(now.clone()),
            review_of_seq: None,
            handoff_from_agent_id: None,
        };
        insert_turn_tx(&tx, &seed_turn)?;

        let prototype = PrototypeSummary {
            thread_id: thread.thread_id.clone(),
            turn_id: seed_turn.turn_id.clone(),
            prototype_id: new_id("proto"),
            version: 1,
            title: proto_title,
            created_at: now,
            restored_from: None,
        };
        tx.execute(
            "INSERT INTO prototype_revisions
                (thread_id,prototype_id,version,turn_id,title,html,blob_sha256,created_at)
             VALUES (?1,?2,?3,?4,?5,'',?6,?7)",
            params![
                prototype.thread_id,
                prototype.prototype_id,
                prototype.version,
                prototype.turn_id,
                prototype.title,
                sha,
                prototype.created_at
            ],
        )
        .map_err(storage_err)?;
        tx.commit().map_err(storage_err)?;
        Ok(PromotePrototypeResult { thread, prototype })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::sample_turn;
    use ollie_core::PrototypeEdit;

    fn input() -> PublishPrototype {
        PublishPrototype {
            prototype_id: None,
            base_version: None,
            title: "配对演示".into(),
            html: "<!doctype html><html><body><button>模拟连接</button></body></html>".into(),
        }
    }
    fn running(store: &OllieStore, id: &str, seq: i64) -> TurnRecord {
        let mut turn = sample_turn(id, seq, "给我交互原型", "");
        turn.status = TurnStatus::Running;
        store.create_turn(&turn).unwrap();
        turn
    }

    #[test]
    fn restore_copies_without_rewriting_history_or_crossing_threads() {
        let store = OllieStore::open_in_memory().unwrap();
        let a = store
            .create_thread(CreateThreadInput::default())
            .unwrap()
            .thread_id;
        let b = store
            .create_thread(CreateThreadInput::default())
            .unwrap()
            .thread_id;
        let mut turn = running(&store, &a, 1);
        let id = store
            .publish_prototype(&a, &turn.turn_id, &input())
            .unwrap()
            .prototype_id;
        let update = PublishPrototype {
            prototype_id: Some(id.clone()),
            base_version: Some(1),
            html: "<html><body>second</body></html>".into(),
            ..input()
        };
        store.publish_prototype(&a, &turn.turn_id, &update).unwrap();
        assert!(store.restore_prototype(&a, &id, 1, 2).is_err());
        turn.status = TurnStatus::Completed;
        store.update_turn(&turn).unwrap();
        // Unrelated Q&A turn #2 must NOT be polluted by restoring a prototype owned by turn #1.
        let latest = sample_turn(&a, 2, "followup", "ok");
        store.create_turn(&latest).unwrap();
        assert!(store.restore_prototype(&b, &id, 1, 2).is_err());
        assert!(store.restore_prototype(&a, &id, 2, 2).is_err());
        let v3 = store.restore_prototype(&a, &id, 1, 2).unwrap();
        assert_eq!(v3.version, 3);
        assert_eq!(v3.restored_from, Some(1));
        assert_eq!(v3.turn_id, turn.turn_id);
        assert_ne!(v3.turn_id, latest.turn_id);
        assert_eq!(store.get_prototype(&a, &id, 3).unwrap().html, input().html);
        assert_eq!(store.get_prototype(&a, &id, 2).unwrap().html, update.html);
        assert!(store.restore_prototype(&a, &id, 1, 2).is_err());
        assert_eq!(store.list_prototypes(&a, Some(2)).unwrap().len(), 3);
        assert_eq!(store.list_prototypes(&a, Some(1)).unwrap().len(), 0);
        assert_eq!(store.list_prototypes(&a, None).unwrap().last(), Some(&v3));
    }

    #[test]
    fn restore_binds_to_latest_prototype_turn_and_respects_before_seq_boundary() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store
            .create_thread(CreateThreadInput::default())
            .unwrap()
            .thread_id;
        let mut t1 = running(&store, &thread, 1);
        let v1 = store.publish_prototype(&thread, &t1.turn_id, &input()).unwrap();
        t1.status = TurnStatus::Completed;
        store.update_turn(&t1).unwrap();

        let mut t2 = running(&store, &thread, 2);
        let v2 = store
            .publish_prototype(
                &thread,
                &t2.turn_id,
                &PublishPrototype {
                    prototype_id: Some(v1.prototype_id.clone()),
                    base_version: Some(1),
                    html: "<html><body>v2</body></html>".into(),
                    ..input()
                },
            )
            .unwrap();
        t2.status = TurnStatus::Completed;
        store.update_turn(&t2).unwrap();

        let qa = sample_turn(&thread, 3, "什么是快排？", "平均 O(n log n)");
        store.create_turn(&qa).unwrap();

        let v3 = store
            .restore_prototype(&thread, &v1.prototype_id, 1, 2)
            .unwrap();
        assert_eq!(v3.turn_id, t2.turn_id);
        assert_eq!(v3.version, 3);
        assert_eq!(v3.restored_from, Some(1));
        assert_eq!(store.list_prototypes(&thread, Some(2)).unwrap(), vec![v1.clone()]);
        assert_eq!(store.list_prototypes(&thread, Some(3)).unwrap(), vec![v1, v2, v3]);
    }

    #[test]
    fn immutable_versions_scope_and_optimistic_update() {
        let store = OllieStore::open_in_memory().unwrap();
        let a = store.create_thread(CreateThreadInput::default()).unwrap();
        let b = store.create_thread(CreateThreadInput::default()).unwrap();
        let t1 = running(&store, &a.thread_id, 1);
        let tb = running(&store, &b.thread_id, 1);
        let v1 = store
            .publish_prototype(&a.thread_id, &t1.turn_id, &input())
            .unwrap();
        let mut update = input();
        update.prototype_id = Some(v1.prototype_id.clone());
        update.base_version = Some(1);
        update.title = "新的权限布局".into();
        assert!(store
            .publish_prototype(&b.thread_id, &tb.turn_id, &update)
            .is_err());
        assert!(store
            .publish_prototype(&b.thread_id, &t1.turn_id, &input())
            .is_err());
        assert!(store
            .get_prototype(&b.thread_id, &v1.prototype_id, 1)
            .is_err());
        let t2 = running(&store, &a.thread_id, 2);
        let v2 = store
            .publish_prototype(&a.thread_id, &t2.turn_id, &update)
            .unwrap();
        assert_eq!(v2.version, 2);
        assert!(store
            .publish_prototype(&a.thread_id, &t2.turn_id, &update)
            .is_err());
        assert_eq!(
            store
                .get_prototype(&a.thread_id, &v1.prototype_id, 1)
                .unwrap()
                .summary,
            v1
        );
        assert_eq!(
            store.list_prototypes(&a.thread_id, Some(2)).unwrap(),
            vec![v1]
        );
    }

    #[test]
    fn patch_prototype_applies_unique_edits_and_rejects_ambiguous_or_missing() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let turn = running(&store, &thread.thread_id, 1);
        let v1 = store
            .publish_prototype(
                &thread.thread_id,
                &turn.turn_id,
                &PublishPrototype {
                    prototype_id: None,
                    base_version: None,
                    title: "配对卡片".into(),
                    html: "<!doctype html><html><body><h1>配对</h1><button>确定</button><button>确定</button></body></html>".into(),
                },
            )
            .unwrap();

        // Missing oldText fails
        let missing = store.patch_prototype(
            &thread.thread_id,
            &turn.turn_id,
            &PatchPrototype {
                prototype_id: v1.prototype_id.clone(),
                base_version: 1,
                title: None,
                edits: vec![PrototypeEdit {
                    old_text: "不存在的文案".into(),
                    new_text: "替换".into(),
                }],
            },
        );
        assert!(missing.unwrap_err().to_string().contains("oldText not found"));

        // Ambiguous oldText fails
        let ambiguous = store.patch_prototype(
            &thread.thread_id,
            &turn.turn_id,
            &PatchPrototype {
                prototype_id: v1.prototype_id.clone(),
                base_version: 1,
                title: None,
                edits: vec![PrototypeEdit {
                    old_text: "<button>确定</button>".into(),
                    new_text: "<button>保存</button>".into(),
                }],
            },
        );
        assert!(ambiguous
            .unwrap_err()
            .to_string()
            .contains("matched multiple locations"));

        // Empty edits fails
        assert!(store
            .patch_prototype(
                &thread.thread_id,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: v1.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: vec![],
                },
            )
            .is_err());

        // Broken final HTML fails
        assert!(store
            .patch_prototype(
                &thread.thread_id,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: v1.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: vec![PrototypeEdit {
                        old_text: "</body></html>".into(),
                        new_text: "".into(),
                    }],
                },
            )
            .is_err());

        // Valid sequential edits succeed and create immutable V2
        let v2 = store
            .patch_prototype(
                &thread.thread_id,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: v1.prototype_id.clone(),
                    base_version: 1,
                    title: Some("配对卡片 v2".into()),
                    edits: vec![
                        PrototypeEdit {
                            old_text: "<h1>配对</h1>".into(),
                            new_text: "<h1>扫码配对</h1>".into(),
                        },
                        PrototypeEdit {
                            old_text: "<h1>扫码配对</h1><button>确定</button>".into(),
                            new_text: "<h1>扫码配对</h1><button>立即连接</button>".into(),
                        },
                    ],
                },
            )
            .unwrap();
        assert_eq!(v2.version, 2);
        assert_eq!(v2.title, "配对卡片 v2");
        assert!(store
            .get_prototype(&thread.thread_id, &v1.prototype_id, 2)
            .unwrap()
            .html
            .contains("<h1>扫码配对</h1><button>立即连接</button>"));
        // V1 remains intact
        assert!(store
            .get_prototype(&thread.thread_id, &v1.prototype_id, 1)
            .unwrap()
            .html
            .contains("<h1>配对</h1><button>确定</button>"));
        // Stale base_version rejected
        assert!(store
            .patch_prototype(
                &thread.thread_id,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: v1.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: vec![PrototypeEdit {
                        old_text: "<h1>配对</h1>".into(),
                        new_text: "<h1>again</h1>".into(),
                    }],
                },
            )
            .is_err());
    }

    #[test]
    fn blobs_are_deduplicated_and_pruned_on_delete_and_fts_stays_in_sync() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let mut t1 = running(&store, &thread.thread_id, 1);
        let v1 = store
            .publish_prototype(
                &thread.thread_id,
                &t1.turn_id,
                &PublishPrototype {
                    prototype_id: None,
                    base_version: None,
                    title: "银河仪表盘原型".into(),
                    html: input().html,
                },
            )
            .unwrap();
        // Publish a second revision with identical HTML -> only 1 blob stored
        let v2 = store
            .publish_prototype(
                &thread.thread_id,
                &t1.turn_id,
                &PublishPrototype {
                    prototype_id: Some(v1.prototype_id.clone()),
                    base_version: Some(1),
                    title: "银河仪表盘原型".into(),
                    html: input().html,
                },
            )
            .unwrap();
        assert_eq!(v2.version, 2);
        let blob_count: i64 = store
            .conn
            .lock()
            .query_row("SELECT count(*) FROM prototype_blobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(blob_count, 1);

        // Search finds prototype title immediately
        let hits = store.search_threads("银河仪表盘原型", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].thread_id, thread.thread_id);

        // Delete refused while turn is still running
        assert!(store
            .delete_prototype(&thread.thread_id, &v1.prototype_id)
            .is_err());

        t1.status = TurnStatus::Completed;
        store.update_turn(&t1).unwrap();

        // Rename updates all revisions and re-indexes FTS5
        let renamed = store
            .rename_prototype(&thread.thread_id, &v1.prototype_id, "星云监控控制台")
            .unwrap();
        assert_eq!(renamed.title, "星云监控控制台");
        assert_eq!(renamed.version, 2);
        assert!(store
            .list_prototypes(&thread.thread_id, None)
            .unwrap()
            .iter()
            .all(|p| p.title == "星云监控控制台"));
        assert!(store.search_threads("银河仪表盘原型", 10).unwrap().is_empty());
        assert_eq!(store.search_threads("星云监控控制台", 10).unwrap().len(), 1);

        // Delete removes all revisions, prunes blob, and removes title from FTS5
        let deleted = store
            .delete_prototype(&thread.thread_id, &v1.prototype_id)
            .unwrap();
        assert_eq!(deleted, 2);
        assert!(store.list_prototypes(&thread.thread_id, None).unwrap().is_empty());
        let blob_count_after: i64 = store
            .conn
            .lock()
            .query_row("SELECT count(*) FROM prototype_blobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(blob_count_after, 0);
        assert!(store.search_threads("星云监控控制台", 10).unwrap().is_empty());
        store
            .conn
            .lock()
            .execute(
                "INSERT INTO search_index(search_index, rank) VALUES('integrity-check', 1)",
                [],
            )
            .unwrap();
    }

    #[test]
    fn promote_prototype_to_project_and_copy_reuse_blobs_and_enforce_project_policy() {
        let store = OllieStore::open_in_memory().unwrap();
        let proj = store
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "Ollie".to_string(),
                    repo_root_path: "/tmp/ollie".to_string(),
                    default_agent_id: Some("codex".to_string()),
                    default_model_id: Some("o3".to_string()),
                    default_reasoning_effort: Some("high".to_string()),
                    default_inference_speed: Some("fast".to_string()),
                    default_execution_mode: Some(AgentExecutionMode::Auto),
                    max_execution_mode: Some(AgentExecutionMode::Supervised),
                    worktree_policy: Some(WorktreePolicy::IsolatedWorktree),
                    system_prompt: None,
                },
                true,
                Some("main".to_string()),
            )
            .unwrap();

        let direct = store
            .create_thread(CreateThreadInput {
                project_id: None,
                agent_id: Some(OLLIE_AGENT_ID.into()),
                model_id: Some("mock-model".into()),
                title: Some("单聊草稿".into()),
                ..Default::default()
            })
            .unwrap();
        let mut t1 = running(&store, &direct.thread_id, 1);
        let v1 = store
            .publish_prototype(
                &direct.thread_id,
                &t1.turn_id,
                &PublishPrototype {
                    prototype_id: None,
                    base_version: None,
                    title: "订单结算原型".into(),
                    html: input().html,
                },
            )
            .unwrap();
        t1.status = TurnStatus::Completed;
        store.update_turn(&t1).unwrap();

        let promoted = store
            .promote_prototype_to_project(
                &direct.thread_id,
                &v1.prototype_id,
                1,
                &proj.project_id,
                None,
            )
            .unwrap();
        assert_eq!(promoted.thread.project_id.as_deref(), Some(proj.project_id.as_str()));
        assert_eq!(promoted.thread.title, "订单结算原型");
        assert_eq!(promoted.thread.active_agent_id, OLLIE_AGENT_ID);
        assert_eq!(promoted.thread.active_model_id.as_deref(), Some("mock-model"));
        // Project ceiling clamps Auto -> Supervised
        assert_eq!(promoted.thread.execution_mode, AgentExecutionMode::Supervised);
        assert_eq!(promoted.prototype.version, 1);
        assert_eq!(promoted.prototype.thread_id, promoted.thread.thread_id);
        assert_ne!(promoted.prototype.prototype_id, v1.prototype_id);

        // Seed turn and prototype are readable via normal store APIs
        let turns = store.list_turns(&promoted.thread.thread_id).unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].turn_id, promoted.prototype.turn_id);
        assert_eq!(turns[0].status, TurnStatus::Completed);
        assert_eq!(
            store
                .list_prototypes(&promoted.thread.thread_id, None)
                .unwrap(),
            vec![promoted.prototype.clone()]
        );
        assert_eq!(
            store
                .get_prototype(&promoted.thread.thread_id, &promoted.prototype.prototype_id, 1)
                .unwrap()
                .html,
            input().html
        );

        // Still only 1 deduplicated blob in prototype_blobs!
        let blob_count: i64 = store
            .conn
            .lock()
            .query_row("SELECT count(*) FROM prototype_blobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(blob_count, 1);

        // Deleting direct thread leaves promoted thread's blob intact
        store.delete_thread(&direct.thread_id).unwrap();
        assert_eq!(
            store
                .get_prototype(&promoted.thread.thread_id, &promoted.prototype.prototype_id, 1)
                .unwrap()
                .html,
            input().html
        );

        // copy_prototype_to_thread into an empty existing thread creates a seed turn and shares blob
        let other = store.create_thread(CreateThreadInput::default()).unwrap();
        let copied = store
            .copy_prototype_to_thread(
                &promoted.thread.thread_id,
                &promoted.prototype.prototype_id,
                1,
                &other.thread_id,
                None,
            )
            .unwrap();
        assert_eq!(copied.version, 1);
        assert_eq!(
            store
                .get_prototype(&other.thread_id, &copied.prototype_id, 1)
                .unwrap()
                .html,
            input().html
        );
    }

    #[test]
    fn revisions_survive_reopen_and_fork_and_follow_history_deletion() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("prototypes.db");
        let store = OllieStore::open(&path).unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let t1 = running(&store, &thread.thread_id, 1);
        let v1 = store
            .publish_prototype(&thread.thread_id, &t1.turn_id, &input())
            .unwrap();
        let t2 = running(&store, &thread.thread_id, 2);
        let v2 = store
            .publish_prototype(
                &thread.thread_id,
                &t2.turn_id,
                &PublishPrototype {
                    prototype_id: Some(v1.prototype_id.clone()),
                    base_version: Some(1),
                    ..input()
                },
            )
            .unwrap();
        drop(store);
        let store = OllieStore::open(&path).unwrap();
        assert_eq!(
            store.list_prototypes(&thread.thread_id, None).unwrap(),
            vec![v1.clone(), v2]
        );
        let fork = store.fork_thread(&thread.thread_id, Some(1)).unwrap();
        let copied = store.list_prototypes(&fork.thread_id, None).unwrap();
        assert_eq!(copied.len(), 1);
        assert_ne!(copied[0].turn_id, t1.turn_id);
        store
            .conn
            .lock()
            .execute("DELETE FROM turns WHERE turn_id=?1", [&t2.turn_id])
            .unwrap();
        assert_eq!(
            store.list_prototypes(&thread.thread_id, None).unwrap(),
            vec![v1.clone()]
        );
        store.delete_thread(&thread.thread_id).unwrap();
        assert!(store
            .list_prototypes(&thread.thread_id, None)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .get_prototype(&fork.thread_id, &v1.prototype_id, 1)
                .unwrap()
                .html,
            input().html
        );
        assert!(store
            .publish_prototype(&thread.thread_id, &t1.turn_id, &input())
            .is_err());
    }

    #[test]
    fn invalid_documents_and_quotas_fail_without_partial_writes() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let turn = running(&store, &thread.thread_id, 1);
        for bad in [
            PublishPrototype {
                html: "```text\n┌──┐".into(),
                ..input()
            },
            PublishPrototype {
                html: "x".repeat(MAX_PROTOTYPE_BYTES + 1),
                ..input()
            },
            PublishPrototype {
                base_version: Some(1),
                ..input()
            },
            PublishPrototype {
                title: "\n".into(),
                ..input()
            },
        ] {
            assert!(store
                .publish_prototype(&thread.thread_id, &turn.turn_id, &bad)
                .is_err());
        }
        assert!(store
            .list_prototypes(&thread.thread_id, None)
            .unwrap()
            .is_empty());
        for _ in 0..MAX_PROTOTYPES_PER_TURN {
            store
                .publish_prototype(&thread.thread_id, &turn.turn_id, &input())
                .unwrap();
        }
        assert!(store
            .publish_prototype(&thread.thread_id, &turn.turn_id, &input())
            .is_err());
    }

    #[test]
    fn restore_skips_failed_cancelled_and_review_turns() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store
            .create_thread(CreateThreadInput::default())
            .unwrap()
            .thread_id;
        let mut t1 = running(&store, &thread, 1);
        let id = store
            .publish_prototype(&thread, &t1.turn_id, &input())
            .unwrap()
            .prototype_id;
        t1.status = TurnStatus::Completed;
        store.update_turn(&t1).unwrap();

        let mut t2 = running(&store, &thread, 2);
        let update = PublishPrototype {
            prototype_id: Some(id.clone()),
            base_version: Some(1),
            html: "<html><body>v2</body></html>".into(),
            ..input()
        };
        store.publish_prototype(&thread, &t2.turn_id, &update).unwrap();
        t2.status = TurnStatus::Completed;
        store.update_turn(&t2).unwrap();

        let mut review = sample_turn(&thread, 3, "review", "ok");
        review.review_of_seq = Some(2);
        store.create_turn(&review).unwrap();

        let mut failed = sample_turn(&thread, 4, "failed", "");
        failed.status = TurnStatus::Failed;
        store.create_turn(&failed).unwrap();

        let mut cancelled = sample_turn(&thread, 5, "cancelled", "");
        cancelled.status = TurnStatus::Cancelled;
        store.create_turn(&cancelled).unwrap();

        let v3 = store.restore_prototype(&thread, &id, 1, 2).unwrap();
        assert_eq!(v3.version, 3);
        assert_eq!(v3.restored_from, Some(1));
        assert_eq!(v3.turn_id, t2.turn_id);
    }

    #[test]
    fn v16_to_v18_migration_backfills_blobs_restored_from_and_search_titles() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("v16-upgrade.db");
        let store = OllieStore::open(&path).unwrap();
        let thread = store
            .create_thread(CreateThreadInput::default())
            .unwrap()
            .thread_id;
        let mut t1 = running(&store, &thread, 1);
        t1.status = TurnStatus::Completed;
        store.update_turn(&t1).unwrap();
        {
            let conn = store.conn.lock();
            conn.execute_batch(
                "DROP TRIGGER IF EXISTS search_prototype_insert;
                 DROP TRIGGER IF EXISTS search_prototype_update;
                 DROP TRIGGER IF EXISTS search_prototype_delete;
                 DROP TABLE prototype_revisions;
                 DROP TABLE IF EXISTS prototype_blobs;
                 CREATE TABLE prototype_revisions (
                     thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
                     prototype_id TEXT NOT NULL,
                     version INTEGER NOT NULL CHECK(version > 0),
                     turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
                     title TEXT NOT NULL,
                     html TEXT NOT NULL,
                     created_at TEXT NOT NULL,
                     PRIMARY KEY(thread_id, prototype_id, version)
                 );
                 CREATE INDEX prototype_revisions_turn ON prototype_revisions(turn_id);
                 DELETE FROM schema_migrations WHERE version >= 17;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO prototype_revisions
                    (thread_id,prototype_id,version,turn_id,title,html,created_at)
                 VALUES (?1,'proto_legacy',1,?2,'旧版原型迁移测试',?3,?4)",
                params![thread, t1.turn_id, input().html, now_rfc3339()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO prototype_revisions
                    (thread_id,prototype_id,version,turn_id,title,html,created_at)
                 VALUES (?1,'proto_legacy_dup',1,?2,'旧版原型迁移测试',?3,?4)",
                params![thread, t1.turn_id, input().html, now_rfc3339()],
            )
            .unwrap();
        }
        drop(store);

        let migrated = OllieStore::open(&path).unwrap();
        let items = migrated.list_prototypes(&thread, None).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].prototype_id, "proto_legacy");
        assert_eq!(items[0].restored_from, None);
        assert_eq!(
            migrated
                .get_prototype(&thread, "proto_legacy", 1)
                .unwrap()
                .html,
            input().html
        );
        // Duplicate inline HTML was deduplicated into 1 blob and cleared from prototype_revisions.html
        let (blob_count, inline_non_empty): (i64, i64) = migrated
            .conn
            .lock()
            .query_row(
                "SELECT (SELECT count(*) FROM prototype_blobs),
                        (SELECT count(*) FROM prototype_revisions WHERE html <> '')",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(blob_count, 1);
        assert_eq!(inline_non_empty, 0);

        // Migrated prototype title is now searchable via FTS5
        assert_eq!(
            migrated.search_threads("旧版原型迁移测试", 10).unwrap().len(),
            1
        );

        let mut t2 = running(&migrated, &thread, 2);
        migrated
            .publish_prototype(
                &thread,
                &t2.turn_id,
                &PublishPrototype {
                    prototype_id: Some("proto_legacy".into()),
                    base_version: Some(1),
                    html: "<html><body>v2</body></html>".into(),
                    ..input()
                },
            )
            .unwrap();
        t2.status = TurnStatus::Completed;
        migrated.update_turn(&t2).unwrap();

        let v3 = migrated
            .restore_prototype(&thread, "proto_legacy", 1, 2)
            .unwrap();
        assert_eq!(v3.version, 3);
        assert_eq!(v3.restored_from, Some(1));
        assert_eq!(
            migrated
                .get_prototype(&thread, "proto_legacy", 3)
                .unwrap()
                .html,
            input().html
        );
    }

    #[test]
    fn recent_thread_image_attachments_dedupes_filters_and_orders_chronologically() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let make_att = |id: &str, name: &str, mime: &str, path: &str| AttachmentRef {
            attachment_id: id.into(),
            name: name.into(),
            mime_type: mime.into(),
            path: path.into(),
            size_bytes: 128,
        };

        let mut t1 = sample_turn(&thread.thread_id, 1, "ref 1", "ok");
        t1.attachments = vec![
            make_att("a1", "first.png", "image/png", "/blobs/01/aaa.png"),
            make_att("a2", "spec.pdf", "application/pdf", "/blobs/02/bbb.pdf"),
            make_att("a3", "second.jpg", "image/jpeg", "/blobs/03/ccc.jpg"),
        ];
        store.create_turn(&t1).unwrap();

        let mut t2 = sample_turn(&thread.thread_id, 2, "ref 2", "ok");
        t2.attachments = vec![
            // duplicate path of a3 should be deduplicated
            make_att("a4", "second-copy.jpg", "image/jpeg", "/blobs/03/ccc.jpg"),
            make_att("a5", "third.webp", "image/webp", "/blobs/04/ddd.webp"),
        ];
        store.create_turn(&t2).unwrap();

        let mut t3_running = sample_turn(&thread.thread_id, 3, "running", "");
        t3_running.status = TurnStatus::Running;
        t3_running.attachments = vec![make_att(
            "a6",
            "inflight.png",
            "image/png",
            "/blobs/05/eee.png",
        )];
        store.create_turn(&t3_running).unwrap();

        let recent2 = store
            .recent_thread_image_attachments(&thread.thread_id, None, 2)
            .unwrap();
        assert_eq!(recent2.len(), 2);
        assert_eq!(recent2[0].path, "/blobs/03/ccc.jpg");
        assert_eq!(recent2[1].path, "/blobs/04/ddd.webp");

        let before2 = store
            .recent_thread_image_attachments(&thread.thread_id, Some(2), 4)
            .unwrap();
        assert_eq!(before2.len(), 2);
        assert_eq!(before2[0].path, "/blobs/01/aaa.png");
        assert_eq!(before2[1].path, "/blobs/03/ccc.jpg");

        assert!(store
            .recent_thread_image_attachments(&thread.thread_id, None, 0)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn patch_prototype_rejects_excessive_edit_count_and_mid_loop_amplification() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store
            .create_thread(CreateThreadInput::default())
            .unwrap()
            .thread_id;
        let turn = running(&store, &thread, 1);
        let proto = store
            .publish_prototype(
                &thread,
                &turn.turn_id,
                &PublishPrototype {
                    prototype_id: None,
                    base_version: None,
                    title: "Bounds Test".into(),
                    html: "<html><body><div id=\"a\">X</div><div id=\"b\">Y</div></body></html>"
                        .into(),
                },
            )
            .unwrap();

        // Exceeding MAX_PROTOTYPE_PATCH_EDITS is rejected.
        let too_many_edits: Vec<PrototypeEdit> = (0..=MAX_PROTOTYPE_PATCH_EDITS)
            .map(|i| PrototypeEdit {
                old_text: format!("missing_{i}"),
                new_text: "z".into(),
            })
            .collect();
        assert!(store
            .patch_prototype(
                &thread,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: proto.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: too_many_edits,
                },
            )
            .is_err());

        // Oversized new_text is rejected early.
        assert!(store
            .patch_prototype(
                &thread,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: proto.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: vec![PrototypeEdit {
                        old_text: ">X<".into(),
                        new_text: "A".repeat(MAX_PROTOTYPE_BYTES + 1),
                    }],
                },
            )
            .is_err());

        // Mid-loop edit amplification exceeding MAX_PROTOTYPE_BYTES is rejected even if a later
        // edit would shrink the document back under the limit.
        let half_plus = "A".repeat(MAX_PROTOTYPE_BYTES / 2 + 1024);
        assert!(store
            .patch_prototype(
                &thread,
                &turn.turn_id,
                &PatchPrototype {
                    prototype_id: proto.prototype_id.clone(),
                    base_version: 1,
                    title: None,
                    edits: vec![
                        PrototypeEdit {
                            old_text: ">X<".into(),
                            new_text: format!(">{half_plus}<"),
                        },
                        PrototypeEdit {
                            old_text: ">Y<".into(),
                            new_text: format!(">{half_plus}<"),
                        },
                        PrototypeEdit {
                            old_text: half_plus.clone(),
                            new_text: "small".into(),
                        },
                    ],
                },
            )
            .is_err());
    }
}

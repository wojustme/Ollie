//! Indexed projections for history, handoff and durable per-agent session cursors.
use super::*;

#[derive(Debug, Clone)]
pub struct SessionBinding {
    pub thread_id: String,
    pub turn_id: String,
    pub agent_id: String,
    pub session_id: String,
    pub account_id: Option<String>,
    pub workspace_root: String,
    pub epoch: i64,
    pub instructions: Option<String>,
    pub has_model_override: bool,
    pub has_effort_override: bool,
    pub has_speed_override: bool,
}

pub struct SnapshotRecord {
    pub turn_id: String,
    pub pre: Option<String>,
    pub post: Option<String>,
}

impl OllieStore {
    /// Include completed, cancelled and failed turns in cost coverage, including
    /// reviews. Native sessions require a current binding. Ollie is stateless:
    /// its last completed request carries a separate, model-specific measurement.
    /// Read both from one snapshot without fetching paged turn bodies.
    pub fn thread_usage(&self, thread_id: &str) -> OllieResult<ollie_core::ThreadUsage> {
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(
                "WITH costs AS (
                    SELECT CASE WHEN json_valid(usage_json)
                                THEN json_extract(usage_json, '$.totalCostUsd') END AS usd
                    FROM turns WHERE thread_id=?1 AND status NOT IN ('running','pending')
                 )
                 SELECT c.finished,c.priced,c.total,w.model_id,w.usage_json,
                        CASE WHEN h.active_agent_id='ollie' THEN (
                            SELECT CASE WHEN t.status='completed' AND t.agent_id=h.active_agent_id
                                                AND t.model_id=h.active_model_id AND json_valid(t.footprint_json)
                                        THEN json_extract(t.footprint_json,'$.builtinContext') END
                            FROM turns t WHERE t.thread_id=h.thread_id AND t.review_of_seq IS NULL
                                AND t.status NOT IN ('running','pending')
                            ORDER BY t.seq DESC LIMIT 1
                        ) END
                 FROM threads h
                 CROSS JOIN (
                    SELECT count(*) AS finished,count(usd) AS priced,sum(usd) AS total FROM costs
                 ) c
                 LEFT JOIN projects p ON p.project_id=h.project_id
                 LEFT JOIN session_bindings b
                    ON b.thread_id=h.thread_id AND b.epoch=h.history_epoch
                    AND b.agent_id=h.active_agent_id AND b.agent_id=h.native_session_agent_id
                    AND b.session_id=h.native_session_id AND b.instructions IS p.system_prompt
                 LEFT JOIN turns w
                    ON w.turn_id=b.turn_id AND w.thread_id=h.thread_id AND w.agent_id=b.agent_id
                    AND w.status='completed' AND w.review_of_seq IS NULL
                    AND (w.model_id=h.active_model_id OR
                         (h.active_model_id IS NULL AND b.has_model_override=0))
                    AND NOT EXISTS (
                        SELECT 1 FROM turns later WHERE later.thread_id=h.thread_id
                        AND later.seq>w.seq AND later.review_of_seq IS NULL
                        AND later.status NOT IN ('running','pending')
                    )
                 WHERE h.thread_id=?1",
            )
            .map_err(storage_err)?;
        stmt.query_row([thread_id], |row| {
            let model_id = row.get(3)?;
            let raw: Option<String> = row.get(4)?;
            let builtin: Option<String> = row.get(5)?;
            let context = raw
                .and_then(|s| serde_json::from_str::<TokenUsage>(&s).ok())
                .filter(|u| u.input_tokens > 0 || u.cache_read_tokens > 0)
                .map(|u| ollie_core::WriterContextUsage {
                    builtin: None,
                    model_id,
                    input_tokens: u.input_tokens,
                    cache_read_tokens: u.cache_read_tokens,
                })
                .or_else(|| serde_json::from_str(builtin.as_deref()?).ok());
            Ok(ollie_core::ThreadUsage {
                finished_turns: row.get(0)?,
                priced_turns: row.get(1)?,
                total_cost_usd: row.get(2)?,
                context,
            })
        })
        .optional()
        .map_err(storage_err)?
        .ok_or_else(|| OllieError::NotFound(format!("thread {thread_id}")))
    }

    /// Page the desktop actions retained with their original turns. Project
    /// only metadata, never the typed text, tool output, or screenshots.
    pub fn computer_activity(
        &self,
        before: Option<(i64, i64)>,
        limit: usize,
    ) -> OllieResult<Vec<ollie_core::ComputerActivity>> {
        // A fork inherits the original timestamps of the parent's turns.
        // Exclude activity that predates the conversation it appears in.
        let (row_id, call_index) = before.unwrap_or((i64::MAX, i64::MAX));
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(
                "SELECT t.rowid, t.thread_id, h.title, t.seq, t.agent_id, t.status, t.tool_calls_json
                 FROM turns t JOIN threads h ON h.thread_id = t.thread_id
                 WHERE t.rowid <= ?1 AND instr(t.tool_calls_json, 'computer_') > 0
                   AND t.started_at >= h.created_at
                 ORDER BY t.rowid DESC",
            )
            .map_err(storage_err)?;
        let mut rows = stmt.query([row_id]).map_err(storage_err)?;
        let mut page = Vec::new();
        let limit = limit.clamp(1, 100);
        while let Some(row) = rows.next().map_err(storage_err)? {
            let id = row.get::<_, i64>(0).map_err(storage_err)?;
            let status: String = row.get(5).map_err(storage_err)?;
            let raw: String = row.get(6).map_err(storage_err)?;
            let Ok(calls) = serde_json::from_str::<Vec<ToolCallRecord>>(&raw) else {
                continue;
            };
            for (index, call) in calls.into_iter().enumerate().rev() {
                if id == row_id && index as i64 >= call_index {
                    continue;
                }
                // CLI adapters prefix MCP tools with a server and a separator.
                let name = [
                    "mcp__ollie_computer__",
                    "ollie_computer__",
                    "ollie_computer.",
                    "ollie_computer:",
                    "ollie_computer/",
                ]
                .iter()
                .find_map(|prefix| call.name.strip_prefix(prefix))
                .unwrap_or(&call.name);
                if !matches!(
                    name,
                    "computer_status"
                        | "computer_windows"
                        | "computer_screenshot"
                        | "computer_cursor"
                        | "computer_snapshot"
                        | "computer_open_app"
                        | "computer_focus_window"
                        | "computer_click"
                        | "computer_move_drag"
                        | "computer_scroll"
                        | "computer_type"
                        | "computer_key"
                        | "computer_wait"
                        | "computer_batch"
                ) {
                    continue;
                }
                page.push(ollie_core::ComputerActivity {
                    cursor: (id, index as i64),
                    thread_id: row.get(1).map_err(storage_err)?,
                    title: row.get(2).map_err(storage_err)?,
                    turn_seq: row.get(3).map_err(storage_err)?,
                    agent_id: row.get(4).map_err(storage_err)?,
                    tool_name: name.to_owned(),
                    turn_status: turn_status_from_str(&status),
                    status: call.status,
                    started_at: call.started_at,
                });
                if page.len() == limit {
                    return Ok(page);
                }
            }
        }
        Ok(page)
    }

    pub fn bind_session(&self, b: &SessionBinding) -> OllieResult<()> {
        Self::bind_session_tx(&self.conn.lock(), b)
    }

    pub(super) fn bind_session_tx(conn: &Connection, b: &SessionBinding) -> OllieResult<()> {
        conn.execute(
            "INSERT OR REPLACE INTO session_bindings
             (thread_id, turn_id, agent_id, session_id, account_id, workspace_root, epoch, instructions,
              has_model_override, has_effort_override, has_speed_override)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                b.thread_id,
                b.turn_id,
                b.agent_id,
                b.session_id,
                b.account_id,
                b.workspace_root,
                b.epoch,
                b.instructions,
                i64::from(b.has_model_override),
                i64::from(b.has_effort_override),
                i64::from(b.has_speed_override),
            ],
        ).map_err(storage_err)?;
        Ok(())
    }

    /// Return a session only when it covers the exact tip, with no pending reviews.
    pub fn latest_session(&self, thread_id: &str) -> OllieResult<Option<SessionBinding>> {
        Ok(self
            .session_cursor(thread_id, None, 0)?
            .map(|(binding, _)| binding))
    }

    /// Resume across a short handoff only if the CLI has not received another
    /// writing prompt since this cursor. An interrupted turn may have changed
    /// remote state and is never safe to resume. Reviews have independent IDs.
    pub fn session_cursor(
        &self,
        thread_id: &str,
        agent_id: Option<&str>,
        max_gap: i64,
    ) -> OllieResult<Option<(SessionBinding, i64)>> {
        self.read_conn().query_row(
            "WITH tip AS (SELECT MAX(seq) AS seq FROM turns WHERE thread_id=?1)
             SELECT b.turn_id,b.agent_id,b.session_id,b.account_id,b.workspace_root,b.epoch,b.instructions,
                    b.has_model_override,b.has_effort_override,b.has_speed_override,tip.seq-t.seq
             FROM session_bindings b JOIN turns t ON t.turn_id=b.turn_id
             JOIN threads th ON th.thread_id=b.thread_id CROSS JOIN tip
             WHERE b.thread_id=?1 AND (?2 IS NULL OR b.agent_id=?2)
               AND t.thread_id=b.thread_id AND t.agent_id=b.agent_id
               AND t.status='completed' AND t.review_of_seq IS NULL AND th.history_epoch=b.epoch
               AND tip.seq-t.seq BETWEEN 0 AND ?3
               AND ((t.seq=tip.seq AND th.native_session_id=b.session_id AND th.native_session_agent_id=b.agent_id)
                    OR (t.seq<tip.seq AND NOT EXISTS(
                        SELECT 1 FROM turns u WHERE u.thread_id=b.thread_id AND u.seq>t.seq
                        AND u.review_of_seq IS NULL AND (u.agent_id=b.agent_id OR u.status!='completed'))))
               AND (th.active_model_id IS NOT NULL OR b.has_model_override=0)
               AND (th.reasoning_effort IS NOT NULL OR b.has_effort_override=0)
               AND (th.inference_speed IS NOT NULL OR b.has_speed_override=0)",
            params![thread_id, agent_id, max_gap],
            |r| {
                Ok((
                    SessionBinding {
                        thread_id: thread_id.into(),
                        turn_id: r.get(0)?,
                        agent_id: r.get(1)?,
                        session_id: r.get(2)?,
                        account_id: r.get(3)?,
                        workspace_root: r.get(4)?,
                        epoch: r.get(5)?,
                        instructions: r.get(6)?,
                        has_model_override: r.get::<_, i64>(7)? != 0,
                        has_effort_override: r.get::<_, i64>(8)? != 0,
                        has_speed_override: r.get::<_, i64>(9)? != 0,
                    },
                    r.get(10)?,
                ))
            },
        ).optional().map_err(storage_err)
    }

    /// Reviews run in separate sessions. An agent's own review does not mean
    /// its writing session already received the preceding conversation.
    pub fn handoff_from_agent(
        &self,
        thread_id: &str,
        recipient: &str,
    ) -> OllieResult<Option<String>> {
        self.handoff_before(thread_id, recipient, None)
    }

    pub fn handoff_before(
        &self,
        thread_id: &str,
        recipient: &str,
        before: Option<i64>,
    ) -> OllieResult<Option<String>> {
        let previous: Option<String> = self
            .read_conn()
            .query_row(
                "SELECT agent_id FROM turns WHERE thread_id=?1 AND status='completed' AND seq<?3
                 AND (review_of_seq IS NULL OR agent_id<>?2) ORDER BY seq DESC LIMIT 1",
                params![thread_id, recipient, before.unwrap_or(i64::MAX)],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        Ok(previous.filter(|id| id != recipient))
    }

    pub fn writer_at_or_before(&self, thread_id: &str, seq: i64) -> OllieResult<Option<i64>> {
        self.read_conn().query_row(
            "SELECT MAX(seq) FROM turns WHERE thread_id=?1 AND seq<=?2 AND review_of_seq IS NULL",
            params![thread_id,seq], |r| r.get(0)
        ).map_err(storage_err)
    }

    pub fn list_snapshot_seqs(&self, thread_id: &str) -> OllieResult<Vec<i64>> {
        let conn = self.read_conn();
        let mut stmt=conn.prepare_cached(
            "SELECT seq FROM turns WHERE thread_id=?1 AND pre_snapshot_ref IS NOT NULL AND post_snapshot_ref IS NOT NULL ORDER BY seq"
        ).map_err(storage_err)?;
        let rows = stmt
            .query_map([thread_id], |r| r.get(0))
            .map_err(storage_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(storage_err)
    }

    pub fn turn_at(&self, thread_id: &str, seq: i64) -> OllieResult<TurnRecord> {
        self.list_turns_page(thread_id, Some(seq.saturating_add(1)), 1)?
            .pop()
            .filter(|turn| turn.seq == seq)
            .ok_or_else(|| OllieError::NotFound(format!("turn #{seq}")))
    }

    pub fn list_turns_page(
        &self,
        thread_id: &str,
        before_seq: Option<i64>,
        limit: usize,
    ) -> OllieResult<Vec<TurnRecord>> {
        let conn = self.read_conn();
        let mut stmt=conn.prepare_cached(
            "SELECT turn_id, thread_id, seq, agent_id, model_id, reasoning_effort, execution_mode,
                    prompt, attachments_json, steering_notes_json, assistant_text, reasoning_text,
                    tool_calls_json, plan_items_json, status, error_message, pre_snapshot_ref,
                    post_snapshot_ref, footprint_json, usage_json, context_mode, started_at, completed_at,
                    inference_speed, review_of_seq, handoff_from_agent_id FROM turns WHERE thread_id=?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3"
        ).map_err(storage_err)?;
        let mut rows = stmt
            .query_map(
                params![
                    thread_id,
                    before_seq.unwrap_or(i64::MAX),
                    limit.clamp(1, 200)
                ],
                map_turn_row,
            )
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        rows.reverse();
        Ok(rows)
    }

    pub fn snapshot_refs(
        &self,
        thread_id: &str,
        seq: i64,
    ) -> OllieResult<Option<(Option<String>, Option<String>)>> {
        Ok(self
            .snapshot_record(thread_id, seq)?
            .map(|s| (s.pre, s.post)))
    }

    /// Read the exact turn identity together with both refs, even during a replacement.
    pub fn snapshot_record(
        &self,
        thread_id: &str,
        seq: i64,
    ) -> OllieResult<Option<SnapshotRecord>> {
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(
                "SELECT turn_id,pre_snapshot_ref,post_snapshot_ref FROM turns WHERE thread_id=?1 AND seq=?2",
            )
            .map_err(storage_err)?;
        stmt.query_row(params![thread_id, seq], |r| {
            Ok(SnapshotRecord {
                turn_id: r.get(0)?,
                pre: r.get(1)?,
                post: r.get(2)?,
            })
        })
        .optional()
        .map_err(storage_err)
    }

    /// Read text in descending sequence order, without decoding tool logs,
    /// reasoning, images or attachment paths. Borrow large cells directly so
    /// that the caller can reduce an oversized exchange before allocating.
    pub fn visit_visible_exchanges(
        &self,
        thread_id: &str,
        before: Option<i64>,
        mut visit: impl FnMut(&str, &str) -> bool,
    ) -> OllieResult<u64> {
        fn cell<'a>(row: &'a Row<'_>, i: usize) -> OllieResult<&'a str> {
            row.get_ref(i)
                .map_err(storage_err)?
                .as_str()
                .map_err(|_| OllieError::Storage("Invalid conversation text".into()))
        }
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(
                "SELECT prompt,steering_notes_json,attachments_json!='[]',assistant_text
             FROM turns WHERE thread_id=?1 AND seq<?2 AND status NOT IN ('running','pending')
                 AND assistant_text!='' ORDER BY seq DESC",
            )
            .map_err(storage_err)?;
        let mut rows = stmt
            .query(params![thread_id, before.unwrap_or(i64::MAX)])
            .map_err(storage_err)?;
        let mut collecting = true;
        let mut omitted = 0;
        while let Some(row) = rows.next().map_err(storage_err)? {
            let answer = cell(row, 3)?;
            if answer.trim().is_empty() {
                continue;
            }
            let mut question = std::borrow::Cow::Borrowed(cell(row, 0)?);
            let attached = row.get::<_, bool>(2).map_err(storage_err)?;
            // Apply the same eligibility rule after the cap; a blank or
            // interrupted exchange must not inflate the omitted count.
            if !collecting && (attached || !question.trim().is_empty()) {
                omitted += 1;
                continue;
            }
            let notes = cell(row, 1)?;
            if notes != "[]" {
                for note in serde_json::from_str::<Vec<String>>(notes)? {
                    question.to_mut().push('\n');
                    question.to_mut().push_str(&note);
                }
            }
            if attached {
                question
                    .to_mut()
                    .push_str("\n[Earlier attachments omitted]");
            }
            if !question.trim().is_empty() {
                if collecting {
                    collecting = visit(&question, answer);
                } else {
                    omitted += 1;
                }
            }
        }
        Ok(omitted)
    }

    /// Return up to `max_images` most recent raster image attachments from completed
    /// earlier turns (`seq < before`), ordered oldest-to-newest and deduplicated by
    /// attachment path so vision-capable prototype refinement turns can re-attach
    /// design reference screenshots without replaying unbounded media history.
    pub fn recent_thread_image_attachments(
        &self,
        thread_id: &str,
        before: Option<i64>,
        max_images: usize,
    ) -> OllieResult<Vec<AttachmentRef>> {
        if max_images == 0 {
            return Ok(Vec::new());
        }
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(
                "SELECT attachments_json
                 FROM turns
                 WHERE thread_id = ?1 AND seq < ?2
                   AND status NOT IN ('running', 'pending')
                   AND attachments_json != '[]'
                 ORDER BY seq DESC
                 LIMIT 32",
            )
            .map_err(storage_err)?;
        let mut rows = stmt
            .query(params![thread_id, before.unwrap_or(i64::MAX)])
            .map_err(storage_err)?;
        let mut collected = Vec::with_capacity(max_images.min(8));
        let mut seen_paths = HashSet::new();
        while let Some(row) = rows.next().map_err(storage_err)? {
            let raw: String = row.get(0).map_err(storage_err)?;
            let Ok(attachments) = serde_json::from_str::<Vec<AttachmentRef>>(&raw) else {
                continue;
            };
            for file in attachments.into_iter().rev() {
                if !matches!(
                    file.mime_type.as_str(),
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                ) {
                    continue;
                }
                if seen_paths.insert(file.path.clone()) {
                    collected.push(file);
                    if collected.len() >= max_images {
                        collected.reverse();
                        return Ok(collected);
                    }
                }
            }
        }
        collected.reverse();
        Ok(collected)
    }

    /// No tool payloads, reasoning or large assistant bodies are decoded for cold history.
    pub fn cold_history(&self, thread_id: &str, through: i64, after: i64) -> OllieResult<String> {
        let conn = self.read_conn();
        let mut stmt=conn.prepare_cached(
          "SELECT seq, substr(prompt,1,120), substr(assistant_text,1,180),
                  CASE WHEN json_valid(footprint_json) THEN substr(json_extract(footprint_json,'$.filesModified'),1,240) END
           FROM turns WHERE thread_id=?1 AND seq<=?2 AND seq>?3 ORDER BY seq DESC LIMIT 32"
        ).map_err(storage_err)?;
        let mut lines = stmt
            .query_map(params![thread_id, through, after], |r| {
                let (seq, prompt, reply, files): (i64, String, String, Option<String>) =
                    (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
                Ok(
                    format!("#{seq} {prompt} → {reply} {}", files.unwrap_or_default())
                        .replace(['\r', '\n'], " "),
                )
            })
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        lines.reverse();
        Ok(lines.join("\n"))
    }

    pub fn earlier_steering(
        &self,
        thread_id: &str,
        through: i64,
    ) -> OllieResult<Vec<(i64, Vec<String>)>> {
        let conn = self.read_conn();
        let mut stmt=conn.prepare_cached("SELECT seq,steering_notes_json FROM turns WHERE thread_id=?1 AND seq<=?2 AND steering_notes_json!='[]' ORDER BY seq").map_err(storage_err)?;
        let mut notes = Vec::new();
        let mut rows = stmt
            .query(params![thread_id, through])
            .map_err(storage_err)?;
        while let Some(row) = rows.next().map_err(storage_err)? {
            let raw: String = row.get(1).map_err(storage_err)?;
            notes.push((
                row.get(0).map_err(storage_err)?,
                serde_json::from_str(&raw)?,
            ));
        }
        Ok(notes)
    }

    pub fn append_steering(&self, turn_id: &str, note: &str) -> OllieResult<()> {
        self.conn.lock().execute(
            "UPDATE turns SET steering_notes_json=json_insert(steering_notes_json,'$[#]',?2) WHERE turn_id=?1",
            params![turn_id,note]).map_err(storage_err)?;
        Ok(())
    }

    /// Called once before accepting work. Old builds could overwrite a live
    /// thread's status with 'archived', and a crash can separate any two writes.
    /// Recover each table independently, preserving SSH receipts for reconnect.
    pub fn recover_interrupted_state(&self, unconfirmed_ssh: &str) -> OllieResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let now = now_rfc3339();
        tx.execute(
            "UPDATE threads SET status = CASE
                WHEN thread_id IN (SELECT thread_id FROM turns WHERE ssh_pending=1)
                THEN 'error' ELSE 'idle' END
             WHERE status IN ('running','awaiting_approval','awaiting_question','archived')
                OR thread_id IN (SELECT thread_id FROM turns WHERE status IN ('running','pending'))",
            [],
        )
        .map_err(storage_err)?;
        tx.execute(
            "UPDATE turns SET completed_at=?1,
                status=CASE WHEN ssh_pending=1 THEN 'failed' ELSE 'cancelled' END,
                error_message=CASE WHEN ssh_pending=1 THEN ?2 ELSE 'Interrupted by application exit' END
             WHERE status IN ('running','pending')",
            params![now, unconfirmed_ssh],
        )
        .map_err(storage_err)?;
        tx.execute(
            "UPDATE approvals SET status='expired', decided_at=?1 WHERE status='pending'",
            [&now],
        )
        .map_err(storage_err)?;
        tx.execute(
            "UPDATE questions SET status='cancelled', answered_at=?1 WHERE status='pending'",
            [&now],
        )
        .map_err(storage_err)?;
        tx.commit().map_err(storage_err)
    }
}

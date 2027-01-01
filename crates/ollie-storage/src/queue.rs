//! Durable, ordered outbox. Only creation of a turn consumes a normal send.
//! A steering note crosses a process boundary, so record uncertainty first.
use super::*;
use ollie_core::{QueueEntry, QueueMutation};

fn changed() -> OllieError {
    OllieError::InvalidInput(
        "Pending message or conversation changed. Review the queue before continuing.".into(),
    )
}

fn payload(thread_id: &str, entry: &QueueEntry) -> OllieResult<String> {
    let input = &entry.input;
    if entry.request_id.trim().is_empty()
        || input.thread_id != thread_id
        || (thread_id.starts_with("__draft__:")
            && thread_id != draft_key(entry.project_id.as_deref()))
        || entry.uncertain
        || input.edit_from_seq.is_some()
        || input.agent_id.as_deref().is_none_or(str::is_empty)
        || input.model_id.is_none()
        || input.execution_mode.is_none()
        || (input.prompt.trim().is_empty() && input.attachments.is_empty())
    {
        return Err(changed());
    }
    Ok(serde_json::to_string(entry)?)
}

fn draft_key(project_id: Option<&str>) -> String {
    format!("__draft__:{}", project_id.unwrap_or("direct"))
}

// A failed first submission can coexist with newer draft text. On retry, move
// the durable original in the same transaction as creating its conversation.
pub(super) fn attach_draft(
    tx: &Transaction<'_>,
    thread: &ThreadRecord,
    id: &str,
) -> OllieResult<()> {
    let key = draft_key(thread.project_id.as_deref());
    let mut entry = read_entry(tx, &key, id, true)?;
    entry.input.thread_id.clone_from(&thread.thread_id);
    let json = payload(&thread.thread_id, &entry)?;
    tx.execute(
        "UPDATE pending_messages SET thread_id=?1, draft_project_id=NULL, payload=?2 WHERE request_id=?3",
        params![thread.thread_id, json, id],
    ).map_err(storage_err)?;
    Ok(())
}

fn read_entry(conn: &Connection, thread_id: &str, id: &str, head: bool) -> OllieResult<QueueEntry> {
    let json: String = conn
        .query_row(
            "SELECT payload FROM pending_messages WHERE queue_key=?1 AND request_id=?2
         AND (NOT ?3 OR position=(SELECT MIN(position) FROM pending_messages WHERE queue_key=?1))",
            params![thread_id, id, head],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage_err)?
        .ok_or_else(changed)?;
    let entry: QueueEntry = serde_json::from_str(&json)?;
    if entry.request_id != id || entry.input.thread_id != thread_id {
        return Err(changed());
    }
    Ok(entry)
}

fn validate(conn: &Connection, entry: &QueueEntry) -> OllieResult<ThreadRecord> {
    let input = &entry.input;
    let thread = get_thread_tx(conn, &input.thread_id)?;
    let project = thread
        .project_id
        .as_deref()
        .map(|id| get_project_tx(conn, id))
        .transpose()?;
    let project = project.as_ref();
    let mode = input.execution_mode.ok_or_else(changed)?;
    if entry.uncertain
        || input.edit_from_seq.is_some()
        || input.agent_id.as_ref() != Some(&thread.active_agent_id)
        || input.model_id.as_ref() != Some(&thread.active_model_id)
        || mode > thread.execution_mode
        || project
            .and_then(|p| p.max_execution_mode)
            .is_some_and(|limit| mode > limit)
        || entry.history_epoch != thread.history_epoch
        || entry.project_id != thread.project_id
        || entry.worktree_path != thread.worktree_path
        || entry.worktree_branch != thread.worktree_branch
        || entry.repo_root_path.as_ref() != project.map(|p| &p.repo_root_path)
        || entry.worktree_policy != project.map(|p| p.worktree_policy)
        || entry.default_branch.as_ref() != project.and_then(|p| p.default_branch.as_ref())
        || entry.ssh_identity.as_ref() != project.and_then(|p| p.ssh.as_ref()).map(|s| &s.identity)
    {
        return Err(changed());
    }
    Ok(thread)
}

fn acknowledge(tx: &Transaction<'_>, entry: &QueueEntry, turn_id: &str) -> OllieResult<()> {
    let thread = &entry.input.thread_id;
    if tx
        .execute(
            "DELETE FROM pending_messages WHERE thread_id=?1 AND request_id=?2 AND payload=?3",
            params![thread, entry.request_id, serde_json::to_string(entry)?],
        )
        .map_err(storage_err)?
        != 1
    {
        return Err(changed());
    }
    tx.execute(
        "INSERT INTO message_receipts(request_id,thread_id,turn_id) VALUES (?1,?2,?3)",
        params![entry.request_id, thread, turn_id],
    )
    .map_err(storage_err)?;
    bump_queue_control_tx(tx, thread, true)?;
    Ok(())
}

fn bump_queue_control_tx(
    tx: &Transaction<'_>,
    thread_id: &str,
    clear_paused_if_empty: bool,
) -> OllieResult<()> {
    if thread_id.starts_with("__draft__:") {
        return Ok(());
    }
    let current: i64 = tx
        .query_row(
            "SELECT revision FROM thread_queue_control WHERE thread_id = ?1",
            [thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage_err)?
        .unwrap_or(0);
    let is_empty = if clear_paused_if_empty {
        let remaining: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM pending_messages WHERE queue_key = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        remaining == 0
    } else {
        false
    };
    tx.execute(
        "INSERT INTO thread_queue_control (thread_id, paused, editing_by, revision, updated_at)
         VALUES (?1, 0, NULL, ?2, ?3)
         ON CONFLICT(thread_id) DO UPDATE SET
            paused = CASE WHEN ?4 THEN 0 ELSE thread_queue_control.paused END,
            revision = excluded.revision,
            updated_at = excluded.updated_at",
        params![thread_id, current + 1, now_rfc3339(), is_empty],
    )
    .map_err(storage_err)?;
    Ok(())
}

impl OllieStore {
    pub fn list_pending_messages(&self, thread_id: Option<&str>) -> OllieResult<Vec<QueueEntry>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare("SELECT payload FROM pending_messages WHERE ?1 IS NULL OR queue_key=?1 ORDER BY queue_key,position").map_err(storage_err)?;
        let rows = stmt
            .query_map([thread_id], |row| row.get::<_, String>(0))
            .map_err(storage_err)?;
        rows.map(|r| Ok(serde_json::from_str(&r.map_err(storage_err)?)?))
            .collect()
    }

    pub fn mutate_message_queue(&self, thread_id: &str, change: QueueMutation) -> OllieResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let is_remove = matches!(change, QueueMutation::Remove { .. });
        match change {
            QueueMutation::Add { entry, front } => {
                let json = payload(thread_id, &entry)?;
                let draft = thread_id.starts_with("__draft__:");
                if tx.execute(
                    "INSERT INTO pending_messages(thread_id,request_id,position,payload,draft_project_id)
                     SELECT ?1, ?2, COALESCE((SELECT CASE WHEN ?3 THEN MIN(position)-1 ELSE MAX(position)+1 END
                       FROM pending_messages WHERE thread_id=?1),0), ?4, ?5
                     WHERE NOT EXISTS(SELECT 1 FROM message_receipts WHERE request_id=?2)",
                    params![(!draft).then_some(thread_id), entry.request_id, front, json,
                        entry.project_id.as_deref().filter(|_| draft)]).map_err(storage_err)? != 1 {
                    return Err(changed());
                }
            }
            QueueMutation::Replace { entry } => {
                let json = payload(thread_id, &entry)?;
                if read_entry(&tx, thread_id, &entry.request_id, false)?.uncertain {
                    return Err(changed());
                }
                tx.execute(
                    "UPDATE pending_messages SET payload=?3 WHERE queue_key=?1 AND request_id=?2",
                    params![thread_id, entry.request_id, json],
                )
                .map_err(storage_err)?;
            }
            QueueMutation::Remove { request_id } => {
                tx.execute(
                    "DELETE FROM pending_messages WHERE queue_key=?1 AND request_id=?2",
                    params![thread_id, request_id],
                )
                .map_err(storage_err)?;
            }
            QueueMutation::Order { request_ids } => {
                // The in-flight head may still be in SQLite. Keep its position.
                let end: i64 = tx
                    .query_row(
                        "SELECT COALESCE(MAX(position),0) FROM pending_messages WHERE thread_id=?1",
                        [thread_id],
                        |r| r.get(0),
                    )
                    .map_err(storage_err)?;
                let mut seen = HashSet::new();
                for (i, id) in request_ids.iter().enumerate() {
                    if !seen.insert(id) || tx.execute("UPDATE pending_messages SET position=?3 WHERE thread_id=?1 AND request_id=?2",
                        params![thread_id,id,end+i as i64+1]).map_err(storage_err)? != 1 { return Err(changed()); }
                }
            }
        }
        bump_queue_control_tx(&tx, thread_id, is_remove)?;
        tx.commit().map_err(storage_err)
    }

    pub fn queue_receipt(&self, thread_id: &str, id: &str) -> OllieResult<Option<String>> {
        self.read_conn()
            .query_row(
                "SELECT turn_id FROM message_receipts WHERE thread_id=?1 AND request_id=?2",
                params![thread_id, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)
    }

    pub fn queued_message(&self, thread_id: &str, id: &str) -> OllieResult<QueueEntry> {
        let conn = self.read_conn();
        let entry = read_entry(&conn, thread_id, id, true)?;
        validate(&conn, &entry)?;
        Ok(entry)
    }

    pub fn create_queued_turn(
        &self,
        entry: &QueueEntry,
        turn: &TurnRecord,
        update: ThreadRuntimeUpdate,
    ) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let current = read_entry(&tx, &turn.thread_id, &entry.request_id, true)?;
        if serde_json::to_string(&current)? != serde_json::to_string(entry)? {
            return Err(changed());
        }
        let mut thread = validate(&tx, entry)?;
        insert_turn_tx(&tx, turn)?;
        // A message queued before a Full access decision keeps its original
        // limit for that turn, without reverting the conversation preference.
        if thread.execution_mode != AgentExecutionMode::Auto {
            thread.execution_mode = turn.execution_mode;
        }
        thread.reasoning_effort.clone_from(&turn.reasoning_effort);
        thread.inference_speed.clone_from(&turn.inference_speed);
        thread.status = ThreadStatus::Running;
        if let Some(path) = update.worktree_path {
            thread.worktree_path = path;
        }
        if let Some(branch) = update.worktree_branch {
            thread.worktree_branch = branch;
        }
        if let Some(title) = update.title {
            thread.title = title;
        }
        thread.updated_at = now_rfc3339();
        save_thread_tx(&tx, &thread)?;
        acknowledge(&tx, entry, &turn.turn_id)?;
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }

    pub fn begin_queued_steer(&self, turn: &TurnRecord, id: &str) -> OllieResult<QueueEntry> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let thread = &turn.thread_id;
        let mut entry = read_entry(&tx, thread, id, false)?;
        validate(&tx, &entry)?;
        if !entry.input.attachments.is_empty()
            || entry.input.agent_id.as_ref() != Some(&turn.agent_id)
            || entry.input.model_id.as_ref() != Some(&turn.model_id)
            || entry.input.execution_mode < Some(turn.execution_mode)
            || turn.status != TurnStatus::Running
            || turn.review_of_seq.is_some()
        {
            return Err(changed());
        }
        entry.uncertain = true;
        tx.execute(
            "UPDATE pending_messages SET payload=?3 WHERE thread_id=?1 AND request_id=?2",
            params![thread, id, serde_json::to_string(&entry)?],
        )
        .map_err(storage_err)?;
        bump_queue_control_tx(&tx, thread, false)?;
        tx.commit().map_err(storage_err)?;
        Ok(entry)
    }

    pub fn finish_queued_steer(&self, entry: &QueueEntry, turn_id: &str) -> OllieResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        acknowledge(&tx, entry, turn_id)?;
        tx.commit().map_err(storage_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::sample_turn;
    use ollie_core::SendMessageInput;

    fn fixture(store: &OllieStore) -> String {
        store
            .create_thread(CreateThreadInput {
                agent_id: Some("codex".into()),
                model_id: Some("o3".into()),
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .unwrap()
            .thread_id
    }

    fn entry(thread: &str, request: &str) -> QueueEntry {
        QueueEntry {
            request_id: request.into(),
            uncertain: false,
            input: SendMessageInput {
                thread_id: thread.into(),
                prompt: request.into(),
                agent_id: Some("codex".into()),
                model_id: Some(Some("o3".into())),
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            },
            project_id: None,
            history_epoch: 0,
            worktree_path: None,
            worktree_branch: None,
            repo_root_path: None,
            worktree_policy: None,
            default_branch: None,
            ssh_identity: None,
        }
    }

    fn add(store: &OllieStore, message: &QueueEntry) -> OllieResult<()> {
        store.mutate_message_queue(
            &message.input.thread_id,
            QueueMutation::Add {
                entry: message.clone(),
                front: false,
            },
        )
    }

    #[test]
    fn first_submission_moves_atomically_from_draft_to_real_thread() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("queue.sqlite");
        let store = OllieStore::open(&path).unwrap();
        let key = draft_key(None);
        let first = entry(&key, "original");
        add(&store, &first).unwrap();
        assert!(add(&store, &entry(&key, "duplicate")).is_err());
        drop(store);
        let store = OllieStore::open(&path).unwrap();
        let materialize = |id: &str| {
            store.create_thread_with_pending(
                CreateThreadInput {
                    model_id: Some("o3".into()),
                    ..Default::default()
                },
                &ThreadComputerScope::FullDesktop,
                Some(id),
            )
        };
        assert!(materialize("wrong-id").is_err());
        assert_eq!(store.list_pending_messages(Some(&key)).unwrap().len(), 1);
        let thread = materialize("original").unwrap();
        assert!(materialize("original").is_err());
        assert!(store.list_pending_messages(Some(&key)).unwrap().is_empty());
        let entry = store.queued_message(&thread.thread_id, "original").unwrap();
        assert_eq!(entry.input.thread_id, thread.thread_id);
        assert_eq!(entry.input.prompt, "original");
        store.delete_thread(&thread.thread_id).unwrap();
        assert!(store.list_pending_messages(None).unwrap().is_empty());
    }

    #[test]
    fn queue_order_edits_and_receipts_survive_reopen_and_cascade_on_delete() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("queue.sqlite");
        let store = OllieStore::open(&path).unwrap();
        let id = fixture(&store);
        let other = fixture(&store);
        let a = entry(&id, "a");
        let mut b = entry(&id, "b");
        add(&store, &a).unwrap();
        add(&store, &b).unwrap();
        add(&store, &entry(&other, "other")).unwrap();
        assert!(store.queued_message(&id, "b").is_err());
        assert!(store
            .mutate_message_queue(
                &id,
                QueueMutation::Order {
                    request_ids: vec!["a".into(), "other".into()]
                }
            )
            .is_err());
        assert!(store.queued_message(&id, "a").is_ok());
        b.input.prompt = "new".into();
        store
            .mutate_message_queue(&id, QueueMutation::Replace { entry: b.clone() })
            .unwrap();
        store
            .mutate_message_queue(
                &id,
                QueueMutation::Order {
                    request_ids: vec!["b".into(), "a".into()],
                },
            )
            .unwrap();
        drop(store);
        let store = OllieStore::open(&path).unwrap();
        let saved = store.list_pending_messages(Some(&id)).unwrap();
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0].input.prompt, "new");
        assert_eq!(saved[1].request_id, "a");
        let turn = sample_turn(&id, 1, "new", "");
        store
            .create_queued_turn(&b, &turn, Default::default())
            .unwrap();
        drop(store);
        let store = OllieStore::open(&path).unwrap();
        assert_eq!(store.queue_receipt(&id, "b").unwrap(), Some(turn.turn_id));
        assert_eq!(store.queue_receipt(&other, "b").unwrap(), None);
        assert!(add(&store, &b).is_err());
        assert!(store.queued_message(&id, "a").is_ok());
        store.delete_thread(&id).unwrap();
        assert_eq!(store.queue_receipt(&id, "b").unwrap(), None);
        assert_eq!(store.list_pending_messages(None).unwrap().len(), 1);
    }

    #[test]
    fn queued_turn_preserves_a_later_full_access_choice_without_elevating_the_message() {
        let store = OllieStore::open_in_memory().unwrap();
        let id = fixture(&store);
        let queued = entry(&id, "first");
        add(&store, &queued).unwrap();
        store
            .update_thread(UpdateThreadInput {
                thread_id: id.clone(),
                execution_mode: Some(AgentExecutionMode::Auto),
                ..Default::default()
            })
            .unwrap();
        let turn = sample_turn(&id, 1, "first", "");
        let thread = store
            .create_queued_turn(&queued, &turn, Default::default())
            .unwrap();
        assert_eq!(thread.execution_mode, AgentExecutionMode::Auto);
        assert_eq!(
            store.get_turn(&turn.turn_id).unwrap().execution_mode,
            AgentExecutionMode::Supervised
        );
    }

    #[test]
    fn queue_rechecks_context_and_rolls_back_turn_when_receipt_fails() {
        let store = OllieStore::open_in_memory().unwrap();
        let id = fixture(&store);
        let original = entry(&id, "a");
        let turn = sample_turn(&id, 1, "a", "");
        add(&store, &original).unwrap();
        for change in [
            |e: &mut QueueEntry| e.history_epoch += 1,
            |e: &mut QueueEntry| e.input.agent_id = Some("other".into()),
            |e: &mut QueueEntry| e.input.model_id = Some(None),
            |e: &mut QueueEntry| e.input.execution_mode = Some(AgentExecutionMode::Auto),
            |e: &mut QueueEntry| e.worktree_path = Some("/tmp/other".into()),
            |e: &mut QueueEntry| e.ssh_identity = Some("other".into()),
        ] {
            let mut bad = original.clone();
            change(&mut bad);
            store
                .mutate_message_queue(&id, QueueMutation::Replace { entry: bad })
                .unwrap();
            assert!(store.queued_message(&id, "a").is_err());
            assert!(store
                .create_queued_turn(&original, &turn, Default::default())
                .is_err());
        }
        store
            .mutate_message_queue(
                &id,
                QueueMutation::Replace {
                    entry: original.clone(),
                },
            )
            .unwrap();
        store.conn.lock().execute_batch("CREATE TRIGGER reject_receipt BEFORE INSERT ON message_receipts BEGIN SELECT RAISE(ABORT,'disk fault'); END;").unwrap();
        assert!(store
            .create_queued_turn(&original, &turn, Default::default())
            .is_err());
        assert!(store.get_turn(&turn.turn_id).is_err());
        assert_eq!(store.get_thread(&id).unwrap().status, ThreadStatus::Idle);
        assert!(store.queued_message(&id, "a").is_ok());
        store.bump_history_epoch(&id).unwrap();
        assert!(store
            .create_queued_turn(&original, &turn, Default::default())
            .is_err());
    }

    #[test]
    fn unconfirmed_steer_cannot_be_replayed_even_after_restart() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("queue.sqlite");
        let store = OllieStore::open(&path).unwrap();
        let id = fixture(&store);
        let mut turn = sample_turn(&id, 1, "running", "");
        turn.status = TurnStatus::Running;
        store.create_turn(&turn).unwrap();
        let a = entry(&id, "a");
        add(&store, &a).unwrap();
        let claim = store.begin_queued_steer(&turn, "a").unwrap();
        drop(store);
        let store = OllieStore::open(&path).unwrap();
        assert!(store.list_pending_messages(Some(&id)).unwrap()[0].uncertain);
        assert!(store.queued_message(&id, "a").is_err());
        assert!(store.begin_queued_steer(&turn, "a").is_err());
        assert!(store
            .mutate_message_queue(&id, QueueMutation::Replace { entry: a })
            .is_err());
        store.finish_queued_steer(&claim, &turn.turn_id).unwrap();
        assert!(store.list_pending_messages(None).unwrap().is_empty());
        assert_eq!(store.queue_receipt(&id, "a").unwrap(), Some(turn.turn_id));
    }
}

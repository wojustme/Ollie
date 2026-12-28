use super::*;

#[derive(PartialEq, Eq)]
pub struct RecoveryState {
    pub epoch: i64,
    pub tip: i64,
    pub removed_turns: i64,
    pub queue: Vec<(String, String)>,
}

fn state(
    tx: &Transaction<'_>,
    thread_id: &str,
    after_seq: Option<i64>,
) -> OllieResult<RecoveryState> {
    let thread = get_thread_tx(tx, thread_id)?;
    if matches!(
        thread.status,
        ThreadStatus::Running | ThreadStatus::AwaitingApproval | ThreadStatus::AwaitingQuestion
    ) {
        return Err(OllieError::InvalidInput(
            "Cannot recover a running conversation".into(),
        ));
    }
    let epoch = thread.history_epoch;
    let tip = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM turns WHERE thread_id = ?1",
            [thread_id],
            |row| row.get(0),
        )
        .map_err(storage_err)?;
    let removed_turns = tx
        .query_row(
            "SELECT COUNT(*) FROM turns WHERE thread_id = ?1 AND seq > ?2",
            params![thread_id, after_seq.unwrap_or(tip)],
            |row| row.get(0),
        )
        .map_err(storage_err)?;
    let mut stmt = tx.prepare(
        "SELECT request_id, payload FROM pending_messages WHERE thread_id = ?1 ORDER BY position",
    ).map_err(storage_err)?;
    let queue = stmt
        .query_map([thread_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(storage_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage_err)?;
    Ok(RecoveryState {
        epoch,
        tip,
        removed_turns,
        queue,
    })
}

impl OllieStore {
    pub fn recovery_state(
        &self,
        thread_id: &str,
        after_seq: Option<i64>,
    ) -> OllieResult<RecoveryState> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        state(&tx, thread_id, after_seq)
    }

    /// Archive via SQLite INSERT ... SELECT before truncating, so a failed
    /// copy, checkpoint, FTS or history update leaves all chat data intact.
    pub fn commit_recovery(
        &self,
        thread_id: &str,
        after_seq: Option<i64>,
        expected: &RecoveryState,
    ) -> OllieResult<(ThreadRecord, Option<ThreadRecord>)> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        if &state(&tx, thread_id, after_seq)? != expected
            || after_seq.is_some_and(|seq| seq < 0 || seq > expected.tip)
        {
            return Err(OllieError::InvalidInput("History or pending messages changed during recovery. History was kept intact. Check the worktree before retrying.".into()));
        }
        let archive = if let Some(seq) = after_seq.filter(|seq| *seq < expected.tip) {
            let archive = Self::fork_thread_tx(&tx, thread_id, None, true)?;
            // Keep answered questions and past decisions with the archived
            // turns instead of cascading them away on the source delete.
            for table in ["questions", "approvals"] {
                tx.execute(
                    &format!(
                        "UPDATE {table} SET thread_id=?1,
                        turn_id=(SELECT new.turn_id FROM turns old
                          JOIN turns new ON new.thread_id=?1 AND new.seq=old.seq
                          WHERE old.turn_id={table}.turn_id)
                      WHERE thread_id=?2 AND status!='pending' AND turn_id IN
                        (SELECT turn_id FROM turns WHERE thread_id=?2 AND seq>?3)"
                    ),
                    params![archive.thread_id, thread_id, seq],
                )
                .map_err(storage_err)?;
            }
            Self::delete_after_tx(&tx, thread_id, seq)?;
            Some(archive)
        } else {
            // A file-only recovery must not reuse an agent session or dispatch
            // pending prompts based on the previous working tree.
            let mut thread = get_thread_tx(&tx, thread_id)?;
            thread.history_epoch += 1;
            thread.native_session_id = None;
            thread.native_session_agent_id = None;
            thread.updated_at = now_rfc3339();
            save_thread_tx(&tx, &thread)?;
            None
        };
        let thread = get_thread_tx(&tx, thread_id)?;
        tx.commit().map_err(storage_err)?;
        Ok((thread, archive))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::sample_turn;

    #[test]
    fn recovery_rolls_back_archive_and_original_together_on_database_failure() {
        let store = OllieStore::open_in_memory().unwrap();
        let id = store.create_thread(Default::default()).unwrap().thread_id;
        let first = sample_turn(&id, 1, "keep", "answer");
        let last = sample_turn(&id, 2, "retainedtail", "reply");
        store.create_turn(&first).unwrap();
        let stale = store.recovery_state(&id, Some(1)).unwrap();
        store.create_turn(&last).unwrap();
        assert!(store.commit_recovery(&id, Some(1), &stale).is_err());
        let question = QuestionRequest {
            question_id: new_id("q"),
            thread_id: id.clone(),
            turn_id: last.turn_id.clone(),
            agent_id: "codex".into(),
            prompt: "Which?".into(),
            options: vec![],
            allow_multiple: false,
            allow_free_text: true,
            status: QuestionStatus::Answered,
            answer: Some("B".into()),
            created_at: now_rfc3339(),
            answered_at: Some(now_rfc3339()),
        };
        store.insert_question(&question).unwrap();
        store
            .save_checkpoint(&ContextCheckpoint {
                checkpoint_id: new_id("cp"),
                thread_id: id.clone(),
                through_seq: 2,
                summary_markdown: "checkpoint".into(),
                token_estimate: 10,
                created_at: now_rfc3339(),
            })
            .unwrap();
        let state = store.recovery_state(&id, Some(1)).unwrap();
        assert_eq!(state.removed_turns, 1);
        store
            .conn
            .lock()
            .execute_batch(
                "CREATE TRIGGER prevent_truncate BEFORE DELETE ON turns
            BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
            )
            .unwrap();
        assert!(store.commit_recovery(&id, Some(1), &state).is_err());
        assert_eq!(store.list_threads(None, true).unwrap().len(), 1);
        assert_eq!(store.turn_at(&id, 2).unwrap().turn_id, last.turn_id);
        assert_eq!(
            store.latest_checkpoint(&id).unwrap().unwrap().through_seq,
            2
        );
        assert_eq!(
            get_question_tx(&store.conn.lock(), &question.question_id)
                .unwrap()
                .turn_id,
            last.turn_id
        );
        store
            .conn
            .lock()
            .execute_batch("DROP TRIGGER prevent_truncate;")
            .unwrap();
        let (live, archive) = store.commit_recovery(&id, Some(1), &state).unwrap();
        assert_eq!(live.history_epoch, state.epoch + 1);
        let archive = archive.unwrap();
        let saved = store.turn_at(&archive.thread_id, 2).unwrap();
        let answer = get_question_tx(&store.conn.lock(), &question.question_id).unwrap();
        assert_eq!(answer.turn_id, saved.turn_id);
        assert_eq!(answer.answer.as_deref(), Some("B"));
        assert!(store.latest_checkpoint(&id).unwrap().is_none());
        assert_eq!(
            store
                .latest_checkpoint(&archive.thread_id)
                .unwrap()
                .unwrap()
                .through_seq,
            2
        );
    }
}

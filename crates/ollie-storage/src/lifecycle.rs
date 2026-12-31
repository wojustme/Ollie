//! One durable boundary for a turn, its trajectory, session and thread totals.
use super::*;
use ollie_core::TrajectoryStep;

#[derive(Clone)]
pub struct TurnCommit {
    pub turn: TurnRecord,
    pub trajectory: Vec<TrajectoryStep>,
    pub thread_update: ThreadRuntimeUpdate,
    pub binding: Option<SessionBinding>,
    pub remote_confirmed: bool,
}

impl OllieStore {
    pub fn start_turn(
        &self,
        turn: &TurnRecord,
        update: ThreadRuntimeUpdate,
    ) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        get_thread_tx(&tx, &turn.thread_id)?;
        insert_turn_tx(&tx, turn)?;
        let thread = Self::update_thread_runtime_state_tx(&tx, &turn.thread_id, update)?;
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }

    /// Retrying a committed terminal transition never increments usage twice.
    /// A failed statement rolls back *all* of the terminal transition.
    pub fn finish_turn(&self, commit: &TurnCommit) -> OllieResult<ThreadRecord> {
        let turn = &commit.turn;
        if matches!(turn.status, TurnStatus::Running | TurnStatus::Pending) {
            return Err(OllieError::InvalidInput("Turn is not finished".into()));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let (status, ssh_pending, old_usage): (String, bool, Option<String>) = tx
            .query_row(
                "SELECT status,ssh_pending,usage_json FROM turns WHERE turn_id=?1 AND thread_id=?2",
                params![turn.turn_id, turn.thread_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(storage_err)?;
        let terminal = status != "running" && status != "pending";
        if terminal && !(commit.remote_confirmed && ssh_pending) {
            if status != turn_status_to_str(turn.status) {
                return Err(OllieError::InvalidInput(
                    "Turn already finalized differently".into(),
                ));
            }
            return get_thread_tx(&tx, &turn.thread_id);
        }
        Self::persist_turn_tx(&tx, turn, commit.remote_confirmed)?;
        Self::save_turn_trajectory_tx(&tx, &turn.turn_id, &commit.trajectory)?;
        if let Some(binding) = &commit.binding {
            if binding.turn_id != turn.turn_id || binding.thread_id != turn.thread_id {
                return Err(OllieError::InvalidInput(
                    "Session binding does not match turn".into(),
                ));
            }
            Self::bind_session_tx(&tx, binding)?;
        }
        let mut update = commit.thread_update.clone();
        // Confirming an uncertain SSH result replaces any partial meter that
        // was already recorded with the interrupted local terminal state.
        if terminal {
            if let Some(usage) = old_usage.and_then(|s| serde_json::from_str::<TokenUsage>(&s).ok())
            {
                update.add_input_tokens -= usage.input_tokens as i64;
                update.add_output_tokens -= usage.output_tokens as i64;
            }
        }
        let thread = Self::update_thread_runtime_state_tx(&tx, &turn.thread_id, update)?;
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::sample_turn;

    #[test]
    fn start_and_finish_roll_back_every_write_and_retry_counts_usage_once() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let mut turn = sample_turn(&thread.thread_id, 1, "fixture", "");
        turn.status = TurnStatus::Running;
        store
            .conn
            .lock()
            .execute_batch(
                "CREATE TRIGGER reject_thread BEFORE UPDATE ON threads
             BEGIN SELECT RAISE(ABORT, 'injected thread write failure'); END;",
            )
            .unwrap();
        assert!(store
            .start_turn(
                &turn,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Running),
                    ..Default::default()
                }
            )
            .is_err());
        assert!(store.get_turn(&turn.turn_id).is_err());
        store
            .conn
            .lock()
            .execute_batch("DROP TRIGGER reject_thread")
            .unwrap();
        store
            .start_turn(
                &turn,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Running),
                    ..Default::default()
                },
            )
            .unwrap();
        turn.status = TurnStatus::Completed;
        turn.assistant_text = "retained result".into();
        let commit = TurnCommit {
            turn: turn.clone(),
            trajectory: vec![TrajectoryStep::User {
                id: "u".into(),
                timestamp: turn.started_at.clone(),
            }],
            thread_update: ThreadRuntimeUpdate {
                status: Some(ThreadStatus::Idle),
                add_input_tokens: 13,
                add_output_tokens: 7,
                ..Default::default()
            },
            binding: Some(SessionBinding {
                thread_id: thread.thread_id.clone(),
                turn_id: turn.turn_id.clone(),
                agent_id: turn.agent_id.clone(),
                session_id: "fixture".into(),
                account_id: None,
                workspace_root: "/fixture".into(),
                epoch: 0,
                instructions: None,
                has_model_override: false,
                has_effort_override: false,
                has_speed_override: false,
            }),
            remote_confirmed: false,
        };
        for statement in [
            "CREATE TRIGGER reject_save BEFORE UPDATE OF assistant_text ON turns BEGIN SELECT RAISE(ABORT,'turn'); END;",
            "CREATE TRIGGER reject_save BEFORE UPDATE OF trajectory_json ON turns BEGIN SELECT RAISE(ABORT,'trajectory'); END;",
            "CREATE TRIGGER reject_save BEFORE INSERT ON session_bindings BEGIN SELECT RAISE(ABORT,'binding'); END;",
            "CREATE TRIGGER reject_save BEFORE UPDATE OF status ON threads BEGIN SELECT RAISE(ABORT,'thread'); END;",
        ] {
            store.conn.lock().execute_batch(statement).unwrap();
            assert!(store.finish_turn(&commit).is_err());
            let saved = store.get_turn(&turn.turn_id).unwrap();
            assert_eq!(saved.status, TurnStatus::Running);
            assert_ne!(saved.assistant_text, "retained result");
            let saved_thread = store.get_thread(&thread.thread_id).unwrap();
            assert_eq!(saved_thread.status, ThreadStatus::Running);
            assert_eq!(saved_thread.total_input_tokens, 0);
            let db = store.conn.lock();
            assert_eq!(db.query_row("SELECT count(*) FROM session_bindings", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
            assert_eq!(db.query_row("SELECT trajectory_json FROM turns", [], |r| r.get::<_, String>(0)).unwrap(), "[]");
            db.execute_batch("DROP TRIGGER reject_save").unwrap();
        }
        for _ in 0..2 {
            let saved = store.finish_turn(&commit).unwrap();
            assert_eq!(saved.status, ThreadStatus::Idle);
            assert_eq!(
                (saved.total_input_tokens, saved.total_output_tokens),
                (13, 7)
            );
        }
        assert_eq!(
            store.get_turn(&turn.turn_id).unwrap().assistant_text,
            "retained result"
        );
    }
}

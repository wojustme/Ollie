//! Tracked turn workers and recoverable, model-free retries of atomic commits.
use super::*;
use ollie_core::TurnSaveFailure;
use ollie_storage::TurnCommit;
use std::future::Future;

pub(super) struct PendingSave {
    pub commit: TurnCommit,
    error: String,
}

impl PendingSave {
    pub fn failure(&self) -> TurnSaveFailure {
        TurnSaveFailure {
            turn: self.commit.turn.clone(),
            error: self.error.clone(),
        }
    }
}

impl OllieEngine {
    pub(super) fn spawn_turn_task(&self, task: impl Future<Output = ()> + Send + 'static) {
        let mut tasks = self.turn_tasks.lock();
        while let Some(result) = tasks.try_join_next() {
            if let Err(error) = result {
                warn!(%error, "turn worker failed");
            }
        }
        tasks.spawn(task);
    }

    pub(super) fn persist_finalized_turn(&self, commit: TurnCommit) -> OllieResult<ThreadRecord> {
        match self.store.finish_turn(&commit) {
            Ok(thread) => Ok(thread),
            Err(error) => {
                let id = commit.turn.thread_id.clone();
                let save = PendingSave {
                    commit,
                    error: error.to_string(),
                };
                let failure = save.failure();
                self.scheduler.block_unsaved(&id);
                self.pending_turn_saves.lock().insert(id, save);
                self.emit(EngineEvent::TurnSaveFailed { failure });
                Err(error)
            }
        }
    }

    pub fn retry_turn_save(&self, thread_id: &str, turn_id: &str) -> OllieResult<()> {
        let mut pending = self.pending_turn_saves.lock();
        let Some(save) = pending.get_mut(thread_id) else {
            return Ok(());
        };
        if save.commit.turn.turn_id != turn_id {
            return Err(OllieError::InvalidInput("Unsaved turn changed".into()));
        }
        let thread = match self.store.finish_turn(&save.commit) {
            Ok(thread) => thread,
            Err(error) => {
                save.error = error.to_string();
                let failure = save.failure();
                drop(pending);
                self.emit(EngineEvent::TurnSaveFailed { failure });
                return Err(error);
            }
        };
        let turn = save.commit.turn.clone();
        pending.remove(thread_id);
        drop(pending);
        self.scheduler.clear_unsaved(thread_id);
        self.emit(EngineEvent::TurnFinished { turn });
        self.emit(EngineEvent::ThreadUpdated { thread });
        Ok(())
    }

    pub(super) fn overlay_unsaved_turn(
        &self,
        mut turns: Vec<TurnRecord>,
    ) -> OllieResult<Vec<TurnRecord>> {
        let pending = self.pending_turn_saves.lock();
        for turn in &mut turns {
            if let Some(save) = pending
                .get(&turn.thread_id)
                .filter(|s| s.commit.turn.turn_id == turn.turn_id)
            {
                *turn = save.commit.turn.clone();
            }
        }
        Ok(turns)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::make_test_engine;

    fn started(engine: &OllieEngine) -> TurnCommit {
        let thread = engine.create_thread(CreateThreadInput::default()).unwrap();
        let mut turn: TurnRecord = serde_json::from_value(serde_json::json!({
            "turnId": new_id("turn"), "threadId": thread.thread_id, "seq": 1,
            "agentId": "codex", "modelId": null, "reasoningEffort": null,
            "executionMode": "supervised", "prompt": "local fixture",
            "attachments": [], "steeringNotes": [], "assistantText": "", "reasoningText": "",
            "toolCalls": [], "planItems": [], "status": "running", "errorMessage": null,
            "preSnapshotRef": null, "postSnapshotRef": null, "footprint": null, "usage": null,
            "contextMode": "replay_folded", "startedAt": now_rfc3339(), "completedAt": null,
        }))
        .unwrap();
        engine
            .store
            .start_turn(
                &turn,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Running),
                    ..Default::default()
                },
            )
            .unwrap();
        turn.status = TurnStatus::Completed;
        turn.assistant_text = "Executed once; save only".into();
        turn.completed_at = Some(now_rfc3339());
        TurnCommit {
            turn,
            trajectory: Vec::new(),
            thread_update: ThreadRuntimeUpdate {
                status: Some(ThreadStatus::Idle),
                add_input_tokens: 11,
                ..Default::default()
            },
            binding: None,
            remote_confirmed: false,
        }
    }

    #[tokio::test]
    async fn failed_save_retains_result_blocks_new_work_and_defers_exit_until_save_only_retry() {
        let (tmp, _, bridge) = make_test_engine();
        let paths = OlliePaths::new(tmp.path());
        let db = paths.db_path();
        let engine = OllieEngine::new(
            paths,
            Arc::new(OllieStore::open(&db).unwrap()),
            Arc::new(AgentRuntime::new()),
            Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Off)),
            bridge.clone(),
        );
        let commit = started(&engine);
        let (thread, turn) = (commit.turn.thread_id.clone(), commit.turn.turn_id.clone());
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER reject_result BEFORE UPDATE OF trajectory_json ON turns
             BEGIN SELECT RAISE(ABORT,'simulated disk failure'); END;",
        )
        .unwrap();
        assert!(engine.persist_finalized_turn(commit).is_err());
        assert_eq!(
            engine.store.get_turn(&turn).unwrap().status,
            TurnStatus::Running
        );
        assert_eq!(
            engine.list_turns(&thread).unwrap()[0].assistant_text,
            "Executed once; save only"
        );
        assert_eq!(engine.bootstrap_state().unwrap().unsaved_turns.len(), 1);
        assert!(engine.scheduler.exclusive(&thread).is_err());
        assert!(engine.shutdown().await.is_err());
        assert!(!bridge
            .events
            .lock()
            .iter()
            .any(|ev| matches!(ev, EngineEvent::TurnFinished { .. })));
        conn.execute_batch("DROP TRIGGER reject_result").unwrap();
        engine.retry_turn_save(&thread, &turn).unwrap();
        engine.retry_turn_save(&thread, &turn).unwrap();
        assert_eq!(
            engine.store.get_thread(&thread).unwrap().total_input_tokens,
            11
        );
        assert_eq!(
            engine.store.get_turn(&turn).unwrap().status,
            TurnStatus::Completed
        );
        assert_eq!(
            bridge
                .events
                .lock()
                .iter()
                .filter(|ev| matches!(ev, EngineEvent::TurnFinished { .. }))
                .count(),
            1
        );
        assert!(engine.bootstrap_state().unwrap().unsaved_turns.is_empty());
        engine.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_waits_for_preparation_to_spawn_and_for_worker_to_commit() {
        let (_tmp, engine, _) = make_test_engine();
        let commit = started(&engine);
        let id = commit.turn.turn_id.clone();
        let lease = engine
            .scheduler
            .acquire(&commit.turn.thread_id)
            .await
            .unwrap();
        let preparing = engine.clone();
        // Simulate the commit/spawn boundary racing with application quit.
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let worker = preparing.clone();
            preparing.spawn_turn_task(async move {
                lease.cancel.cancelled().await;
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                worker.persist_finalized_turn(commit).unwrap();
                drop(lease);
            });
        });
        engine.shutdown().await.unwrap();
        assert_eq!(
            engine.store.get_turn(&id).unwrap().status,
            TurnStatus::Completed
        );
        assert!(engine.turn_tasks.lock().is_empty());
    }
}

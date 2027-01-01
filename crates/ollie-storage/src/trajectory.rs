//! Read-only trajectory projection and durable `turns.trajectory_json` persistence.
//!
//! Regular conversation pagination (`list_turns_page`) intentionally skips
//! `trajectory_json` so Chat and Arena views incur zero extra I/O or IPC bytes.

use super::*;
use ollie_core::{
    summarize_trajectory, synthesize_fallback_steps, LegacyTurnSource, PrevTurnSnapshot,
    ThreadTrajectoryResponse, ThreadTrajectoryPage, ThreadTrajectorySummary, TrajectoryStep, TrajectoryTurn,
};

impl OllieStore {
    /// Persist the ordered execution trajectory steps for an existing turn.
    pub fn save_turn_trajectory(
        &self,
        turn_id: &str,
        steps: &[TrajectoryStep],
    ) -> OllieResult<()> {
        Self::save_turn_trajectory_tx(&self.conn.lock(), turn_id, steps)
    }

    pub(super) fn save_turn_trajectory_tx(
        conn: &Connection,
        turn_id: &str,
        steps: &[TrajectoryStep],
    ) -> OllieResult<()> {
        let json = serde_json::to_string(steps)?;
        let affected = conn.execute(
                "UPDATE turns SET trajectory_json = ?2 WHERE turn_id = ?1",
                params![turn_id, json],
            )
            .map_err(storage_err)?;
        if affected == 0 {
            return Err(OllieError::NotFound(format!("turn {turn_id}")));
        }
        Ok(())
    }

    /// Return the full thread trajectory projection using the dedicated WAL reader.
    /// Legacy turns without persisted `trajectory_json` automatically synthesize
    /// fallback steps from their stored columns and adjacent turn metadata.
    pub fn get_thread_trajectory(&self, thread_id: &str) -> OllieResult<ThreadTrajectoryResponse> {
        let conn = self.read_conn();
        Self::read_trajectory(&conn, thread_id, None, i64::MAX, "[]", false)
    }

    pub fn get_thread_trajectory_page(
        &self,
        thread_id: &str,
        before_seq: Option<i64>,
        limit: usize,
    ) -> OllieResult<ThreadTrajectoryPage> {
        self.get_thread_trajectory_page_filtered(thread_id, before_seq, limit, "", false)
    }

    pub fn get_thread_trajectory_page_filtered(
        &self, thread_id: &str, before_seq: Option<i64>, limit: usize,
        query: &str, only_errors: bool,
    ) -> OllieResult<ThreadTrajectoryPage> {
        if query.len() > 512 {
            return Err(OllieError::InvalidInput("Trajectory query is too long".into()));
        }
        let terms: Vec<_> = query.split_whitespace().take(16).map(str::to_lowercase).collect();
        let terms = serde_json::to_string(&terms)?;
        let conn = self.read_conn();
        let tx = conn.unchecked_transaction().map_err(storage_err)?;
        let history_epoch = tx.query_row(
            "SELECT history_epoch FROM threads WHERE thread_id=?1", [thread_id], |row| row.get(0),
        ).optional().map_err(storage_err)?.ok_or_else(|| OllieError::NotFound(format!("thread {thread_id}")))?;
        let limit = limit.clamp(1, 100);
        let mut trajectory = Self::read_trajectory(&tx, thread_id, before_seq, (limit + 1) as i64, &terms, only_errors)?;
        let has_more = trajectory.turns.len() > limit;
        if has_more { trajectory.turns.remove(0); }
        trajectory.summary = tx.query_row(
            "SELECT COALESCE(SUM(duration_ms),0),COUNT(*),COALESCE(SUM(calls),0),COALESCE(SUM(sub_calls),0),
                    COALESCE(SUM(model_steps),0),COALESCE(SUM(errors),0),COALESCE(SUM(input_tokens),0),
                    COALESCE(SUM(output_tokens),0),COALESCE(SUM(cache_tokens),0)
             FROM trajectory_metrics WHERE thread_id=?1", [thread_id], |row| {
                Ok(ThreadTrajectorySummary {
                    active_duration_ms: row.get(0)?, turn_count: row.get(1)?, call_count: row.get(2)?,
                    sub_call_count: row.get(3)?, model_steps: row.get(4)?, error_count: row.get(5)?,
                    total_input_tokens: row.get(6)?, total_output_tokens: row.get(7)?, total_cache_read_tokens: row.get(8)?,
                })
            },
        ).map_err(storage_err)?;
        Ok(ThreadTrajectoryPage { trajectory, has_more, history_epoch })
    }

    fn read_trajectory(conn: &Connection, thread_id: &str, before_seq: Option<i64>, limit: i64,
        terms: &str, only_errors: bool)
        -> OllieResult<ThreadTrajectoryResponse> {
        let project_system_prompt: Option<String> = conn
            .query_row(
                "SELECT p.system_prompt
                 FROM threads h
                 LEFT JOIN projects p ON p.project_id = h.project_id
                 WHERE h.thread_id = ?1",
                [thread_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?
            .ok_or_else(|| OllieError::NotFound(format!("thread {thread_id}")))?;

        let mut stmt = conn
            .prepare_cached(
                "SELECT * FROM (SELECT turn_id, seq, agent_id, model_id, reasoning_effort, execution_mode,
                        prompt, attachments_json, steering_notes_json, assistant_text,
                        reasoning_text, tool_calls_json, status, error_message,
                        pre_snapshot_ref, post_snapshot_ref, usage_json, context_mode,
                        started_at, completed_at, review_of_seq, handoff_from_agent_id,
                        trajectory_json
                 FROM turns
                 WHERE thread_id = ?1 AND seq < ?2
                   AND (NOT ?5 OR EXISTS(SELECT 1 FROM trajectory_metrics m WHERE m.turn_id=turns.turn_id AND m.errors>0))
                   AND NOT EXISTS(SELECT 1 FROM json_each(?4) term WHERE instr(lower(
                       prompt || ' ' || assistant_text || ' ' || reasoning_text || ' ' ||
                       attachments_json || ' ' || steering_notes_json || ' ' ||
                       tool_calls_json || ' ' || trajectory_json || ' ' || COALESCE(error_message,'') ||
                       ' ' || agent_id || ' ' || COALESCE(model_id,'') || ' ' || execution_mode ||
                       ' user 用户 assistant 助手 model 模型 tool 工具 context 上下文 system 系统'), term.value)=0)
                 ORDER BY seq DESC LIMIT ?3) ORDER BY seq ASC",
            )
            .map_err(storage_err)?;

        let mut rows = stmt.query(params![thread_id, before_seq.unwrap_or(i64::MAX), limit, terms, only_errors]).map_err(storage_err)?;
        let mut turns = Vec::new();
        let mut prev_snapshot: Option<PrevTurnSnapshot> = None;

        while let Some(row) = rows.next().map_err(storage_err)? {
            let turn_id: String = row.get(0).map_err(storage_err)?;
            let seq: i64 = row.get(1).map_err(storage_err)?;
            let agent_id: String = row.get(2).map_err(storage_err)?;
            let model_id: Option<String> = row.get(3).map_err(storage_err)?;
            let reasoning_effort: Option<String> = row.get(4).map_err(storage_err)?;
            let mode_str: String = row.get(5).map_err(storage_err)?;
            let execution_mode = AgentExecutionMode::parse_flexible(&mode_str);
            let prompt: String = row.get(6).map_err(storage_err)?;
            let attachments_json: String = row.get(7).map_err(storage_err)?;
            let steering_json: String = row.get(8).map_err(storage_err)?;
            let assistant_text: String = row.get(9).map_err(storage_err)?;
            let reasoning_text: String = row.get(10).map_err(storage_err)?;
            let tool_calls_json: String = row.get(11).map_err(storage_err)?;
            let status_str: String = row.get(12).map_err(storage_err)?;
            let error_message: Option<String> = row.get(13).map_err(storage_err)?;
            let pre_snapshot: Option<String> = row.get(14).map_err(storage_err)?;
            let post_snapshot: Option<String> = row.get(15).map_err(storage_err)?;
            let usage_json: Option<String> = row.get(16).map_err(storage_err)?;
            let context_mode_str: String = row.get(17).map_err(storage_err)?;
            let started_at: String = row.get(18).map_err(storage_err)?;
            let completed_at: Option<String> = row.get(19).map_err(storage_err)?;
            let review_of_seq: Option<i64> = row.get(20).map_err(storage_err)?;
            let handoff_from_agent_id: Option<String> = row.get(21).map_err(storage_err)?;
            let trajectory_json: String = row.get(22).map_err(storage_err)?;

            let attachments: Vec<AttachmentRef> = unwrap_json_or_warn(
                serde_json::from_str(&attachments_json),
                "turns.attachments_json",
            );
            let steering_notes: Vec<String> = unwrap_json_or_warn(
                serde_json::from_str(&steering_json),
                "turns.steering_notes_json",
            );
            let tool_calls: Vec<ToolCallRecord> = unwrap_json_or_warn(
                serde_json::from_str(&tool_calls_json),
                "turns.tool_calls_json",
            );
            let usage: Option<TokenUsage> = usage_json
                .and_then(|s| ok_json_or_warn(serde_json::from_str(&s), "turns.usage_json"));
            let context_mode = context_mode_from_str(&context_mode_str);
            let persisted_steps: Vec<TrajectoryStep> = if trajectory_json.trim().is_empty()
                || trajectory_json.trim() == "[]"
            {
                Vec::new()
            } else {
                unwrap_json_or_warn(
                    serde_json::from_str(&trajectory_json),
                    "turns.trajectory_json",
                )
            };

            if turns.is_empty() {
                // The predecessor can be outside this page; reviews never
                // replace the writer whose handoff metadata is being shown.
                prev_snapshot = conn.query_row(
                    "SELECT agent_id,model_id,execution_mode FROM turns
                     WHERE thread_id=?1 AND seq<?2 AND review_of_seq IS NULL ORDER BY seq DESC LIMIT 1",
                    params![thread_id, seq], |row| {
                        let mode: String = row.get(2)?;
                        Ok(PrevTurnSnapshot { agent_id: row.get(0)?, model_id: row.get(1)?,
                            execution_mode: AgentExecutionMode::parse_flexible(&mode) })
                    },
                ).optional().map_err(storage_err)?;
            }

            let steps = if !persisted_steps.is_empty() {
                persisted_steps
            } else {
                synthesize_fallback_steps(
                    &LegacyTurnSource {
                        turn_id: &turn_id,
                        seq,
                        agent_id: &agent_id,
                        model_id: model_id.as_deref(),
                        execution_mode,
                        context_mode,
                        handoff_from_agent_id: handoff_from_agent_id.as_deref(),
                        prompt: &prompt,
                        attachments: &attachments,
                        steering_notes: &steering_notes,
                        reasoning_text: &reasoning_text,
                        assistant_text: &assistant_text,
                        tool_calls: &tool_calls,
                        started_at: &started_at,
                        completed_at: completed_at.as_deref(),
                        project_system_prompt: project_system_prompt.as_deref(),
                    },
                    prev_snapshot.as_ref(),
                )
            };

            if review_of_seq.is_none() {
                prev_snapshot = Some(PrevTurnSnapshot {
                    agent_id: agent_id.clone(),
                    model_id: model_id.clone(),
                    execution_mode,
                });
            }

            turns.push(TrajectoryTurn {
                turn_id,
                seq,
                agent_id,
                model_id,
                reasoning_effort,
                execution_mode,
                status: turn_status_from_str(&status_str),
                error_message,
                prompt,
                attachments,
                steering_notes,
                tool_calls,
                usage,
                context_mode,
                review_of_seq,
                handoff_from_agent_id,
                has_snapshot: pre_snapshot.is_some() && post_snapshot.is_some(),
                started_at,
                completed_at,
                steps,
            });
        }

        let summary = summarize_trajectory(&turns);
        Ok(ThreadTrajectoryResponse {
            thread_id: thread_id.to_string(),
            summary,
            turns,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_core::{AssistantStepPhase, ContextStepKind, SystemStepKind, ToolCallKind, ToolCallStatus};

    fn make_turn(thread_id: &str, seq: i64, prompt: &str, assistant: &str) -> TurnRecord {
        TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: new_id("turn"),
            thread_id: thread_id.to_string(),
            seq,
            agent_id: "dsh".into(),
            model_id: Some("deepseek-v3".into()),
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: prompt.to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: assistant.to_string(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Completed,
            error_message: None,
            pre_snapshot_ref: None,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode: ContextExecutionMode::NativeResume,
            started_at: "2026-12-31T00:00:00Z".into(),
            completed_at: Some("2026-12-31T00:00:05Z".into()),
        }
    }

    #[test]
    fn trajectory_persists_copies_on_fork_and_synthesizes_legacy_turns() {
        let store = OllieStore::open_in_memory().unwrap();
        let project = store
            .create_project(
                CreateProjectInput {
                    name: "TrajProj".into(),
                    repo_root_path: "/tmp/traj".into(),
                    system_prompt: Some("Always run tests.".into()),
                    ..Default::default()
                },
                false,
                None,
            )
            .unwrap();
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id),
                title: Some("Trajectory Test".into()),
                agent_id: Some("dsh".into()),
                model_id: Some("deepseek-v3".into()),
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .unwrap();

        // Turn 1: legacy turn with empty trajectory_json -> synthesized automatically
        let mut t1 = make_turn(&thread.thread_id, 1, "check repo", "all good");
        t1.agent_id = "dsh".into();
        t1.model_id = Some("deepseek-v3".into());
        t1.reasoning_text = "Thinking step".into();
        t1.tool_calls.push(ToolCallRecord {
            parent_call_id: None,
            call_id: "call_1".into(),
            name: "list_files".into(),
            kind: ToolCallKind::Read,
            input_summary: ".".into(),
            output_preview: "README.md".into(),
            status: ToolCallStatus::Completed,
            started_at: "2026-12-31T00:00:01Z".into(),
            completed_at: Some("2026-12-31T00:00:02Z".into()),
        });
        store.create_turn(&t1).unwrap();

        // Turn 2: explicit persisted interleaved trajectory with parent/child tool calls
        let mut t2 = make_turn(&thread.thread_id, 2, "open feishu", "opened");
        t2.agent_id = "dsh".into();
        t2.model_id = Some("deepseek-flash".into());
        t2.execution_mode = AgentExecutionMode::Auto;
        t2.tool_calls.push(ToolCallRecord {
            parent_call_id: None,
            call_id: "p1".into(),
            name: "cua_run_code".into(),
            kind: ToolCallKind::Mcp,
            input_summary: "Find Lark".into(),
            output_preview: "ok".into(),
            status: ToolCallStatus::Completed,
            started_at: "2026-12-31T00:01:01Z".into(),
            completed_at: Some("2026-12-31T00:01:03Z".into()),
        });
        t2.tool_calls.push(ToolCallRecord {
            parent_call_id: Some("p1".into()),
            call_id: "c1".into(),
            name: "cua".into(),
            kind: ToolCallKind::Mcp,
            input_summary: "findApps".into(),
            output_preview: "Error: timeout".into(),
            status: ToolCallStatus::Failed,
            started_at: "2026-12-31T00:01:01Z".into(),
            completed_at: Some("2026-12-31T00:01:02Z".into()),
        });
        store.create_turn(&t2).unwrap();
        let explicit_steps = vec![
            TrajectoryStep::Context {
                id: "ctx1".into(),
                event: ContextStepKind::PolicyChanged,
                summary: "Mode changed to auto".into(),
                detail: None,
                timestamp: "2026-12-31T00:01:00Z".into(),
            },
            TrajectoryStep::User {
                id: "u2".into(),
                timestamp: "2026-12-31T00:01:00Z".into(),
            },
            TrajectoryStep::Assistant {
                id: "a1".into(),
                phase: AssistantStepPhase::Reasoning,
                text: "Let me call cua".into(),
                started_at: "2026-12-31T00:01:00Z".into(),
                completed_at: None,
            },
            TrajectoryStep::Tool {
                call_id: "p1".into(),
            },
            TrajectoryStep::Tool {
                call_id: "c1".into(),
            },
            TrajectoryStep::Assistant {
                id: "a2".into(),
                phase: AssistantStepPhase::Text,
                text: "opened".into(),
                started_at: "2026-12-31T00:01:03Z".into(),
                completed_at: None,
            },
        ];
        store.save_turn_trajectory(&t2.turn_id, &explicit_steps).unwrap();

        let resp = store.get_thread_trajectory(&thread.thread_id).unwrap();
        assert_eq!(resp.turns.len(), 2);
        assert_eq!(resp.summary.turn_count, 2);
        assert_eq!(resp.summary.call_count, 2); // call_1 + p1
        assert_eq!(resp.summary.sub_call_count, 1); // c1
        assert_eq!(resp.summary.error_count, 1);
        assert!(matches!(
            resp.turns[0].steps[0],
            TrajectoryStep::System {
                event: SystemStepKind::InitialPrompt,
                ..
            }
        ));
        assert_eq!(resp.turns[1].steps, explicit_steps);
        let page = store.get_thread_trajectory_page(&thread.thread_id, None, 1).unwrap();
        assert_eq!(page.trajectory.summary, resp.summary);
        assert!(page.has_more);
        assert_eq!(page.trajectory.turns[0].turn_id, t2.turn_id);

        // Fork preserves trajectory_json cleanly
        let forked = store.fork_thread(&thread.thread_id, Some(2)).unwrap();
        let forked_resp = store.get_thread_trajectory(&forked.thread_id).unwrap();
        assert_eq!(forked_resp.turns.len(), 2);
        assert_eq!(forked_resp.turns[1].steps, explicit_steps);
        assert_eq!(store.get_thread_trajectory_page(&forked.thread_id, None, 1).unwrap().trajectory.summary, forked_resp.summary);
    }

    #[test]
    fn metrics_migration_tolerates_legacy_empty_or_corrupt_json_and_is_idempotent() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        store.create_turn(&make_turn(&thread.thread_id, 1, "fixture", "answer")).unwrap();
        {
            let mut db = store.conn.lock();
            db.execute_batch(
                "DROP TRIGGER trajectory_metrics_insert;
                 DROP TRIGGER trajectory_metrics_update;
                 DROP VIEW trajectory_metrics_source;
                 DROP TABLE trajectory_metrics;
                 DELETE FROM schema_migrations WHERE version=15;
                 UPDATE turns SET trajectory_json='',tool_calls_json='corrupt',usage_json='corrupt';",
            ).unwrap();
            crate::schema::run_migrations(&mut db).unwrap();
            crate::schema::run_migrations(&mut db).unwrap();
        }
        let page = store.get_thread_trajectory_page(&thread.thread_id, None, 40).unwrap();
        assert_eq!(page.trajectory.turns.len(), 1);
        assert_eq!(page.trajectory.summary.turn_count, 1);
        assert_eq!(page.trajectory.summary.call_count, 0);
        assert_eq!(page.trajectory.summary.model_steps, 1);
    }

    #[test]
    fn trajectory_pages_bound_history_preserve_boundary_handoffs_and_update_global_metrics() {
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        for seq in 1..=125 {
            let mut turn = make_turn(&thread.thread_id, seq, &format!("fixture-{seq:03}"), &"x".repeat(4096));
            turn.agent_id = if seq < 86 { "codex" } else { "dsh" }.into();
            turn.steering_notes = vec![format!("follow-up-{seq:03}")];
            turn.started_at = "2026-12-31T00:00:00.123Z".into();
            turn.completed_at = Some("2026-12-31T00:00:02.321Z".into());
            store.create_turn(&turn).unwrap();
        }
        let latest = store.get_thread_trajectory_page(&thread.thread_id, None, 40).unwrap();
        assert_eq!(latest.trajectory.turns.len(), 40);
        assert_eq!(latest.trajectory.turns[0].seq, 86);
        assert_eq!(latest.trajectory.summary.turn_count, 125);
        assert_eq!(latest.trajectory.summary.active_duration_ms, 125 * 2198);
        assert!(latest.has_more);
        assert!(latest.trajectory.turns[0].steps.iter().any(|step|
            matches!(step, TrajectoryStep::Context { event: ContextStepKind::ModelChanged, .. })));
        assert!(serde_json::to_vec(&latest).unwrap().len() < 512 * 1024);
        let older = store.get_thread_trajectory_page(&thread.thread_id, Some(86), 40).unwrap();
        assert_eq!((older.trajectory.turns[0].seq, older.trajectory.turns.last().unwrap().seq), (46, 85));
        let first = store.get_thread_trajectory_page(&thread.thread_id, Some(46), 1000).unwrap();
        assert_eq!(first.trajectory.turns.len(), 45);
        assert!(!first.has_more);
        assert_eq!(store.get_thread_trajectory_page(&thread.thread_id, None, usize::MAX).unwrap().trajectory.turns.len(), 100);
        assert_eq!(latest.trajectory.summary, store.get_thread_trajectory(&thread.thread_id).unwrap().summary);
        let found = store.get_thread_trajectory_page_filtered(&thread.thread_id, None, 40, "fixture-007", false).unwrap();
        assert_eq!(found.trajectory.turns.len(), 1);
        assert_eq!(found.trajectory.turns[0].seq, 7);
        assert!(!found.has_more);
        assert_eq!(found.trajectory.summary.turn_count, 125);
        let steered = store.get_thread_trajectory_page_filtered(&thread.thread_id, None, 40, "follow-up-008", false).unwrap();
        assert_eq!(steered.trajectory.turns[0].seq, 8);
        assert!(store.get_thread_trajectory_page_filtered(&thread.thread_id, None, 40, "", true).unwrap().trajectory.turns.is_empty());
        store.delete_turns_after_seq(&thread.thread_id, 10).unwrap();
        let edited = store.get_thread_trajectory_page(&thread.thread_id, None, 40).unwrap();
        assert_eq!(edited.trajectory.summary.turn_count, 10);
        assert!(edited.history_epoch > latest.history_epoch);
        assert_eq!(edited.trajectory.summary, store.get_thread_trajectory(&thread.thread_id).unwrap().summary);
    }
}

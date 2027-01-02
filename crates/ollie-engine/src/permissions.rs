use super::*;

// A fresh gate is constructed for each turn. A session grant also updates
// the stored thread mode used to construct subsequent gates.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum TurnGrant {
    #[default]
    Ask,
    Tools,
    FullAccess,
}

pub(super) struct EnginePermissionGate {
    engine: Arc<OllieEngine>,
    execution_mode: AgentExecutionMode,
    grant: Arc<Mutex<TurnGrant>>,
    builtin: bool,
    prototype_only: bool,
    prototype_mcp_enabled: bool,
}

impl EnginePermissionGate {
    pub(super) fn new(engine: Arc<OllieEngine>, execution_mode: AgentExecutionMode) -> Self {
        Self {
            engine,
            execution_mode,
            grant: Arc::default(),
            builtin: false,
            prototype_only: false,
            prototype_mcp_enabled: false,
        }
    }

    pub(super) fn new_with_prototype_isolation(
        engine: Arc<OllieEngine>,
        execution_mode: AgentExecutionMode,
        prototype_only: bool,
        prototype_mcp_enabled: bool,
    ) -> Self {
        Self {
            prototype_only,
            prototype_mcp_enabled,
            ..Self::new(engine, execution_mode)
        }
    }

    pub(super) fn builtin(engine: Arc<OllieEngine>, mode: AgentExecutionMode) -> Self {
        Self {
            builtin: true,
            ..Self::new(engine, mode)
        }
    }

    // Recheck live restrictions even when the user has already authorized
    // the turn. Only an explicit Full access decision may raise its mode.
    fn prompt_mode(&self, prompt: &ApprovalPrompt) -> Option<AgentExecutionMode> {
        let external = self.builtin && prompt.detail["ollieAction"] == "external";
        let thread = self.engine.store.get_thread(&prompt.thread_id).ok()?;
        if thread.archived || (self.builtin && thread.active_agent_id != ollie_core::OLLIE_AGENT_ID)
        {
            return None;
        }
        let ceiling = if let Some(id) = thread.project_id.as_deref() {
            let project = self.engine.store.get_project(id).ok()?;
            if let Some(ssh) = &project.ssh {
                if !self.builtin || !self.engine.ssh_status(ssh) {
                    return None;
                }
            }
            project.max_execution_mode
        } else if self.builtin && !external {
            return None;
        } else {
            None
        };
        let mode = if *self.grant.lock() == TurnGrant::FullAccess {
            thread.execution_mode
        } else {
            self.execution_mode.min(thread.execution_mode)
        }
        .clamp_to_ceiling(ceiling);
        let web = external
            && prompt.detail["category"] == "web"
            && ollie_core::is_web_tool(&prompt.tool_name);
        (web || mode != AgentExecutionMode::Plan).then_some(mode)
    }

    fn automatic_decision_with_mode(
        &self,
        prompt: &ApprovalPrompt,
        tool: bool,
        mode: Option<AgentExecutionMode>,
    ) -> Option<ApprovalDecision> {
        if self.builtin {
            let Some(mode) = mode else {
                return Some(ApprovalDecision::Deny);
            };
            if prompt.detail["ollieAction"] != "external" {
                match prompt.tool_name.as_str() {
                    ollie_core::TOOL_CREATE_FILE | ollie_core::TOOL_EDIT_FILE
                        if mode == AgentExecutionMode::AcceptEdits =>
                    {
                        return Some(ApprovalDecision::Allow);
                    }
                    name if ollie_core::is_workspace_action_tool(name) => {}
                    _ => return Some(ApprovalDecision::Deny),
                }
            }
        }
        // Even Full access only replies with single-use CLI permissions.
        // Allowing all tools in a turn never expands a CLI sandbox.
        let allowed = mode == Some(AgentExecutionMode::Auto)
            || (tool && mode.is_some() && *self.grant.lock() == TurnGrant::Tools);
        (allowed && can_allow_once(&prompt.options)).then_some(ApprovalDecision::Allow)
    }
}

pub(super) fn can_allow_once(options: &[ollie_agents::ApprovalOptionHint]) -> bool {
    options.is_empty()
        || options
            .iter()
            .any(|item| item.kind == ollie_agents::ApprovalOptionKind::AllowOnce)
}

#[async_trait]
impl PermissionGate for EnginePermissionGate {
    fn approval_still_valid(&self, prompt: &ApprovalPrompt) -> bool {
        let required = if *self.grant.lock() == TurnGrant::FullAccess {
            AgentExecutionMode::Auto
        } else {
            self.execution_mode
        };
        self.builtin
            && self
                .prompt_mode(prompt)
                .is_some_and(|mode| mode >= required)
    }

    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        if !self.builtin
            && self.prototype_mcp_enabled
            && ollie_agents::protocol::is_prototype_mcp_prompt(&prompt)
        {
            return if can_allow_once(&prompt.options) {
                ApprovalDecision::Allow
            } else {
                ApprovalDecision::Deny
            };
        }
        if !self.builtin && (self.prototype_only || self.execution_mode == AgentExecutionMode::Plan) {
            return ApprovalDecision::Deny;
        }
        self.decide(prompt, true).await
    }

    async fn request_turn_permissions(&self, mut prompt: ApprovalPrompt) -> ApprovalDecision {
        if self.prototype_only || self.execution_mode == AgentExecutionMode::Plan || self.builtin {
            return ApprovalDecision::Deny;
        }
        prompt.options = vec![ollie_agents::ApprovalOptionHint {
            option_id: "turn".into(),
            label: "Allow for this turn".into(),
            kind: ollie_agents::ApprovalOptionKind::AllowOnce,
        }];
        self.decide(prompt, false).await
    }
}

struct ApprovalCleanupGuard {
    engine: Arc<OllieEngine>,
    approval_id: String,
    thread_id: String,
    armed: bool,
}

impl Drop for ApprovalCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let removed = self
            .engine
            .pending_approvals
            .lock()
            .remove(&self.approval_id);
        if removed.is_some() {
            if let Ok(approval) = self.engine.store.resolve_approval(
                &self.approval_id,
                ApprovalDecision::Deny,
                Some("cancelled"),
            ) {
                self.engine.emit(EngineEvent::ApprovalResolved { approval });
            }
            self.engine
                .restore_running_status_if_no_pending_gates(&self.thread_id);
            self.engine.refresh_tray();
        }
    }
}

impl EnginePermissionGate {
    async fn decide(&self, prompt: ApprovalPrompt, tool: bool) -> ApprovalDecision {
        let mut mode = self.prompt_mode(&prompt);
        if let Some(decision) = self.automatic_decision_with_mode(&prompt, tool, mode) {
            return decision;
        }

        let approval_id = new_id("appr");
        let mut approval = ApprovalRequest {
            short_code: build_short_code(&approval_id),
            approval_id: approval_id.clone(),
            thread_id: prompt.thread_id.clone(),
            turn_id: prompt.turn_id.clone(),
            agent_id: prompt.agent_id.clone(),
            tool_name: prompt.tool_name.clone(),
            risk_level: prompt.risk_level,
            target_summary: prompt.target_summary.clone(),
            detail: if self.builtin {
                serde_json::json!({"ollieAction":prompt.detail["ollieAction"]})
            } else {
                prompt.detail.clone()
            },
            status: ApprovalStatus::Pending,
            created_at: now_rfc3339(),
            decided_at: None,
        };

        if let Err(err) = self.engine.store.insert_approval(&approval) {
            warn!(error = %err, "failed to persist approval request; failing closed (Deny)");
            return ApprovalDecision::Deny;
        }
        if self.builtin {
            approval.detail.clone_from(&prompt.detail);
        }

        let (tx, rx) = oneshot::channel();
        // Check the grant and register the request under the same lock as
        // resolution so a concurrent scope change cannot miss a new sibling,
        // while keeping SQLite and event emission strictly outside the lock.
        let mut rechecked_full_access = false;
        let auto_decision = loop {
            let mut pending = self.engine.pending_approvals.lock();
            if !rechecked_full_access && *self.grant.lock() == TurnGrant::FullAccess {
                drop(pending);
                mode = self.prompt_mode(&prompt);
                rechecked_full_access = true;
                continue;
            }
            if let Some(decision) = self.automatic_decision_with_mode(&prompt, tool, mode) {
                break Some(decision);
            }
            pending.insert(
                approval_id.clone(),
                PendingApprovalEntry {
                    preview: self.builtin.then(|| approval.detail.clone()),
                    options: prompt.options.clone(),
                    thread_id: prompt.thread_id.clone(),
                    turn_id: prompt.turn_id.clone(),
                    grant: Arc::clone(&self.grant),
                    tool,
                    tx,
                },
            );
            break None;
        };

        if let Some(decision) = auto_decision {
            let _ = self
                .engine
                .store
                .resolve_approval(&approval_id, decision, Some("auto"));
            return decision;
        }

        let mut cleanup = ApprovalCleanupGuard {
            engine: Arc::clone(&self.engine),
            approval_id: approval_id.clone(),
            thread_id: prompt.thread_id.clone(),
            armed: true,
        };

        if self.engine.pending_approvals.lock().contains_key(&approval_id) {
            if let Ok(thread) = self.engine.store.update_thread_runtime_state(
                &prompt.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::AwaitingApproval),
                    ..Default::default()
                },
            ) {
                self.engine.emit(EngineEvent::ThreadUpdated { thread });
            }
        }
        self.engine
            .emit(EngineEvent::ApprovalRequested { approval });
        self.engine.refresh_tray();
        self.engine.bridge.notify(
            "Ollie — Approval Required",
            &format!(
                "{} requested {} ({})",
                prompt.agent_id, prompt.tool_name, prompt.target_summary
            ),
        );

        let decision = rx.await.unwrap_or(ApprovalDecision::Deny);
        cleanup.armed = false;

        // Restore thread status back to Running if the turn is still active
        // and no other approvals or questions remain pending for this thread.
        self.engine
            .restore_running_status_if_no_pending_gates(&prompt.thread_id);
        self.engine.refresh_tray();
        if self.builtin && self.prompt_mode(&prompt).is_none() {
            return ApprovalDecision::Deny;
        }
        decision
    }
}

struct QuestionCleanupGuard {
    engine: Arc<OllieEngine>,
    question: QuestionRequest,
    armed: bool,
}

impl Drop for QuestionCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let (removed, has_other_questions) = {
            let mut pending = self.engine.pending_questions.lock();
            let removed = pending.remove(&self.question.question_id).is_some();
            let has_other = pending
                .values()
                .any(|entry| entry.thread_id == self.question.thread_id);
            (removed, has_other)
        };
        if removed {
            if !has_other_questions {
                let _ = self
                    .engine
                    .store
                    .cancel_pending_for_thread(&self.question.thread_id);
            }
            let mut cancelled = self.question.clone();
            cancelled.status = QuestionStatus::Cancelled;
            cancelled.answered_at = Some(now_rfc3339());
            self.engine
                .emit(EngineEvent::QuestionResolved { question: cancelled });
            self.engine
                .restore_running_status_if_no_pending_gates(&self.question.thread_id);
            self.engine.refresh_tray();
        }
    }
}

pub(super) struct EngineQuestionGate {
    pub(super) engine: Arc<OllieEngine>,
}

#[async_trait]
impl QuestionGate for EngineQuestionGate {
    async fn ask_question(&self, prompt: QuestionPrompt) -> Option<String> {
        let question_id = new_id("q");
        let question = QuestionRequest {
            question_id: question_id.clone(),
            thread_id: prompt.thread_id.clone(),
            turn_id: prompt.turn_id.clone(),
            agent_id: prompt.agent_id.clone(),
            prompt: prompt.prompt.clone(),
            options: prompt.options.clone(),
            allow_multiple: prompt.allow_multiple,
            allow_free_text: prompt.allow_free_text,
            status: QuestionStatus::Pending,
            answer: None,
            created_at: now_rfc3339(),
            answered_at: None,
        };

        if let Err(err) = self.engine.store.insert_question(&question) {
            warn!(error = %err, "failed to persist question request; cancelling prompt");
            return None;
        }

        let (tx, rx) = oneshot::channel::<Option<String>>();
        self.engine.pending_questions.lock().insert(
            question_id.clone(),
            PendingQuestionEntry {
                thread_id: prompt.thread_id.clone(),
                tx,
            },
        );

        let mut cleanup = QuestionCleanupGuard {
            engine: Arc::clone(&self.engine),
            question: question.clone(),
            armed: true,
        };

        if self.engine.pending_questions.lock().contains_key(&question_id) {
            if let Ok(updated_thread) = self.engine.store.update_thread_runtime_state(
                &prompt.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::AwaitingQuestion),
                    ..Default::default()
                },
            ) {
                self.engine.emit(EngineEvent::ThreadUpdated {
                    thread: updated_thread,
                });
            }
        }

        self.engine.emit(EngineEvent::QuestionRequested {
            question: question.clone(),
        });
        self.engine.refresh_tray();
        self.engine
            .bridge
            .notify("Ollie — Agent Question", &question.prompt);

        let answer = rx.await.ok().flatten();
        cleanup.armed = false;

        self.engine
            .restore_running_status_if_no_pending_gates(&prompt.thread_id);
        self.engine.refresh_tray();
        answer
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::make_test_engine;
    use ollie_core::{CreateThreadInput, RiskLevel};

    fn insert_test_turn(engine: &OllieEngine, thread_id: &str, turn_id: &str) {
        engine
            .store
            .create_turn(&TurnRecord {
                review_of_seq: None,
                handoff_from_agent_id: None,
                turn_id: turn_id.into(),
                thread_id: thread_id.into(),
                seq: 1,
                agent_id: "codex".into(),
                model_id: None,
                requested_model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: AgentExecutionMode::Supervised,
                prompt: "test".into(),
                attachments: vec![],
                steering_notes: vec![],
                assistant_text: String::new(),
                reasoning_text: String::new(),
                tool_calls: vec![],
                plan_items: vec![],
                status: TurnStatus::Running,
                error_message: None,
                pre_snapshot_ref: None,
                post_snapshot_ref: None,
                footprint: None,
                usage: None,
                context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
                started_at: now_rfc3339(),
                completed_at: None,
            })
            .unwrap();
    }

    #[tokio::test]
    async fn dropped_approval_and_question_futures_cleanup_state_and_restore_thread_status() {
        let (_tmp, engine, _bridge) = make_test_engine();
        let thread = engine
            .create_thread(CreateThreadInput {
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .unwrap();
        insert_test_turn(&engine, &thread.thread_id, "turn_drop");
        engine
            .running_turns
            .lock()
            .insert(thread.thread_id.clone(), "turn_drop".into());

        let gate = EnginePermissionGate::new(Arc::clone(&engine), AgentExecutionMode::Supervised);
        let appr_prompt = ApprovalPrompt {
            thread_id: thread.thread_id.clone(),
            turn_id: "turn_drop".into(),
            agent_id: "codex".into(),
            tool_name: "Edit".into(),
            risk_level: RiskLevel::Medium,
            target_summary: "a.rs".into(),
            detail: serde_json::json!({}),
            options: vec![],
        };
        {
            let fut = gate.request_approval(appr_prompt);
            tokio::pin!(fut);
            tokio::select! {
                biased;
                _ = &mut fut => panic!("approval must block"),
                _ = tokio::task::yield_now() => {}
            }
            assert_eq!(engine.pending_approvals.lock().len(), 1);
            // Dropping `fut` here simulates cancellation mid-select!
        }
        assert!(engine.pending_approvals.lock().is_empty());
        assert!(engine
            .store
            .list_pending_approvals(Some(&thread.thread_id))
            .unwrap()
            .is_empty());
        assert_eq!(
            engine.store.get_thread(&thread.thread_id).unwrap().status,
            ThreadStatus::Running
        );

        let q_gate = EngineQuestionGate {
            engine: Arc::clone(&engine),
        };
        let q_prompt = QuestionPrompt {
            thread_id: thread.thread_id.clone(),
            turn_id: "turn_drop".into(),
            agent_id: "codex".into(),
            prompt: "Proceed?".into(),
            options: vec![],
            allow_multiple: false,
            allow_free_text: true,
            detail: serde_json::json!({}),
        };
        {
            let fut = q_gate.ask_question(q_prompt);
            tokio::pin!(fut);
            tokio::select! {
                biased;
                _ = &mut fut => panic!("question must block"),
                _ = tokio::task::yield_now() => {}
            }
            assert_eq!(engine.pending_questions.lock().len(), 1);
            // Dropping `fut` cleans up SQLite + in-memory map
        }
        assert!(engine.pending_questions.lock().is_empty());
        assert!(engine
            .store
            .list_pending_questions(Some(&thread.thread_id))
            .unwrap()
            .is_empty());
        assert_eq!(
            engine.store.get_thread(&thread.thread_id).unwrap().status,
            ThreadStatus::Running
        );
    }

    #[tokio::test]
    async fn finishing_approval_does_not_flip_thread_to_running_while_question_still_pending() {
        let (_tmp, engine, _bridge) = make_test_engine();
        let thread = engine
            .create_thread(CreateThreadInput {
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .unwrap();
        insert_test_turn(&engine, &thread.thread_id, "turn_both");
        engine
            .running_turns
            .lock()
            .insert(thread.thread_id.clone(), "turn_both".into());

        let q_gate = EngineQuestionGate {
            engine: Arc::clone(&engine),
        };
        let q_fut = q_gate.ask_question(QuestionPrompt {
            thread_id: thread.thread_id.clone(),
            turn_id: "turn_both".into(),
            agent_id: "codex".into(),
            prompt: "Choose".into(),
            options: vec![],
            allow_multiple: false,
            allow_free_text: true,
            detail: serde_json::json!({}),
        });
        tokio::pin!(q_fut);
        tokio::select! {
            biased;
            _ = &mut q_fut => panic!("question must wait"),
            _ = tokio::task::yield_now() => {}
        }

        let a_gate = EnginePermissionGate::new(Arc::clone(&engine), AgentExecutionMode::Supervised);
        let a_fut = a_gate.request_approval(ApprovalPrompt {
            thread_id: thread.thread_id.clone(),
            turn_id: "turn_both".into(),
            agent_id: "codex".into(),
            tool_name: "Edit".into(),
            risk_level: RiskLevel::Medium,
            target_summary: "b.rs".into(),
            detail: serde_json::json!({}),
            options: vec![],
        });
        tokio::pin!(a_fut);
        tokio::select! {
            biased;
            _ = &mut a_fut => panic!("approval must wait"),
            _ = tokio::task::yield_now() => {}
        }

        let appr_id = engine
            .store
            .list_pending_approvals(Some(&thread.thread_id))
            .unwrap()[0]
            .approval_id
            .clone();
        engine
            .resolve_approval(&appr_id, ApprovalDecision::Allow, None)
            .unwrap();
        assert_eq!(a_fut.await, ApprovalDecision::Allow);

        // Because the question is STILL pending, thread status must remain AwaitingQuestion (NOT Running)!
        assert_eq!(
            engine.store.get_thread(&thread.thread_id).unwrap().status,
            ThreadStatus::AwaitingQuestion
        );

        let q_id = engine
            .store
            .list_pending_questions(Some(&thread.thread_id))
            .unwrap()[0]
            .question_id
            .clone();
        engine.answer_question(&q_id, "yes".into()).unwrap();
        assert_eq!(q_fut.await.as_deref(), Some("yes"));
        assert_eq!(
            engine.store.get_thread(&thread.thread_id).unwrap().status,
            ThreadStatus::Running
        );
    }

    #[test]
    fn answer_question_rejects_closed_channel_without_committing_to_sqlite() {
        let (_tmp, engine, _bridge) = make_test_engine();
        let thread = engine.create_thread(CreateThreadInput::default()).unwrap();
        insert_test_turn(&engine, &thread.thread_id, "turn_1");
        let q = QuestionRequest {
            question_id: "q_closed".into(),
            thread_id: thread.thread_id.clone(),
            turn_id: "turn_1".into(),
            agent_id: "codex".into(),
            prompt: "Stale?".into(),
            options: vec![],
            allow_multiple: false,
            allow_free_text: true,
            status: QuestionStatus::Pending,
            answer: None,
            created_at: now_rfc3339(),
            answered_at: None,
        };
        engine.store.insert_question(&q).unwrap();
        let (tx, rx) = oneshot::channel();
        drop(rx);
        engine.pending_questions.lock().insert(
            "q_closed".into(),
            PendingQuestionEntry {
                thread_id: thread.thread_id.clone(),
                tx,
            },
        );
        let err = engine.answer_question("q_closed", "late".into()).unwrap_err();
        assert!(matches!(err, OllieError::InvalidInput(_)));
        // SQLite row MUST still be Pending (not prematurely committed as Answered)
        let pending = engine
            .store
            .list_pending_questions(Some(&thread.thread_id))
            .unwrap();
        assert_eq!(pending.len(), 1);
    }
}

// =============================================================================
// Pure Engine Helpers
// =============================================================================

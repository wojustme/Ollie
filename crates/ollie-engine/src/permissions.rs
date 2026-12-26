use super::*;

pub(super) struct EnginePermissionGate {
    engine: Arc<OllieEngine>,
    execution_mode: AgentExecutionMode,
    allow_turn: Arc<AtomicBool>,
}

impl EnginePermissionGate {
    pub(super) fn new(engine: Arc<OllieEngine>, execution_mode: AgentExecutionMode) -> Self {
        Self {
            engine,
            execution_mode,
            allow_turn: Arc::new(AtomicBool::new(false)),
        }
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
    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        // Plan mode is strictly read-only and never approves tool escalations.
        if self.execution_mode == AgentExecutionMode::Plan {
            return ApprovalDecision::Deny;
        }
        let can_once = can_allow_once(&prompt.options);
        // Full access (`Auto`) auto-approves local tool & MCP approvals without
        // prompting, using single-use CLI semantics (never silently escalating
        // to persistent AllowAlways). SSH threads are always excluded.
        if self.execution_mode == AgentExecutionMode::Auto
            && can_once
            && self.engine.require_local_thread(&prompt.thread_id).is_ok()
        {
            return ApprovalDecision::Allow;
        }
        if can_once && self.allow_turn.load(Ordering::Acquire) {
            return ApprovalDecision::Allow;
        }
        self.ask_user(prompt, Some(Arc::clone(&self.allow_turn)))
            .await
    }

    async fn request_turn_permissions(&self, mut prompt: ApprovalPrompt) -> ApprovalDecision {
        if self.execution_mode == AgentExecutionMode::Plan {
            return ApprovalDecision::Deny;
        }
        // Full access (`Auto`) also grants local turn-scoped sandbox permission
        // expansions without prompting. SSH threads are always excluded.
        if self.execution_mode == AgentExecutionMode::Auto
            && self.engine.require_local_thread(&prompt.thread_id).is_ok()
        {
            return ApprovalDecision::Allow;
        }
        // Only an explicit response to this prompt may authorize an expanded
        // sandbox in Supervised/AcceptEdits. Restrict resolve_approval too,
        // including direct IPC calls.
        prompt.options = vec![ollie_agents::ApprovalOptionHint {
            option_id: "turn".into(),
            label: "Allow for this turn".into(),
            kind: ollie_agents::ApprovalOptionKind::AllowOnce,
        }];
        self.ask_user(prompt, None).await
    }
}

impl EnginePermissionGate {
    async fn ask_user(
        &self,
        prompt: ApprovalPrompt,
        allow_turn: Option<Arc<AtomicBool>>,
    ) -> ApprovalDecision {
        // Fail-Closed interactive approval flow.
        let approval_id = new_id("appr");
        let short_code = build_short_code(&approval_id);
        let approval = ApprovalRequest {
            approval_id: approval_id.clone(),
            short_code,
            thread_id: prompt.thread_id.clone(),
            turn_id: prompt.turn_id.clone(),
            agent_id: prompt.agent_id.clone(),
            tool_name: prompt.tool_name.clone(),
            risk_level: prompt.risk_level,
            target_summary: prompt.target_summary.clone(),
            detail: prompt.detail.clone(),
            status: ApprovalStatus::Pending,
            created_at: now_rfc3339(),
            decided_at: None,
        };

        if let Err(err) = self.engine.store.insert_approval(&approval) {
            warn!(error = %err, "failed to persist approval request; failing closed (Deny)");
            return ApprovalDecision::Deny;
        }

        let (tx, rx) = oneshot::channel::<ApprovalDecision>();
        let already_allowed = {
            let mut pending = self.engine.pending_approvals.lock();
            if can_allow_once(&prompt.options)
                && allow_turn
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::Acquire))
            {
                true
            } else {
                pending.insert(
                    approval_id.clone(),
                    PendingApprovalEntry {
                        options: prompt.options,
                        thread_id: prompt.thread_id.clone(),
                        turn_id: prompt.turn_id.clone(),
                        allow_turn,
                        tx,
                    },
                );
                false
            }
        };
        if already_allowed {
            let _ = self.engine.store.resolve_approval(
                &approval_id,
                ApprovalDecision::AllowTurn,
                None,
            );
            return ApprovalDecision::Allow;
        }

        if let Ok(updated_thread) = self.engine.store.update_thread_runtime_state(
            &prompt.thread_id,
            ThreadRuntimeUpdate {
                status: Some(ThreadStatus::AwaitingApproval),
                ..Default::default()
            },
        ) {
            self.engine.emit(EngineEvent::ThreadUpdated {
                thread: updated_thread,
            });
        }

        self.engine.emit(EngineEvent::ApprovalRequested {
            approval: approval.clone(),
        });
        self.engine.refresh_tray();
        self.engine.bridge.notify(
            "Ollie — Approval Required",
            &format!(
                "{} requested {} ({})",
                approval.agent_id, approval.tool_name, approval.target_summary
            ),
        );

        let decision = rx.await.unwrap_or(ApprovalDecision::Deny);

        // Restore thread status back to Running if the turn is still active
        // and no other approvals remain pending for this thread.
        let has_remaining_approvals = self
            .engine
            .pending_approvals
            .lock()
            .values()
            .any(|entry| entry.thread_id == prompt.thread_id);
        if !has_remaining_approvals
            && self
                .engine
                .running_turns
                .lock()
                .contains_key(&prompt.thread_id)
        {
            if let Ok(updated_thread) = self.engine.store.update_thread_runtime_state(
                &prompt.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Running),
                    ..Default::default()
                },
            ) {
                self.engine.emit(EngineEvent::ThreadUpdated {
                    thread: updated_thread,
                });
            }
        }
        self.engine.refresh_tray();
        decision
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

        self.engine.emit(EngineEvent::QuestionRequested {
            question: question.clone(),
        });
        self.engine.refresh_tray();
        self.engine
            .bridge
            .notify("Ollie — Agent Question", &question.prompt);

        let answer = rx.await.ok().flatten();

        if self
            .engine
            .running_turns
            .lock()
            .contains_key(&prompt.thread_id)
        {
            if let Ok(updated_thread) = self.engine.store.update_thread_runtime_state(
                &prompt.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Running),
                    ..Default::default()
                },
            ) {
                self.engine.emit(EngineEvent::ThreadUpdated {
                    thread: updated_thread,
                });
            }
        }
        self.engine.refresh_tray();
        answer
    }
}

// =============================================================================
// Pure Engine Helpers
// =============================================================================

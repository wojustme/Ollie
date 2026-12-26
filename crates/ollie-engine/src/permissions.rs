use super::*;

pub(super) struct EnginePermissionGate {
    pub(super) engine: Arc<OllieEngine>,
    pub(super) execution_mode: AgentExecutionMode,
}

#[async_trait]
impl PermissionGate for EnginePermissionGate {
    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        // Hard Plan mode ceiling: always deny mutating tools.
        if self.execution_mode == AgentExecutionMode::Plan && is_mutating_tool(&prompt.tool_name) {
            return ApprovalDecision::Deny;
        }

        // Check per-thread AllowAlways rules before consulting mode or prompting user.
        if prompt.options.is_empty()
            && self
                .engine
                .is_tool_allowed_always(&prompt.thread_id, &prompt.tool_name)
            && self.engine.require_local_thread(&prompt.thread_id).is_ok()
        {
            return ApprovalDecision::Allow;
        }

        let tool_kind = classify_tool_kind(&prompt.tool_name);
        match self.execution_mode {
            AgentExecutionMode::Auto => return ApprovalDecision::Allow,
            AgentExecutionMode::AcceptEdits => {
                if matches!(
                    tool_kind,
                    ToolCallKind::Read | ToolCallKind::Search | ToolCallKind::Edit
                ) {
                    return ApprovalDecision::Allow;
                }
            }
            AgentExecutionMode::Plan => {
                if matches!(tool_kind, ToolCallKind::Read | ToolCallKind::Search) {
                    return ApprovalDecision::Allow;
                }
            }
            AgentExecutionMode::Supervised => {}
        }

        self.ask_user(prompt).await
    }

    async fn request_turn_permissions(&self, mut prompt: ApprovalPrompt) -> ApprovalDecision {
        if self.execution_mode == AgentExecutionMode::Plan {
            return ApprovalDecision::Deny;
        }
        // Only an explicit response to this prompt may authorize an expanded
        // sandbox. Restrict resolve_approval too, including direct IPC calls.
        prompt.options = vec![ollie_agents::ApprovalOptionHint {
            option_id: "turn".into(),
            label: "Allow for this turn".into(),
            kind: ollie_agents::ApprovalOptionKind::AllowOnce,
        }];
        self.ask_user(prompt).await
    }
}

impl EnginePermissionGate {
    async fn ask_user(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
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
        self.engine.pending_approvals.lock().insert(
            approval_id.clone(),
            PendingApprovalEntry {
                options: prompt.options,
                thread_id: prompt.thread_id.clone(),
                tx,
            },
        );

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

        // Restore thread status back to Running if the turn is still active.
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

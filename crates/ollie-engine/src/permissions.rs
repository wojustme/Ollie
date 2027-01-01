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
}

impl EnginePermissionGate {
    pub(super) fn new(engine: Arc<OllieEngine>, execution_mode: AgentExecutionMode) -> Self {
        Self {
            engine,
            execution_mode,
            grant: Arc::default(),
            builtin: false,
            prototype_only: false,
        }
    }

    pub(super) fn new_with_prototype_isolation(
        engine: Arc<OllieEngine>,
        execution_mode: AgentExecutionMode,
        prototype_only: bool,
    ) -> Self {
        Self {
            prototype_only,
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

    fn automatic_decision(&self, prompt: &ApprovalPrompt, tool: bool) -> Option<ApprovalDecision> {
        let mode = self.prompt_mode(prompt);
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
        if !self.builtin && ollie_agents::protocol::is_prototype_mcp_prompt(&prompt) {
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

impl EnginePermissionGate {
    async fn decide(&self, prompt: ApprovalPrompt, tool: bool) -> ApprovalDecision {
        let (tx, rx) = oneshot::channel();
        {
            // Check the grant and register the request under the same lock as
            // resolution. A concurrent scope change cannot miss a new sibling.
            let mut pending = self.engine.pending_approvals.lock();
            if let Some(decision) = self.automatic_decision(&prompt, tool) {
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
            pending.insert(
                approval_id,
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
            if let Ok(thread) = self.engine.store.update_thread_runtime_state(
                &prompt.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::AwaitingApproval),
                    ..Default::default()
                },
            ) {
                self.engine.emit(EngineEvent::ThreadUpdated { thread });
            }
            self.engine
                .emit(EngineEvent::ApprovalRequested { approval });
        }
        self.engine.refresh_tray();
        self.engine.bridge.notify(
            "Ollie — Approval Required",
            &format!(
                "{} requested {} ({})",
                prompt.agent_id, prompt.tool_name, prompt.target_summary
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
        if self.builtin && self.prompt_mode(&prompt).is_none() {
            return ApprovalDecision::Deny;
        }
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

//! In-process `OllieEngine`: coordinates SQLite storage, Git worktrees & hidden-ref snapshots,
//! dual-mode context compaction, BYOS accounts + Keychain, multi-CLI `AgentRuntime`,
//! Fail-Closed `PermissionGate` / `QuestionGate`, Keep-Awake, OS notifications, and System Tray.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use ollie_agents::protocol::{
    classify_tool_kind, is_mutating_tool, is_rate_limit_message, AgentRuntimeEvent,
    AgentTurnRequest, ApprovalPrompt, ContextBlock, PermissionGate, QuestionGate, QuestionPrompt,
    TurnOutcomeStatus, DEFAULT_IDLE_TIMEOUT,
};
use ollie_agents::{AgentModelProbeResult, AgentRuntime};
use ollie_core::{
    build_heuristic_title, compile_context_plan, compute_cooldown_until, extract_footprint, new_id,
    now_rfc3339, sanitize_path_segment, select_best_account, AgentDoctorItem, AgentExecutionMode,
    AppSettings, ApprovalDecision, ApprovalRequest, ApprovalStatus,
    AttachmentRef, BootstrapState, ByosAccount, ContextCompileOptions, CreateAccountInput,
    CreateProjectInput, CreateThreadInput, CustomAgentConfig, EngineEvent, KeepAwakeMode,
    LandWorktreeResult, OllieError, OlliePaths, OllieResult, ProjectRecord, QuestionRequest,
    QuestionStatus, SearchHit, SendMessageInput, ThreadRecord, ThreadStatus, ToolCallKind,
    ToolCallRecord, TurnArtifactFootprint, TurnRecord, TurnStatus, UpdateProjectInput,
    UpdateThreadInput, WorktreeDiffResponse,
};
use ollie_storage::{OllieStore, ThreadRuntimeUpdate};
use ollie_workspace::{
    capture_snapshot, compute_diff, delete_thread_snapshots, detect_default_branch, is_git_repo,
    land_worktree as ws_land_worktree, revert_to_snapshot, SnapshotPhase, WorktreeEngine,
};
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, info, warn};

use crate::platform::keep_awake::KeepAwakeController;
use crate::platform::tray::TrayController;
use crate::platform::{self, ide, keychain, terminal};

/// Host UI bridge decoupling `OllieEngine` from Tauri windowing for deterministic unit testing.
pub trait HostBridge: Send + Sync {
    fn emit_event(&self, event: &EngineEvent);
    fn notify(&self, title: &str, body: &str);
    fn update_tray(
        &self,
        running_turns: usize,
        pending_approvals: usize,
        mode: KeepAwakeMode,
        active: bool,
    );
}

/// Production Tauri v2 bridge emitting `"ollie://event"`, native notifications, and tray updates.
pub struct TauriHostBridge {
    app_handle: AppHandle<Wry>,
    tray: Mutex<Option<TrayController>>,
}

impl TauriHostBridge {
    pub fn new(app_handle: AppHandle<Wry>) -> Self {
        Self {
            app_handle,
            tray: Mutex::new(None),
        }
    }

    pub fn attach_tray(&self, controller: TrayController) {
        *self.tray.lock() = Some(controller);
    }
}

impl HostBridge for TauriHostBridge {
    fn emit_event(&self, event: &EngineEvent) {
        if let Err(err) = self.app_handle.emit("ollie://event", event) {
            debug!(error = %err, "failed to emit ollie://event to frontend");
        }
    }

    fn notify(&self, title: &str, body: &str) {
        let res = self
            .app_handle
            .notification()
            .builder()
            .title(title)
            .body(body)
            .show();
        if let Err(err) = res {
            debug!(error = %err, "OS notification could not be displayed");
        }
    }

    fn update_tray(
        &self,
        running_turns: usize,
        pending_approvals: usize,
        mode: KeepAwakeMode,
        active: bool,
    ) {
        if let Some(ref tray) = *self.tray.lock() {
            tray.update(running_turns, pending_approvals, mode, active);
        }
    }
}

struct PendingApprovalEntry {
    thread_id: String,
    tx: oneshot::Sender<ApprovalDecision>,
}

struct PendingQuestionEntry {
    thread_id: String,
    tx: oneshot::Sender<Option<String>>,
}

/// Core in-process orchestration engine for Ollie Desktop.
pub struct OllieEngine {
    paths: OlliePaths,
    store: Arc<OllieStore>,
    agents: Arc<AgentRuntime>,
    keep_awake: Arc<KeepAwakeController>,
    bridge: Arc<dyn HostBridge>,
    running_turns: Mutex<HashMap<String, String>>,
    pending_approvals: Mutex<HashMap<String, PendingApprovalEntry>>,
    pending_questions: Mutex<HashMap<String, PendingQuestionEntry>>,
    allow_always_rules: Mutex<HashSet<(String, String)>>,
    quitting: AtomicBool,
}

impl OllieEngine {
    pub fn new(
        paths: OlliePaths,
        store: Arc<OllieStore>,
        agents: Arc<AgentRuntime>,
        keep_awake: Arc<KeepAwakeController>,
        bridge: Arc<dyn HostBridge>,
    ) -> Arc<Self> {
        if let Ok(settings) = store.get_settings() {
            agents.set_agent_overrides(settings.agent_overrides);
        }
        Arc::new(Self {
            paths,
            store,
            agents,
            keep_awake,
            bridge,
            running_turns: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            allow_always_rules: Mutex::new(HashSet::new()),
            quitting: AtomicBool::new(false),
        })
    }

    /// Cleanly reset any threads/approvals/questions left mid-flight from a prior crash.
    pub fn recover_interrupted_state(&self) {
        if let Ok(threads) = self.store.list_threads(None, true) {
            for thread in threads {
                if matches!(
                    thread.status,
                    ThreadStatus::Running
                        | ThreadStatus::AwaitingApproval
                        | ThreadStatus::AwaitingQuestion
                ) {
                    let _ = self.store.expire_pending_for_thread(&thread.thread_id);
                    let _ = self.store.cancel_pending_for_thread(&thread.thread_id);
                    let _ = self.store.update_thread_runtime_state(
                        &thread.thread_id,
                        ThreadRuntimeUpdate {
                            status: Some(ThreadStatus::Idle),
                            ..Default::default()
                        },
                    );
                }
            }
        }
        self.refresh_tray();
    }

    pub fn emit(&self, event: EngineEvent) {
        self.bridge.emit_event(&event);
    }

    pub fn keep_awake_mode(&self) -> KeepAwakeMode {
        self.keep_awake.mode()
    }

    pub fn keep_awake_active(&self) -> bool {
        self.keep_awake.is_active()
    }

    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn should_minimize_to_tray(&self) -> bool {
        self.store
            .get_settings()
            .map(|s| s.minimize_to_tray)
            .unwrap_or(true)
    }

    fn refresh_keep_awake_and_tray(&self) {
        let running = self.running_turns.lock().len();
        let (changed, active) = self.keep_awake.set_running_turns(running);
        if changed {
            self.emit(EngineEvent::KeepAwakeChanged {
                active,
                mode: self.keep_awake.mode(),
            });
        }
        self.refresh_tray();
    }

    pub fn refresh_tray(&self) {
        let running = self.running_turns.lock().len();
        let pending_approvals = self.pending_approvals.lock().len();
        self.bridge.update_tray(
            running,
            pending_approvals,
            self.keep_awake.mode(),
            self.keep_awake.is_active(),
        );
    }

    // =========================================================================
    // Bootstrap & Settings
    // =========================================================================

    pub fn bootstrap_state(&self) -> OllieResult<BootstrapState> {
        let settings = self.store.get_settings()?;
        let projects = self.store.list_projects()?;
        let threads = self.store.list_threads(None, true)?;
        let pending_approvals = self.store.list_pending_approvals(None)?;
        let pending_questions = self.store.list_pending_questions(None)?;
        let accounts = self.store.list_accounts(None)?;
        let custom_agents = self.store.list_custom_agents()?;

        Ok(BootstrapState {
            platform: platform::platform_name().to_string(),
            arch: platform::arch_name().to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            settings,
            projects,
            threads,
            pending_approvals,
            pending_questions,
            accounts,
            custom_agents,
            keep_awake_active: self.keep_awake.is_active(),
            available_ides: ide::detect_available_ides(),
        })
    }

    pub fn update_settings(&self, settings: AppSettings) -> OllieResult<AppSettings> {
        let saved = self.store.save_settings(&settings)?;
        self.agents
            .set_agent_overrides(saved.agent_overrides.clone());
        let (ka_changed, active) = self.keep_awake.set_mode(saved.keep_awake_mode);
        if ka_changed {
            self.emit(EngineEvent::KeepAwakeChanged {
                active,
                mode: saved.keep_awake_mode,
            });
        }
        self.emit(EngineEvent::SettingsUpdated {
            settings: saved.clone(),
        });
        self.refresh_tray();
        Ok(saved)
    }

    pub fn set_keep_awake_mode(&self, mode: KeepAwakeMode) -> OllieResult<(bool, KeepAwakeMode)> {
        let mut settings = self.store.get_settings()?;
        settings.keep_awake_mode = mode;
        let saved = self.store.save_settings(&settings)?;
        let (_, active) = self.keep_awake.set_mode(mode);
        self.emit(EngineEvent::KeepAwakeChanged { active, mode });
        self.emit(EngineEvent::SettingsUpdated { settings: saved });
        self.refresh_tray();
        Ok((active, mode))
    }

    // =========================================================================
    // Projects
    // =========================================================================

    pub async fn create_project(&self, input: CreateProjectInput) -> OllieResult<ProjectRecord> {
        let root_path = PathBuf::from(input.repo_root_path.trim());
        if !root_path.exists() {
            return Err(OllieError::InvalidInput(format!(
                "project directory does not exist: {}",
                root_path.display()
            )));
        }

        let is_git = is_git_repo(&root_path).await;
        let default_branch = if is_git {
            detect_default_branch(&root_path).await.ok().flatten()
        } else {
            None
        };

        let project = self.store.create_project(input, is_git, default_branch)?;
        self.emit(EngineEvent::ProjectUpdated {
            project: project.clone(),
        });
        Ok(project)
    }

    pub fn update_project(&self, input: UpdateProjectInput) -> OllieResult<ProjectRecord> {
        let project = self.store.update_project(input)?;
        self.emit(EngineEvent::ProjectUpdated {
            project: project.clone(),
        });
        Ok(project)
    }

    pub async fn delete_project(&self, project_id: &str) -> OllieResult<()> {
        let project = self.store.get_project(project_id)?;
        let threads = self.store.list_threads(Some(project_id), true)?;

        for thread in &threads {
            let _ = self.cancel_turn(&thread.thread_id);
            self.cleanup_thread_workspace(&project, thread).await;
        }

        self.store.delete_project(project_id)?;
        self.emit(EngineEvent::ProjectDeleted {
            project_id: project_id.to_string(),
        });
        Ok(())
    }

    // =========================================================================
    // Threads & Turns
    // =========================================================================

    pub fn create_thread(&self, input: CreateThreadInput) -> OllieResult<ThreadRecord> {
        let thread = self.store.create_thread(input)?;
        self.emit(EngineEvent::ThreadUpdated {
            thread: thread.clone(),
        });
        Ok(thread)
    }

    pub fn update_thread(&self, input: UpdateThreadInput) -> OllieResult<ThreadRecord> {
        let thread = self.store.update_thread(input)?;
        self.emit(EngineEvent::ThreadUpdated {
            thread: thread.clone(),
        });
        Ok(thread)
    }

    pub async fn delete_thread(&self, thread_id: &str) -> OllieResult<()> {
        let thread = self.store.get_thread(thread_id)?;
        let project = self.store.get_project(&thread.project_id).ok();

        let _ = self.cancel_turn(thread_id);
        self.clear_allow_always_for_thread(thread_id);

        if let Some(ref proj) = project {
            self.cleanup_thread_workspace(proj, &thread).await;
        }

        self.store.delete_thread(thread_id)?;
        self.emit(EngineEvent::ThreadDeleted {
            thread_id: thread_id.to_string(),
        });
        Ok(())
    }

    pub fn fork_thread(
        &self,
        thread_id: &str,
        through_seq: Option<i64>,
    ) -> OllieResult<ThreadRecord> {
        let forked = self.store.fork_thread(thread_id, through_seq)?;
        self.emit(EngineEvent::ThreadUpdated {
            thread: forked.clone(),
        });
        Ok(forked)
    }

    pub fn list_turns(&self, thread_id: &str) -> OllieResult<Vec<TurnRecord>> {
        self.store.list_turns(thread_id)
    }

    pub fn stage_attachment(&self, source_path: &str) -> OllieResult<AttachmentRef> {
        let trimmed = source_path.trim();
        if trimmed.is_empty() {
            return Err(OllieError::InvalidInput(
                "attachment source_path cannot be empty".to_string(),
            ));
        }
        self.store
            .stage_attachment_blob(&self.paths.blobs_dir(), Path::new(trimmed))
    }

    pub async fn send_message(
        self: &Arc<Self>,
        input: SendMessageInput,
    ) -> OllieResult<TurnRecord> {
        let prompt_trimmed = input.prompt.trim();
        if prompt_trimmed.is_empty() && input.attachments.is_empty() {
            return Err(OllieError::InvalidInput(
                "message prompt cannot be empty".to_string(),
            ));
        }

        let mut thread = self.store.get_thread(&input.thread_id)?;
        let project = self.store.get_project(&thread.project_id)?;

        if self.running_turns.lock().contains_key(&thread.thread_id) {
            return Err(OllieError::InvalidInput(
                "a turn is already running on this thread; steer or cancel it first".to_string(),
            ));
        }

        let agent_id = input
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| thread.active_agent_id.clone());

        if self.agents.resolve_manifest(&agent_id).is_none() {
            return Err(OllieError::InvalidInput(format!(
                "unknown or disabled agent '{agent_id}'"
            )));
        }

        let model_id = input
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| thread.active_model_id.clone());

        let reasoning_effort = input
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| thread.reasoning_effort.clone());

        let inference_speed = input
            .inference_speed
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| thread.inference_speed.clone());

        let execution_mode = input
            .execution_mode
            .unwrap_or(thread.execution_mode)
            .clamp_to_ceiling(project.max_execution_mode);

        // Persist updated active agent/model/effort/speed/mode selection on the thread.
        if agent_id != thread.active_agent_id
            || model_id != thread.active_model_id
            || reasoning_effort != thread.reasoning_effort
            || inference_speed != thread.inference_speed
            || execution_mode != thread.execution_mode
        {
            thread = self.store.update_thread(UpdateThreadInput {
                thread_id: thread.thread_id.clone(),
                title: None,
                active_agent_id: Some(agent_id.clone()),
                active_model_id: Some(model_id.clone()),
                reasoning_effort: Some(reasoning_effort.clone()),
                inference_speed: Some(inference_speed.clone()),
                execution_mode: Some(execution_mode),
                pinned: None,
                archived: None,
            })?;
        }

        // Ensure isolated Git worktree (or shared in-place workspace).
        let prepared = WorktreeEngine::ensure_thread_worktree(
            &project.repo_root_path,
            self.paths.worktrees_dir(),
            &project.project_id,
            &thread.thread_id,
            project.worktree_policy,
            project.default_branch.as_deref(),
        )
        .await
        .map_err(|e| OllieError::Git(e.to_string()))?;

        let workspace_dir = prepared.workspace_path.clone();
        let (wt_path_update, wt_branch_update) = if prepared.is_isolated {
            (
                Some(Some(workspace_dir.to_string_lossy().into_owned())),
                Some(prepared.branch.clone()),
            )
        } else {
            (None, None)
        };

        // Compile Dual-Mode Context Plan (NativeResume vs. 3-Tier ReplayFolded).
        let existing_turns = self.store.list_turns(&thread.thread_id)?;
        let latest_checkpoint = self.store.latest_checkpoint(&thread.thread_id)?;
        let context_plan = compile_context_plan(
            &thread,
            &agent_id,
            &existing_turns,
            latest_checkpoint.as_ref(),
            &ContextCompileOptions {
                project_system_prompt: project.system_prompt.clone(),
                ..Default::default()
            },
        );
        let context_mode = context_plan.execution_mode();
        let (native_session_id, mut context_blocks) = match &context_plan {
            ollie_core::ContextPlan::NativeResume { session_id } => {
                (Some(session_id.clone()), Vec::new())
            }
            ollie_core::ContextPlan::ReplayFolded { system_handoff, .. } => {
                let mut blocks = Vec::new();
                if !system_handoff.trim().is_empty() {
                    blocks.push(ContextBlock {
                        id: "ollie_replay_handoff".to_string(),
                        kind: "replay_handoff".to_string(),
                        content: system_handoff.clone(),
                    });
                }
                (None, blocks)
            }
        };

        if native_session_id.is_some() && existing_turns.is_empty() {
            if let Some(sys) = project
                .system_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                context_blocks.push(ContextBlock {
                    id: "project_system_prompt".to_string(),
                    kind: "system_prompt".to_string(),
                    content: sys.to_string(),
                });
            }
        }

        // Select best eligible BYOS account and load optional Keychain API key.
        let accounts = self.store.list_accounts(Some(&agent_id))?;
        let selected_account = select_best_account(&accounts, &agent_id, Utc::now()).cloned();
        let api_key_secret = selected_account
            .as_ref()
            .and_then(|acc| keychain::load_account_secret(&acc.account_id));
        if let Some(ref acc) = selected_account {
            if let Ok(updated_acc) = self.store.mark_account_used(&acc.account_id, None) {
                self.emit(EngineEvent::AccountUpdated {
                    account: updated_acc,
                });
            }
        }

        // Capture pre-turn hidden-ref Git snapshot (zero-copy, never modifies `.git/index`).
        let seq = self.store.next_turn_seq(&thread.thread_id)?;
        let pre_snapshot_ref =
            match capture_snapshot(&workspace_dir, &thread.thread_id, seq, SnapshotPhase::Pre).await
            {
                Ok(r) => r,
                Err(err) => {
                    warn!(
                        thread_id = %thread.thread_id,
                        seq,
                        error = %err,
                        "pre-turn git snapshot capture failed; continuing without pre-snapshot"
                    );
                    None
                }
            };

        let turn = TurnRecord {
            turn_id: new_id("turn"),
            thread_id: thread.thread_id.clone(),
            seq,
            agent_id: agent_id.clone(),
            model_id: model_id.clone(),
            reasoning_effort: reasoning_effort.clone(),
            inference_speed: inference_speed.clone(),
            execution_mode,
            prompt: input.prompt.clone(),
            attachments: input.attachments.clone(),
            steering_notes: Vec::new(),
            assistant_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: Vec::new(),
            plan_items: Vec::new(),
            status: TurnStatus::Running,
            error_message: None,
            pre_snapshot_ref,
            post_snapshot_ref: None,
            footprint: None,
            usage: None,
            context_mode,
            started_at: now_rfc3339(),
            completed_at: None,
        };
        let persisted_turn = self.store.create_turn(&turn)?;

        let auto_title = if seq == 1 && is_default_thread_title(&thread.title) {
            Some(build_heuristic_title(&input.prompt))
        } else {
            None
        };

        let updated_thread = self.store.update_thread_runtime_state(
            &thread.thread_id,
            ThreadRuntimeUpdate {
                status: Some(ThreadStatus::Running),
                worktree_path: wt_path_update,
                worktree_branch: wt_branch_update,
                title: auto_title,
                ..Default::default()
            },
        )?;

        self.running_turns
            .lock()
            .insert(thread.thread_id.clone(), persisted_turn.turn_id.clone());
        self.refresh_keep_awake_and_tray();

        self.emit(EngineEvent::TurnStarted {
            turn: persisted_turn.clone(),
        });
        self.emit(EngineEvent::ThreadUpdated {
            thread: updated_thread,
        });

        // Spawn asynchronous turn runner task.
        let engine = Arc::clone(self);
        let request = AgentTurnRequest {
            thread_id: thread.thread_id.clone(),
            turn_id: persisted_turn.turn_id.clone(),
            agent_id,
            workspace_root: workspace_dir.clone(),
            prompt: input.prompt,
            attachments: input.attachments,
            context_blocks,
            model_id,
            reasoning_effort,
            inference_speed,
            execution_mode,
            native_session_id,
            account: selected_account.clone(),
            api_key_secret,
            extra_env: BTreeMap::new(),
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
        };

        let turn_for_task = persisted_turn.clone();
        tokio::spawn(async move {
            engine
                .execute_turn_task(turn_for_task, request, workspace_dir, selected_account)
                .await;
        });

        Ok(persisted_turn)
    }

    async fn execute_turn_task(
        self: Arc<Self>,
        mut turn: TurnRecord,
        request: AgentTurnRequest,
        workspace_dir: PathBuf,
        selected_account: Option<ByosAccount>,
    ) {
        let thread_id = turn.thread_id.clone();
        let turn_id = turn.turn_id.clone();
        let agent_id = turn.agent_id.clone();

        let permission_gate: Arc<dyn PermissionGate> = Arc::new(EnginePermissionGate {
            engine: Arc::clone(&self),
            execution_mode: request.execution_mode,
        });
        let question_gate: Arc<dyn QuestionGate> = Arc::new(EngineQuestionGate {
            engine: Arc::clone(&self),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<AgentRuntimeEvent>();
        let engine_events = Arc::clone(&self);
        let ev_thread_id = thread_id.clone();
        let ev_turn_id = turn_id.clone();
        let ev_agent_id = agent_id.clone();

        let event_forwarder = tokio::spawn(async move {
            let mut live_tools: HashMap<String, ToolCallRecord> = HashMap::new();
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    AgentRuntimeEvent::SessionReady { native_session_id } => {
                        if let Ok(updated) = engine_events.store.update_thread_runtime_state(
                            &ev_thread_id,
                            ThreadRuntimeUpdate {
                                native_session_id: Some(Some(native_session_id)),
                                native_session_agent_id: Some(Some(ev_agent_id.clone())),
                                ..Default::default()
                            },
                        ) {
                            engine_events.emit(EngineEvent::ThreadUpdated { thread: updated });
                        }
                    }
                    AgentRuntimeEvent::TextDelta { delta } => {
                        engine_events.emit(EngineEvent::TurnDelta {
                            thread_id: ev_thread_id.clone(),
                            turn_id: ev_turn_id.clone(),
                            text_delta: Some(delta),
                            reasoning_delta: None,
                        });
                    }
                    AgentRuntimeEvent::ReasoningDelta { delta } => {
                        engine_events.emit(EngineEvent::TurnDelta {
                            thread_id: ev_thread_id.clone(),
                            turn_id: ev_turn_id.clone(),
                            text_delta: None,
                            reasoning_delta: Some(delta),
                        });
                    }
                    AgentRuntimeEvent::ToolCallStarted { tool_call } => {
                        live_tools.insert(tool_call.call_id.clone(), tool_call.clone());
                        engine_events.emit(EngineEvent::ToolCallUpdated {
                            thread_id: ev_thread_id.clone(),
                            turn_id: ev_turn_id.clone(),
                            tool_call,
                        });
                    }
                    AgentRuntimeEvent::ToolCallOutputDelta { call_id, delta, .. } => {
                        if let Some(tc) = live_tools.get_mut(&call_id) {
                            if tc.output_preview.len() < 4096 {
                                tc.output_preview.push_str(&delta);
                            }
                            engine_events.emit(EngineEvent::ToolCallUpdated {
                                thread_id: ev_thread_id.clone(),
                                turn_id: ev_turn_id.clone(),
                                tool_call: tc.clone(),
                            });
                        }
                    }
                    AgentRuntimeEvent::ToolCallCompleted { tool_call, .. } => {
                        live_tools.insert(tool_call.call_id.clone(), tool_call.clone());
                        engine_events.emit(EngineEvent::ToolCallUpdated {
                            thread_id: ev_thread_id.clone(),
                            turn_id: ev_turn_id.clone(),
                            tool_call,
                        });
                    }
                    AgentRuntimeEvent::PlanUpdated { plan_items } => {
                        engine_events.emit(EngineEvent::PlanUpdated {
                            thread_id: ev_thread_id.clone(),
                            turn_id: ev_turn_id.clone(),
                            plan_items,
                        });
                    }
                    AgentRuntimeEvent::ModelsDiscovered { agent_id, models } => {
                        engine_events.emit(EngineEvent::ModelsDiscovered { agent_id, models });
                    }
                    AgentRuntimeEvent::RateLimited { message, .. } => {
                        engine_events.emit(EngineEvent::SystemNotice {
                            level: "warning".to_string(),
                            message,
                            meta: None,
                        });
                    }
                    AgentRuntimeEvent::UsageUpdated { .. } => {}
                }
            }
        });

        let result = self
            .agents
            .run_turn(request, event_tx, permission_gate, question_gate)
            .await;

        let _ = event_forwarder.await;

        // Clean up any lingering pending approvals/questions belonging to this thread.
        self.clear_pending_gates_for_thread(&thread_id);

        // Reload persisted steering notes that may have been appended mid-turn.
        if let Ok(latest_turn) = self.store.get_turn(&turn_id) {
            turn.steering_notes = latest_turn.steering_notes;
        }

        // Capture post-turn Git snapshot.
        let post_snapshot_ref = match capture_snapshot(
            &workspace_dir,
            &thread_id,
            turn.seq,
            SnapshotPhase::Post,
        )
        .await
        {
            Ok(r) => r,
            Err(err) => {
                warn!(
                    thread_id = %thread_id,
                    seq = turn.seq,
                    error = %err,
                    "post-turn git snapshot capture failed"
                );
                None
            }
        };
        turn.post_snapshot_ref = post_snapshot_ref;
        turn.completed_at = Some(now_rfc3339());

        let mut thread_update = ThreadRuntimeUpdate {
            status: Some(ThreadStatus::Idle),
            ..Default::default()
        };

        let mut hit_rate_limit: Option<(String, Option<String>)> = None;

        match result {
            Ok(outcome) => {
                turn.assistant_text = outcome.answer_text;
                turn.reasoning_text = outcome.reasoning_text;
                turn.tool_calls = outcome.tool_calls;
                turn.plan_items = outcome.plan_items;
                turn.error_message = outcome.error_message.clone();
                turn.usage = outcome.usage.clone();

                // Merge protocol-reported artifact footprint with rule-based extraction.
                let extracted = extract_footprint(&turn.tool_calls, &turn.assistant_text);
                turn.footprint = Some(merge_footprints(outcome.footprint, extracted));

                if let Some(sid) = outcome.native_session_id {
                    thread_update.native_session_id = Some(Some(sid));
                    thread_update.native_session_agent_id = Some(Some(agent_id.clone()));
                }

                if let Some(ref usage) = turn.usage {
                    thread_update.add_input_tokens = usage.input_tokens as i64;
                    thread_update.add_output_tokens = usage.output_tokens as i64;
                }

                match outcome.status {
                    TurnOutcomeStatus::Completed => {
                        turn.status = TurnStatus::Completed;
                        thread_update.status = Some(ThreadStatus::Idle);
                    }
                    TurnOutcomeStatus::Cancelled => {
                        turn.status = TurnStatus::Cancelled;
                        thread_update.status = Some(ThreadStatus::Idle);
                    }
                    TurnOutcomeStatus::RateLimited => {
                        turn.status = TurnStatus::Failed;
                        thread_update.status = Some(ThreadStatus::Error);
                        hit_rate_limit = Some((
                            outcome
                                .error_message
                                .unwrap_or_else(|| "HTTP 429 rate limit exceeded".to_string()),
                            outcome.rate_limit_reset_at,
                        ));
                    }
                    TurnOutcomeStatus::Failed => {
                        turn.status = TurnStatus::Failed;
                        thread_update.status = Some(ThreadStatus::Error);
                        if let Some(ref msg) = turn.error_message {
                            if is_rate_limit_message(msg) {
                                hit_rate_limit = Some((msg.clone(), outcome.rate_limit_reset_at));
                            }
                        }
                    }
                }
            }
            Err(err) => {
                let err_str = err.to_string();
                let is_cancelled = matches!(err, ollie_agents::AgentError::Cancelled);
                turn.status = if is_cancelled {
                    TurnStatus::Cancelled
                } else {
                    TurnStatus::Failed
                };
                turn.error_message = Some(err_str.clone());
                thread_update.status = Some(if is_cancelled {
                    ThreadStatus::Idle
                } else {
                    ThreadStatus::Error
                });
                if !is_cancelled && is_rate_limit_message(&err_str) {
                    hit_rate_limit = Some((err_str, None));
                }
            }
        }

        // Put BYOS account into cooldown on 429 / rate-limit errors.
        if let (Some(acc), Some((err_msg, reset_at))) = (selected_account, hit_rate_limit) {
            let cooldown_until = resolve_cooldown_timestamp(Utc::now(), reset_at.as_deref());
            match self
                .store
                .set_account_cooldown(&acc.account_id, &cooldown_until, Some(&err_msg))
            {
                Ok(updated_acc) => {
                    self.emit(EngineEvent::AccountUpdated {
                        account: updated_acc,
                    });
                    self.emit(EngineEvent::SystemNotice {
                        level: "warning".to_string(),
                        message: format!(
                            "Account '{}' hit rate limit and entered cooldown until {cooldown_until}",
                            acc.label
                        ),
                        meta: None,
                    });
                }
                Err(e) => warn!(error = %e, "failed to set BYOS account cooldown"),
            }
        }

        if let Err(err) = self.store.update_turn(&turn) {
            warn!(turn_id = %turn.turn_id, error = %err, "failed to persist finalized turn");
        }

        let updated_thread = self
            .store
            .update_thread_runtime_state(&thread_id, thread_update)
            .ok();

        self.running_turns.lock().remove(&thread_id);
        self.refresh_keep_awake_and_tray();

        self.emit(EngineEvent::TurnFinished { turn });
        if let Some(thread) = updated_thread {
            self.emit(EngineEvent::ThreadUpdated { thread });
        }
    }

    pub fn steer_turn(&self, thread_id: &str, note: String) -> OllieResult<()> {
        let trimmed = note.trim();
        if trimmed.is_empty() {
            return Err(OllieError::InvalidInput(
                "steering note cannot be empty".to_string(),
            ));
        }

        let active_turn_id = self.running_turns.lock().get(thread_id).cloned();
        let Some(turn_id) = active_turn_id else {
            return Err(OllieError::InvalidInput(
                "no active turn is running on this thread".to_string(),
            ));
        };

        let accepted = self.agents.steer_turn(thread_id, trimmed.to_string());
        if !accepted {
            return Err(OllieError::Agent(
                "active agent turn did not accept steering note".to_string(),
            ));
        }

        // Persist the steering note on the TurnRecord so ReplayFolded preserves it forever.
        if let Ok(mut turn) = self.store.get_turn(&turn_id) {
            turn.steering_notes.push(trimmed.to_string());
            let _ = self.store.update_turn(&turn);
        }

        Ok(())
    }

    pub fn cancel_turn(&self, thread_id: &str) -> OllieResult<()> {
        let _ = self.agents.cancel_turn(thread_id);
        self.clear_pending_gates_for_thread(thread_id);
        self.refresh_tray();
        Ok(())
    }

    // =========================================================================
    // Approvals & QuestionGate
    // =========================================================================

    pub fn resolve_approval(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        reason: Option<&str>,
    ) -> OllieResult<ApprovalRequest> {
        let approval = self.store.resolve_approval(approval_id, decision, reason)?;

        if decision == ApprovalDecision::AllowAlways {
            self.allow_always_rules.lock().insert((
                approval.thread_id.clone(),
                approval.tool_name.to_ascii_lowercase(),
            ));
        }

        if let Some(entry) = self.pending_approvals.lock().remove(approval_id) {
            let _ = entry.tx.send(decision);
        }

        self.emit(EngineEvent::ApprovalResolved {
            approval: approval.clone(),
        });
        self.refresh_tray();
        Ok(approval)
    }

    pub fn answer_question(
        &self,
        question_id: &str,
        answer: String,
    ) -> OllieResult<QuestionRequest> {
        let question = self.store.answer_question(question_id, &answer)?;

        if let Some(entry) = self.pending_questions.lock().remove(question_id) {
            let _ = entry.tx.send(Some(answer));
        }

        self.emit(EngineEvent::QuestionResolved {
            question: question.clone(),
        });
        self.refresh_tray();
        Ok(question)
    }

    fn is_tool_allowed_always(&self, thread_id: &str, tool_name: &str) -> bool {
        self.allow_always_rules
            .lock()
            .contains(&(thread_id.to_string(), tool_name.to_ascii_lowercase()))
    }

    fn clear_allow_always_for_thread(&self, thread_id: &str) {
        self.allow_always_rules
            .lock()
            .retain(|(tid, _)| tid != thread_id);
    }

    fn clear_pending_gates_for_thread(&self, thread_id: &str) {
        let expired_approvals = {
            let mut map = self.pending_approvals.lock();
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, entry)| entry.thread_id == thread_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in &keys {
                if let Some(entry) = map.remove(key) {
                    let _ = entry.tx.send(ApprovalDecision::Deny);
                }
            }
            keys
        };

        let cancelled_questions = {
            let mut map = self.pending_questions.lock();
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, entry)| entry.thread_id == thread_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in &keys {
                if let Some(entry) = map.remove(key) {
                    let _ = entry.tx.send(None);
                }
            }
            keys
        };

        if !expired_approvals.is_empty() {
            let pending = self
                .store
                .list_pending_approvals(Some(thread_id))
                .unwrap_or_default();
            let _ = self.store.expire_pending_for_thread(thread_id);
            for mut appr in pending {
                appr.status = ApprovalStatus::Expired;
                appr.decided_at = Some(now_rfc3339());
                self.emit(EngineEvent::ApprovalResolved { approval: appr });
            }
        }

        if !cancelled_questions.is_empty() {
            let pending = self
                .store
                .list_pending_questions(Some(thread_id))
                .unwrap_or_default();
            let _ = self.store.cancel_pending_for_thread(thread_id);
            for mut q in pending {
                q.status = QuestionStatus::Cancelled;
                q.answered_at = Some(now_rfc3339());
                self.emit(EngineEvent::QuestionResolved { question: q });
            }
        }
    }

    // =========================================================================
    // Git Worktree Diff, Revert & Land
    // =========================================================================

    pub async fn get_thread_diff(
        &self,
        thread_id: &str,
        turn_seq: Option<i64>,
    ) -> OllieResult<WorktreeDiffResponse> {
        let thread = self.store.get_thread(thread_id)?;
        let project = self.store.get_project(&thread.project_id)?;
        let workspace_dir = resolve_thread_workspace_dir(&project, &thread);
        let turns = self.store.list_turns(thread_id)?;

        if let Some(seq) = turn_seq {
            let turn = turns
                .iter()
                .find(|t| t.seq == seq)
                .ok_or_else(|| OllieError::NotFound(format!("turn seq {seq} on {thread_id}")))?;
            return compute_diff(
                &workspace_dir,
                thread_id,
                turn.pre_snapshot_ref.as_deref(),
                turn.post_snapshot_ref.as_deref(),
            )
            .await
            .map_err(|e| OllieError::Git(e.to_string()));
        }

        let preferred_base = if thread.worktree_path.is_some() {
            project.default_branch.as_deref()
        } else {
            turns
                .first()
                .and_then(|t| t.pre_snapshot_ref.as_deref())
        };

        match compute_diff(&workspace_dir, thread_id, preferred_base, None).await {
            Ok(diff) => Ok(diff),
            Err(ollie_workspace::WorkspaceError::InvalidReference(_)) => {
                compute_diff(&workspace_dir, thread_id, None, None)
                    .await
                    .map_err(|e| OllieError::Git(e.to_string()))
            }
            Err(err) => Err(OllieError::Git(err.to_string())),
        }
    }

    pub async fn revert_thread_to_turn(
        &self,
        thread_id: &str,
        turn_seq: i64,
    ) -> OllieResult<ThreadRecord> {
        if self.running_turns.lock().contains_key(thread_id) {
            return Err(OllieError::InvalidInput(
                "cannot revert while a turn is running; cancel the turn first".to_string(),
            ));
        }

        let thread = self.store.get_thread(thread_id)?;
        let project = self.store.get_project(&thread.project_id)?;
        let workspace_dir = resolve_thread_workspace_dir(&project, &thread);
        let turns = self.store.list_turns(thread_id)?;

        let snapshot_ref = if turn_seq <= 0 {
            turns.first().and_then(|t| t.pre_snapshot_ref.clone())
        } else {
            let target = turns
                .iter()
                .find(|t| t.seq == turn_seq)
                .ok_or_else(|| OllieError::NotFound(format!("turn seq {turn_seq} on {thread_id}")))?;
            target.post_snapshot_ref.clone().or_else(|| {
                turns
                    .iter()
                    .find(|t| t.seq > turn_seq)
                    .and_then(|t| t.pre_snapshot_ref.clone())
            })
        };

        if let Some(ref_name) = snapshot_ref {
            if is_git_repo(&workspace_dir).await {
                revert_to_snapshot(&workspace_dir, &ref_name)
                    .await
                    .map_err(|e| OllieError::Git(e.to_string()))?;
            }
        }

        let deleted = self.store.delete_turns_after_seq(thread_id, turn_seq)?;
        let updated = if deleted > 0 {
            self.store.get_thread(thread_id)?
        } else {
            self.store.bump_history_epoch(thread_id)?
        };

        self.emit(EngineEvent::ThreadUpdated {
            thread: updated.clone(),
        });
        Ok(updated)
    }

    pub async fn land_worktree(
        &self,
        thread_id: &str,
        target_branch: Option<&str>,
        commit_message: Option<&str>,
    ) -> OllieResult<LandWorktreeResult> {
        if self.running_turns.lock().contains_key(thread_id) {
            return Err(OllieError::InvalidInput(
                "cannot land worktree while a turn is running".to_string(),
            ));
        }

        let thread = self.store.get_thread(thread_id)?;
        let project = self.store.get_project(&thread.project_id)?;
        let Some(ref wt_path) = thread.worktree_path else {
            return Err(OllieError::InvalidInput(
                "thread does not use an isolated Git worktree".to_string(),
            ));
        };

        let result = ws_land_worktree(
            &project.repo_root_path,
            wt_path,
            thread_id,
            target_branch,
            commit_message,
        )
        .await
        .map_err(|e| OllieError::Git(e.to_string()))?;

        self.emit(EngineEvent::SystemNotice {
            level: "info".to_string(),
            message: format!(
                "Landed {} file(s) onto '{}' ({})",
                result.files_changed,
                result.target_branch,
                &result.merged_commit[..result.merged_commit.len().min(8)]
            ),
            meta: None,
        });
        Ok(result)
    }

    async fn cleanup_thread_workspace(&self, project: &ProjectRecord, thread: &ThreadRecord) {
        let repo_root = Path::new(&project.repo_root_path);
        if let Some(ref wt_path) = thread.worktree_path {
            if let Err(err) = WorktreeEngine::remove_thread_worktree(
                repo_root,
                wt_path,
                thread.worktree_branch.as_deref(),
            )
            .await
            {
                warn!(
                    thread_id = %thread.thread_id,
                    error = %err,
                    "failed to remove isolated thread worktree during cleanup"
                );
            }
        }
        let _ = delete_thread_snapshots(repo_root, &thread.thread_id).await;
    }

    // =========================================================================
    // Search
    // =========================================================================

    pub fn search_threads(&self, query: &str, limit: Option<usize>) -> OllieResult<Vec<SearchHit>> {
        self.store.search_threads(query, limit.unwrap_or(20))
    }

    // =========================================================================
    // Agents & Doctor
    // =========================================================================

    pub async fn run_agent_doctor(&self) -> Vec<AgentDoctorItem> {
        let items = self.agents.run_doctor_fast().await;
        if items.iter().any(|item| item.installed) {
            let agents = Arc::clone(&self.agents);
            let bridge = Arc::clone(&self.bridge);
            let items_for_probe = items.clone();
            tokio::spawn(async move {
                agents
                    .probe_installed_models_with_callback(
                        &items_for_probe,
                        move |agent_id, models| {
                            if !models.is_empty() {
                                bridge.emit_event(&EngineEvent::ModelsDiscovered {
                                    agent_id,
                                    models,
                                });
                            }
                        },
                    )
                    .await;
            });
        }
        items
    }

    pub async fn refresh_agent_models(
        &self,
        agent_id: &str,
        force: bool,
    ) -> OllieResult<AgentModelProbeResult> {
        let res = self
            .agents
            .refresh_agent_models(agent_id, force)
            .await
            .map_err(|e| OllieError::Agent(e.to_string()))?;
        if res.live && !res.models.is_empty() {
            self.emit(EngineEvent::ModelsDiscovered {
                agent_id: agent_id.to_string(),
                models: res.models.clone(),
            });
        }
        Ok(res)
    }

    pub fn upsert_custom_agent(&self, config: CustomAgentConfig) -> OllieResult<CustomAgentConfig> {
        let saved = self.store.upsert_custom_agent(&config)?;
        self.agents.upsert_custom_agent(saved.clone());
        Ok(saved)
    }

    pub fn delete_custom_agent(&self, agent_id: &str) -> OllieResult<()> {
        self.store.delete_custom_agent(agent_id)?;
        self.agents.remove_custom_agent(agent_id);
        Ok(())
    }

    // =========================================================================
    // BYOS Accounts & Keychain
    // =========================================================================

    pub fn create_account(&self, input: CreateAccountInput) -> OllieResult<ByosAccount> {
        let secret = input.api_key_secret.clone();
        let slug = format!(
            "{}-{}",
            sanitize_path_segment(&input.label),
            &new_id("home")[5..13]
        );
        let home_dir = self.paths.account_home_dir(&input.agent_id, &slug);
        fs::create_dir_all(&home_dir)?;

        let home_dir_str = home_dir.to_string_lossy().into_owned();
        let account = self.store.create_account(input, &home_dir_str)?;

        if let Some(raw_secret) = secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let _ = keychain::store_account_secret(&account.account_id, raw_secret);
        }

        self.emit(EngineEvent::AccountUpdated {
            account: account.clone(),
        });
        Ok(account)
    }

    pub fn update_account(
        &self,
        account_id: &str,
        label: Option<String>,
        priority: Option<i32>,
        enabled: Option<bool>,
    ) -> OllieResult<ByosAccount> {
        let account = self
            .store
            .update_account(account_id, label, priority, enabled)?;
        self.emit(EngineEvent::AccountUpdated {
            account: account.clone(),
        });
        Ok(account)
    }

    pub fn clear_account_cooldown(&self, account_id: &str) -> OllieResult<ByosAccount> {
        let account = self.store.clear_account_cooldown(account_id)?;
        self.emit(EngineEvent::AccountUpdated {
            account: account.clone(),
        });
        Ok(account)
    }

    pub fn delete_account(&self, account_id: &str) -> OllieResult<()> {
        let account = self.store.get_account(account_id)?;
        keychain::delete_account_secret(account_id);
        self.store.delete_account(account_id)?;

        // Clean up isolated account home directory if it resides under Ollie's accounts dir.
        let home_path = PathBuf::from(&account.home_dir);
        if home_path.starts_with(self.paths.accounts_dir()) && home_path.exists() {
            let _ = fs::remove_dir_all(&home_path);
        }

        self.emit(EngineEvent::AccountDeleted {
            account_id: account_id.to_string(),
        });
        Ok(())
    }

    pub fn launch_account_login_terminal(&self, account_id: &str) -> OllieResult<()> {
        let account = self.store.get_account(account_id)?;
        let home_env_keys = self
            .agents
            .resolve_manifest(&account.agent_id)
            .map(|m| m.account_home_env_keys)
            .unwrap_or_default();
        terminal::launch_account_login_terminal(
            &account.agent_id,
            &home_env_keys,
            Path::new(&account.home_dir),
        )
        .map_err(OllieError::Config)
    }

    // =========================================================================
    // Native OS Actions
    // =========================================================================

    pub fn open_in_ide(&self, path: &str, ide_id: Option<&str>) -> OllieResult<()> {
        let resolved_ide = match ide_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => id.to_string(),
            None => self.store.get_settings()?.preferred_ide,
        };
        ide::open_in_ide(Path::new(path), &resolved_ide).map_err(OllieError::Config)
    }

    pub fn reveal_in_file_manager(&self, path: &str) -> OllieResult<()> {
        ide::reveal_in_file_manager(Path::new(path)).map_err(OllieError::Config)
    }

    // =========================================================================
    // Clean Shutdown
    // =========================================================================

    pub async fn shutdown(&self) {
        info!("shutting down OllieEngine");
        self.mark_quitting();

        let thread_ids: Vec<String> = self.running_turns.lock().keys().cloned().collect();
        for tid in thread_ids {
            self.clear_pending_gates_for_thread(&tid);
        }

        self.agents.shutdown().await;
        self.keep_awake.disable();
    }
}

// =============================================================================
// PermissionGate & QuestionGate Implementations
// =============================================================================

struct EnginePermissionGate {
    engine: Arc<OllieEngine>,
    execution_mode: AgentExecutionMode,
}

#[async_trait]
impl PermissionGate for EnginePermissionGate {
    async fn request_approval(&self, prompt: ApprovalPrompt) -> ApprovalDecision {
        // Hard Plan mode ceiling: always deny mutating tools.
        if self.execution_mode == AgentExecutionMode::Plan && is_mutating_tool(&prompt.tool_name) {
            return ApprovalDecision::Deny;
        }

        // Check per-thread AllowAlways rules before consulting mode or prompting user.
        if self
            .engine
            .is_tool_allowed_always(&prompt.thread_id, &prompt.tool_name)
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
        if self.engine.running_turns.lock().contains_key(&prompt.thread_id) {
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

struct EngineQuestionGate {
    engine: Arc<OllieEngine>,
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

        if self.engine.running_turns.lock().contains_key(&prompt.thread_id) {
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

fn resolve_thread_workspace_dir(project: &ProjectRecord, thread: &ThreadRecord) -> PathBuf {
    if let Some(ref wt) = thread.worktree_path {
        let candidate = PathBuf::from(wt);
        if candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from(&project.repo_root_path)
}

fn is_default_thread_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("new thread")
        || trimmed == "新对话"
        || trimmed == "新建会话"
}

fn build_short_code(approval_id: &str) -> String {
    let suffix = approval_id.rsplit('_').next().unwrap_or(approval_id);
    suffix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(6)
        .collect::<String>()
        .to_ascii_uppercase()
}

fn resolve_cooldown_timestamp(now: DateTime<Utc>, reset_at: Option<&str>) -> String {
    if let Some(raw) = reset_at.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
            let utc = parsed.with_timezone(&Utc);
            if utc > now {
                return utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            }
        }
    }
    compute_cooldown_until(now, None)
}

fn merge_footprints(
    primary: TurnArtifactFootprint,
    extracted: TurnArtifactFootprint,
) -> TurnArtifactFootprint {
    let mut files_read: BTreeSet<String> = primary.files_read.into_iter().collect();
    files_read.extend(extracted.files_read);

    let mut files_modified: BTreeSet<String> = primary.files_modified.into_iter().collect();
    files_modified.extend(extracted.files_modified);

    let mut commands_run = primary.commands_run;
    for cmd in extracted.commands_run {
        if !commands_run.contains(&cmd) {
            commands_run.push(cmd);
        }
    }

    let summary = if !extracted.summary.trim().is_empty() {
        extracted.summary
    } else {
        primary.summary
    };

    TurnArtifactFootprint {
        files_read: files_read.into_iter().collect(),
        files_modified: files_modified.into_iter().collect(),
        commands_run,
        summary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_core::{QuestionOption, RiskLevel};

    struct MockHostBridge {
        events: Mutex<Vec<EngineEvent>>,
        notifications: Mutex<Vec<(String, String)>>,
    }

    impl MockHostBridge {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(Vec::new()),
                notifications: Mutex::new(Vec::new()),
            })
        }
    }

    impl HostBridge for MockHostBridge {
        fn emit_event(&self, event: &EngineEvent) {
            self.events.lock().push(event.clone());
        }

        fn notify(&self, title: &str, body: &str) {
            self.notifications
                .lock()
                .push((title.to_string(), body.to_string()));
        }

        fn update_tray(
            &self,
            _running_turns: usize,
            _pending_approvals: usize,
            _mode: KeepAwakeMode,
            _active: bool,
        ) {
        }
    }

    fn make_test_engine() -> (tempfile::TempDir, Arc<OllieEngine>, Arc<MockHostBridge>) {
        let tmp = tempfile::tempdir().unwrap();
        let paths = OlliePaths::new(tmp.path());
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open_in_memory().unwrap());
        let agents = Arc::new(AgentRuntime::new());
        let keep_awake = Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto));
        let bridge = MockHostBridge::new();
        let engine = OllieEngine::new(
            paths,
            store,
            agents,
            keep_awake,
            bridge.clone() as Arc<dyn HostBridge>,
        );
        (tmp, engine, bridge)
    }

    #[tokio::test]
    async fn permission_gate_enforces_modes_and_interactive_allow_always() {
        let (tmp, engine, bridge) = make_test_engine();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();

        let project = engine
            .create_project(CreateProjectInput {
                name: "Demo".to_string(),
                repo_root_path: repo_dir.to_string_lossy().into_owned(),
                default_agent_id: Some("codex".to_string()),
                default_execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .await
            .unwrap();
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: project.project_id.clone(),
                execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .unwrap();
        let turn = engine
            .store
            .create_turn(&TurnRecord {
                turn_id: "turn_1".to_string(),
                thread_id: thread.thread_id.clone(),
                seq: 1,
                agent_id: "codex".to_string(),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: AgentExecutionMode::Supervised,
                prompt: "Run tests".to_string(),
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
        let _ = turn;

        // 1. Plan mode hard-denies mutating shell tools immediately.
        let plan_gate = EnginePermissionGate {
            engine: Arc::clone(&engine),
            execution_mode: AgentExecutionMode::Plan,
        };
        let denied = plan_gate
            .request_approval(ApprovalPrompt {
                thread_id: thread.thread_id.clone(),
                turn_id: "turn_1".to_string(),
                agent_id: "codex".to_string(),
                tool_name: "bash".to_string(),
                risk_level: RiskLevel::High,
                target_summary: "rm -rf build".to_string(),
                detail: serde_json::json!({}),
                options: vec![],
            })
            .await;
        assert_eq!(denied, ApprovalDecision::Deny);

        // 2. AcceptEdits auto-allows edits without prompting.
        let edit_gate = EnginePermissionGate {
            engine: Arc::clone(&engine),
            execution_mode: AgentExecutionMode::AcceptEdits,
        };
        let allowed_edit = edit_gate
            .request_approval(ApprovalPrompt {
                thread_id: thread.thread_id.clone(),
                turn_id: "turn_1".to_string(),
                agent_id: "codex".to_string(),
                tool_name: "edit_file".to_string(),
                risk_level: RiskLevel::Medium,
                target_summary: "src/main.rs".to_string(),
                detail: serde_json::json!({}),
                options: vec![],
            })
            .await;
        assert_eq!(allowed_edit, ApprovalDecision::Allow);

        // 3. Supervised prompts interactively, sends OS notification, and respects AllowAlways.
        let sup_gate = Arc::new(EnginePermissionGate {
            engine: Arc::clone(&engine),
            execution_mode: AgentExecutionMode::Supervised,
        });
        let gate_clone = Arc::clone(&sup_gate);
        let tid = thread.thread_id.clone();
        let waiter = tokio::spawn(async move {
            gate_clone
                .request_approval(ApprovalPrompt {
                    thread_id: tid,
                    turn_id: "turn_1".to_string(),
                    agent_id: "codex".to_string(),
                    tool_name: "bash".to_string(),
                    risk_level: RiskLevel::High,
                    target_summary: "cargo test".to_string(),
                    detail: serde_json::json!({"cmd": "cargo test"}),
                    options: vec![],
                })
                .await
        });

        // Wait briefly for the pending approval to register.
        let mut approval_id = None;
        for _ in 0..50 {
            let pending = engine
                .store
                .list_pending_approvals(Some(&thread.thread_id))
                .unwrap();
            if let Some(first) = pending.first() {
                approval_id = Some(first.approval_id.clone());
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let aid = approval_id.expect("approval should be persisted");
        assert!(!bridge.notifications.lock().is_empty());

        engine
            .resolve_approval(&aid, ApprovalDecision::AllowAlways, None)
            .unwrap();
        let decision = waiter.await.unwrap();
        assert_eq!(decision, ApprovalDecision::AllowAlways);

        // Subsequent bash request on the same thread is auto-allowed by AllowAlways rule!
        let second = sup_gate
            .request_approval(ApprovalPrompt {
                thread_id: thread.thread_id.clone(),
                turn_id: "turn_2".to_string(),
                agent_id: "codex".to_string(),
                tool_name: "bash".to_string(),
                risk_level: RiskLevel::High,
                target_summary: "cargo clippy".to_string(),
                detail: serde_json::json!({}),
                options: vec![],
            })
            .await;
        assert_eq!(second, ApprovalDecision::Allow);
    }

    #[tokio::test]
    async fn question_gate_roundtrip_resolves_answer() {
        let (tmp, engine, _bridge) = make_test_engine();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();

        let project = engine
            .create_project(CreateProjectInput {
                name: "QDemo".to_string(),
                repo_root_path: repo_dir.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .await
            .unwrap();
        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: project.project_id.clone(),
                ..Default::default()
            })
            .unwrap();
        engine
            .store
            .create_turn(&TurnRecord {
                turn_id: "turn_1".to_string(),
                thread_id: thread.thread_id.clone(),
                seq: 1,
                agent_id: "claude".to_string(),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: AgentExecutionMode::Supervised,
                prompt: "Pick database".to_string(),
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

        let q_gate = EngineQuestionGate {
            engine: Arc::clone(&engine),
        };
        let tid = thread.thread_id.clone();
        let waiter = tokio::spawn(async move {
            q_gate
                .ask_question(QuestionPrompt {
                    thread_id: tid,
                    turn_id: "turn_1".to_string(),
                    agent_id: "claude".to_string(),
                    prompt: "Which database?".to_string(),
                    options: vec![QuestionOption {
                        id: "sqlite".to_string(),
                        label: "SQLite".to_string(),
                        description: None,
                    }],
                    allow_multiple: false,
                    allow_free_text: true,
                    detail: serde_json::json!({}),
                })
                .await
        });

        let mut qid = None;
        for _ in 0..50 {
            let pending = engine
                .store
                .list_pending_questions(Some(&thread.thread_id))
                .unwrap();
            if let Some(first) = pending.first() {
                qid = Some(first.question_id.clone());
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let qid = qid.expect("question should be persisted");
        engine.answer_question(&qid, "SQLite".to_string()).unwrap();

        let answer = waiter.await.unwrap();
        assert_eq!(answer.as_deref(), Some("SQLite"));
    }

    #[test]
    fn bootstrap_and_settings_update_keep_awake() {
        let (_tmp, engine, bridge) = make_test_engine();
        let state = engine.bootstrap_state().unwrap();
        assert!(!state.keep_awake_active);
        assert!(!state.available_ides.is_empty());

        let (active, mode) = engine.set_keep_awake_mode(KeepAwakeMode::On).unwrap();
        assert!(active);
        assert_eq!(mode, KeepAwakeMode::On);
        assert!(bridge
            .events
            .lock()
            .iter()
            .any(|e| matches!(e, EngineEvent::KeepAwakeChanged { active: true, .. })));
    }

    #[tokio::test]
    async fn fork_revert_account_and_recovery_flows() {
        let (tmp, engine, _bridge) = make_test_engine();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();

        let project = engine
            .create_project(CreateProjectInput {
                name: "FlowTest".to_string(),
                repo_root_path: repo_dir.to_string_lossy().into_owned(),
                default_agent_id: Some("codex".to_string()),
                default_execution_mode: Some(AgentExecutionMode::Supervised),
                ..Default::default()
            })
            .await
            .unwrap();

        let thread = engine
            .create_thread(CreateThreadInput {
                project_id: project.project_id.clone(),
                title: Some("Original".to_string()),
                ..Default::default()
            })
            .unwrap();

        // Seed 2 turns and a native session.
        for seq in 1..=2 {
            engine
                .store
                .create_turn(&TurnRecord {
                    turn_id: new_id("turn"),
                    thread_id: thread.thread_id.clone(),
                    seq,
                    agent_id: "codex".to_string(),
                    model_id: None,
                    reasoning_effort: None,
                    inference_speed: None,
                    execution_mode: AgentExecutionMode::Supervised,
                    prompt: format!("Prompt {seq}"),
                    attachments: vec![],
                    steering_notes: vec![],
                    assistant_text: format!("Answer {seq}"),
                    reasoning_text: String::new(),
                    tool_calls: vec![],
                    plan_items: vec![],
                    status: TurnStatus::Completed,
                    error_message: None,
                    pre_snapshot_ref: None,
                    post_snapshot_ref: None,
                    footprint: None,
                    usage: None,
                    context_mode: ollie_core::ContextExecutionMode::ReplayFolded,
                    started_at: now_rfc3339(),
                    completed_at: Some(now_rfc3339()),
                })
                .unwrap();
        }
        engine
            .store
            .update_thread_runtime_state(
                &thread.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Running),
                    native_session_id: Some(Some("sess_abc".to_string())),
                    native_session_agent_id: Some(Some("codex".to_string())),
                    ..Default::default()
                },
            )
            .unwrap();

        // Recovery resets crashed Running thread back to Idle.
        engine.recover_interrupted_state();
        let recovered = engine.store.get_thread(&thread.thread_id).unwrap();
        assert_eq!(recovered.status, ThreadStatus::Idle);

        // Fork through seq 1.
        let forked = engine.fork_thread(&thread.thread_id, Some(1)).unwrap();
        assert_eq!(engine.list_turns(&forked.thread_id).unwrap().len(), 1);
        assert!(forked.native_session_id.is_none());

        // Revert original to seq 1 bumps history_epoch and clears native_session_id.
        let reverted = engine
            .revert_thread_to_turn(&thread.thread_id, 1)
            .await
            .unwrap();
        assert_eq!(reverted.history_epoch, 1);
        assert!(reverted.native_session_id.is_none());
        assert_eq!(engine.list_turns(&thread.thread_id).unwrap().len(), 1);

        // Create & delete BYOS account creates and cleans isolated home directory.
        let acc = engine
            .create_account(CreateAccountInput {
                agent_id: "codex".to_string(),
                label: "Work".to_string(),
                priority: Some(0),
                api_key_secret: None,
            })
            .unwrap();
        assert!(Path::new(&acc.home_dir).is_dir());
        engine.delete_account(&acc.account_id).unwrap();
        assert!(!Path::new(&acc.home_dir).exists());

        // Pure helper sanity checks.
        assert_eq!(build_short_code("appr_abcdef123456"), "ABCDEF");
        assert!(is_default_thread_title("New Thread"));
        assert!(is_default_thread_title("新对话"));
        assert!(!is_default_thread_title("Fix OAuth bug"));
    }

    #[tokio::test]
    async fn run_agent_doctor_returns_fast_and_streams_background_models() {
        let py = ["python3", "python"]
            .into_iter()
            .find(|c| which::which(c).is_ok());
        let Some(py) = py else {
            return;
        };

        let (tmp, engine, bridge) = make_test_engine();
        let script_path = tmp.path().join("mock_engine_acp.py");
        fs::write(
            &script_path,
            r#"
import json, sys, time

if "--version" in sys.argv[1:]:
    print("mock-engine-acp 2.1.0", flush=True)
    sys.exit(0)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"close": {}}}}}), flush=True)
    elif method == "session/new":
        time.sleep(0.35)
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "sessionId": "s-engine",
                "configOptions": [
                    {
                        "id": "model",
                        "currentValue": "engine-live-model",
                        "options": [
                            {"value": "engine-live-model", "name": "Engine Live Model"}
                        ]
                    }
                ]
            }
        }), flush=True)
    elif method == "session/close":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {}}), flush=True)
"#,
        )
        .unwrap();

        engine
            .upsert_custom_agent(CustomAgentConfig {
                agent_id: "mock-engine-acp".to_string(),
                display_name: "Mock Engine ACP".to_string(),
                command: vec![py.to_string(), script_path.to_string_lossy().into_owned()],
                protocol: ollie_core::AgentProtocolKind::Acp,
                env_allowlist: Vec::new(),
                enabled: true,
                created_at: now_rfc3339(),
            })
            .unwrap();

        let items = engine.run_agent_doctor().await;
        let mock_item = items
            .iter()
            .find(|i| i.agent_id == "mock-engine-acp")
            .expect("custom agent included in doctor items");
        assert!(mock_item.installed);
        assert!(!mock_item.models_live);

        // Background task streams EngineEvent::ModelsDiscovered without blocking run_agent_doctor.
        let mut saw_live_event = false;
        for _ in 0..80 {
            if bridge.events.lock().iter().any(|ev| {
                matches!(
                    ev,
                    EngineEvent::ModelsDiscovered { agent_id, models }
                        if agent_id == "mock-engine-acp"
                            && models.iter().any(|m| m.id == "engine-live-model")
                )
            }) {
                saw_live_event = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            saw_live_event,
            "expected background ModelsDiscovered event for mock-engine-acp"
        );

        // Updating default_agent_id via update_settings preserves cached live models.
        let mut settings = engine.bootstrap_state().unwrap().settings;
        settings.default_agent_id = "mock-engine-acp".to_string();
        let saved = engine.update_settings(settings).unwrap();
        assert_eq!(saved.default_agent_id, "mock-engine-acp");

        let cached_items = engine.run_agent_doctor().await;
        let cached_mock = cached_items
            .iter()
            .find(|i| i.agent_id == "mock-engine-acp")
            .unwrap();
        assert!(cached_mock.models_live);
        assert!(cached_mock.models.iter().any(|m| m.id == "engine-live-model"));

        engine.shutdown().await;
    }
}

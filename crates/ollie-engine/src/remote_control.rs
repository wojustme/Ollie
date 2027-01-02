//! Engine-side primitives for LAN mobile remote control:
//! - Monotonic cursor & bounded non-blocking `EngineEventHub`
//! - `RequestOrigin` propagation (remote turns follow desktop tool & project permissions)
//! - Atomic single-use remote approvals, exact `turnId` stop/steer, raster-only remote image staging
//! - Authoritative server-side queue control (`expectedRevision`, pause/resume, auto-dispatch)

use super::*;
use ollie_control_protocol::{
    validate_lower_only_mode, ActiveTurnSummary, MessageDeliveryStage, MessageSendReceipt,
    RemoteApprovalDecision, RemoteControlSettings, ThreadQueueState,
};
use ollie_core::{attachments::MAX_FILE_BYTES, QueueEntry};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::atomic::AtomicU64;
use tokio::sync::broadcast;

const EVENT_RING_CAPACITY: usize = 2048;
const EVENT_BROADCAST_CAPACITY: usize = 1024;

/// Distinguishes desktop-originated operations from authenticated mobile remote-device actions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestOrigin {
    Desktop,
    Remote { device_id: String },
}

impl RequestOrigin {
    pub fn is_remote(&self) -> bool {
        matches!(self, Self::Remote { .. })
    }
}

struct EventHubState {
    ring: VecDeque<(u64, EngineEvent)>,
    /// Live in-flight turn accumulator keyed by `turn_id` so mobile clients joining or
    /// reconnecting mid-turn receive complete accumulated text/reasoning/tools/plan immediately.
    live_turns: HashMap<String, TurnRecord>,
    /// Highest cursor folded into `live_turns`.
    live_cursor: u64,
}

impl EventHubState {
    fn new() -> Self {
        Self {
            ring: VecDeque::with_capacity(EVENT_RING_CAPACITY),
            live_turns: HashMap::new(),
            live_cursor: 0,
        }
    }

    fn apply_live_event(&mut self, seq: u64, event: &EngineEvent) {
        match event {
            EngineEvent::TurnStarted { turn } => {
                self.live_turns.insert(turn.turn_id.clone(), turn.clone());
                self.live_cursor = seq;
            }
            EngineEvent::TurnDelta {
                turn_id,
                text_delta,
                reasoning_delta,
                ..
            } => {
                if let Some(live) = self.live_turns.get_mut(turn_id) {
                    if let Some(text) = text_delta {
                        live.assistant_text.push_str(text);
                    }
                    if let Some(reasoning) = reasoning_delta {
                        live.reasoning_text.push_str(reasoning);
                    }
                    self.live_cursor = seq;
                }
            }
            EngineEvent::ToolCallUpdated {
                turn_id, tool_call, ..
            } => {
                if let Some(live) = self.live_turns.get_mut(turn_id) {
                    if let Some(existing) = live
                        .tool_calls
                        .iter_mut()
                        .find(|tc| tc.call_id == tool_call.call_id)
                    {
                        *existing = tool_call.clone();
                    } else {
                        live.tool_calls.push(tool_call.clone());
                    }
                    self.live_cursor = seq;
                }
            }
            EngineEvent::PlanUpdated {
                turn_id,
                plan_items,
                ..
            } => {
                if let Some(live) = self.live_turns.get_mut(turn_id) {
                    live.plan_items = plan_items.clone();
                    self.live_cursor = seq;
                }
            }
            EngineEvent::TurnMetadataUpdated {
                turn_id,
                model_id,
                reasoning_effort,
                inference_speed,
                ..
            } => {
                if let Some(live) = self.live_turns.get_mut(turn_id) {
                    if let Some(m) = model_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        if live.requested_model_id.is_none() && live.model_id.as_deref() != Some(m)
                        {
                            live.requested_model_id = Some(live.model_id.clone());
                        }
                        live.model_id = Some(m.to_owned());
                    }
                    if let Some(e) = reasoning_effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        live.reasoning_effort = Some(e.to_owned());
                    }
                    if let Some(s) = inference_speed
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        live.inference_speed = Some(s.to_owned());
                    }
                    self.live_cursor = seq;
                }
            }
            EngineEvent::TurnFinished { turn } => {
                if self.live_turns.remove(&turn.turn_id).is_some() {
                    self.live_cursor = seq;
                }
            }
            EngineEvent::TurnSteered { turn_id, note, .. } => {
                if let Some(live) = self.live_turns.get_mut(turn_id) {
                    live.steering_notes.push(note.clone());
                    self.live_cursor = seq;
                }
            }
            EngineEvent::TurnSaveFailed { failure } => {
                if self.live_turns.remove(&failure.turn.turn_id).is_some() {
                    self.live_cursor = seq;
                }
            }
            EngineEvent::ThreadDeleted { thread_id } => {
                let before = self.live_turns.len();
                self.live_turns.retain(|_, t| t.thread_id != *thread_id);
                if self.live_turns.len() != before {
                    self.live_cursor = seq;
                }
            }
            _ => {}
        }
    }
}

/// Non-blocking, bounded event fan-out hub with monotonic cursor, live running-turn
/// accumulator, and delta ring buffer. Never blocks `OllieEngine::emit` even when
/// mobile clients are slow or disconnected.
pub struct EngineEventHub {
    server_epoch: String,
    cursor: AtomicU64,
    state: Mutex<EventHubState>,
    tx: broadcast::Sender<(u64, EngineEvent)>,
}

impl Default for EngineEventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl EngineEventHub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        Self {
            server_epoch: new_id("epoch"),
            cursor: AtomicU64::new(0),
            state: Mutex::new(EventHubState::new()),
            tx,
        }
    }

    pub fn server_epoch(&self) -> &str {
        &self.server_epoch
    }

    pub fn current_cursor(&self) -> u64 {
        self.cursor.load(Ordering::SeqCst)
    }

    pub fn publish(&self, event: EngineEvent) -> u64 {
        let mut state = self.state.lock();
        let seq = self.cursor.fetch_add(1, Ordering::SeqCst) + 1;
        state.apply_live_event(seq, &event);
        if state.ring.len() >= EVENT_RING_CAPACITY {
            state.ring.pop_front();
        }
        state.ring.push_back((seq, event.clone()));
        // Non-blocking fan-out while holding `state` so `self.tx` delivers events in
        // strictly monotonic `seq` order across concurrent publishers; releasing early
        // would allow cursor inversions that cause mobile clients to drop `ThreadUpdated`.
        let _ = self.tx.send((seq, event));
        seq
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(u64, EngineEvent)> {
        self.tx.subscribe()
    }

    /// Overlay live in-flight streaming state onto a page of turns read from SQLite.
    /// Returns `(overlaid_turns, Some(live_cursor))` if any running/pending turn was overlaid
    /// so the remote control gateway can align its FIFO event stream before replying.
    pub fn overlay_live_turns_with_cursor(
        &self,
        mut turns: Vec<TurnRecord>,
    ) -> (Vec<TurnRecord>, Option<u64>) {
        let state = self.state.lock();
        if state.live_turns.is_empty() {
            return (turns, None);
        }
        let mut overlaid = false;
        for turn in &mut turns {
            if matches!(turn.status, TurnStatus::Running | TurnStatus::Pending) {
                if let Some(live) = state.live_turns.get(&turn.turn_id) {
                    let stored_steering = std::mem::take(&mut turn.steering_notes);
                    *turn = live.clone();
                    if stored_steering.len() > turn.steering_notes.len() {
                        turn.steering_notes = stored_steering;
                    }
                    overlaid = true;
                }
            }
        }
        let cursor = overlaid.then_some(state.live_cursor);
        (turns, cursor)
    }

    /// Return buffered events strictly after `last_cursor`, or `None` if `last_cursor` fell out
    /// of the ring buffer (meaning the client must perform a full `session.bootstrap` resync).
    pub fn replay_since(&self, last_cursor: u64) -> Option<Vec<(u64, EngineEvent)>> {
        let state = self.state.lock();
        let current = self.cursor.load(Ordering::SeqCst);
        if last_cursor > current {
            return None;
        }
        if last_cursor == current {
            return Some(Vec::new());
        }
        let earliest = state.ring.front().map(|(seq, _)| *seq).unwrap_or(current + 1);
        if last_cursor + 1 < earliest {
            return None;
        }
        Some(
            state
                .ring
                .iter()
                .filter(|(seq, _)| *seq > last_cursor)
                .cloned()
                .collect(),
        )
    }
}

/// Stable hash of an approval's visible target and detail preview to prevent stale-card races.
pub fn approval_preview_hash(approval: &ApprovalRequest) -> String {
    let payload = serde_json::json!({
        "approvalId": approval.approval_id,
        "turnId": approval.turn_id,
        "toolName": approval.tool_name,
        "targetSummary": approval.target_summary,
        "detail": approval.detail,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    hex::encode(Sha256::digest(&bytes))
}

impl OllieEngine {
    pub fn event_hub(&self) -> &Arc<EngineEventHub> {
        &self.event_hub
    }

    pub fn store_arc(&self) -> Arc<OllieStore> {
        Arc::clone(&self.store)
    }

    pub fn is_remote_control_enabled(&self) -> bool {
        self.remote_control_enabled.load(Ordering::SeqCst)
    }

    /// Synchronize desktop tray residence and AC/battery keep-awake policy with remote control state.
    pub fn sync_remote_control_power(&self, settings: &RemoteControlSettings) {
        self.remote_control_enabled
            .store(settings.enabled, Ordering::SeqCst);
        let on_battery = platform::power::on_battery();
        let (changed, active) = self.keep_awake.set_remote_control_policy(
            settings.enabled,
            settings.keep_awake_on_ac,
            settings.keep_awake_on_battery_when_busy,
            on_battery,
        );
        if changed {
            self.emit(EngineEvent::KeepAwakeChanged {
                active,
                mode: self.keep_awake.mode(),
            });
        }
        self.refresh_tray();
    }

    /// Identities of all currently connected desktop SSH sessions.
    pub fn connected_ssh_identities(&self) -> Vec<String> {
        self.connected_ssh_keys()
    }

    /// Summary of currently running `(thread_id, turn_id)` pairs.
    pub fn running_turn_summaries(&self) -> Vec<ActiveTurnSummary> {
        self.running_turns
            .lock()
            .iter()
            .map(|(thread_id, turn_id)| ActiveTurnSummary {
                thread_id: thread_id.clone(),
                turn_id: turn_id.clone(),
            })
            .collect()
    }

    /// List pending approvals with live in-memory preview payloads (e.g. inline diffs) overlaid.
    pub fn list_pending_approvals_with_previews(&self) -> OllieResult<Vec<ApprovalRequest>> {
        let mut pending_approvals = self.store.list_pending_approvals(None)?;
        let live = self.pending_approvals.lock();
        for approval in &mut pending_approvals {
            if let Some(preview) = live
                .get(&approval.approval_id)
                .and_then(|p| p.preview.as_ref())
            {
                approval.detail.clone_from(preview);
            }
        }
        Ok(pending_approvals)
    }

    fn validate_remote_mode(
        project: Option<&ProjectRecord>,
        agent_id: &str,
        current: AgentExecutionMode,
        requested: AgentExecutionMode,
        allow_elevation: bool,
    ) -> OllieResult<AgentExecutionMode> {
        if !allow_elevation {
            validate_lower_only_mode(current, requested)
                .map_err(|err| OllieError::PermissionDenied(err.message))?;
        }
        if project.and_then(|p| p.ssh.as_ref()).is_some()
            && agent_id != ollie_core::OLLIE_AGENT_ID
            && !matches!(
                requested,
                AgentExecutionMode::Plan | AgentExecutionMode::Supervised
            )
        {
            return Err(OllieError::PermissionDenied(
                "Remote SSH CLI threads cannot elevate execution mode above supervised".into(),
            ));
        }
        if let Some(max_mode) = project.and_then(|p| p.max_execution_mode) {
            if requested > max_mode {
                return Err(OllieError::PermissionDenied(format!(
                    "Cannot elevate execution mode to {:?} above project ceiling {:?}",
                    requested, max_mode
                )));
            }
        }
        Ok(requested)
    }

    /// Update thread configuration from a remote device, enforcing either desktop-parity
    /// project/SSH rules (`allow_elevation == true`) or the lower-only ratchet (`false`).
    #[allow(clippy::too_many_arguments)]
    pub fn update_thread_config_from_remote(
        &self,
        thread_id: &str,
        agent_id: Option<String>,
        model_id: Option<Option<String>>,
        reasoning_effort: Option<Option<String>>,
        inference_speed: Option<Option<String>>,
        execution_mode: Option<AgentExecutionMode>,
        allow_elevation: bool,
    ) -> OllieResult<ThreadRecord> {
        let current = self.store.get_thread(thread_id)?;
        let project = match current.project_id.as_deref() {
            Some(pid) => Some(self.store.get_project(pid)?),
            None => None,
        };
        let target_agent = agent_id.as_deref().unwrap_or(&current.active_agent_id);
        let validated_mode = match execution_mode {
            Some(requested) => Some(Self::validate_remote_mode(
                project.as_ref(),
                target_agent,
                current.execution_mode,
                requested,
                allow_elevation,
            )?),
            None => None,
        };
        self.update_thread(UpdateThreadInput {
            thread_id: thread_id.to_owned(),
            title: None,
            pinned: None,
            archived: None,
            active_agent_id: agent_id,
            active_model_id: model_id,
            reasoning_effort,
            inference_speed,
            execution_mode: validated_mode,
        })
    }

    /// Resolve an active approval from a remote device, verifying exact `turn_id` and
    /// `preview_hash` when supplied. Multi-scope decisions require `allow_elevation`.
    pub fn resolve_approval_from_remote(
        &self,
        device_id: &str,
        approval_id: &str,
        expected_turn_id: Option<&str>,
        preview_hash: Option<&str>,
        decision: RemoteApprovalDecision,
        allow_elevation: bool,
    ) -> OllieResult<ApprovalRequest> {
        if !allow_elevation && decision.requires_elevation() {
            return Err(OllieError::PermissionDenied(
                "Remote device is restricted to single-use approvals; enable permission elevation on Desktop".into(),
            ));
        }

        let stored = self
            .list_pending_approvals_with_previews()?
            .into_iter()
            .find(|a| a.approval_id == approval_id)
            .ok_or_else(|| OllieError::InvalidInput("approval is already resolved or expired".into()))?;

        if let Some(expected_turn) = expected_turn_id {
            if stored.turn_id != expected_turn {
                return Err(OllieError::InvalidInput(
                    "approval turn mismatch (stale card)".into(),
                ));
            }
        }
        if let Some(expected_hash) = preview_hash {
            if approval_preview_hash(&stored) != expected_hash {
                return Err(OllieError::InvalidInput(
                    "approval preview mismatch (stale card)".into(),
                ));
            }
        }
        let mapped = match decision {
            RemoteApprovalDecision::AllowOnce => ApprovalDecision::Allow,
            RemoteApprovalDecision::AllowTurn => ApprovalDecision::AllowTurn,
            RemoteApprovalDecision::AllowSession => ApprovalDecision::AllowSession,
            RemoteApprovalDecision::AllowAlways => ApprovalDecision::AllowAlways,
            RemoteApprovalDecision::Deny => ApprovalDecision::Deny,
        };
        let note = format!("remote:{device_id}");
        self.resolve_approval(approval_id, mapped, Some(&note))
    }

    /// Cancel an active turn only if the currently running turn on `thread_id` matches `expected_turn_id`.
    /// Also pauses any queued follow-ups for this thread (Desktop parity).
    pub fn cancel_turn_exact(&self, thread_id: &str, expected_turn_id: &str) -> OllieResult<()> {
        let active = self.running_turns.lock().get(thread_id).cloned();
        match active {
            Some(ref current) if current == expected_turn_id => self.cancel_turn(thread_id),
            Some(current) => Err(OllieError::InvalidInput(format!(
                "stale turn cancel: expected {expected_turn_id}, active {current}"
            ))),
            None => Err(OllieError::InvalidInput(
                "no active turn running on thread".into(),
            )),
        }
    }

    /// Steer an active turn only if `expected_turn_id` matches the active turn.
    pub async fn steer_turn_exact(
        &self,
        thread_id: &str,
        expected_turn_id: &str,
        note: String,
    ) -> OllieResult<()> {
        let active = self.running_turns.lock().get(thread_id).cloned();
        match active {
            Some(ref current) if current == expected_turn_id => {
                self.steer_active_turn(thread_id, expected_turn_id, note)
                    .await
            }
            Some(current) => Err(OllieError::InvalidInput(format!(
                "stale turn steer: expected {expected_turn_id}, active {current}"
            ))),
            None => Err(OllieError::InvalidInput(
                "no active turn running on thread".into(),
            )),
        }
    }

    /// Stage a raster image uploaded from a mobile device directly into `state/blobs`.
    /// Strictly sniffs magic bytes (`png`/`jpeg`/`webp`/`gif`) and enforces `MAX_FILE_BYTES`.
    pub fn stage_remote_image(&self, filename: &str, bytes: &[u8]) -> OllieResult<AttachmentRef> {
        if bytes.is_empty() || bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(OllieError::InvalidInput(
                "image attachment is empty or exceeds size limit".into(),
            ));
        }
        let mime = crate::attachments::sniff_raster_image_mime(bytes).ok_or_else(|| {
            OllieError::InvalidInput(
                "only valid PNG, JPEG, WebP, or GIF image uploads are permitted from mobile".into(),
            )
        })?;
        // Normalize extension if filename lacks a matching image extension.
        let safe_name = if filename
            .rsplit('.')
            .next()
            .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif"))
        {
            filename.to_owned()
        } else {
            let ext = match mime {
                "image/png" => "png",
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                "image/gif" => "gif",
                _ => "png",
            };
            format!("mobile_upload.{ext}")
        };
        self.store
            .stage_attachment_bytes(&self.paths.blobs_dir(), &safe_name, bytes)
    }

    pub(crate) fn emit_queue_updated(&self, state: &ThreadQueueState) {
        self.emit(EngineEvent::QueueUpdated {
            thread_id: state.thread_id.clone(),
            paused: state.paused,
            editing_by: state.editing_by.clone(),
            revision: state.revision,
            entries: state.entries.clone(),
        });
    }

    pub(crate) fn emit_thread_queue_state(&self, thread_id: &str) {
        if let Ok(state) = self.store.get_thread_queue_state(thread_id) {
            self.emit_queue_updated(&state);
        }
    }

    /// Authoritative queue state for a thread.
    pub fn thread_queue_state(&self, thread_id: &str) -> OllieResult<ThreadQueueState> {
        self.store.get_thread_queue_state(thread_id)
    }

    /// Desktop-side pause/resume synchronization into SQLite + live multi-device broadcast.
    pub fn set_message_queue_paused(
        self: &Arc<Self>,
        thread_id: &str,
        paused: bool,
    ) -> OllieResult<()> {
        if thread_id.starts_with("__draft__:") {
            return Ok(());
        }
        let state = self
            .store
            .set_thread_queue_paused(thread_id, paused, None)?;
        self.emit_queue_updated(&state);
        if !paused {
            self.spawn_next_queued_if_ready(thread_id);
        }
        Ok(())
    }

    pub fn pause_thread_queue(
        &self,
        thread_id: &str,
        expected_revision: Option<i64>,
    ) -> OllieResult<ThreadQueueState> {
        let state = self
            .store
            .set_thread_queue_paused(thread_id, true, expected_revision)?;
        self.emit_queue_updated(&state);
        Ok(state)
    }

    pub fn resume_thread_queue(
        self: &Arc<Self>,
        thread_id: &str,
        expected_revision: Option<i64>,
    ) -> OllieResult<ThreadQueueState> {
        let state = self
            .store
            .set_thread_queue_paused(thread_id, false, expected_revision)?;
        self.emit_queue_updated(&state);
        self.spawn_next_queued_if_ready(thread_id);
        Ok(state)
    }

    pub fn remove_queued_message_checked(
        self: &Arc<Self>,
        thread_id: &str,
        target_request_id: &str,
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        let was_head = self
            .store
            .get_thread_queue_state(thread_id)
            .ok()
            .and_then(|q| q.entries.first().map(|e| e.request_id.clone()))
            .as_deref()
            == Some(target_request_id);
        let state =
            self.store
                .remove_queued_checked(thread_id, target_request_id, expected_revision)?;
        self.emit_queue_updated(&state);
        if was_head && !state.paused && !state.entries.is_empty() {
            self.spawn_next_queued_if_ready(thread_id);
        }
        Ok(state)
    }

    /// Reorder queued messages on a thread after validating `expected_revision`.
    pub fn reorder_queued_messages_checked(
        &self,
        thread_id: &str,
        request_ids: Vec<String>,
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        let state =
            self.store
                .reorder_queued_checked(thread_id, &request_ids, expected_revision)?;
        self.emit_queue_updated(&state);
        Ok(state)
    }

    /// Directly steer the currently running turn using a specific queued message (Desktop parity).
    /// Returns `(steered_note, fresh_queue_state)` on success. On failure after marking the
    /// entry uncertain, pauses any remaining queue and bumps revision so all clients sync it.
    pub async fn steer_queued_message_checked(
        &self,
        thread_id: &str,
        target_request_id: &str,
        expected_turn_id: &str,
        expected_revision: i64,
    ) -> OllieResult<(String, ThreadQueueState)> {
        let current = self.store.get_thread_queue_state(thread_id)?;
        if current.revision != expected_revision {
            return Err(OllieError::InvalidInput(format!(
                "queue revision conflict: expected {expected_revision}, actual {}",
                current.revision
            )));
        }
        let Some(target) = current
            .entries
            .iter()
            .find(|e| e.request_id == target_request_id)
        else {
            return Err(OllieError::NotFound(
                "queued message not found or already dispatched".into(),
            ));
        };
        let note = target.input.prompt.trim().to_owned();
        if note.is_empty() || !target.input.attachments.is_empty() {
            return Err(OllieError::InvalidInput(
                "only text-only queued messages can steer the active turn".into(),
            ));
        }

        match self
            .steer_queued(thread_id, target_request_id, expected_turn_id)
            .await
        {
            Ok(()) => {
                let state = self.store.get_thread_queue_state(thread_id)?;
                Ok((note, state))
            }
            Err(err) => {
                let updated = self.store.get_thread_queue_state(thread_id).ok();
                let became_uncertain = updated
                    .as_ref()
                    .and_then(|q| q.entries.iter().find(|e| e.request_id == target_request_id))
                    .is_some_and(|e| e.uncertain);
                let turn_ended = self
                    .running_turns
                    .lock()
                    .get(thread_id)
                    .map(String::as_str)
                    != Some(expected_turn_id);
                if became_uncertain || turn_ended {
                    if let Ok(paused_state) = self.store.bump_thread_queue_revision(thread_id, true)
                    {
                        self.emit_queue_updated(&paused_state);
                    }
                }
                Err(err)
            }
        }
    }

    /// Edit the prompt and/or attachments of an existing non-uncertain queued message.
    pub fn replace_queued_message_checked(
        &self,
        thread_id: &str,
        target_request_id: &str,
        prompt: String,
        attachments: Vec<AttachmentRef>,
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        if prompt.trim().is_empty() && attachments.is_empty() {
            return Err(OllieError::InvalidInput(
                "queued message prompt cannot be empty".into(),
            ));
        }
        let current = self.store.get_thread_queue_state(thread_id)?;
        if current.revision != expected_revision {
            return Err(OllieError::InvalidInput(format!(
                "queue revision conflict: expected {expected_revision}, actual {}",
                current.revision
            )));
        }
        let mut entry = current
            .entries
            .into_iter()
            .find(|e| e.request_id == target_request_id)
            .ok_or_else(|| {
                OllieError::NotFound("queued message not found or already dispatched".into())
            })?;
        if entry.uncertain {
            return Err(OllieError::InvalidInput(
                "uncertain queued message cannot be edited".into(),
            ));
        }
        entry.input.prompt = prompt;
        entry.input.attachments = attachments;
        let state = self
            .store
            .replace_queued_checked(thread_id, &entry, expected_revision)?;
        self.emit_queue_updated(&state);
        Ok(state)
    }

    /// Update the head queued message to match the current thread & project settings/context
    /// while preserving the stricter execution mode (Desktop `applyCurrentQueueSettings` parity).
    pub fn apply_current_queue_settings_checked(
        &self,
        thread_id: &str,
        target_request_id: &str,
        expected_revision: i64,
    ) -> OllieResult<ThreadQueueState> {
        if self.running_turns.lock().contains_key(thread_id) {
            return Err(OllieError::InvalidInput(
                "cannot update head queue settings while a turn is running".into(),
            ));
        }
        let current = self.store.get_thread_queue_state(thread_id)?;
        if current.revision != expected_revision {
            return Err(OllieError::InvalidInput(format!(
                "queue revision conflict: expected {expected_revision}, actual {}",
                current.revision
            )));
        }
        if !current.paused {
            return Err(OllieError::InvalidInput(
                "pause the queue before updating the first message's settings".into(),
            ));
        }
        let mut head = current
            .entries
            .into_iter()
            .next()
            .filter(|e| e.request_id == target_request_id)
            .ok_or_else(|| {
                OllieError::NotFound("first queued message not found or changed".into())
            })?;
        if head.uncertain {
            return Err(OllieError::InvalidInput(
                "uncertain queued message cannot be updated".into(),
            ));
        }
        let thread = self.store.get_thread(thread_id)?;
        let project = match thread.project_id.as_deref() {
            Some(pid) => Some(self.store.get_project(pid)?),
            None => None,
        };
        let saved_mode = head.input.execution_mode.unwrap_or(thread.execution_mode);
        let clamped_mode = saved_mode
            .clamp_to_ceiling(Some(thread.execution_mode))
            .clamp_to_ceiling(project.as_ref().and_then(|p| p.max_execution_mode));
        let same_agent = head.input.agent_id.as_deref() == Some(thread.active_agent_id.as_str());
        head.history_epoch = thread.history_epoch;
        head.project_id = thread.project_id.clone();
        head.worktree_path = thread.worktree_path.clone();
        head.worktree_branch = thread.worktree_branch.clone();
        head.repo_root_path = project.as_ref().map(|p| p.repo_root_path.clone());
        head.worktree_policy = project.as_ref().map(|p| p.worktree_policy);
        head.default_branch = project.as_ref().and_then(|p| p.default_branch.clone());
        head.ssh_identity = project
            .as_ref()
            .and_then(|p| p.ssh.as_ref())
            .map(|s| s.identity.clone());
        head.input.agent_id = Some(thread.active_agent_id.clone());
        head.input.model_id = Some(thread.active_model_id.clone());
        head.input.reasoning_effort = Some(thread.reasoning_effort.clone());
        head.input.inference_speed = Some(thread.inference_speed.clone());
        head.input.execution_mode = Some(clamped_mode);
        head.input.auto_review = same_agent && head.input.auto_review;
        head.input.allow_project_read = false;
        head.input.project_read_version = None;
        head.input.tool_grants.clear();
        head.input.ollie_skill = None;
        self.apply_remote_builtin_project_grant(
            &mut head.input,
            &thread,
            project.as_ref(),
            clamped_mode,
        )?;
        let state = self
            .store
            .replace_queued_checked(thread_id, &head, expected_revision)?;
        self.emit_queue_updated(&state);
        Ok(state)
    }

    /// Submit a message from a remote mobile device:
    /// 1. Validates thread existence, SSH connectivity, `history_epoch`, and `execution_mode`
    ///    (respecting device `allow_elevation` and project ceiling), and aligns built-in Ollie
    ///    project access grants with Desktop.
    /// 2. Persists immediately to the authoritative queue (`pending_messages` + `revision` bump)
    ///    so the phone receives a durable `Persisted` receipt right away.
    /// 3. Asynchronously dispatches on the engine if the thread is idle and queue is unpaused.
    #[allow(clippy::too_many_arguments)]
    pub fn enqueue_remote_message(
        self: &Arc<Self>,
        device_id: &str,
        request_id: String,
        thread_id: String,
        prompt: String,
        attachments: Vec<AttachmentRef>,
        expected_history_epoch: Option<i64>,
        expected_queue_revision: Option<i64>,
        requested_mode: Option<AgentExecutionMode>,
        allow_elevation: bool,
    ) -> OllieResult<MessageSendReceipt> {
        if let Some(existing_turn_id) = self.store.queue_receipt(&thread_id, &request_id)? {
            let q = self.store.get_thread_queue_state(&thread_id)?;
            return Ok(MessageSendReceipt {
                request_id,
                thread_id,
                stage: MessageDeliveryStage::Completed,
                queue_revision: q.revision,
                turn_id: Some(existing_turn_id),
            });
        }

        if prompt.trim().is_empty() && attachments.is_empty() {
            return Err(OllieError::InvalidInput(
                "message prompt cannot be empty".into(),
            ));
        }

        let thread = self.store.get_thread(&thread_id)?;
        if let Some(expected_epoch) = expected_history_epoch {
            if thread.history_epoch != expected_epoch {
                return Err(OllieError::InvalidInput(format!(
                    "stale history epoch: expected {expected_epoch}, actual {}",
                    thread.history_epoch
                )));
            }
        }
        let project = match thread.project_id.as_deref() {
            Some(pid) => Some(self.store.get_project(pid)?),
            None => None,
        };
        if let Some(ssh) = project.as_ref().and_then(|p| p.ssh.as_ref()) {
            if !self.ssh_status(ssh) {
                return Err(OllieError::PermissionDenied(
                    "SSH project is disconnected on Desktop".into(),
                ));
            }
        }

        let effective_mode = match requested_mode {
            Some(req) => Self::validate_remote_mode(
                project.as_ref(),
                &thread.active_agent_id,
                thread.execution_mode,
                req,
                allow_elevation,
            )?,
            None => thread.execution_mode,
        }
        .clamp_to_ceiling(project.as_ref().and_then(|p| p.max_execution_mode));

        let mut input = ollie_control_protocol::build_remote_send_input(
            thread_id.clone(),
            prompt,
            attachments,
            Some(effective_mode),
        );
        input.agent_id = Some(thread.active_agent_id.clone());
        input.model_id = Some(thread.active_model_id.clone());
        input.reasoning_effort = Some(thread.reasoning_effort.clone());
        input.inference_speed = Some(thread.inference_speed.clone());
        self.apply_remote_builtin_project_grant(
            &mut input,
            &thread,
            project.as_ref(),
            effective_mode,
        )?;

        let entry = QueueEntry {
            request_id: request_id.clone(),
            input,
            history_epoch: thread.history_epoch,
            project_id: thread.project_id.clone(),
            worktree_path: thread.worktree_path.clone(),
            worktree_branch: thread.worktree_branch.clone(),
            repo_root_path: project.as_ref().map(|p| p.repo_root_path.clone()),
            worktree_policy: project.as_ref().map(|p| p.worktree_policy),
            default_branch: project.as_ref().and_then(|p| p.default_branch.clone()),
            ssh_identity: project
                .as_ref()
                .and_then(|p| p.ssh.as_ref())
                .map(|s| s.identity.clone()),
            uncertain: false,
        };

        let queue_state = self
            .store
            .enqueue_checked(&thread_id, &entry, expected_queue_revision)?;
        self.emit_queue_updated(&queue_state);

        // Keep desktop streaming flush cadence responsive (30–60 FPS instead of 250ms background
        // throttle) when a user is actively conversing from their phone.
        self.set_window_focused(true);

        let is_busy = self.running_turns.lock().contains_key(&thread_id)
            || self.pending_turn_saves.lock().contains_key(&thread_id)
            || self.dispatching_queue_threads.lock().contains(&thread_id)
            || queue_state.paused
            || queue_state.editing_by.is_some()
            || queue_state.entries.len() > 1;

        let stage = if is_busy {
            MessageDeliveryStage::Queued
        } else if self.spawn_remote_queued_head(&thread_id, device_id.to_owned()) {
            MessageDeliveryStage::Persisted
        } else {
            MessageDeliveryStage::Queued
        };

        Ok(MessageSendReceipt {
            request_id,
            thread_id,
            stage,
            queue_revision: queue_state.revision,
            turn_id: None,
        })
    }

    fn apply_remote_builtin_project_grant(
        &self,
        input: &mut SendMessageInput,
        thread: &ThreadRecord,
        project: Option<&ProjectRecord>,
        effective_mode: AgentExecutionMode,
    ) -> OllieResult<()> {
        if project.is_none() || !self.is_llm_agent(&thread.active_agent_id)? {
            return Ok(());
        }
        let Some(model_key) = thread
            .active_model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(());
        };
        if self
            .get_llm_config()?
            .resolve(model_key)
            .is_some_and(|(_, m)| m.tools)
        {
            input.allow_project_read = true;
            input.project_read_version = Some(if effective_mode == AgentExecutionMode::Plan {
                2
            } else {
                3
            });
        }
        Ok(())
    }

    pub(crate) fn spawn_next_queued_if_ready(self: &Arc<Self>, thread_id: &str) {
        if self.is_quitting()
            || self.running_turns.lock().contains_key(thread_id)
            || self.pending_turn_saves.lock().contains_key(thread_id)
            || self.dispatching_queue_threads.lock().contains(thread_id)
        {
            return;
        }
        let Ok(state) = self.store.get_thread_queue_state(thread_id) else {
            return;
        };
        if state.paused || state.editing_by.is_some() || state.entries.is_empty() {
            return;
        }
        // Only auto-dispatch if the head entry originated from remote control.
        let head_id = state.entries[0].request_id.clone();
        if let Ok(Some(req)) = self.store.get_remote_request(&head_id) {
            self.spawn_remote_queued_head(thread_id, req.device_id);
        }
    }

    fn spawn_remote_queued_head(self: &Arc<Self>, thread_id: &str, device_id: String) -> bool {
        if !self
            .dispatching_queue_threads
            .lock()
            .insert(thread_id.to_owned())
        {
            return false;
        }
        struct DispatchGuard {
            engine: Arc<OllieEngine>,
            thread_id: String,
        }
        impl Drop for DispatchGuard {
            fn drop(&mut self) {
                self.engine
                    .dispatching_queue_threads
                    .lock()
                    .remove(&self.thread_id);
            }
        }
        let engine = Arc::clone(self);
        let thread_id = thread_id.to_owned();
        tokio::spawn(async move {
            let guard = DispatchGuard {
                engine: Arc::clone(&engine),
                thread_id: thread_id.clone(),
            };
            let Ok(state) = engine.store.get_thread_queue_state(&thread_id) else {
                return;
            };
            if state.paused || state.editing_by.is_some() {
                return;
            }
            let Some(head) = state.entries.into_iter().next() else {
                return;
            };
            let req_id = head.request_id.clone();
            let res = engine
                .send_queued_message_with_origin(
                    &thread_id,
                    &req_id,
                    RequestOrigin::Remote { device_id },
                )
                .await;
            drop(guard);
            match res {
                Ok(turn) => {
                    let result_json = serde_json::json!({
                        "turnId": turn.turn_id,
                        "status": turn.status,
                    })
                    .to_string();
                    let _ = engine.store.complete_remote_request(
                        &req_id,
                        "completed",
                        Some(&result_json),
                        None,
                    );
                    engine.spawn_next_queued_if_ready(&thread_id);
                }
                Err(err) => {
                    if let Ok(paused_state) =
                        engine.store.set_thread_queue_paused(&thread_id, true, None)
                    {
                        engine.emit_queue_updated(&paused_state);
                    }
                    let _ = engine.store.complete_remote_request(
                        &req_id,
                        "failed",
                        None,
                        Some(&err.to_string()),
                    );
                }
            }
        });
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::keep_awake::KeepAwakeController;
    use tempfile::TempDir;

    struct NoopBridge;
    impl HostBridge for NoopBridge {
        fn emit_event(&self, _event: &EngineEvent) {}
        fn notify(&self, _title: &str, _body: &str) {}
        fn update_tray(&self, _: usize, _: usize, _: KeepAwakeMode, _: bool) {}
    }

    fn test_engine() -> (TempDir, Arc<OllieEngine>) {
        let tmp = TempDir::new().unwrap();
        let paths = OlliePaths::new(tmp.path().join("ollie-home"));
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open_in_memory().unwrap());
        let agents = Arc::new(AgentRuntime::new());
        let keep_awake = Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Auto));
        let engine = OllieEngine::new(paths, store, agents, keep_awake, Arc::new(NoopBridge));
        (tmp, engine)
    }

    #[test]
    fn remote_keep_awake_policy_stays_awake_on_ac_and_only_when_busy_on_battery() {
        let ctrl = KeepAwakeController::new_simulated(KeepAwakeMode::Auto);
        assert!(!ctrl.is_active());

        // Enable remote control on AC power -> awake even with 0 running turns
        ctrl.set_remote_control_policy(true, true, true, false);
        assert!(ctrl.is_active());

        // Switch to battery with 0 running turns and 0 pending gates -> sleep allowed
        ctrl.update_activity_and_power(0, 0, true);
        assert!(!ctrl.is_active());

        // Pending approval gate on battery -> keep awake!
        ctrl.update_activity_and_power(0, 1, true);
        assert!(ctrl.is_active());

        // Gate resolved on battery -> sleep allowed again
        ctrl.update_activity_and_power(0, 0, true);
        assert!(!ctrl.is_active());

        // KeepAwakeMode::Off overrides remote keep-awake
        ctrl.set_mode(KeepAwakeMode::Off);
        ctrl.update_activity_and_power(1, 1, false);
        assert!(!ctrl.is_active());
    }

    #[test]
    fn remote_config_update_enforces_elevation_flag_project_ceiling_and_speed() {
        let (tmp, engine) = test_engine();
        let repo_dir = tmp.path().join("repo-ceiling");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let project = engine
            .store
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "Capped".into(),
                    repo_root_path: repo_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some("codex".into()),
                    default_model_id: Some("gpt-5".into()),
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::AcceptEdits),
                    max_execution_mode: Some(AgentExecutionMode::AcceptEdits),
                    worktree_policy: Some(ollie_core::WorktreePolicy::default()),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();
        let thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id.clone()),
                title: Some("Ceiling Thread".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::AcceptEdits),
            })
            .unwrap();

        // Lowering AcceptEdits -> Supervised succeeds even when elevation is disabled
        let lowered = engine
            .update_thread_config_from_remote(
                &thread.thread_id,
                None,
                None,
                None,
                Some(Some("fast".into())),
                Some(AgentExecutionMode::Supervised),
                false,
            )
            .unwrap();
        assert_eq!(lowered.execution_mode, AgentExecutionMode::Supervised);
        assert_eq!(lowered.inference_speed.as_deref(), Some("fast"));

        // Raising Supervised -> AcceptEdits is denied when allow_elevation == false
        let err = engine
            .update_thread_config_from_remote(
                &thread.thread_id,
                None,
                None,
                None,
                None,
                Some(AgentExecutionMode::AcceptEdits),
                false,
            )
            .unwrap_err();
        assert!(matches!(err, OllieError::PermissionDenied(_)));

        // Raising Supervised -> AcceptEdits succeeds when allow_elevation == true
        let raised = engine
            .update_thread_config_from_remote(
                &thread.thread_id,
                None,
                None,
                None,
                None,
                Some(AgentExecutionMode::AcceptEdits),
                true,
            )
            .unwrap();
        assert_eq!(raised.execution_mode, AgentExecutionMode::AcceptEdits);

        // Raising above project max_execution_mode (AcceptEdits -> Auto) is STILL denied
        let capped_err = engine
            .update_thread_config_from_remote(
                &thread.thread_id,
                None,
                None,
                None,
                None,
                Some(AgentExecutionMode::Auto),
                true,
            )
            .unwrap_err();
        assert!(matches!(capped_err, OllieError::PermissionDenied(_)));
    }

    #[test]
    fn remote_image_staging_rejects_spoofed_non_raster_bytes_and_accepts_png() {
        let (_tmp, engine) = test_engine();
        assert!(engine
            .stage_remote_image("fake.png", b"#!/bin/sh\nrm -rf /")
            .is_err());

        // Minimal valid 1x1 PNG header + bytes
        let valid_png: Vec<u8> = vec![
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE,
        ];
        let staged = engine.stage_remote_image("photo.png", &valid_png).unwrap();
        assert_eq!(staged.mime_type, "image/png");
        assert!(staged.path.contains("blobs"));
    }

    #[test]
    fn event_hub_replays_deltas_and_signals_resync_when_ring_wraps() {
        let hub = EngineEventHub::new();
        for i in 0..5 {
            hub.publish(EngineEvent::PowerChanged {
                on_battery: i % 2 == 0,
            });
        }
        assert_eq!(hub.current_cursor(), 5);
        let delta = hub.replay_since(3).unwrap();
        assert_eq!(delta.len(), 2);
        assert_eq!(delta[0].0, 4);
        assert_eq!(delta[1].0, 5);

        // Overflow ring buffer beyond EVENT_RING_CAPACITY
        for _ in 0..(EVENT_RING_CAPACITY + 20) {
            hub.publish(EngineEvent::PowerChanged { on_battery: false });
        }
        assert!(hub.replay_since(1).is_none());
        assert!(hub.replay_since(hub.current_cursor() - 5).is_some());
    }

    #[test]
    fn event_hub_concurrent_publish_delivers_strictly_monotonic_cursors() {
        let hub = Arc::new(EngineEventHub::new());
        let mut rx = hub.subscribe();
        let threads = 4;
        let per_thread = 100;
        let mut handles = Vec::new();
        for t in 0..threads {
            let hub = Arc::clone(&hub);
            handles.push(std::thread::spawn(move || {
                for i in 0..per_thread {
                    hub.publish(EngineEvent::PowerChanged {
                        on_battery: (t + i) % 2 == 0,
                    });
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }

        let mut prev = 0u64;
        let mut count = 0usize;
        while let Ok((seq, _)) = rx.try_recv() {
            assert!(
                seq > prev,
                "broadcast stream must deliver strictly increasing cursors (prev={prev}, got={seq})"
            );
            prev = seq;
            count += 1;
        }
        assert_eq!(count, threads * per_thread);
        assert_eq!(prev, (threads * per_thread) as u64);
    }

    #[test]
    fn event_hub_overlays_live_streaming_turns_and_clears_on_finish() {
        use ollie_core::{ToolCallKind, ToolCallStatus};
        let hub = EngineEventHub::new();
        let initial_turn = TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: "turn-live-1".into(),
            thread_id: "thread-1".into(),
            seq: 1,
            agent_id: "codex".into(),
            model_id: None,
            requested_model_id: None,
            reasoning_effort: None,
            inference_speed: None,
            execution_mode: AgentExecutionMode::Supervised,
            prompt: "implement streaming".into(),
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
            context_mode: ollie_core::ContextExecutionMode::default(),
            started_at: now_rfc3339(),
            completed_at: None,
        };

        hub.publish(EngineEvent::TurnStarted {
            turn: initial_turn.clone(),
        });
        hub.publish(EngineEvent::TurnDelta {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-1".into(),
            text_delta: Some("Hello ".into()),
            reasoning_delta: Some("Thinking...".into()),
        });
        hub.publish(EngineEvent::TurnDelta {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-1".into(),
            text_delta: Some("mobile!".into()),
            reasoning_delta: None,
        });
        hub.publish(EngineEvent::ToolCallUpdated {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-1".into(),
            tool_call: ToolCallRecord {
                parent_call_id: None,
                call_id: "call-1".into(),
                name: "read_file".into(),
                kind: ToolCallKind::Read,
                input_summary: "service.rs".into(),
                output_preview: String::new(),
                status: ToolCallStatus::Running,
                started_at: now_rfc3339(),
                completed_at: None,
            },
        });
        hub.publish(EngineEvent::ToolCallUpdated {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-1".into(),
            tool_call: ToolCallRecord {
                parent_call_id: None,
                call_id: "call-1".into(),
                name: "read_file".into(),
                kind: ToolCallKind::Read,
                input_summary: "service.rs".into(),
                output_preview: "ok".into(),
                status: ToolCallStatus::Completed,
                started_at: now_rfc3339(),
                completed_at: Some(now_rfc3339()),
            },
        });
        let last_seq = hub.publish(EngineEvent::TurnMetadataUpdated {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-1".into(),
            model_id: Some("gpt-5".into()),
            reasoning_effort: Some("high".into()),
            inference_speed: None,
        });

        let (overlaid, cursor) = hub.overlay_live_turns_with_cursor(vec![initial_turn.clone()]);
        assert_eq!(cursor, Some(last_seq));
        assert_eq!(overlaid[0].assistant_text, "Hello mobile!");
        assert_eq!(overlaid[0].reasoning_text, "Thinking...");
        assert_eq!(overlaid[0].tool_calls.len(), 1);
        assert_eq!(overlaid[0].tool_calls[0].status, ToolCallStatus::Completed);
        assert_eq!(overlaid[0].model_id.as_deref(), Some("gpt-5"));
        assert_eq!(overlaid[0].requested_model_id, Some(None));
        let wire = serde_json::to_value(&overlaid[0]).unwrap();
        assert_eq!(wire["modelId"], "gpt-5");
        assert!(wire.get("requestedModelId").is_some_and(|v| v.is_null()));
        let roundtrip: TurnRecord = serde_json::from_value(wire).unwrap();
        assert_eq!(roundtrip.requested_model_id, Some(None));

        // Alias resolution (e.g. Claude "sonnet" -> "claude-sonnet-4-6") preserves the original alias
        // even across multiple metadata updates.
        let mut alias_turn = initial_turn.clone();
        alias_turn.turn_id = "turn-live-alias".into();
        alias_turn.agent_id = "claude".into();
        alias_turn.model_id = Some("sonnet".into());
        hub.publish(EngineEvent::TurnStarted {
            turn: alias_turn.clone(),
        });
        hub.publish(EngineEvent::TurnMetadataUpdated {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-alias".into(),
            model_id: Some("claude-sonnet-4-6".into()),
            reasoning_effort: None,
            inference_speed: None,
        });
        hub.publish(EngineEvent::TurnMetadataUpdated {
            thread_id: "thread-1".into(),
            turn_id: "turn-live-alias".into(),
            model_id: Some("claude-opus-4-6".into()),
            reasoning_effort: None,
            inference_speed: None,
        });
        let (alias_overlaid, _) = hub.overlay_live_turns_with_cursor(vec![alias_turn]);
        assert_eq!(alias_overlaid[0].model_id.as_deref(), Some("claude-opus-4-6"));
        assert_eq!(
            alias_overlaid[0].requested_model_id,
            Some(Some("sonnet".to_string()))
        );

        // Finishing the turn clears the live overlay entry.
        let mut finished = overlaid[0].clone();
        finished.status = TurnStatus::Completed;
        hub.publish(EngineEvent::TurnFinished { turn: finished });
        let (_, cursor_after) = hub.overlay_live_turns_with_cursor(vec![initial_turn]);
        assert_eq!(cursor_after, None);
    }

    #[test]
    fn remote_enqueue_grants_project_access_for_builtin_ollie_matching_desktop() {
        let (tmp, engine) = test_engine();
        let mut llm_config = ollie_core::LlmConfig::default();
        let provider = llm_config
            .providers
            .iter_mut()
            .find(|p| p.id == ollie_core::DEEPSEEK_PROVIDER_ID)
            .unwrap();
        provider.connected = true;
        provider.version = "v1".into();
        let tool_model_key = provider.model_key(&provider.models[0]);
        let mut no_tools_model = provider.models[0].clone();
        no_tools_model.id = "no-tools".into();
        no_tools_model.name = "No Tools".into();
        no_tools_model.tools = false;
        let no_tools_model_key = provider.model_key(&no_tools_model);
        provider.models.push(no_tools_model);
        llm_config.primary = tool_model_key.clone();
        engine.store.save_llm_config(&llm_config).unwrap();

        let repo_dir = tmp.path().join("repo-remote-ollie");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let project = engine
            .store
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "RemoteOllie".into(),
                    repo_root_path: repo_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                    default_model_id: Some(tool_model_key.clone()),
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Auto),
                    max_execution_mode: Some(AgentExecutionMode::Auto),
                    worktree_policy: Some(ollie_core::WorktreePolicy::SharedInPlace),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();

        // Pause each thread queue so enqueue_remote_message persists without spawning async turns.
        let auto_thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id.clone()),
                title: Some("Auto".into()),
                agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                model_id: Some(tool_model_key.clone()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();
        engine.pause_thread_queue(&auto_thread.thread_id, None).unwrap();
        engine
            .enqueue_remote_message(
                "dev-1",
                "req-auto".into(),
                auto_thread.thread_id.clone(),
                "inspect code".into(),
                vec![],
                None,
                None,
                None,
                false,
            )
            .unwrap();
        let auto_entry = engine
            .store
            .queued_message(&auto_thread.thread_id, "req-auto")
            .unwrap();
        assert!(auto_entry.input.allow_project_read);
        assert_eq!(auto_entry.input.project_read_version, Some(3));
        assert_eq!(
            auto_entry.input.model_id,
            Some(Some(tool_model_key.clone()))
        );

        // Lowering to Plan via requested_mode downgrades grant to read-only (v2).
        engine
            .enqueue_remote_message(
                "dev-1",
                "req-plan".into(),
                auto_thread.thread_id.clone(),
                "plan only".into(),
                vec![],
                None,
                None,
                Some(AgentExecutionMode::Plan),
                false,
            )
            .unwrap();
        let plan_entry = engine
            .store
            .get_thread_queue_state(&auto_thread.thread_id)
            .unwrap()
            .entries
            .into_iter()
            .find(|e| e.request_id == "req-plan")
            .unwrap();
        assert!(plan_entry.input.allow_project_read);
        assert_eq!(plan_entry.input.project_read_version, Some(2));

        // Thread with active_model_id explicitly cleared keeps input.model_id aligned with thread
        // (so queue validation does not reject it) and leaves allow_project_read false.
        let unset_model_thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id.clone()),
                title: Some("UnsetModel".into()),
                agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();
        engine
            .store
            .update_thread(UpdateThreadInput {
                thread_id: unset_model_thread.thread_id.clone(),
                title: None,
                pinned: None,
                archived: None,
                active_agent_id: None,
                active_model_id: Some(None),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: None,
            })
            .unwrap();
        engine
            .pause_thread_queue(&unset_model_thread.thread_id, None)
            .unwrap();
        engine
            .enqueue_remote_message(
                "dev-1",
                "req-default-model".into(),
                unset_model_thread.thread_id.clone(),
                "check".into(),
                vec![],
                None,
                None,
                None,
                false,
            )
            .unwrap();
        let default_entry = engine
            .store
            .queued_message(&unset_model_thread.thread_id, "req-default-model")
            .unwrap();
        assert!(!default_entry.input.allow_project_read);
        assert_eq!(default_entry.input.project_read_version, None);
        assert_eq!(default_entry.input.model_id, Some(None));

        // Model without tools keeps allow_project_read = false.
        let no_tools_thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id.clone()),
                title: Some("NoTools".into()),
                agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                model_id: Some(no_tools_model_key),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();
        engine
            .pause_thread_queue(&no_tools_thread.thread_id, None)
            .unwrap();
        engine
            .enqueue_remote_message(
                "dev-1",
                "req-no-tools".into(),
                no_tools_thread.thread_id.clone(),
                "chat".into(),
                vec![],
                None,
                None,
                None,
                false,
            )
            .unwrap();
        let no_tools_entry = engine
            .store
            .queued_message(&no_tools_thread.thread_id, "req-no-tools")
            .unwrap();
        assert!(!no_tools_entry.input.allow_project_read);
        assert_eq!(no_tools_entry.input.project_read_version, None);

        // Direct chat (no project) keeps allow_project_read = false.
        let direct_thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: None,
                title: Some("Direct".into()),
                agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                model_id: Some(tool_model_key),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();
        engine
            .pause_thread_queue(&direct_thread.thread_id, None)
            .unwrap();
        engine
            .enqueue_remote_message(
                "dev-1",
                "req-direct".into(),
                direct_thread.thread_id.clone(),
                "hello".into(),
                vec![],
                None,
                None,
                None,
                false,
            )
            .unwrap();
        let direct_entry = engine
            .store
            .queued_message(&direct_thread.thread_id, "req-direct")
            .unwrap();
        assert!(!direct_entry.input.allow_project_read);
        assert_eq!(direct_entry.input.project_read_version, None);

        // Non-builtin CLI agent keeps allow_project_read = false.
        let cli_thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id),
                title: Some("CLI".into()),
                agent_id: Some("codex".into()),
                model_id: Some("gpt-5".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Auto),
            })
            .unwrap();
        engine
            .pause_thread_queue(&cli_thread.thread_id, None)
            .unwrap();
        engine
            .enqueue_remote_message(
                "dev-1",
                "req-cli".into(),
                cli_thread.thread_id.clone(),
                "inspect".into(),
                vec![],
                None,
                None,
                None,
                false,
            )
            .unwrap();
        let cli_entry = engine
            .store
            .queued_message(&cli_thread.thread_id, "req-cli")
            .unwrap();
        assert!(!cli_entry.input.allow_project_read);
        assert_eq!(cli_entry.input.project_read_version, None);
    }

    #[tokio::test]
    async fn resolve_approval_from_remote_matches_in_memory_preview_hash_for_builtin_tools() {
        let (tmp, engine) = test_engine();
        let repo_dir = tmp.path().join("repo-builtin");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let project = engine
            .store
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "BuiltinPreview".into(),
                    repo_root_path: repo_dir.to_string_lossy().into_owned(),
                    default_agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                    default_model_id: Some("gpt-test".into()),
                    default_reasoning_effort: None,
                    default_inference_speed: None,
                    default_execution_mode: Some(AgentExecutionMode::Supervised),
                    max_execution_mode: None,
                    worktree_policy: Some(ollie_core::WorktreePolicy::default()),
                    system_prompt: None,
                },
                false,
                None,
            )
            .unwrap();
        let thread = engine
            .store
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id.clone()),
                title: Some("Builtin Approval".into()),
                agent_id: Some(ollie_core::OLLIE_AGENT_ID.into()),
                model_id: Some("gpt-test".into()),
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: Some(AgentExecutionMode::Supervised),
            })
            .unwrap();
        engine
            .store
            .create_turn(&TurnRecord {
                review_of_seq: None,
                handoff_from_agent_id: None,
                turn_id: "turn_builtin_preview".into(),
                thread_id: thread.thread_id.clone(),
                seq: 1,
                agent_id: ollie_core::OLLIE_AGENT_ID.into(),
                model_id: Some("gpt-test".into()),
                requested_model_id: None,
                reasoning_effort: None,
                inference_speed: None,
                execution_mode: AgentExecutionMode::Supervised,
                prompt: "edit file".into(),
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
        let gate = EnginePermissionGate::builtin(Arc::clone(&engine), AgentExecutionMode::Supervised);
        let prompt = ApprovalPrompt {
            thread_id: thread.thread_id.clone(),
            turn_id: "turn_builtin_preview".into(),
            agent_id: ollie_core::OLLIE_AGENT_ID.into(),
            tool_name: ollie_core::TOOL_EDIT_FILE.into(),
            risk_level: ollie_core::RiskLevel::Medium,
            target_summary: "src/main.rs".into(),
            detail: serde_json::json!({
                "ollieAction": "edit",
                "path": "src/main.rs",
                "diff": "@@ -1 +1 @@\n-old\n+new\n"
            }),
            options: vec![],
        };

        let pending_fut = gate.request_approval(prompt);
        tokio::pin!(pending_fut);
        tokio::select! {
            biased;
            _ = &mut pending_fut => panic!("builtin edit must wait for approval"),
            _ = tokio::task::yield_now() => {}
        }

        // SQLite row has redacted detail, whereas live preview overlay has full diff.
        let raw_db = engine.store.list_pending_approvals(None).unwrap();
        assert_eq!(raw_db.len(), 1);
        assert!(raw_db[0].detail.get("diff").is_none());

        let with_previews = engine.list_pending_approvals_with_previews().unwrap();
        assert_eq!(with_previews.len(), 1);
        assert!(with_previews[0].detail.get("diff").is_some());
        let expected_hash = approval_preview_hash(&with_previews[0]);
        assert_ne!(expected_hash, approval_preview_hash(&raw_db[0]));

        // Remote approval using the preview hash sent to mobile clients MUST succeed!
        let resolved = engine
            .resolve_approval_from_remote(
                "mobile-1",
                &with_previews[0].approval_id,
                Some("turn_builtin_preview"),
                Some(&expected_hash),
                RemoteApprovalDecision::AllowOnce,
                false,
            )
            .unwrap();
        assert_eq!(resolved.status, ApprovalStatus::Allowed);
        assert_eq!(pending_fut.await, ApprovalDecision::Allow);
    }
}

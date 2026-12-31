//! Batch high-frequency deltas before IPC while preserving exact step boundaries
//! for the Trajectory View. Approvals, completion and control events are never
//! delayed by a timer.
use super::*;
use ollie_core::{now_rfc3339, AssistantStepPhase, TrajectoryStep};
use std::collections::HashSet;
use tokio::time::{sleep_until, Instant};

#[derive(Default)]
struct Pending {
    text: String,
    reasoning: String,
    tools: HashMap<String, ToolCallRecord>,
    dirty: HashSet<String>,
}
impl Pending {
    fn has_updates(&self) -> bool {
        !self.text.is_empty() || !self.reasoning.is_empty() || !self.dirty.is_empty()
    }
    fn flush(&mut self, engine: &OllieEngine, thread: &str, turn: &str) {
        if !self.text.is_empty() || !self.reasoning.is_empty() {
            engine.emit(EngineEvent::TurnDelta {
                thread_id: thread.into(),
                turn_id: turn.into(),
                text_delta: (!self.text.is_empty()).then(|| std::mem::take(&mut self.text)),
                reasoning_delta: (!self.reasoning.is_empty())
                    .then(|| std::mem::take(&mut self.reasoning)),
            });
        }
        for id in self.dirty.drain() {
            if let Some(tool) = self.tools.get(&id) {
                engine.emit(EngineEvent::ToolCallUpdated {
                    thread_id: thread.into(),
                    turn_id: turn.into(),
                    tool_call: tool.clone(),
                });
            }
        }
    }
    fn tool_delta(&mut self, id: String, delta: &str) {
        if let Some(tc) = self.tools.get_mut(&id) {
            let mut end = delta
                .len()
                .min(4096usize.saturating_sub(tc.output_preview.len()));
            while !delta.is_char_boundary(end) {
                end -= 1;
            }
            if end > 0 {
                tc.output_preview.push_str(&delta[..end]);
                self.dirty.insert(id);
            }
        }
    }
}

struct TrajectoryRecorder {
    turn_id: String,
    steps: Vec<TrajectoryStep>,
    seen_tools: HashSet<String>,
    seq: usize,
}

impl TrajectoryRecorder {
    fn new(turn_id: &str, initial_steps: Vec<TrajectoryStep>) -> Self {
        let mut seen_tools = HashSet::new();
        for step in &initial_steps {
            if let TrajectoryStep::Tool { call_id } = step {
                seen_tools.insert(call_id.clone());
            }
        }
        Self {
            turn_id: turn_id.to_string(),
            steps: initial_steps,
            seen_tools,
            seq: 0,
        }
    }

    fn close_active_assistant(&mut self) {
        if let Some(TrajectoryStep::Assistant { completed_at, .. }) = self.steps.last_mut() {
            if completed_at.is_none() {
                *completed_at = Some(now_rfc3339());
            }
        }
    }

    fn push_assistant_delta(&mut self, phase: AssistantStepPhase, delta: &str) {
        if delta.is_empty() {
            return;
        }
        if let Some(TrajectoryStep::Assistant {
            phase: current_phase,
            text,
            completed_at,
            ..
        }) = self.steps.last_mut()
        {
            if *current_phase == phase && completed_at.is_none() {
                text.push_str(delta);
                return;
            }
        }
        self.close_active_assistant();
        self.seq += 1;
        let tag = match phase {
            AssistantStepPhase::Reasoning => "r",
            AssistantStepPhase::Text => "t",
        };
        self.steps.push(TrajectoryStep::Assistant {
            id: format!("{}:ast:{tag}:{}", self.turn_id, self.seq),
            phase,
            text: delta.to_string(),
            started_at: now_rfc3339(),
            completed_at: None,
        });
    }

    fn push_tool(&mut self, call_id: &str) {
        self.close_active_assistant();
        if self.seen_tools.insert(call_id.to_string()) {
            self.steps.push(TrajectoryStep::Tool {
                call_id: call_id.to_string(),
            });
        }
    }

    fn step_id(step: &TrajectoryStep) -> Option<&str> {
        match step {
            TrajectoryStep::System { id, .. }
            | TrajectoryStep::Context { id, .. }
            | TrajectoryStep::User { id, .. }
            | TrajectoryStep::Assistant { id, .. } => Some(id.as_str()),
            TrajectoryStep::ModelCall(mc) => Some(mc.id.as_str()),
            TrajectoryStep::Tool { .. } => None,
        }
    }

    fn push_step(&mut self, step: TrajectoryStep) {
        self.close_active_assistant();
        if let TrajectoryStep::Tool { ref call_id } = step {
            if !self.seen_tools.insert(call_id.clone()) {
                return;
            }
            self.steps.push(step);
            return;
        }
        if let Some(incoming_id) = Self::step_id(&step) {
            if let Some(existing) = self
                .steps
                .iter_mut()
                .rev()
                .find(|s| Self::step_id(s) == Some(incoming_id))
            {
                *existing = step;
                return;
            }
        }
        self.steps.push(step);
    }

    fn finish(mut self) -> Vec<TrajectoryStep> {
        self.close_active_assistant();
        self.steps.retain(|step| match step {
            TrajectoryStep::Assistant { text, .. } => !text.trim().is_empty(),
            _ => true,
        });
        self.steps
    }
}

impl OllieEngine {
    pub(super) async fn forward_events(
        &self,
        thread: &str,
        turn: &str,
        initial_steps: Vec<TrajectoryStep>,
        mut rx: mpsc::Receiver<AgentRuntimeEvent>,
    ) -> Vec<TrajectoryStep> {
        for step in &initial_steps {
            self.emit(EngineEvent::TrajectoryStepAdded {
                thread_id: thread.into(),
                turn_id: turn.into(),
                step: step.clone(),
            });
        }
        let mut recorder = TrajectoryRecorder::new(turn, initial_steps);
        let mut batch = Pending::default();
        let mut next = Instant::now();
        loop {
            let ev = tokio::select! {
                biased;
                _=self.scheduler.foregrounded.notified()=> {
                    next = Instant::now();
                    continue;
                },
                _=sleep_until(next),if batch.has_updates()=> {
                    batch.flush(self,thread,turn);
                    next=Instant::now()+self.scheduler.policy().interval;
                    continue;
                },
                event=rx.recv()=>match event {Some(ev)=>ev,None=>break},
            };
            match ev {
                AgentRuntimeEvent::TextDelta { delta } => {
                    if !batch.reasoning.is_empty() {
                        batch.flush(self, thread, turn);
                    }
                    recorder.push_assistant_delta(AssistantStepPhase::Text, &delta);
                    batch.text.push_str(&delta);
                }
                AgentRuntimeEvent::ReasoningDelta { delta } => {
                    if !batch.text.is_empty() {
                        batch.flush(self, thread, turn);
                    }
                    recorder.push_assistant_delta(AssistantStepPhase::Reasoning, &delta);
                    batch.reasoning.push_str(&delta);
                }
                AgentRuntimeEvent::ToolCallOutputDelta { call_id, delta, .. } => {
                    batch.tool_delta(call_id, &delta)
                }
                AgentRuntimeEvent::ToolCallStarted { tool_call } => {
                    // Flush pending model text/reasoning before starting a tool call
                    // so live trajectory ordering matches persisted chronological steps.
                    if !batch.text.is_empty() || !batch.reasoning.is_empty() {
                        batch.flush(self, thread, turn);
                    }
                    recorder.push_tool(&tool_call.call_id);
                    batch
                        .tools
                        .insert(tool_call.call_id.clone(), tool_call.clone());
                    self.emit(EngineEvent::ToolCallUpdated {
                        thread_id: thread.into(),
                        turn_id: turn.into(),
                        tool_call,
                    });
                }
                AgentRuntimeEvent::ToolCallCompleted { tool_call, .. } => {
                    if !batch.text.is_empty() || !batch.reasoning.is_empty() {
                        batch.flush(self, thread, turn);
                    }
                    recorder.push_tool(&tool_call.call_id);
                    batch.tools.remove(&tool_call.call_id);
                    batch.dirty.remove(&tool_call.call_id);
                    self.emit(EngineEvent::ToolCallUpdated {
                        thread_id: thread.into(),
                        turn_id: turn.into(),
                        tool_call,
                    });
                }
                AgentRuntimeEvent::PlanUpdated { plan_items } => {
                    self.emit(EngineEvent::PlanUpdated {
                        thread_id: thread.into(),
                        turn_id: turn.into(),
                        plan_items,
                    })
                }
                AgentRuntimeEvent::TrajectoryStep { step } => {
                    if !batch.text.is_empty() || !batch.reasoning.is_empty() {
                        batch.flush(self, thread, turn);
                    }
                    recorder.push_step(step.clone());
                    self.emit(EngineEvent::TrajectoryStepAdded {
                        thread_id: thread.into(),
                        turn_id: turn.into(),
                        step,
                    });
                }
                AgentRuntimeEvent::MetadataResolved {
                    model_id,
                    reasoning_effort,
                    inference_speed,
                } => self.emit(EngineEvent::TurnMetadataUpdated {
                    thread_id: thread.into(),
                    turn_id: turn.into(),
                    model_id,
                    reasoning_effort,
                    inference_speed,
                }),
                AgentRuntimeEvent::ModelsDiscovered { agent_id, models } => {
                    self.emit(EngineEvent::ModelsDiscovered { agent_id, models })
                }
                AgentRuntimeEvent::AttachmentNotice { message }
                | AgentRuntimeEvent::RateLimited { message, .. } => {
                    self.emit(EngineEvent::SystemNotice {
                        level: "warning".into(),
                        message,
                        meta: None,
                    })
                }
                // The durable session binding is recorded only on successful completion.
                AgentRuntimeEvent::SessionReady { .. } | AgentRuntimeEvent::UsageUpdated { .. } => {
                }
            }
            if batch.has_updates()
                && (Instant::now() >= next || batch.text.len() + batch.reasoning.len() >= 64 * 1024)
            {
                batch.flush(self, thread, turn);
                next = Instant::now() + self.scheduler.policy().interval;
            }
        }
        batch.flush(self, thread, turn);
        recorder.finish()
    }
}

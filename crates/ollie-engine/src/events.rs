//! Batch high-frequency deltas before IPC. Approvals, completion and control
//! events are never delayed by a timer.
use super::*;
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
impl OllieEngine {
    pub(super) async fn forward_events(
        &self,
        thread: &str,
        turn: &str,
        mut rx: mpsc::Receiver<AgentRuntimeEvent>,
    ) {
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
                AgentRuntimeEvent::TextDelta { delta } => batch.text.push_str(&delta),
                AgentRuntimeEvent::ReasoningDelta { delta } => batch.reasoning.push_str(&delta),
                AgentRuntimeEvent::ToolCallOutputDelta { call_id, delta, .. } => {
                    batch.tool_delta(call_id, &delta)
                }
                AgentRuntimeEvent::ToolCallStarted { tool_call } => {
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
    }
}

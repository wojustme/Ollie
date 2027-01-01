//! A single consumer advances one built-in turn. A control is bound to the
//! exact turn, never to the next message or to a different agent in the thread.
use crate::OllieEngine;
use ollie_agents::CancellationToken;
use ollie_core::{EngineEvent, OllieError, OllieResult};
use parking_lot::Mutex;
use std::sync::Arc;
use tokio::sync::Notify;

#[derive(Default)]
struct State {
    paused: bool,
    closed: bool,
    pending: Vec<String>,
    bytes: usize,
}

#[derive(Default)]
pub(crate) struct Control {
    state: Mutex<State>,
    resume: Notify,
}

fn stale() -> OllieError {
    OllieError::InvalidInput("本轮已结束或正在收尾。 / This turn has ended or is finishing.".into())
}

impl Control {
    // Recheck the condition while holding the lock after every wakeup. Only
    // the driver waits, so notify_one's stored permit covers an early resume.
    async fn ready<T>(
        &self,
        cancel: &CancellationToken,
        f: impl FnOnce(&mut State) -> T,
    ) -> Result<T, &'static str> {
        loop {
            if cancel.is_cancelled() {
                return Err("Cancelled");
            }
            {
                let mut state = self.state.lock();
                if !state.paused {
                    return Ok(f(&mut state));
                }
            }
            tokio::select! {
                _ = cancel.cancelled() => return Err("Cancelled"),
                _ = self.resume.notified() => {}
            }
        }
    }

    pub(super) async fn take_notes(
        &self,
        cancel: &CancellationToken,
        last: bool,
    ) -> Result<Vec<String>, &'static str> {
        self.ready(cancel, |state| {
            state.closed |= last;
            std::mem::take(&mut state.pending)
        })
        .await
    }

    // Serialize accepting the last note with committing a terminal response.
    pub(super) async fn finish(&self, cancel: &CancellationToken) -> Result<bool, &'static str> {
        self.ready(cancel, |state| {
            state.closed = state.pending.is_empty();
            state.closed
        })
        .await
    }

    pub(super) async fn current(&self, cancel: &CancellationToken) -> Result<bool, &'static str> {
        self.ready(cancel, |state| state.pending.is_empty()).await
    }

    pub(super) fn close(&self) {
        self.state.lock().closed = true;
    }
}

impl OllieEngine {
    fn ollie_control(&self, thread_id: &str, turn_id: &str) -> OllieResult<Arc<Control>> {
        if self.running_turns.lock().get(thread_id).map(String::as_str) != Some(turn_id) {
            return Err(stale());
        }
        self.llm
            .controls
            .lock()
            .get(turn_id)
            .cloned()
            .ok_or_else(stale)
    }

    pub fn get_ollie_paused(&self, thread_id: &str, turn_id: &str) -> bool {
        self.ollie_control(thread_id, turn_id)
            .is_ok_and(|control| control.state.lock().paused)
    }

    pub fn set_ollie_paused(
        &self,
        thread_id: &str,
        turn_id: &str,
        paused: bool,
    ) -> OllieResult<()> {
        let control = self.ollie_control(thread_id, turn_id)?;
        {
            let mut state = control.state.lock();
            if state.closed {
                return Err(stale());
            }
            state.paused = paused;
        }
        self.emit(EngineEvent::OlliePauseChanged {
            thread_id: thread_id.to_owned(),
            turn_id: turn_id.to_owned(),
            paused,
        });
        if !paused {
            control.resume.notify_one();
        }
        Ok(())
    }

    pub(crate) fn steer_ollie(
        &self,
        thread_id: &str,
        turn_id: &str,
        note: &str,
    ) -> OllieResult<()> {
        let control = self.ollie_control(thread_id, turn_id)?;
        let note = note.trim();
        let mut state = control.state.lock();
        if state.closed {
            return Err(stale());
        }
        if note.is_empty()
            || note.len() > 4096
            || note.contains('\0')
            || state.bytes + note.len() > 16384
            || state.pending.len() >= 16
        {
            return Err(OllieError::InvalidInput(
                "请缩短追加指令或另发消息。 / Shorten the instruction or send a new message."
                    .into(),
            ));
        }
        self.store.append_steering(turn_id, note)?;
        state.bytes += note.len();
        state.pending.push(note.to_owned());
        drop(state);
        self.emit(EngineEvent::TurnSteered {
            thread_id: thread_id.to_owned(),
            turn_id: turn_id.to_owned(),
            note: note.to_owned(),
        });
        Ok(())
    }
}

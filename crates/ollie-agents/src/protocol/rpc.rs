//! Shared stdio JSON-RPC request bookkeeping. Responses never wait on the UI or a tool gate.
use super::{transport, AgentError, STEER_CAPACITY};
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

pub(super) type Frame = Map<String, Value>;

/// A CLI returning the original ID would alias two independently editable conversations.
pub(super) fn fork_id(parent: &str, id: Option<&Value>) -> Result<String, AgentError> {
    id.and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty() && *id == id.trim() && *id != parent)
        .map(str::to_owned)
        .ok_or_else(|| AgentError::Protocol("CLI did not return a distinct fork ID".into()))
}

#[derive(Debug, Clone)]
pub(super) enum Failure {
    Remote { code: Option<i64>, message: String },
    Transport(String),
}

impl Failure {
    pub fn message(self) -> String {
        match self {
            Self::Remote { message, .. } | Self::Transport(message) => message,
        }
    }

    /// Only a definitive session miss can be safely retried via a new, replayed session.
    pub fn resume_error(self) -> AgentError {
        if let Self::Remote { code, message } = &self {
            let lower = message.to_ascii_lowercase();
            if matches!(code, Some(-32601 | -32002))
                || [
                    "session not found",
                    "thread not found",
                    "no rollout found",
                    "unknown session",
                    "unknown thread",
                    "session does not exist",
                    "thread does not exist",
                    "session expired",
                    "method not found",
                ]
                .iter()
                .any(|s| lower.contains(s))
            {
                return AgentError::ResumeUnavailable(self.message());
            }
        }
        AgentError::Protocol(self.message())
    }
}

impl From<Failure> for AgentError {
    fn from(e: Failure) -> Self {
        Self::Protocol(e.message())
    }
}

type Reply = Result<Value, Failure>;

enum Awaiting {
    Response(oneshot::Sender<Reply>),
    Steering {
        expected_turn: Option<String>,
        ack: oneshot::Sender<Result<(), String>>,
    },
}

impl Awaiting {
    fn resolve(self, reply: Reply) {
        match self {
            Self::Response(tx) => {
                let _ = tx.send(reply);
            }
            Self::Steering { expected_turn, ack } => {
                let result = reply.map_err(Failure::message).and_then(|frame| {
                    if let Some(turn) = expected_turn {
                        if frame.pointer("/result/turnId").and_then(Value::as_str) != Some(&turn) {
                            return Err("Codex did not confirm the requested turn ID".to_owned());
                        }
                    }
                    Ok(())
                });
                let _ = ack.send(result);
            }
        }
    }
}

pub(super) struct Rpc {
    writer: mpsc::Sender<String>,
    seq: AtomicU64,
    awaiting: Mutex<HashMap<u64, Awaiting>>,
}

impl Rpc {
    pub fn new(writer: mpsc::Sender<String>) -> Self {
        Self {
            writer,
            seq: AtomicU64::new(1),
            awaiting: Mutex::default(),
        }
    }

    pub fn send(&self, data: &Value) -> Result<(), Failure> {
        transport::enqueue(&self.writer, data.to_string()).map_err(Failure::Transport)
    }

    pub async fn writer_closed(&self) {
        self.writer.closed().await;
    }

    fn request(
        &self,
        method: &str,
        params: Value,
        waiter: Awaiting,
    ) -> Result<Pending<'_>, Failure> {
        let id = self.seq.fetch_add(1, Ordering::Relaxed);
        self.awaiting.lock().insert(id, waiter);
        // Move, rather than re-serialize, large ACP image and audio blocks.
        let mut frame = json!({"jsonrpc":"2.0", "id":id, "method":method});
        frame["params"] = params;
        if let Err(err) = self.send(&frame) {
            if let Some(waiter) = self.awaiting.lock().remove(&id) {
                waiter.resolve(Err(err.clone()));
            }
            return Err(err);
        }
        Ok(Pending { rpc: self, id })
    }

    pub fn begin(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(Pending<'_>, oneshot::Receiver<Reply>), Failure> {
        let (tx, rx) = oneshot::channel();
        Ok((self.request(method, params, Awaiting::Response(tx))?, rx))
    }

    pub async fn call(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        let (_pending, rx) = self.begin(method, params)?;
        let result = tokio::select! {
            biased;
            reply = tokio::time::timeout(timeout, rx) => reply,
            _ = self.writer_closed() => return Err(Failure::Transport("CLI stdin closed".into())),
        };
        match result {
            Ok(Ok(response)) => response,
            Ok(Err(_)) => Err(Failure::Transport(format!("CLI closed during '{method}'"))),
            Err(_) => Err(Failure::Transport(format!(
                "'{method}' timed out after {timeout:?}"
            ))),
        }
    }

    /// Non-blocking steering. The UI gets an acknowledgement only after the CLI responds.
    pub fn steer<'a>(
        &'a self,
        pending: &mut Vec<Pending<'a>>,
        method: &str,
        params: Value,
        turn: Option<&str>,
        ack: oneshot::Sender<Result<(), String>>,
    ) {
        // A responsive writer can outrun a slow CLI. Bound outstanding RPCs too,
        // and do not accumulate completed request guards for the whole turn.
        pending.retain(|p| self.awaiting.lock().contains_key(&p.id));
        if pending.len() >= STEER_CAPACITY {
            let _ = ack.send(Err("too many unacknowledged steering requests".into()));
            return;
        }
        // On a full or closed writer, request() resolves the ack immediately.
        if let Ok(guard) = self.request(
            method,
            params,
            Awaiting::Steering {
                expected_turn: turn.map(str::to_owned),
                ack,
            },
        ) {
            pending.push(guard);
        }
    }

    pub fn dispatch(&self, frame: Frame) -> Option<Frame> {
        if frame.contains_key("method") {
            return Some(frame);
        }
        let id = frame.get("id")?.as_u64()?;
        let waiter = self.awaiting.lock().remove(&id)?;
        let reply = if let Some(err) = frame.get("error") {
            Err(Failure::Remote {
                code: err.get("code").and_then(Value::as_i64),
                message: err
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| err.to_string()),
            })
        } else if frame.contains_key("result") {
            Ok(Value::Object(frame))
        } else {
            Err(Failure::Transport("Malformed JSON-RPC response".into()))
        };
        waiter.resolve(reply);
        None
    }

    pub fn fail_all(&self, message: &str) {
        for (_, waiter) in std::mem::take(&mut *self.awaiting.lock()) {
            waiter.resolve(Err(Failure::Transport(message.to_owned())));
        }
    }
}

/// Removing a request on drop also covers cancellation of an enclosing probe/turn future.
pub(super) struct Pending<'a> {
    rpc: &'a Rpc,
    id: u64,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Some(waiter) = self.rpc.awaiting.lock().remove(&self.id) {
            waiter.resolve(Err(Failure::Transport(
                "Turn ended before acknowledgement".into(),
            )));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn saturated_writer_fails_immediately_without_orphaned_requests() {
        let (writer, mut lines) = mpsc::channel(1);
        let rpc = Rpc::new(writer);
        rpc.send(&json!({"id":1})).unwrap();
        assert!(rpc
            .send(&json!({"id":2}))
            .unwrap_err()
            .message()
            .contains("full"));
        let (ack, rx) = oneshot::channel();
        let mut pending = Vec::new();
        rpc.steer(&mut pending, "turn/steer", json!({}), None, ack);
        assert!(rx.await.unwrap().unwrap_err().contains("full"));
        assert!(rpc.begin("turn/interrupt", json!({})).is_err());
        assert!(pending.is_empty() && rpc.awaiting.lock().is_empty());
        assert_eq!(lines.recv().await.unwrap(), r#"{"id":1}"#);
        drop(lines);
        assert!(rpc
            .send(&json!({}))
            .unwrap_err()
            .message()
            .contains("closed"));
    }

    #[tokio::test]
    async fn steering_guards_are_bounded_and_leave_space_for_cancellation() {
        let (writer, mut lines) = mpsc::channel(STEER_CAPACITY + 1);
        let rpc = Rpc::new(writer);
        let mut pending = Vec::new();
        let mut answers = Vec::new();
        for _ in 0..STEER_CAPACITY {
            let (ack, rx) = oneshot::channel();
            rpc.steer(&mut pending, "session/prompt", json!({}), None, ack);
            answers.push(rx);
        }
        let (ack, rx) = oneshot::channel();
        rpc.steer(&mut pending, "session/prompt", json!({}), None, ack);
        assert!(rx.await.unwrap().unwrap_err().contains("unacknowledged"));
        rpc.send(&json!({"method":"session/cancel"})).unwrap();
        let first: Value = serde_json::from_str(&lines.recv().await.unwrap()).unwrap();
        rpc.dispatch(serde_json::from_value(json!({"id": first["id"], "result":{}})).unwrap());
        assert_eq!(answers.remove(0).await.unwrap(), Ok(()));

        let (ack, rx) = oneshot::channel();
        rpc.steer(&mut pending, "session/prompt", json!({}), None, ack);
        assert_eq!(pending.len(), STEER_CAPACITY);
        assert_eq!(rpc.awaiting.lock().len(), STEER_CAPACITY);
        drop(pending);
        assert!(rx.await.unwrap().unwrap_err().contains("ended"));
        assert!(rpc.awaiting.lock().is_empty());
    }
}

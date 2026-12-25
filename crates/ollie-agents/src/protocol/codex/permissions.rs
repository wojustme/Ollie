//! Codex permission profiles enlarge the sandbox for the remainder of a turn.
//! Parse only scopes the host can present in full and return the exact approved
//! profile. Dropping an unknown restriction could silently widen a grant.
use super::{
    ActivityWatchdog, AgentExecutionMode, AgentTurnRequest, ApprovalDecision, ApprovalPrompt,
    CancellationToken, Frame, PermissionGate,
};
use ollie_core::RiskLevel;
use serde_json::{json, Value};
use std::path::{Component, Path};

pub(super) const METHOD: &str = "item/permissions/requestApproval";

fn known_fields<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Frame> {
    let obj = value.as_object()?;
    obj.keys()
        .all(|key| names.contains(&key.as_str()))
        .then_some(obj)
}

fn displayable(text: &str) -> bool {
    !text.trim().is_empty()
        && text.len() <= 4096
        && !text.chars().any(|ch| {
            ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn explicit_path(path: &str) -> bool {
    let p = Path::new(path);
    displayable(path)
        && p.is_absolute()
        && path == path.trim()
        && !path.contains(['*', '?'])
        && !p.components().any(|c| matches!(c, Component::ParentDir))
        && p.components()
            .filter(|c| matches!(c, Component::Normal(_)))
            .count()
            >= 2
        && !dirs::home_dir().is_some_and(|home| home.starts_with(p))
        && p != Path::new("/private/tmp")
}

// Support both legacy read/write arrays and current literal entries. Globs,
// symbolic roots and exclusions require a richer preview than a list of paths.
fn describe(params: &Value) -> Option<Value> {
    let cwd = params["cwd"].as_str().filter(|v| displayable(v))?;
    let environment = params["environmentId"].as_str();
    if !params["environmentId"].is_null() && !environment.is_some_and(displayable) {
        return None;
    }
    let profile = &params["permissions"];
    known_fields(profile, &["network", "fileSystem"])?;
    let network = &profile["network"];
    let enabled = if network.is_null() {
        false
    } else {
        known_fields(network, &["enabled"])?
            .get("enabled")?
            .as_bool()?
    };
    let mut read = Vec::new();
    let mut write = Vec::new();
    let fs = &profile["fileSystem"];
    if !fs.is_null() {
        known_fields(fs, &["read", "write", "entries", "globScanMaxDepth"])?;
        if !fs["globScanMaxDepth"].is_null() {
            return None;
        }
        for key in ["read", "write", "entries"] {
            if fs[key].is_null() {
                continue;
            }
            for entry in fs[key].as_array()? {
                if read.len() + write.len() >= 32 {
                    return None;
                }
                let (access, path) = if key == "entries" {
                    known_fields(entry, &["path", "access"])?;
                    let target = &entry["path"];
                    known_fields(target, &["type", "path"])?;
                    if target["type"] != "path" {
                        return None;
                    }
                    (entry["access"].as_str()?, target["path"].as_str()?)
                } else {
                    (key, entry.as_str()?)
                };
                if !explicit_path(path) {
                    return None;
                }
                match access {
                    "read" => read.push(path),
                    "write" => write.push(path),
                    _ => return None,
                }
            }
        }
    }
    if !enabled && read.is_empty() && write.is_empty() {
        return None;
    }
    let reason = params["reason"]
        .as_str()
        .filter(|reason| reason.len() <= 4096);
    Some(json!({
        "cwd":cwd, "environmentId":environment, "reason":reason, "scope":"turn",
        "read":read, "write":write, "network":enabled, "permissions":profile
    }))
}

pub(super) fn denied() -> Value {
    json!({"permissions":{}, "scope":"turn"})
}

pub(super) async fn response(
    params: Option<&Value>,
    (thread_id, turn_id): (&str, &str),
    request: &AgentTurnRequest,
    gate: &dyn PermissionGate,
    watchdog: &ActivityWatchdog,
    cancel: &CancellationToken,
) -> Value {
    let deny = denied();
    let Some(params) = params else {
        return deny;
    };
    if request.execution_mode == AgentExecutionMode::Plan
        || request.is_peer_review()
        || params["threadId"] != thread_id
        || params["turnId"] != turn_id
        || !params["itemId"].as_str().is_some_and(displayable)
    {
        return deny;
    }
    let Some(detail) = describe(params) else {
        return deny;
    };
    let prompt = ApprovalPrompt {
        thread_id: request.thread_id.clone(),
        turn_id: request.turn_id.clone(),
        agent_id: request.agent_id.clone(),
        tool_name: METHOD.into(),
        risk_level: RiskLevel::High,
        target_summary: "Additional sandbox permissions for the current turn".into(),
        detail,
        options: vec![],
    };
    let _pause = watchdog.pause_guard();
    let decision = tokio::select! {
        biased;
        _ = cancel.cancelled() => ApprovalDecision::Deny,
        decision = gate.request_turn_permissions(prompt) => decision,
    };
    if decision == ApprovalDecision::Allow && !cancel.is_cancelled() {
        json!({"permissions":params["permissions"], "scope":"turn"})
    } else {
        deny
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AutoAllowPermissionGate, ContextBlock};
    use std::time::Duration;

    struct Interactive;

    #[async_trait::async_trait]
    impl PermissionGate for Interactive {
        async fn request_approval(&self, _: ApprovalPrompt) -> ApprovalDecision {
            panic!("no generic approvals")
        }
        async fn request_turn_permissions(&self, _: ApprovalPrompt) -> ApprovalDecision {
            ApprovalDecision::Allow
        }
    }

    #[tokio::test]
    async fn extra_permissions_never_inherit_auto_or_bypass_plan_review_or_cancellation() {
        let mut request = AgentTurnRequest::new("local", "local-turn", "codex", ".", "test");
        let params = json!({
            "threadId":"thread", "turnId":"turn", "itemId":"item", "cwd":"/repo",
            "permissions":{"network":{"enabled":true}}
        });
        let ids = ("thread", "turn");
        let watchdog = ActivityWatchdog::new(Duration::from_secs(10));
        let cancel = CancellationToken::new();
        let ask = async |req: &AgentTurnRequest, gate: &dyn PermissionGate| {
            response(Some(&params), ids, req, gate, &watchdog, &cancel).await
        };
        let allow = json!({"permissions":{"network":{"enabled":true}}, "scope":"turn"});
        assert_eq!(ask(&request, &Interactive).await, allow);
        assert_eq!(ask(&request, &AutoAllowPermissionGate).await, denied());
        request.execution_mode = AgentExecutionMode::Plan;
        assert_eq!(ask(&request, &Interactive).await, denied());
        request.execution_mode = AgentExecutionMode::Supervised;
        request.context_blocks.push(ContextBlock {
            id: "review".into(),
            kind: "peer_review".into(),
            content: String::new(),
        });
        assert_eq!(ask(&request, &Interactive).await, denied());
        request.context_blocks.clear();
        cancel.cancel();
        assert_eq!(ask(&request, &Interactive).await, denied());
    }
}

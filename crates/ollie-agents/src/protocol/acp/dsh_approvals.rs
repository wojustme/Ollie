//! DSH sends only a toolCallId with a permission request. The preceding
//! tool_call carries the actual tool name and input. Keep those arguments
//! only for live calls in this prompt, separate from the tool history.
use super::{classify_risk_level, ApprovalPrompt, Frame, TurnAccumulator};
use crate::protocol::truncate_text;
use ollie_core::RiskLevel;
use serde_json::Value;
use std::{collections::HashMap, path::Path};

pub(super) struct Calls<'a> {
    session: &'a str,
    active: HashMap<String, Value>,
}

impl<'a> Calls<'a> {
    pub(super) fn new(session: &'a str) -> Self {
        Self {
            session,
            active: HashMap::new(),
        }
    }

    pub(super) fn started(&mut self, line: &Frame, id: &str, acc: &TurnAccumulator) {
        // A reused ID is ambiguous even after the original call has finished.
        if acc.tools.contains_key(id) {
            self.finished(id);
            return;
        }
        let Some(params) = line.get("params") else {
            return;
        };
        let update = &params["update"];
        if line.get("method").and_then(Value::as_str) == Some("session/update")
            && params["sessionId"] == self.session
            && update["sessionUpdate"] == "tool_call"
            && !id.trim().is_empty()
            && update["toolCallId"] == id
            && update["title"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
            && update["rawInput"].is_object()
        {
            self.active.insert(id.to_owned(), update.clone());
        }
    }

    pub(super) fn finished(&mut self, id: &str) {
        self.active.remove(id);
    }

    pub(super) fn describe(&self, prompt: &mut ApprovalPrompt, workspace: &Path) {
        let call = &prompt.detail["toolCall"];
        // Only fill a bare DSH reference. Preserve any self-contained request.
        if prompt.detail["sessionId"] != self.session
            || !call.as_object().is_some_and(|obj| obj.len() == 1)
        {
            return;
        }
        let Some(update) = call["toolCallId"]
            .as_str()
            .and_then(|id| self.active.get(id))
        else {
            return;
        };
        let Some(name) = update["title"].as_str() else {
            return;
        };
        let input = &update["rawInput"];
        let target = match name {
            "bash" | "pwsh" => input["command"].as_str().map(|command| {
                let cwd = input["workdir"]
                    .as_str()
                    .map(|dir| workspace.join(dir))
                    .unwrap_or_else(|| workspace.to_owned());
                format!("{} · {}", cwd.display(), truncate_text(command, 1024))
            }),
            "web_fetch" => input["url"].as_str().map(str::to_owned),
            "web_search" => input.get("queries").map(Value::to_string),
            "grep" | "glob" => input["path"].as_str().map(str::to_owned),
            "working_directory" => input["cd"].as_str().map(str::to_owned),
            _ => input["file_path"].as_str().map(str::to_owned),
        };
        let mut summary = target.unwrap_or_else(|| prompt.target_summary.clone());
        let sandbox = input["sandbox_permissions"].as_str();
        if let Some(mode) = sandbox {
            summary.push_str(" · ");
            summary.push_str(mode);
        }
        prompt.risk_level = if sandbox == Some("danger-full-access") || name == "pwsh" {
            RiskLevel::High
        } else {
            classify_risk_level(name, &summary)
        };
        prompt.tool_name = name.to_owned();
        prompt.target_summary = summary;
        prompt.detail["toolCall"]["title"] = update["title"].clone();
        prompt.detail["toolCall"]["rawInput"] = input.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn start(calls: &mut Calls<'_>, acc: &mut TurnAccumulator, id: &str, name: &str, input: Value) {
        let line = json!({"method":"session/update", "params":{"sessionId":"s","update":{
            "sessionUpdate":"tool_call", "toolCallId":id, "title":name,
            "kind":"other", "status":"in_progress", "rawInput":input
        }}});
        calls.started(line.as_object().unwrap(), id, acc);
        acc.record_tool_started(id.into(), "other".into(), name.into());
    }

    fn describe(calls: &Calls<'_>, session: &str, id: &str) -> ApprovalPrompt {
        let mut prompt = ApprovalPrompt {
            thread_id: "thread".into(),
            turn_id: "turn".into(),
            agent_id: "dsh".into(),
            tool_name: "session/request_permission".into(),
            risk_level: RiskLevel::Medium,
            target_summary: "Tool execution".into(),
            options: vec![],
            detail: json!({"sessionId":session,"toolCall":{"toolCallId":id},"options":[]}),
        };
        calls.describe(&mut prompt, Path::new("repo"));
        prompt
    }

    #[test]
    fn dsh_matches_live_calls_by_id_and_preserves_raw_input() {
        let mut calls = Calls::new("s");
        let mut acc = TurnAccumulator::default();
        let input = json!({"command":"npm test","workdir":"app","sandbox_permissions":"workspace-write","justification":"test"});
        start(&mut calls, &mut acc, "a", "bash", input.clone());
        start(
            &mut calls,
            &mut acc,
            "b",
            "web_fetch",
            json!({"url":"https://example.org/"}),
        );
        let prompt = describe(&calls, "s", "a");
        assert_eq!(prompt.tool_name, "bash");
        assert_eq!(prompt.risk_level, RiskLevel::High);
        assert_eq!(prompt.detail["toolCall"]["rawInput"], input);
        assert_eq!(prompt.detail["options"], json!([]));
        assert!(prompt
            .target_summary
            .contains(&Path::new("repo").join("app").display().to_string()));
        assert!(prompt.target_summary.contains("npm test · workspace-write"));
        assert_eq!(
            describe(&calls, "s", "b").target_summary,
            "https://example.org/"
        );
    }

    #[test]
    fn dsh_does_not_guess_ambiguous_missing_or_completed_calls() {
        let mut calls = Calls::new("s");
        let mut acc = TurnAccumulator::default();
        start(
            &mut calls,
            &mut acc,
            "a",
            "bash",
            json!({"command":"first"}),
        );
        assert_eq!(
            describe(&calls, "wrong", "a").target_summary,
            "Tool execution"
        );
        assert_eq!(
            describe(&calls, "s", "other").target_summary,
            "Tool execution"
        );
        start(
            &mut calls,
            &mut acc,
            "a",
            "bash",
            json!({"command":"second"}),
        );
        assert_eq!(describe(&calls, "s", "a").target_summary, "Tool execution");
        start(
            &mut calls,
            &mut acc,
            "b",
            "write",
            json!({"file_path":"file"}),
        );
        calls.finished("b");
        assert_eq!(describe(&calls, "s", "b").target_summary, "Tool execution");
    }
}

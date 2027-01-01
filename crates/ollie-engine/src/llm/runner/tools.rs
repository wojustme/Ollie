//! One-turn project tools. Only the model receives file contents; the durable
//! tool card contains an access receipt, not a second copy of the file.
mod edit;
mod external;
mod git;
mod mcp;
mod parallel;
pub(super) mod prototype;
mod web;
pub(crate) use external::External;
mod shell;
use ollie_agents::{
    protocol::{ApprovalPrompt, PermissionGate},
    AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome, AgentTurnRequest, CancellationToken,
};
use ollie_core::{
    is_mcp_meta_tool, is_workspace_action_tool, is_workspace_read_tool, now_rfc3339,
    ApprovalDecision, PlanItem, PlanItemStatus, RiskLevel, ToolCallKind, ToolCallRecord,
    ToolCallStatus, TOOL_COMPUTER_BATCH, TOOL_COMPUTER_PREFIX, TOOL_CREATE_FILE, TOOL_DELETE_FILE,
    TOOL_EDIT_FILE, TOOL_GIT_DIFF, TOOL_GIT_STATUS, TOOL_LIST_FILES, TOOL_LIST_PROTOTYPES,
    TOOL_PARALLEL_TASKS, TOOL_PATCH_PROTOTYPE, TOOL_PUBLISH_PROTOTYPE, TOOL_READ_FILE,
    TOOL_READ_PROTOTYPE, TOOL_RUN_COMMAND, TOOL_SEARCH_TEXT, TOOL_UPDATE_PLAN, TOOL_WEB_SEARCH,
};
use ollie_workspace::files::{
    check_path, generated_directory, list_filtered, read_lines_filtered, search_text_filtered,
    MAX_QUERY_BYTES,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

const MAX_RESULT: usize = 16 * 1024;
const TRUNCATED: &str = "\n[truncated]";
const INVALID: &str = "Invalid tool name or arguments.";
const UNAVAILABLE: &str = "Path unavailable or not permitted.";

pub(super) fn definitions(actions: bool) -> Value {
    let mut definitions = json!([
        {"type":"function","function":{
            "name":TOOL_LIST_FILES,
            "description":"List one directory. Provide a non-empty query to recursively search file paths. Use an empty path for the project root.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"query":{"type":"string"}
            },"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":TOOL_READ_FILE,
            "description":"Read numbered UTF-8 lines from a project-relative path. Optional one-based line numbers are inclusive. Use startLine to continue a truncated result. Scans up to 32 MiB.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"startLine":{"type":"integer","minimum":1},"endLine":{"type":"integer","minimum":1}
            },"required":["path"],"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":TOOL_SEARCH_TEXT,
            "description":"Find a case-sensitive literal in project text. Optional path is a file or recursive directory (default root). Returns path:line: snippet. Narrow the path if truncated. Query up to 256 UTF-8 bytes.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"query":{"type":"string","minLength":1,"maxLength":MAX_QUERY_BYTES}
            },"required":["query"],"additionalProperties":false}
        }}
    ]);
    definitions
        .as_array_mut()
        .unwrap()
        .append(git::definitions().as_array_mut().unwrap());
    if actions {
        let list = definitions.as_array_mut().unwrap();
        list.append(edit::definitions().as_array_mut().unwrap());
        list.append(shell::definitions().as_array_mut().unwrap());
    }
    definitions
}

pub(super) fn plan_definition() -> Value {
    json!({"type":"function","function":{
        "name":TOOL_UPDATE_PLAN,
        "description":"Publish the current concise task checklist. Replace the full list after progress. At most one item in progress. Provide actions, never private reasoning.",
        "parameters":{"type":"object","properties":{"steps":{"type":"array","minItems":1,"maxItems":12,
            "items":{"type":"object","properties":{"title":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","completed"]}},
                "required":["title","status"],"additionalProperties":false}
        }},"required":["steps"],"additionalProperties":false}
    }})
}

pub(super) fn needs_actions(name: &str) -> bool {
    is_workspace_action_tool(name)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    title: String,
    status: PlanItemStatus,
}

fn parse_plan(args: &str) -> Result<Vec<PlanItem>, String> {
    let plan: Plan = serde_json::from_str(args).map_err(|_| INVALID)?;
    if !args.trim_start().starts_with('{')
        || !(1..=12).contains(&plan.steps.len())
        || plan
            .steps
            .iter()
            .filter(|s| s.status == PlanItemStatus::InProgress)
            .count()
            > 1
        || plan.steps.iter().any(|s| {
            s.title.trim().is_empty()
                || s.title.chars().any(char::is_control)
                || s.title.chars().count() > 160
        })
    {
        return Err(INVALID.into());
    }
    Ok(plan
        .steps
        .into_iter()
        .enumerate()
        .map(|(i, s)| PlanItem {
            id: format!("step-{}", i + 1),
            title: s.title,
            status: s.status,
        })
        .collect())
}

#[derive(Default, Clone)]
pub(super) struct Call {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

impl Call {
    pub fn message(&self) -> Value {
        json!({"type":"function","id":self.id,"function":{"name":self.name,"arguments":self.arguments}})
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    #[serde(default)]
    path: String,
    #[serde(default)]
    query: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Read {
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
}

enum Operation {
    List(List),
    Read(Read),
    Search(List),
    Git(git::Git),
}

struct Output {
    content: String,
    receipt: String,
    image: Option<String>,
    files_read: Vec<String>,
}

fn allowed(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let name = lower.as_str();
    !generated_directory(name)
        && !name.starts_with(".env")
        && !name.starts_with("id_rsa")
        && !name.starts_with("id_ed25519")
        && !name.starts_with("id_ecdsa")
        && !name.starts_with("id_dsa")
        && !name.starts_with("credentials.")
        && !name.starts_with("secrets.")
        && !matches!(
            name,
            ".git"
                | ".ssh"
                | ".aws"
                | ".ollie"
                | ".azure"
                | ".kube"
                | ".gnupg"
                | ".docker"
                | ".npmrc"
                | ".pypirc"
                | ".netrc"
                | "_netrc"
                | ".git-credentials"
                | ".pgpass"
                | ".authinfo"
                | ".htpasswd"
                | ".password-store"
                | "auth.json"
                | "credentials"
                | "secrets"
                | "application_default_credentials.json"
        )
        && ![".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx", ".keystore"]
            .iter()
            .any(|ext| name.ends_with(ext))
        && !(cfg!(windows) && name.contains('~'))
}

impl Operation {
    fn parse(call: &Call) -> Result<Self, &'static str> {
        // Serde also accepts positional arrays for structs. Tool arguments
        // must be the named object advertised in the model schema.
        if !call.arguments.trim_start().starts_with('{') {
            return Err(INVALID);
        }
        match call.name.as_str() {
            TOOL_LIST_FILES | TOOL_SEARCH_TEXT => {
                let mut args: List = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
                if args.path == "." {
                    args.path.clear();
                }
                check_path(&args.path, true).map_err(|_| UNAVAILABLE)?;
                if call.name == TOOL_LIST_FILES {
                    Ok(Self::List(args))
                } else if args.query.trim().is_empty()
                    || args.query.len() > MAX_QUERY_BYTES
                    || args.query.contains(['\r', '\n', '\0'])
                {
                    Err(INVALID)
                } else {
                    Ok(Self::Search(args))
                }
            }
            TOOL_READ_FILE => {
                let args: Read = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
                check_path(&args.path, false).map_err(|_| UNAVAILABLE)?;
                let start = args.start_line.unwrap_or(1);
                if start == 0 || args.end_line.is_some_and(|end| end < start) {
                    return Err(INVALID);
                }
                Ok(Self::Read(args))
            }
            _ => git::Git::parse(call).map(Self::Git),
        }
    }

    fn summary(&self) -> String {
        match self {
            Self::List(args) | Self::Search(args) if args.path.is_empty() => ".".into(),
            Self::List(args) | Self::Search(args) => args.path.clone(),
            Self::Git(git) => git.summary(),
            Self::Read(args) => format!(
                "{}:{}-{}",
                args.path,
                args.start_line.unwrap_or(1),
                args.end_line
                    .map_or_else(|| "EOF".into(), |n| n.to_string())
            ),
        }
    }

    fn execute(self, root: &Path, cancel: &CancellationToken) -> Result<Output, &'static str> {
        if cancel.is_cancelled() {
            return Err("Cancelled");
        }
        let mut content = String::new();
        let mut files_read = Vec::new();
        let mut truncated;
        let mut receipt;
        match self {
            Self::Git(git) => {
                let (content, receipt) = git.execute(root, cancel)?;
                return Ok(Output {
                    content,
                    receipt,
                    image: None,
                    files_read,
                });
            }
            Self::Search(args) => {
                let result = search_text_filtered(root, &args.path, &args.query, allowed, || {
                    cancel.is_cancelled()
                })
                .map_err(|_| UNAVAILABLE)?;
                truncated = result.truncated;
                let mut count = 0;
                for hit in result.hits {
                    let line = format!("{}:{}: {}\n", hit.path, hit.line, hit.snippet);
                    if content.len() + line.len() > MAX_RESULT - TRUNCATED.len() {
                        truncated = true;
                        break;
                    }
                    content.push_str(&line);
                    count += 1;
                    if files_read.last() != Some(&hit.path) {
                        files_read.push(hit.path);
                    }
                }
                let lines = if count == 1 { "line" } else { "lines" };
                let files = if files_read.len() == 1 {
                    "file"
                } else {
                    "files"
                };
                receipt = format!("{count} matching {lines} in {} {files}", files_read.len());
            }
            Self::List(args) => {
                let result = list_filtered(root, &args.path, &args.query, allowed, || {
                    cancel.is_cancelled()
                })
                .map_err(|_| UNAVAILABLE)?;
                truncated = result.truncated;
                for entry in result.entries {
                    if content.len() + entry.path.len() + 2 > MAX_RESULT - TRUNCATED.len() {
                        truncated = true;
                        break;
                    }
                    content.push_str(&entry.path);
                    if entry.directory {
                        content.push('/');
                    }
                    content.push('\n');
                }
                receipt = format!("{} entries", content.lines().count());
            }
            Self::Read(args) => {
                let start = args.start_line.unwrap_or(1);
                let end = args.end_line.unwrap_or(usize::MAX);
                let file = read_lines_filtered(root, &args.path, start, end, allowed, || {
                    cancel.is_cancelled()
                })
                .map_err(|_| UNAVAILABLE)?;
                let text = file
                    .text
                    .ok_or("Only plain UTF-8 text files are supported.")?;
                truncated = file.truncated;
                let mut last = 0;
                for (index, line) in text.lines().enumerate() {
                    let number = start + index;
                    let numbered = format!("{number}: {line}\n");
                    let available = MAX_RESULT - TRUNCATED.len() - content.len();
                    if numbered.len() > available {
                        if last == 0 {
                            content.push_str(&numbered[..numbered.floor_char_boundary(available)]);
                            last = number;
                        }
                        truncated = true;
                        break;
                    }
                    last = number;
                    content.push_str(&numbered);
                }
                if last == 0 && (start > 1 || file.truncated) {
                    return Err("Line range outside the file or 32 MiB scan limit.");
                }
                files_read.push(args.path);
                receipt = if last == 0 {
                    "Empty file".into()
                } else {
                    format!("Lines {start}–{last}")
                };
            }
        }
        if content.is_empty() {
            content.push_str("[empty]");
        }
        if truncated {
            content.push_str(TRUNCATED);
            receipt.push_str(" [truncated]");
        }
        Ok(Output {
            content,
            receipt,
            image: None,
            files_read,
        })
    }
}

enum PreparedTool {
    Prototype(prototype::Operation),
    External(external::Action),
    Read(Operation),
    Edit(Box<edit::Edit>),
    Shell(shell::Shell),
    Plan(Vec<PlanItem>),
}

impl PreparedTool {
    fn prepare(root: &Path, call: &Call) -> Result<Self, String> {
        match call.name.as_str() {
            TOOL_LIST_PROTOTYPES
            | TOOL_READ_PROTOTYPE
            | TOOL_PUBLISH_PROTOTYPE
            | TOOL_PATCH_PROTOTYPE => prototype::Operation::parse(call).map(Self::Prototype),
            TOOL_CREATE_FILE | TOOL_EDIT_FILE | TOOL_DELETE_FILE => {
                edit::prepare(root, call).map(Box::new).map(Self::Edit)
            }
            TOOL_RUN_COMMAND => shell::prepare(root, call).map(Self::Shell),
            TOOL_UPDATE_PLAN => parse_plan(&call.arguments).map(Self::Plan),
            _ => Operation::parse(call).map(Self::Read).map_err(String::from),
        }
    }

    fn describe(&self) -> (ToolCallKind, String) {
        match self {
            Self::Prototype(op) => (ToolCallKind::Other, op.summary()),
            Self::External(action) => {
                let kind = if action.category == ollie_core::BuiltinToolGrant::Web {
                    ToolCallKind::Web
                } else {
                    ToolCallKind::Mcp
                };
                // The exact URL, window title and tool arguments only belong on
                // the pending approval. Never echo them into a durable record.
                let summary = if action.category == ollie_core::BuiltinToolGrant::Mcp {
                    let server = action.arguments["server"].as_str().unwrap_or_default();
                    let tool = action.arguments["tool"].as_str().unwrap_or_default();
                    if !server.is_empty() && !tool.is_empty() {
                        format!("{server}/{tool}")
                    } else if !server.is_empty() {
                        server.to_owned()
                    } else {
                        action.name.clone()
                    }
                } else {
                    action.name.clone()
                };
                (kind, summary)
            }
            Self::Read(op) => (
                match op {
                    Operation::List(_) | Operation::Search(_) => ToolCallKind::Search,
                    _ => ToolCallKind::Read,
                },
                op.summary(),
            ),
            Self::Edit(edit) => (ToolCallKind::Edit, edit.path().into()),
            Self::Shell(shell) => (ToolCallKind::Shell, shell.cwd().to_owned()),
            Self::Plan(steps) => (ToolCallKind::Other, format!("{} steps", steps.len())),
        }
    }

    fn prompt(&self, request: &AgentTurnRequest, name: &str) -> Option<ApprovalPrompt> {
        if let Self::External(action) = self {
            return Some(ApprovalPrompt {
                thread_id: request.thread_id.clone(),
                turn_id: request.turn_id.clone(),
                agent_id: request.agent_id.clone(),
                tool_name: name.into(),
                risk_level: if action.category == ollie_core::BuiltinToolGrant::Web {
                    RiskLevel::Medium
                } else {
                    RiskLevel::High
                },
                target_summary: name.into(),
                detail: json!({"ollieAction":"external","category":action.category,
                    "target":action.target, "arguments":action.arguments}),
                options: vec![],
            });
        }
        let (summary, mut detail) = match self {
            Self::Edit(edit) => (
                edit.path().to_owned(),
                json!({
                    "ollieAction":"edit","path":edit.path(),"diff":edit.diff(),
                }),
            ),
            Self::Shell(shell) => (
                shell.cwd().to_owned(),
                json!({
                    "ollieAction":"shell","command":shell.command(),"cwd":shell.cwd(),"timeoutMs":shell.timeout_ms(),
                }),
            ),
            _ => return None,
        };
        detail["workspaceRoot"] = json!(request.workspace_root.to_string_lossy());
        Some(ApprovalPrompt {
            thread_id: request.thread_id.clone(),
            turn_id: request.turn_id.clone(),
            agent_id: request.agent_id.clone(),
            tool_name: name.to_owned(),
            risk_level: if matches!(name, TOOL_DELETE_FILE | TOOL_RUN_COMMAND) {
                RiskLevel::High
            } else {
                RiskLevel::Medium
            },
            target_summary: summary,
            detail,
            options: vec![],
        })
    }
}

const REJECTED: &str =
    "Permission denied. Stop, report what remains, and do not try a different way to perform it.";
const CANCELLED: &str = "Cancelled";

pub(super) struct Session<'a> {
    pub target: &'a super::Target,
    pub request: &'a AgentTurnRequest,
    pub gate: &'a dyn PermissionGate,
    pub events: &'a AgentEventCallback,
    pub cancel: &'a CancellationToken,
    pub actions: bool,
    pub control: std::sync::Arc<super::Control>,
}

impl Session<'_> {
    pub(super) fn permits(&self, name: &str) -> bool {
        if prototype::is_tool(name) {
            return self.target.model.tools
                && self.target.prototype_store.is_some()
                && (!prototype::is_write_tool(name) || self.target.prototype_publish);
        }
        if name == TOOL_UPDATE_PLAN {
            return self.target.can_plan();
        }
        if self
            .target
            .external
            .as_ref()
            .is_some_and(|ext| ext.permits(name))
        {
            return true;
        }
        self.target.allow_read
            && (super::legacy_tool(name)
                || (self.target.extended_read
                    && (matches!(name, TOOL_SEARCH_TEXT | TOOL_GIT_STATUS | TOOL_GIT_DIFF)
                        || (self.actions && needs_actions(name)))))
    }

    async fn emit(&self, event: AgentRuntimeEvent) {
        tokio::select! {
            _ = self.cancel.cancelled() => {},
            _ = self.events.send(event) => {},
        }
    }

    async fn check_approval(&self, prompt: &ApprovalPrompt) -> Result<(), String> {
        if !self.control.current(self.cancel).await? {
            return Err("Skipped after user instruction.".into());
        }
        if !self.gate.approval_still_valid(prompt) {
            return Err(REJECTED.into());
        }
        Ok(())
    }

    async fn run_tool(
        &self,
        operation: PreparedTool,
        outcome: &mut AgentTurnOutcome,
        tool: &mut ToolCallRecord,
    ) -> Result<Output, String> {
        if !self.control.current(self.cancel).await? {
            return Err("Skipped after user instruction.".into());
        }
        let prompt = operation.prompt(self.request, &tool.name);
        if let Some(prompt) = &prompt {
            let decision = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Err(CANCELLED.into()),
                decision = self.gate.request_approval(prompt.clone()) => decision,
            };
            if decision != ApprovalDecision::Allow {
                return Err(REJECTED.into());
            }
            self.check_approval(prompt).await?;
        }
        let cancel = self.cancel.clone();
        let content = match operation {
            PreparedTool::Prototype(op) => {
                let store = self.target.prototype_store.clone().ok_or(UNAVAILABLE)?;
                let thread_id = self.request.thread_id.clone();
                let turn_id = self.request.turn_id.clone();
                return tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(CANCELLED.into());
                    }
                    op.run(&store, &thread_id, &turn_id)
                })
                .await
                .map_err(|_| UNAVAILABLE.to_string())?;
            }
            PreparedTool::External(action) => {
                if action.category == ollie_core::BuiltinToolGrant::Parallel {
                    return parallel::run(self, &action.arguments, outcome, tool).await;
                }
                let external = self.target.external.as_ref().ok_or(UNAVAILABLE)?;
                let result = external
                    .run(action, self, prompt.as_ref().ok_or(REJECTED)?)
                    .await?;
                if !result.ok {
                    tool.status = ToolCallStatus::Failed;
                }
                return Ok(Output {
                    receipt: result.receipt.unwrap_or_else(|| {
                        if result.ok {
                            "Completed"
                        } else {
                            "Tool failed"
                        }
                        .into()
                    }),
                    content: result.text,
                    image: result.image,
                    files_read: vec![],
                });
            }
            PreparedTool::Read(op) => {
                let root = self.request.workspace_root.clone();
                return tokio::task::spawn_blocking(move || op.execute(&root, &cancel))
                    .await
                    .unwrap_or(Err(UNAVAILABLE))
                    .map_err(String::from);
            }
            PreparedTool::Edit(edit) => {
                // Await even on cancellation so post-turn snapshots cannot race
                // an in-flight atomic replace.
                let path = edit.path().to_owned();
                let result = tokio::task::spawn_blocking(move || edit.apply(&cancel))
                    .await
                    .map_err(|_| UNAVAILABLE)??;
                if !outcome.footprint.files_modified.contains(&path) {
                    outcome.footprint.files_modified.push(path);
                }
                result
            }
            PreparedTool::Shell(shell) => {
                // Keep rejected command text out of the persisted tool record.
                tool.input_summary = shell.command().chars().take(240).collect();
                outcome
                    .footprint
                    .commands_run
                    .push(tool.input_summary.clone());
                let (result, ok) = shell.run(&cancel).await?;
                if !ok {
                    tool.status = ToolCallStatus::Failed;
                }
                return Ok(Output {
                    receipt: result.lines().next().unwrap_or_default().into(),
                    content: result,
                    image: None,
                    files_read: vec![],
                });
            }
            PreparedTool::Plan(items) => {
                outcome.plan_items.clone_from(&items);
                self.emit(AgentRuntimeEvent::PlanUpdated { plan_items: items })
                    .await;
                "Plan updated.".into()
            }
        };
        Ok(Output {
            receipt: content.clone(),
            content,
            image: None,
            files_read: vec![],
        })
    }

    async fn execute_remote(
        &self,
        remote: &crate::remote::RemoteAgentSession,
        call: &Call,
        outcome: &mut AgentTurnOutcome,
    ) -> Value {
        let agent_call = ollie_agent::tools::Call {
            id: call.id.clone(),
            name: call.name.clone(),
            arguments: call.arguments.clone(),
        };
        let is_read = is_workspace_read_tool(&call.name);
        if is_read {
            let parsed = ollie_agent::tools::ReadOperation::parse(&agent_call);
            let (kind, input_summary) = parsed.as_ref().map_or_else(
                |_| (ToolCallKind::Other, INVALID.into()),
                |op| (op.kind(), op.summary()),
            );
            let tool = ToolCallRecord {
                parent_call_id: None,
                call_id: call.id.clone(),
                name: if parsed.is_ok() {
                    call.name.clone()
                } else {
                    "invalid_tool".into()
                },
                kind,
                input_summary,
                output_preview: String::new(),
                status: ToolCallStatus::Running,
                started_at: now_rfc3339(),
                completed_at: None,
            };
            outcome.tool_calls.push(tool.clone());
            self.emit(AgentRuntimeEvent::ToolCallStarted {
                tool_call: tool.clone(),
            })
            .await;

            let result = match parsed {
                Err(err) => Err(err.to_owned()),
                Ok(_) => match self.control.current(self.cancel).await {
                    Ok(true) => remote.run_read(&agent_call, self.cancel).await,
                    Ok(false) => Err("Skipped after user instruction.".into()),
                    Err(e) => Err(e.to_owned()),
                },
            };
            return self.finish_remote_tool(call, tool, outcome, result).await;
        }

        // Mutating workspace tools & remote MCP: prepare on remote -> approve on desktop -> execute on remote.
        let prepared = match self.control.current(self.cancel).await {
            Ok(true) => remote.prepare_action(&agent_call, self.cancel).await,
            Ok(false) => Err("Skipped after user instruction.".into()),
            Err(e) => Err(e.to_owned()),
        };
        let (kind, input_summary, approval_detail) = match prepared {
            Ok(tuple) => tuple,
            Err(error) => {
                let tool = ToolCallRecord {
                    parent_call_id: None,
                    call_id: call.id.clone(),
                    name: if needs_actions(&call.name) || is_mcp_meta_tool(&call.name) {
                        call.name.clone()
                    } else {
                        "invalid_tool".into()
                    },
                    kind: ToolCallKind::Other,
                    input_summary: INVALID.into(),
                    output_preview: String::new(),
                    status: ToolCallStatus::Running,
                    started_at: now_rfc3339(),
                    completed_at: None,
                };
                outcome.tool_calls.push(tool.clone());
                self.emit(AgentRuntimeEvent::ToolCallStarted {
                    tool_call: tool.clone(),
                })
                .await;
                return self
                    .finish_remote_tool(call, tool, outcome, Err(error))
                    .await;
            }
        };

        let tool = ToolCallRecord {
            parent_call_id: None,
            call_id: call.id.clone(),
            name: call.name.clone(),
            kind,
            input_summary,
            output_preview: String::new(),
            status: ToolCallStatus::Running,
            started_at: now_rfc3339(),
            completed_at: None,
        };
        outcome.tool_calls.push(tool.clone());
        self.emit(AgentRuntimeEvent::ToolCallStarted {
            tool_call: tool.clone(),
        })
        .await;

        if let Some(detail) = approval_detail {
            let (target_summary, risk_level, detail_json) = detail.to_prompt_parts(&call.name);
            let prompt = ApprovalPrompt {
                thread_id: self.request.thread_id.clone(),
                turn_id: self.request.turn_id.clone(),
                agent_id: self.request.agent_id.clone(),
                tool_name: call.name.clone(),
                risk_level,
                target_summary,
                detail: detail_json,
                options: vec![],
            };
            let decision = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => {
                    remote.discard_action(&call.id).await;
                    return self.finish_remote_tool(call, tool, outcome, Err(CANCELLED.into())).await;
                }
                decision = self.gate.request_approval(prompt.clone()) => decision,
            };
            if decision != ApprovalDecision::Allow {
                remote.discard_action(&call.id).await;
                return self
                    .finish_remote_tool(call, tool, outcome, Err(REJECTED.into()))
                    .await;
            }
            if let Err(err) = self.check_approval(&prompt).await {
                remote.discard_action(&call.id).await;
                return self.finish_remote_tool(call, tool, outcome, Err(err)).await;
            }
        }

        let result = remote.execute_action(&call.id, self.cancel).await;
        self.finish_remote_tool(call, tool, outcome, result).await
    }

    async fn finish_remote_tool(
        &self,
        call: &Call,
        mut tool: ToolCallRecord,
        outcome: &mut AgentTurnOutcome,
        result: Result<ollie_agent::tools::ToolOutput, String>,
    ) -> Value {
        let mut files_read = vec![];
        let mut files_modified = vec![];
        let mut command_run = None;
        let content = match result {
            Ok(output) => {
                files_read = output.files_read;
                for path in &files_read {
                    if !outcome.footprint.files_read.contains(path) {
                        outcome.footprint.files_read.push(path.clone());
                    }
                }
                files_modified = output.files_modified;
                for path in &files_modified {
                    if !outcome.footprint.files_modified.contains(path) {
                        outcome.footprint.files_modified.push(path.clone());
                    }
                }
                if let Some(cmd) = output.command_summary {
                    tool.input_summary = cmd.clone();
                    outcome.footprint.commands_run.push(cmd.clone());
                    command_run = Some(cmd);
                }
                tool.status = if output.ok {
                    ToolCallStatus::Completed
                } else {
                    ToolCallStatus::Failed
                };
                tool.output_preview = output.receipt;
                output.content
            }
            Err(error) => {
                let invalid = error == INVALID || error.starts_with(INVALID);
                tool.status = if invalid || matches!(error.as_str(), UNAVAILABLE | REJECTED) {
                    ToolCallStatus::Denied
                } else {
                    ToolCallStatus::Failed
                };
                tool.output_preview = if invalid {
                    INVALID.into()
                } else {
                    error.clone()
                };
                format!("Error: {error}")
            }
        };
        tool.completed_at = Some(now_rfc3339());
        if let Some(slot) = outcome.tool_calls.last_mut() {
            *slot = tool.clone();
        }
        self.emit(AgentRuntimeEvent::ToolCallCompleted {
            tool_call: tool,
            files_read,
            files_modified,
            command_run,
        })
        .await;
        json!({"role":"tool","tool_call_id":call.id,"content":content})
    }

    pub(super) async fn execute(
        &self,
        call: &Call,
        outcome: &mut AgentTurnOutcome,
        already_started: bool,
    ) -> Value {
        if let Some(remote) = &self.target.remote_session {
            let is_remote_mcp = is_mcp_meta_tool(&call.name)
                && self
                    .target
                    .external
                    .as_deref()
                    .is_some_and(|e| e.is_remote_mcp());
            if self.permits(&call.name)
                && (ollie_agent::tools::is_workspace_tool(&call.name) || is_remote_mcp)
            {
                return self.execute_remote(remote, call, outcome).await;
            }
        }
        // The model can request several searches in one batch. Complete the
        // protocol without another approval or request to a challenged service.
        if call.name == TOOL_WEB_SEARCH
            && self
                .target
                .external
                .as_ref()
                .is_some_and(|e| e.web.paused())
        {
            return json!({"role":"tool", "tool_call_id":call.id,
                "content":"Skipped. DuckDuckGo requires human verification. Use ollie_tool_web_fetch for known public source URLs."});
        }
        let root = self.request.workspace_root.clone();
        let input = call.clone();
        let operation = if !self.permits(&call.name) {
            Err(UNAVAILABLE.to_owned())
        } else if let Some(external) = self
            .target
            .external
            .as_ref()
            .filter(|e| e.permits(&call.name))
        {
            if call.name == TOOL_PARALLEL_TASKS
                && outcome
                    .tool_calls
                    .iter()
                    .any(|record| record.name == TOOL_PARALLEL_TASKS)
            {
                Err(
                    "Only one parallel batch is allowed per turn. Summarize the results directly."
                        .into(),
                )
            } else {
                external
                    .action(call, &self.target.model.id)
                    .map(PreparedTool::External)
            }
        } else {
            tokio::task::spawn_blocking(move || PreparedTool::prepare(&root, &input))
                .await
                .unwrap_or_else(|_| Err(UNAVAILABLE.into()))
        };
        let (kind, input_summary) = operation.as_ref().map_or_else(
            |_| (ToolCallKind::Other, INVALID.into()),
            PreparedTool::describe,
        );
        let mut tool = ToolCallRecord {
            parent_call_id: None,
            call_id: call.id.clone(),
            name: if operation.is_ok() || needs_actions(&call.name) {
                call.name.clone()
            } else {
                "invalid_tool".into()
            },
            kind,
            input_summary,
            output_preview: String::new(),
            status: ToolCallStatus::Running,
            started_at: now_rfc3339(),
            completed_at: None,
        };
        outcome.tool_calls.push(tool.clone());
        if !already_started {
            self.emit(AgentRuntimeEvent::ToolCallStarted {
                tool_call: tool.clone(),
            })
            .await;
        }
        let before_commands = outcome.footprint.commands_run.len();
        let result = match operation {
            Err(error) => Err(error),
            Ok(op) => self.run_tool(op, outcome, &mut tool).await,
        };
        let mut files_read = vec![];
        let mut image = None;
        let content = match result {
            Ok(output) => {
                files_read = output.files_read;
                image = output.image;
                for path in &files_read {
                    if !outcome.footprint.files_read.contains(path) {
                        outcome.footprint.files_read.push(path.clone());
                    }
                }
                if tool.status == ToolCallStatus::Running {
                    tool.status = ToolCallStatus::Completed;
                }
                tool.output_preview = output.receipt;
                output.content
            }
            Err(error) => {
                let invalid = error == INVALID || error.starts_with(INVALID);
                tool.status = if invalid || matches!(error.as_str(), UNAVAILABLE | REJECTED) {
                    ToolCallStatus::Denied
                } else {
                    ToolCallStatus::Failed
                };
                tool.output_preview = if invalid {
                    INVALID.into()
                } else {
                    error.clone()
                };
                format!("Error: {error}")
            }
        };
        tool.completed_at = Some(now_rfc3339());
        if let Some(slot) = outcome.tool_calls.last_mut() {
            *slot = tool.clone();
        }
        let files_modified =
            if tool.status == ToolCallStatus::Completed && tool.kind == ToolCallKind::Edit {
                vec![tool.input_summary.clone()]
            } else {
                vec![]
            };
        let parent_call_id = tool.call_id.clone();
        let parent_started_at = tool.started_at.clone();
        let parent_completed_at = tool.completed_at.clone();
        let is_computer_batch = tool.name == TOOL_COMPUTER_BATCH;
        self.emit(AgentRuntimeEvent::ToolCallCompleted {
            tool_call: tool,
            files_read,
            files_modified,
            command_run: outcome.footprint.commands_run.get(before_commands).cloned(),
        })
        .await;
        if is_computer_batch {
            for child in extract_computer_batch_subcalls(
                &parent_call_id,
                &parent_started_at,
                parent_completed_at.as_deref(),
                &content,
            ) {
                outcome.tool_calls.push(child.clone());
                self.emit(AgentRuntimeEvent::ToolCallStarted {
                    tool_call: child.clone(),
                })
                .await;
                self.emit(AgentRuntimeEvent::ToolCallCompleted {
                    tool_call: child,
                    files_read: vec![],
                    files_modified: vec![],
                    command_run: None,
                })
                .await;
            }
        }
        let mut result = json!({"role":"tool","tool_call_id":call.id,"content":content});
        if let Some(url) = image {
            result["_screen"] = Value::String(url);
        }
        result
    }
}

fn extract_computer_batch_subcalls(
    parent_call_id: &str,
    started_at: &str,
    completed_at: Option<&str>,
    content: &str,
) -> Vec<ToolCallRecord> {
    let Ok(data) = serde_json::from_str::<Value>(content) else {
        return Vec::new();
    };
    let Some(steps) = data.get("steps").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(steps.len());
    for (idx, step) in steps.iter().enumerate() {
        let raw_action = step["action"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
            .unwrap_or("step");
        let name = if raw_action.starts_with(TOOL_COMPUTER_PREFIX) {
            raw_action.to_string()
        } else if let Some(rest) = raw_action.strip_prefix("computer_") {
            format!("{TOOL_COMPUTER_PREFIX}{rest}")
        } else {
            format!("{TOOL_COMPUTER_PREFIX}{raw_action}")
        };
        let failed = step["submitted"] == false
            || step["error"].is_string()
            || matches!(step["effect"].as_str(), Some("refused" | "suspected_noop"));
        let mut parts = vec![if failed { "failed" } else { "completed" }.to_string()];
        for key in ["effect", "route", "delivery"] {
            if let Some(v) = step[key]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
            {
                parts.push(format!("{key}={v}"));
            }
        }
        if let Some(focused) = step["isFocused"].as_bool() {
            parts.push(format!("focused={focused}"));
        }
        for key in ["executed", "verified", "submitted", "raised"] {
            if let Some(b) = step[key].as_bool() {
                parts.push(format!("{key}={b}"));
            }
        }
        out.push(ToolCallRecord {
            parent_call_id: Some(parent_call_id.to_string()),
            call_id: format!("{parent_call_id}:step:{}", idx + 1),
            name,
            kind: ToolCallKind::Other,
            input_summary: format!("step {}/{}", idx + 1, steps.len()),
            output_preview: parts.join(" "),
            status: if failed {
                ToolCallStatus::Failed
            } else {
                ToolCallStatus::Completed
            },
            started_at: started_at.to_string(),
            completed_at: completed_at.map(ToString::to_string),
        });
    }
    out
}

pub(super) fn was_declined(tool: &ToolCallRecord) -> bool {
    tool.status == ToolCallStatus::Denied && tool.output_preview == REJECTED
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn computer_batch_subcalls_extract_sanitized_child_records() {
        let content = json!({
            "completedSteps": 2,
            "aborted": false,
            "steps": [
                {"action": "click", "effect": "unverifiable", "route": "synthetic_events", "executed": true, "verified": false, "isFocused": true, "targetWindowTitle": "secret-title"},
                {"action": "type", "effect": "unverifiable", "route": "synthetic_events", "executed": true, "verified": false, "isFocused": true, "text": "secret-body"}
            ]
        })
        .to_string();
        let children = extract_computer_batch_subcalls("batch_1", "2026-12-31T00:00:00Z", Some("2026-12-31T00:00:01Z"), &content);
        assert_eq!(children.len(), 2);
        assert_eq!(children[0].parent_call_id.as_deref(), Some("batch_1"));
        assert_eq!(children[0].name, ollie_core::TOOL_COMPUTER_CLICK);
        assert_eq!(children[1].name, ollie_core::TOOL_COMPUTER_TYPE);
        assert!(children[0].output_preview.contains("focused=true"));
        assert!(!children[0].output_preview.contains("secret-title"));
        assert!(!children[1].output_preview.contains("secret-body"));
    }

    fn invoke(root: &Path, name: &str, arguments: Value) -> Result<(String, String), &'static str> {
        Operation::parse(&Call {
            id: "test".into(),
            name: name.into(),
            arguments: arguments.to_string(),
        })?
        .execute(root, &CancellationToken::new())
        .map(|out| (out.content, out.receipt))
    }

    #[test]
    fn list_search_and_read_share_the_credential_policy() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        for name in [
            ".env",
            ".ENV.local",
            ".npmrc",
            "credentials.json",
            "id_rsa",
            "a.p12",
            "private.KEY",
            "auth.json",
        ] {
            fs::write(root.join(name), "do not send").unwrap();
            assert_eq!(
                invoke(root, TOOL_READ_FILE, json!({"path":name})).unwrap_err(),
                UNAVAILABLE
            );
            assert_eq!(
                invoke(root, TOOL_SEARCH_TEXT, json!({"path":name, "query":"send"})).unwrap_err(),
                UNAVAILABLE
            );
        }
        fs::create_dir(root.join(".ssh")).unwrap();
        fs::write(root.join(".ssh/note.txt"), "private").unwrap();
        for folder in [".git", "target", "node_modules", "DIST"] {
            fs::create_dir(root.join(folder)).unwrap();
            fs::write(root.join(folder).join("note.txt"), "private").unwrap();
            assert!(invoke(
                root,
                TOOL_SEARCH_TEXT,
                json!({"path":folder,"query":"private"})
            )
            .is_err());
            assert!(invoke(
                root,
                TOOL_READ_FILE,
                json!({"path":format!("{folder}/note.txt")})
            )
            .is_err());
        }
        fs::write(root.join("note.txt"), "visible").unwrap();
        for args in [json!({}), json!({"path":".","query":"note"})] {
            assert_eq!(invoke(root, TOOL_LIST_FILES, args).unwrap().0, "note.txt\n");
        }
        assert!(invoke(root, TOOL_LIST_FILES, json!({"path":".ssh"})).is_err());
        assert!(invoke(root, TOOL_READ_FILE, json!({"path":".ssh/note.txt"})).is_err());
        for query in ["private", "send"] {
            assert_eq!(
                invoke(root, TOOL_SEARCH_TEXT, json!({"query":query}))
                    .unwrap()
                    .0,
                "[empty]"
            );
        }
    }

    #[test]
    fn searches_validate_arguments_and_only_return_whole_bounded_snippets() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let input = format!("{}Definition{}\n", "文".repeat(100), "🕊".repeat(100));
        fs::write(root.join("source.rs"), input.repeat(100)).unwrap();
        for args in [
            json!({}),
            json!({"query":" "}),
            json!({"query":"a\nb"}),
            json!({"query":"x".repeat(257)}),
            json!({"path":"../x","query":"Name"}),
            json!({"query":"Name","regex":true}),
            json!(["source.rs", "Name"]),
        ] {
            assert!(invoke(root, TOOL_SEARCH_TEXT, args).is_err());
        }
        let (text, receipt) = invoke(
            root,
            TOOL_SEARCH_TEXT,
            json!({"path":".","query":"Definition"}),
        )
        .unwrap();
        assert!(text.starts_with("source.rs:1: …"));
        assert!(text.len() <= MAX_RESULT && text.ends_with(TRUNCATED));
        assert!(text
            .strip_suffix(TRUNCATED)
            .unwrap()
            .lines()
            .all(|line| line.contains("Definition") && line.ends_with('…')));
        assert!(receipt.contains("truncated") && !receipt.contains("Definition"));
    }

    #[test]
    fn only_bounded_numbered_plain_text_can_be_read() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        fs::write(root.join("source.txt"), "甲".repeat(MAX_RESULT)).unwrap();
        fs::write(root.join("bin"), b"A\x00B").unwrap();
        let (text, receipt) = invoke(root, TOOL_READ_FILE, json!({"path":"source.txt"})).unwrap();
        assert!(text.len() <= MAX_RESULT && text.starts_with("1: 甲") && text.ends_with(TRUNCATED));
        assert!(receipt.contains("truncated"));
        for args in [
            json!({"path":"../private"}),
            json!({"path":"C:/private"}),
            json!({"path":"/etc/passwd"}),
            json!({"path":"bin"}),
            json!({"path":"source.txt","startLine":0}),
            json!({"path":"source.txt","startLine":2,"endLine":1}),
            json!({"path":"source.txt","startLine":2}),
            json!({"path":"source.txt","other":true}),
        ] {
            assert!(invoke(root, TOOL_READ_FILE, args).is_err());
        }
        assert!(invoke(root, TOOL_RUN_COMMAND, json!({})).is_err());
        #[cfg(unix)]
        {
            let dir = tempfile::tempdir().unwrap();
            fs::write(dir.path().join("secret"), "private").unwrap();
            fs::hard_link(dir.path().join("secret"), root.join("alias")).unwrap();
            std::os::unix::fs::symlink(dir.path(), root.join("link")).unwrap();
            assert!(invoke(root, TOOL_READ_FILE, json!({"path":"alias"})).is_err());
            assert!(invoke(root, TOOL_READ_FILE, json!({"path":"link/secret"})).is_err());
        }
    }
}

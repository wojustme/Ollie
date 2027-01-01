//! Shared workspace and stdio/HTTP MCP tools used across desktop in-process runs,
//! SSH remote `ollie-agent` bridged sessions, and standalone terminal CLI/REPL.

pub mod edit;
pub mod git;
pub mod mcp;
pub mod shell;

use ollie_agents::{CancellationToken, ResolvedMcpServer};
use ollie_core::{
    is_legacy_read_tool, is_workspace_action_tool, is_workspace_tool as core_is_workspace_tool,
    PlanItem, PlanItemStatus, RiskLevel, ToolCallKind, MCP_CALL_TOOL, MCP_LIST_TOOLS,
    TOOL_CREATE_FILE, TOOL_DELETE_FILE, TOOL_EDIT_FILE, TOOL_LIST_FILES, TOOL_READ_FILE,
    TOOL_RUN_COMMAND, TOOL_SEARCH_TEXT, TOOL_UPDATE_PLAN,
};
use ollie_workspace::files::{
    check_path, generated_directory, list_filtered, read_lines_filtered, search_text_filtered,
    MAX_QUERY_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

pub const MAX_RESULT: usize = 16 * 1024;
pub const TRUNCATED: &str = "\n[truncated]";
pub const INVALID: &str = "Invalid tool name or arguments.";
pub const UNAVAILABLE: &str = "Path unavailable or not permitted.";
pub const REJECTED: &str =
    "Permission denied. Stop, report what remains, and do not try a different way to perform it.";
pub const CANCELLED: &str = "Cancelled";

pub fn definitions(actions: bool) -> Value {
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

pub fn plan_definition() -> Value {
    json!({"type":"function","function":{
        "name":TOOL_UPDATE_PLAN,
        "description":"Publish the current concise task checklist. Replace the full list after progress. At most one item in progress. Provide actions, never private reasoning.",
        "parameters":{"type":"object","properties":{"steps":{"type":"array","minItems":1,"maxItems":12,
            "items":{"type":"object","properties":{"title":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","completed"]}},
                "required":["title","status"],"additionalProperties":false}
        }},"required":["steps"],"additionalProperties":false}
    }})
}

pub fn mcp_definitions(servers: &[ResolvedMcpServer]) -> Vec<Value> {
    let ids: Vec<_> = servers.iter().map(|s| s.id.as_str()).collect();
    let id = json!({"type":"string","enum":ids});
    vec![
        json!({"type":"function","function":{
            "name":MCP_LIST_TOOLS,
            "description":"Start an enabled MCP server and list the names, descriptions and input schemas of its tools. Inspect them before calling one.",
            "parameters":{"type":"object","properties":{"server":id},"required":["server"],"additionalProperties":false}
        }}),
        json!({"type":"function","function":{
            "name":MCP_CALL_TOOL,
            "description":"Call one tool by its exact name on an enabled MCP server. Use arguments matching its listed input schema. Each call starts a fresh session.",
            "parameters":{"type":"object","properties":{"server":id,"tool":{"type":"string"},"arguments":{"type":"object","additionalProperties":true}},
                "required":["server","tool","arguments"],"additionalProperties":false}
        }}),
    ]
}

pub fn legacy_tool(name: &str) -> bool {
    is_legacy_read_tool(name)
}

pub fn needs_actions(name: &str) -> bool {
    is_workspace_action_tool(name)
}

pub fn is_workspace_tool(name: &str) -> bool {
    core_is_workspace_tool(name)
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

pub fn parse_plan(args: &str) -> Result<Vec<PlanItem>, String> {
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

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Call {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

impl Call {
    pub fn message(&self) -> Value {
        json!({"type":"function","id":self.id,"function":{"name":self.name,"arguments":self.arguments}})
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolOutput {
    pub content: String,
    pub receipt: String,
    pub ok: bool,
    pub files_read: Vec<String>,
    pub files_modified: Vec<String>,
    pub command_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApprovalDetail {
    Edit {
        path: String,
        diff: String,
        workspace_root: String,
        risk_level: RiskLevel,
    },
    Shell {
        command: String,
        cwd: String,
        timeout_ms: u64,
        workspace_root: String,
        risk_level: RiskLevel,
    },
    Mcp {
        server_id: String,
        tool_name: Option<String>,
        arguments: Value,
        risk_level: RiskLevel,
    },
}

impl ApprovalDetail {
    pub fn to_prompt_parts(&self, call_name: &str) -> (String, RiskLevel, Value) {
        match self {
            Self::Edit {
                path,
                diff,
                workspace_root,
                risk_level,
            } => (
                path.clone(),
                *risk_level,
                json!({
                    "ollieAction": "edit",
                    "path": path,
                    "diff": diff,
                    "workspaceRoot": workspace_root,
                }),
            ),
            Self::Shell {
                command,
                cwd,
                timeout_ms,
                workspace_root,
                risk_level,
            } => (
                cwd.clone(),
                *risk_level,
                json!({
                    "ollieAction": "shell",
                    "command": command,
                    "cwd": cwd,
                    "timeoutMs": timeout_ms,
                    "workspaceRoot": workspace_root,
                }),
            ),
            Self::Mcp {
                server_id,
                tool_name,
                arguments,
                risk_level,
            } => {
                let mut args = json!({ "server": server_id });
                if let Some(tool) = tool_name {
                    args["tool"] = json!(tool);
                    args["arguments"] = arguments.clone();
                }
                (
                    call_name.to_owned(),
                    *risk_level,
                    json!({
                        "ollieAction": "external",
                        "category": ollie_core::BuiltinToolGrant::Mcp,
                        "target": format!("MCP · {server_id}"),
                        "arguments": args,
                    }),
                )
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListArgs {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub query: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReadArgs {
    pub path: String,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
}

pub enum ReadOperation {
    List(ListArgs),
    Read(ReadArgs),
    Search(ListArgs),
    Git(git::Git),
}

pub fn allowed(name: &str) -> bool {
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

impl ReadOperation {
    pub fn parse(call: &Call) -> Result<Self, &'static str> {
        if !call.arguments.trim_start().starts_with('{') {
            return Err(INVALID);
        }
        match call.name.as_str() {
            TOOL_LIST_FILES | TOOL_SEARCH_TEXT => {
                let mut args: ListArgs =
                    serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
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
                let args: ReadArgs = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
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

    pub fn kind(&self) -> ToolCallKind {
        match self {
            Self::List(_) | Self::Search(_) => ToolCallKind::Search,
            Self::Read(_) | Self::Git(_) => ToolCallKind::Read,
        }
    }

    pub fn summary(&self) -> String {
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

    pub fn execute(self, root: &Path, cancel: &CancellationToken) -> Result<ToolOutput, &'static str> {
        if cancel.is_cancelled() {
            return Err(CANCELLED);
        }
        let mut content = String::new();
        let mut files_read = Vec::new();
        let mut truncated;
        let mut receipt;
        match self {
            Self::Git(git) => {
                let (content, receipt) = git.execute(root, cancel)?;
                return Ok(ToolOutput {
                    content,
                    receipt,
                    ok: true,
                    files_read,
                    files_modified: vec![],
                    command_summary: None,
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
        Ok(ToolOutput {
            content,
            receipt,
            ok: true,
            files_read,
            files_modified: vec![],
            command_summary: None,
        })
    }
}

pub enum PreparedWorkspaceTool {
    Read(ReadOperation),
    Edit(Box<edit::Edit>),
    Shell(shell::Shell),
    Mcp {
        call_name: String,
        server: ResolvedMcpServer,
        tool: Option<String>,
        arguments: Value,
    },
}

impl PreparedWorkspaceTool {
    pub fn prepare(root: &Path, call: &Call) -> Result<Self, String> {
        match call.name.as_str() {
            TOOL_CREATE_FILE | TOOL_EDIT_FILE | TOOL_DELETE_FILE => {
                edit::prepare(root, call).map(Box::new).map(Self::Edit)
            }
            TOOL_RUN_COMMAND => shell::prepare(root, call).map(Self::Shell),
            _ => ReadOperation::parse(call).map(Self::Read).map_err(String::from),
        }
    }

    pub fn prepare_mcp(servers: &[ResolvedMcpServer], call: &Call) -> Result<Self, String> {
        if !call.arguments.trim_start().starts_with('{') {
            return Err(INVALID.into());
        }
        let args: Value = serde_json::from_str(&call.arguments)
            .map_err(|_| format!("{INVALID} Arguments for {} must be valid JSON.", call.name))?;
        let obj = args.as_object().ok_or(INVALID)?;
        let server_id = obj
            .get("server")
            .and_then(Value::as_str)
            .ok_or(INVALID)?;
        let server = servers
            .iter()
            .find(|s| s.id == server_id)
            .ok_or(INVALID)?
            .clone();
        match call.name.as_str() {
            MCP_LIST_TOOLS => {
                if obj.len() != 1 {
                    return Err(INVALID.into());
                }
                Ok(Self::Mcp {
                    call_name: call.name.clone(),
                    server,
                    tool: None,
                    arguments: json!({}),
                })
            }
            MCP_CALL_TOOL => {
                if obj.len() != 3 {
                    return Err(INVALID.into());
                }
                let tool = obj
                    .get("tool")
                    .and_then(Value::as_str)
                    .filter(|t| !t.is_empty() && t.len() <= 128 && !t.chars().any(char::is_control))
                    .ok_or(INVALID)?;
                let tool_args = obj
                    .get("arguments")
                    .filter(|v| v.is_object())
                    .ok_or(INVALID)?
                    .clone();
                Ok(Self::Mcp {
                    call_name: call.name.clone(),
                    server,
                    tool: Some(tool.to_owned()),
                    arguments: tool_args,
                })
            }
            _ => Err(INVALID.into()),
        }
    }

    pub fn describe(&self) -> (ToolCallKind, String) {
        match self {
            Self::Read(op) => (op.kind(), op.summary()),
            Self::Edit(edit) => (ToolCallKind::Edit, edit.path().into()),
            Self::Shell(shell) => (ToolCallKind::Shell, shell.cwd().to_owned()),
            Self::Mcp { server, tool, .. } => (
                ToolCallKind::Mcp,
                match tool {
                    Some(t) => format!("{}/{}", server.id, t),
                    None => server.id.clone(),
                },
            ),
        }
    }

    pub fn approval_detail(&self, workspace_root: &Path, call_name: &str) -> Option<ApprovalDetail> {
        let root_str = workspace_root.to_string_lossy().into_owned();
        match self {
            Self::Read(_) => None,
            Self::Edit(edit) => Some(ApprovalDetail::Edit {
                path: edit.path().to_owned(),
                diff: edit.diff().to_owned(),
                workspace_root: root_str,
                risk_level: if call_name == TOOL_DELETE_FILE {
                    RiskLevel::High
                } else {
                    RiskLevel::Medium
                },
            }),
            Self::Shell(shell) => Some(ApprovalDetail::Shell {
                command: shell.command().to_owned(),
                cwd: shell.cwd().to_owned(),
                timeout_ms: shell.timeout_ms(),
                workspace_root: root_str,
                risk_level: RiskLevel::High,
            }),
            Self::Mcp {
                server,
                tool,
                arguments,
                ..
            } => Some(ApprovalDetail::Mcp {
                server_id: server.id.clone(),
                tool_name: tool.clone(),
                arguments: arguments.clone(),
                risk_level: RiskLevel::High,
            }),
        }
    }

    pub async fn execute(
        self,
        root: &Path,
        cancel: &CancellationToken,
    ) -> Result<ToolOutput, String> {
        let root_buf = root.to_path_buf();
        let cancel_tok = cancel.clone();
        match self {
            Self::Read(op) => tokio::task::spawn_blocking(move || op.execute(&root_buf, &cancel_tok))
                .await
                .unwrap_or(Err(UNAVAILABLE))
                .map_err(String::from),
            Self::Edit(edit) => {
                let path = edit.path().to_owned();
                let result = tokio::task::spawn_blocking(move || edit.apply(&cancel_tok))
                    .await
                    .map_err(|_| UNAVAILABLE)??;
                Ok(ToolOutput {
                    receipt: result.clone(),
                    content: result,
                    ok: true,
                    files_read: vec![],
                    files_modified: vec![path],
                    command_summary: None,
                })
            }
            Self::Shell(shell) => {
                let summary: String = shell.command().chars().take(240).collect();
                let (result, ok) = shell.run(cancel).await?;
                Ok(ToolOutput {
                    receipt: result.lines().next().unwrap_or_default().into(),
                    content: result,
                    ok,
                    files_read: vec![],
                    files_modified: vec![],
                    command_summary: Some(summary),
                })
            }
            Self::Mcp {
                server,
                tool,
                arguments,
                ..
            } => {
                let (text, ok) = mcp::run(&server, root, tool.as_deref(), &arguments, cancel).await?;
                Ok(ToolOutput {
                    receipt: if ok { "Completed" } else { "Tool failed" }.into(),
                    content: text,
                    ok,
                    files_read: vec![],
                    files_modified: vec![],
                    command_summary: None,
                })
            }
        }
    }
}

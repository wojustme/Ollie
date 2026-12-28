//! One-turn project reads. Only the model receives file contents; the durable
//! tool card contains an access receipt, not a second copy of the file.
use ollie_agents::{AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome, CancellationToken};
use ollie_core::{now_rfc3339, ToolCallKind, ToolCallRecord, ToolCallStatus};
use ollie_workspace::files::{check_path, list_filtered, preview_filtered};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

const MAX_RESULT: usize = 16 * 1024;
const TRUNCATED: &str = "\n[truncated]";
const INVALID: &str = "Invalid tool name or arguments.";
const UNAVAILABLE: &str = "Path unavailable or not permitted.";

pub(super) fn definitions() -> Value {
    json!([
        {"type":"function","function":{
            "name":"list_files",
            "description":"List one directory. Provide a non-empty query to recursively search file paths. Use an empty path for the project root.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"query":{"type":"string"}
            },"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":"read_file",
            "description":"Read numbered UTF-8 lines from a project-relative path. Optional one-based line numbers are inclusive.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"startLine":{"type":"integer","minimum":1},"endLine":{"type":"integer","minimum":1}
            },"required":["path"],"additionalProperties":false}
        }}
    ])
}

#[derive(Default)]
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
}

fn allowed(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let name = lower.as_str();
    !name.starts_with(".env")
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
        match call.name.as_str() {
            "list_files" => {
                let mut args: List = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
                if args.path == "." {
                    args.path.clear();
                }
                check_path(&args.path, true).map_err(|_| UNAVAILABLE)?;
                Ok(Self::List(args))
            }
            "read_file" => {
                let args: Read = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
                check_path(&args.path, false).map_err(|_| UNAVAILABLE)?;
                let start = args.start_line.unwrap_or(1);
                if start == 0 || args.end_line.is_some_and(|end| end < start) {
                    return Err(INVALID);
                }
                Ok(Self::Read(args))
            }
            _ => Err(INVALID),
        }
    }

    fn summary(&self) -> String {
        match self {
            Self::List(args) if args.path.is_empty() => ".".into(),
            Self::List(args) => args.path.clone(),
            Self::Read(args) => format!(
                "{}:{}-{}",
                args.path,
                args.start_line.unwrap_or(1),
                args.end_line
                    .map_or_else(|| "EOF".into(), |n| n.to_string())
            ),
        }
    }

    fn execute(
        self,
        root: &Path,
        cancel: &CancellationToken,
    ) -> Result<(String, String), &'static str> {
        if cancel.is_cancelled() {
            return Err("Cancelled");
        }
        let mut content = String::new();
        let mut truncated;
        let mut receipt;
        match self {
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
                let file = preview_filtered(root, &args.path, allowed).map_err(|_| UNAVAILABLE)?;
                let text = file
                    .text
                    .ok_or("Only plain UTF-8 text files are supported.")?;
                let start = args.start_line.unwrap_or(1);
                let end = args.end_line.unwrap_or(usize::MAX);
                truncated = file.truncated;
                let mut last = 0;
                for (index, line) in text.lines().enumerate().skip(start - 1) {
                    let number = index + 1;
                    if number > end {
                        truncated = false;
                        break;
                    }
                    last = number;
                    let numbered = format!("{number}: {line}\n");
                    let available = MAX_RESULT - TRUNCATED.len() - content.len();
                    if numbered.len() > available {
                        content.push_str(&numbered[..numbered.floor_char_boundary(available)]);
                        truncated = true;
                        break;
                    }
                    content.push_str(&numbered);
                }
                if last == 0 && (start > 1 || file.truncated) {
                    return Err("Line range outside the available preview.");
                }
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
        Ok((content, receipt))
    }
}

pub(super) async fn execute(
    root: &Path,
    call: &Call,
    events: &AgentEventCallback,
    outcome: &mut AgentTurnOutcome,
    cancel: &CancellationToken,
) -> Value {
    let operation = Operation::parse(call);
    let kind = match operation {
        Ok(Operation::List(_)) => ToolCallKind::Search,
        Ok(Operation::Read(_)) => ToolCallKind::Read,
        Err(_) => ToolCallKind::Other,
    };
    let mut tool = ToolCallRecord {
        call_id: call.id.clone(),
        name: if operation.is_ok() {
            call.name.clone()
        } else {
            "invalid_tool".into()
        },
        kind,
        input_summary: operation
            .as_ref()
            .map_or_else(|_| INVALID.into(), Operation::summary),
        output_preview: String::new(),
        status: ToolCallStatus::Running,
        started_at: now_rfc3339(),
        completed_at: None,
    };
    outcome.tool_calls.push(tool.clone());
    let _ = events
        .send(AgentRuntimeEvent::ToolCallStarted {
            tool_call: tool.clone(),
        })
        .await;
    let mut files_read = vec![];
    let result = match operation {
        Err(error) => Err(error),
        Ok(op) => {
            let root = root.to_owned();
            let file = match &op {
                Operation::Read(args) => Some(args.path.clone()),
                _ => None,
            };
            let cancel = cancel.clone();
            let result = tokio::task::spawn_blocking(move || op.execute(&root, &cancel))
                .await
                .unwrap_or(Err(UNAVAILABLE));
            if let (Ok(_), Some(path)) = (&result, file) {
                if !outcome.footprint.files_read.contains(&path) {
                    outcome.footprint.files_read.push(path.clone());
                }
                files_read.push(path);
            }
            result
        }
    };
    let content = match result {
        Ok((text, receipt)) => {
            tool.status = ToolCallStatus::Completed;
            tool.output_preview = receipt;
            text
        }
        Err(error) => {
            tool.status = if error == UNAVAILABLE || error == INVALID {
                ToolCallStatus::Denied
            } else {
                ToolCallStatus::Failed
            };
            tool.output_preview = error.into();
            format!("Error: {error}")
        }
    };
    tool.completed_at = Some(now_rfc3339());
    if let Some(slot) = outcome.tool_calls.last_mut() {
        *slot = tool.clone();
    }
    let _ = events
        .send(AgentRuntimeEvent::ToolCallCompleted {
            tool_call: tool,
            files_read,
            files_modified: vec![],
            command_run: None,
        })
        .await;
    json!({"role":"tool","tool_call_id":call.id,"content":content})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn invoke(root: &Path, name: &str, arguments: Value) -> Result<(String, String), &'static str> {
        Operation::parse(&Call {
            id: "test".into(),
            name: name.into(),
            arguments: arguments.to_string(),
        })?
        .execute(root, &CancellationToken::new())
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
                invoke(root, "read_file", json!({"path":name})).unwrap_err(),
                UNAVAILABLE
            );
        }
        fs::create_dir(root.join(".ssh")).unwrap();
        fs::write(root.join(".ssh/note.txt"), "private").unwrap();
        fs::write(root.join("note.txt"), "visible").unwrap();
        for args in [json!({}), json!({"path":".","query":"note"})] {
            assert_eq!(invoke(root, "list_files", args).unwrap().0, "note.txt\n");
        }
        assert!(invoke(root, "list_files", json!({"path":".ssh"})).is_err());
        assert!(invoke(root, "read_file", json!({"path":".ssh/note.txt"})).is_err());
    }

    #[test]
    fn only_bounded_numbered_plain_text_can_be_read() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        fs::write(root.join("source.txt"), "甲".repeat(MAX_RESULT)).unwrap();
        fs::write(root.join("bin"), b"A\x00B").unwrap();
        let (text, receipt) = invoke(root, "read_file", json!({"path":"source.txt"})).unwrap();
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
            assert!(invoke(root, "read_file", args).is_err());
        }
        assert!(invoke(root, "run_command", json!({})).is_err());
        #[cfg(unix)]
        {
            let dir = tempfile::tempdir().unwrap();
            fs::write(dir.path().join("secret"), "private").unwrap();
            fs::hard_link(dir.path().join("secret"), root.join("alias")).unwrap();
            std::os::unix::fs::symlink(dir.path(), root.join("link")).unwrap();
            assert!(invoke(root, "read_file", json!({"path":"alias"})).is_err());
            assert!(invoke(root, "read_file", json!({"path":"link/secret"})).is_err());
        }
    }
}

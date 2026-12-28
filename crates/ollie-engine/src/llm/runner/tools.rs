//! One-turn project reads. Only the model receives file contents; the durable
//! tool card contains an access receipt, not a second copy of the file.
mod git;
use ollie_agents::{AgentEventCallback, AgentRuntimeEvent, AgentTurnOutcome, CancellationToken};
use ollie_core::{now_rfc3339, ToolCallKind, ToolCallRecord, ToolCallStatus};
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

pub(super) fn definitions() -> Value {
    let mut definitions = json!([
        {"type":"function","function":{
            "name":"list_files",
            "description":"List one directory. Provide a non-empty query to recursively search file paths. Use an empty path for the project root.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"query":{"type":"string"}
            },"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":"read_file",
            "description":"Read numbered UTF-8 lines from a project-relative path. Optional one-based line numbers are inclusive. Use startLine to continue a truncated result. Scans up to 32 MiB.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string"},"startLine":{"type":"integer","minimum":1},"endLine":{"type":"integer","minimum":1}
            },"required":["path"],"additionalProperties":false}
        }},
        {"type":"function","function":{
            "name":"search_text",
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
    definitions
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
    Search(List),
    Git(git::Git),
}

struct Output {
    content: String,
    receipt: String,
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
            "list_files" | "search_text" => {
                let mut args: List = serde_json::from_str(&call.arguments).map_err(|_| INVALID)?;
                if args.path == "." {
                    args.path.clear();
                }
                check_path(&args.path, true).map_err(|_| UNAVAILABLE)?;
                if call.name == "list_files" {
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
            "read_file" => {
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
            files_read,
        })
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
        Ok(Operation::List(_) | Operation::Search(_)) => ToolCallKind::Search,
        Ok(Operation::Read(_) | Operation::Git(_)) => ToolCallKind::Read,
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
            let cancel = cancel.clone();
            tokio::task::spawn_blocking(move || op.execute(&root, &cancel))
                .await
                .unwrap_or(Err(UNAVAILABLE))
        }
    };
    let content = match result {
        Ok(output) => {
            files_read = output.files_read;
            for path in &files_read {
                if !outcome.footprint.files_read.contains(path) {
                    outcome.footprint.files_read.push(path.clone());
                }
            }
            tool.status = ToolCallStatus::Completed;
            tool.output_preview = output.receipt;
            output.content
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
                invoke(root, "read_file", json!({"path":name})).unwrap_err(),
                UNAVAILABLE
            );
            assert_eq!(
                invoke(root, "search_text", json!({"path":name, "query":"send"})).unwrap_err(),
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
                "search_text",
                json!({"path":folder,"query":"private"})
            )
            .is_err());
            assert!(invoke(
                root,
                "read_file",
                json!({"path":format!("{folder}/note.txt")})
            )
            .is_err());
        }
        fs::write(root.join("note.txt"), "visible").unwrap();
        for args in [json!({}), json!({"path":".","query":"note"})] {
            assert_eq!(invoke(root, "list_files", args).unwrap().0, "note.txt\n");
        }
        assert!(invoke(root, "list_files", json!({"path":".ssh"})).is_err());
        assert!(invoke(root, "read_file", json!({"path":".ssh/note.txt"})).is_err());
        for query in ["private", "send"] {
            assert_eq!(
                invoke(root, "search_text", json!({"query":query}))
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
            assert!(invoke(root, "search_text", args).is_err());
        }
        let (text, receipt) = invoke(
            root,
            "search_text",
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

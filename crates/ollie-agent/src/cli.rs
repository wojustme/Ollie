//! Standalone `ollie-agent` terminal CLI:
//! - `ollie-agent --version [--json]`
//! - `ollie-agent -p "<prompt>"` (non-interactive one-shot mode)
//! - `ollie-agent` (lightweight multi-turn line REPL with `[y/a/n]` terminal approvals)

use crate::{
    client::{append_tool_results, build_http_client, build_request_body, stream_completion},
    config::{parse_cli_args, resolve_config, StandaloneConfig},
    format_version,
    tools::{
        needs_actions, parse_plan, ApprovalDetail, Call, PreparedWorkspaceTool, INVALID, REJECTED,
        UNAVAILABLE,
    },
};
use ollie_agents::CancellationToken;
use ollie_core::{
    AgentExecutionMode, TokenUsage, TOOL_DELETE_FILE, TOOL_RUN_COMMAND, TOOL_UPDATE_PLAN,
};
use serde_json::{json, Value};
use std::io::{self, BufRead, IsTerminal, Write};

const MAX_STEPS: usize = 24;
const MAX_TOOL_CALLS: usize = 48;
/// Maximum number of alternating user/assistant messages retained in standalone REPL history.
const MAX_HISTORY_MESSAGES: usize = 64;

fn push_history_turn(history: &mut Vec<Value>, prompt: &str, answer: &str) {
    history.push(json!({"role": "user", "content": prompt}));
    history.push(json!({"role": "assistant", "content": answer}));
    if history.len() > MAX_HISTORY_MESSAGES {
        let excess = history.len() - MAX_HISTORY_MESSAGES;
        // Trim an even number of entries so user/assistant pairs stay aligned.
        let trim = (excess + (excess % 2)).min(history.len());
        history.drain(..trim);
    }
}

const HELP: &str = "\
ollie-agent — Ollie built-in coding agent CLI

USAGE:
  ollie-agent [OPTIONS] [PROMPT]
  ollie-agent -p <PROMPT> [OPTIONS]
  ollie-agent remote-stdio
  ollie-agent --version [--json]

OPTIONS:
  -p, --prompt <TEXT>       Run a single non-interactive turn and exit
  -m, --model <MODEL>       Model ID (e.g. deepseek-flash, gpt-5.4)
      --protocol <PROTO>    openai-completions | openai-responses | anthropic-messages | google-generative-ai
      --base-url <URL>      API base URL (supports custom HTTP/HTTPS gateways)
      --api-key <KEY>       Explicit API key (overrides env and ~/.ollie/agent.toml)
      --effort <LEVEL>      Reasoning effort (none | low | medium | high | max)
      --mode <MODE>         plan | supervised | accept_edits | auto
  -C, --cwd <DIR>           Working directory (defaults to current directory)
      --config <PATH>       Config file path (defaults to ~/.ollie/agent.toml)
      --json                Output machine-readable JSON (with --version or -p)
  -V, --version             Print version information
  -h, --help                Print this help message

ENVIRONMENT:
  OLLIE_AGENT_API_KEY, OLLIE_AGENT_BASE_URL, OLLIE_AGENT_PROTOCOL, OLLIE_AGENT_MODEL
  DEEPSEEK_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY

REPL COMMANDS (interactive mode):
  /mode <plan|supervised|accept_edits|auto>   Switch execution mode
  /model <id>                                 Switch active model
  /clear                                      Clear conversation history
  /help                                       Show REPL commands
  /exit                                       Quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalAnswer {
    AllowOnce,
    AllowTurn,
    Deny,
}

fn system_prompt(cfg: &StandaloneConfig) -> String {
    format!(
        "You are Ollie Agent running directly in the workspace at {}. \
Use the provided project tools accurately, read files before editing, and keep changes minimal and verified. \
Current execution mode: {}.",
        cfg.cwd.display(),
        cfg.mode.as_str()
    )
}

fn needs_prompt(mode: AgentExecutionMode, tool_name: &str, allow_turn: bool) -> bool {
    if allow_turn || mode == AgentExecutionMode::Auto {
        return false;
    }
    match mode {
        AgentExecutionMode::Plan => true,
        AgentExecutionMode::AcceptEdits => matches!(tool_name, TOOL_DELETE_FILE | TOOL_RUN_COMMAND),
        AgentExecutionMode::Supervised => needs_actions(tool_name),
        AgentExecutionMode::Auto => false,
    }
}

fn prompt_terminal_approval(tool_name: &str, detail: &ApprovalDetail) -> ApprovalAnswer {
    let mut err = io::stderr().lock();
    let _ = writeln!(err, "\n--- Approval required: {tool_name} ---");
    match detail {
        ApprovalDetail::Edit { path, diff, .. } => {
            let _ = writeln!(err, "File: {path}\n{diff}");
        }
        ApprovalDetail::Shell {
            command,
            cwd,
            timeout_ms,
            ..
        } => {
            let _ = writeln!(err, "CWD: {cwd} (timeout {timeout_ms}ms)\nCommand: {command}");
        }
        ApprovalDetail::Mcp {
            server_id,
            tool_name,
            ..
        } => {
            let _ = writeln!(err, "MCP server: {server_id}, tool: {tool_name:?}");
        }
    }
    let _ = write!(err, "Allow? [y] once / [a] this turn / [N] deny: ");
    let _ = err.flush();
    drop(err);

    let mut line = String::new();
    if io::stdin().read_line(&mut line).is_err() {
        return ApprovalAnswer::Deny;
    }
    match line.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" => ApprovalAnswer::AllowOnce,
        "a" | "all" | "turn" => ApprovalAnswer::AllowTurn,
        _ => ApprovalAnswer::Deny,
    }
}

#[derive(Debug, Default)]
pub struct TurnResult {
    pub answer: String,
    pub tool_calls: usize,
    pub usage: Option<TokenUsage>,
}

pub async fn run_turn<FApprove, FDelta>(
    http: &reqwest::Client,
    cfg: &StandaloneConfig,
    history: &mut Vec<Value>,
    prompt: &str,
    cancel: &CancellationToken,
    mut on_delta: FDelta,
    mut on_approve: FApprove,
) -> Result<TurnResult, String>
where
    FDelta: FnMut(&str),
    FApprove: FnMut(&str, &ApprovalDetail) -> ApprovalAnswer,
{
    let allow_actions = cfg.mode != AgentExecutionMode::Plan;
    let system = system_prompt(cfg);
    let mut turn_messages = history.clone();
    turn_messages.push(json!({"role": "user", "content": prompt}));

    let mut followup: Vec<Value> = Vec::new();
    let mut total_tools = 0usize;
    let mut allow_turn = false;
    let mut answer = String::new();
    let mut last_usage = None;

    for step in 1..=MAX_STEPS {
        if cancel.is_cancelled() {
            return Err("Cancelled".into());
        }
        let closing = step == MAX_STEPS || total_tools >= MAX_TOOL_CALLS;
        let body = build_request_body(
            cfg,
            &system,
            &turn_messages,
            &followup,
            !closing,
            allow_actions,
        );
        let reply = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err("Cancelled".into()),
            res = stream_completion(http, cfg, &body, |d| on_delta(d)) => res?,
        };
        if !reply.text.is_empty() {
            if !answer.is_empty() {
                answer.push('\n');
            }
            answer.push_str(&reply.text);
        }
        if reply.usage.is_some() {
            last_usage = reply.usage;
        }
        if reply.calls.is_empty() {
            push_history_turn(history, prompt, &answer);
            return Ok(TurnResult {
                answer,
                tool_calls: total_tools,
                usage: last_usage,
            });
        }
        if closing {
            return Err("Reached maximum tool steps for this turn.".into());
        }

        let mut results = Vec::with_capacity(reply.calls.len());
        let mut declined = false;
        for call in &reply.calls {
            let content = if declined {
                format!(
                    "Error: {REJECTED} Skipped because an earlier tool call in this batch was declined."
                )
            } else {
                total_tools += 1;
                execute_standalone_call(
                    cfg,
                    call,
                    allow_actions,
                    &mut allow_turn,
                    &mut declined,
                    cancel,
                    &mut on_approve,
                )
                .await
            };
            results.push(json!({
                "role": "tool",
                "tool_call_id": call.id,
                "content": content,
            }));
        }
        if cancel.is_cancelled() {
            return Err("Cancelled".into());
        }
        followup.extend(reply.replay);
        append_tool_results(cfg.protocol, &mut followup, results);
        if declined {
            let final_body =
                build_request_body(cfg, &system, &turn_messages, &followup, false, false);
            let summary = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err("Cancelled".into()),
                res = stream_completion(http, cfg, &final_body, |d| on_delta(d)) => res?,
            };
            if !summary.text.is_empty() {
                if !answer.is_empty() {
                    answer.push('\n');
                }
                answer.push_str(&summary.text);
            }
            push_history_turn(history, prompt, &answer);
            return Ok(TurnResult {
                answer,
                tool_calls: total_tools,
                usage: summary.usage.or(last_usage),
            });
        }
    }
    Err("Reached maximum steps for this turn.".into())
}

async fn execute_standalone_call<FApprove>(
    cfg: &StandaloneConfig,
    call: &Call,
    allow_actions: bool,
    allow_turn: &mut bool,
    declined: &mut bool,
    cancel: &CancellationToken,
    on_approve: &mut FApprove,
) -> String
where
    FApprove: FnMut(&str, &ApprovalDetail) -> ApprovalAnswer,
{
    if call.name == TOOL_UPDATE_PLAN {
        return match parse_plan(&call.arguments) {
            Ok(steps) => format!("Plan updated ({} steps).", steps.len()),
            Err(e) => format!("Error: {e}"),
        };
    }
    if needs_actions(&call.name) && !allow_actions {
        return format!("Error: {UNAVAILABLE}");
    }
    let root = cfg.cwd.clone();
    let call_clone = call.clone();
    let prepared = match tokio::task::spawn_blocking(move || {
        PreparedWorkspaceTool::prepare(&root, &call_clone)
    })
    .await
    {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return format!("Error: {e}"),
        Err(_) => return format!("Error: {INVALID}"),
    };
    if let Some(detail) = prepared.approval_detail(&cfg.cwd, &call.name) {
        if needs_prompt(cfg.mode, &call.name, *allow_turn) {
            match on_approve(&call.name, &detail) {
                ApprovalAnswer::AllowOnce => {}
                ApprovalAnswer::AllowTurn => *allow_turn = true,
                ApprovalAnswer::Deny => {
                    *declined = true;
                    return format!("Error: {REJECTED}");
                }
            }
        }
    }
    match prepared.execute(&cfg.cwd, cancel).await {
        Ok(out) => out.content,
        Err(err) => format!("Error: {err}"),
    }
}

pub async fn run_cli(args: Vec<String>) -> i32 {
    let overrides = match parse_cli_args(&args) {
        Ok(v) => v,
        Err(err) => {
            eprintln!("error: {err}");
            return 2;
        }
    };
    if overrides.show_help {
        println!("{HELP}");
        return 0;
    }
    if overrides.show_version {
        println!("{}", format_version(overrides.json));
        return 0;
    }

    let stdin_is_tty = io::stdin().is_terminal();
    let mut prompt = overrides.prompt.clone();
    if prompt.is_none() && !stdin_is_tty {
        let mut piped = String::new();
        if io::stdin().read_line(&mut piped).is_ok() {
            let mut rest = String::new();
            let _ = io::Read::read_to_string(&mut io::stdin(), &mut rest);
            piped.push_str(&rest);
            let trimmed = piped.trim().to_owned();
            if !trimmed.is_empty() {
                prompt = Some(trimmed);
            }
        }
    }

    let interactive = prompt.is_none() && stdin_is_tty;
    let mut cfg = match resolve_config(&overrides, interactive) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("error: {err}");
            return 2;
        }
    };
    let http = match build_http_client() {
        Ok(c) => c,
        Err(err) => {
            eprintln!("error: {err}");
            return 1;
        }
    };

    if let Some(prompt_text) = prompt {
        let cancel = CancellationToken::new();
        let cancel_sig = cancel.clone();
        tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            cancel_sig.cancel();
        });
        let mut history = Vec::new();
        let json_mode = overrides.json;
        let can_prompt = stdin_is_tty && !json_mode;
        let res = run_turn(
            &http,
            &cfg,
            &mut history,
            &prompt_text,
            &cancel,
            |delta| {
                if !json_mode {
                    print!("{delta}");
                    let _ = io::stdout().flush();
                }
            },
            |name, detail| {
                if can_prompt {
                    prompt_terminal_approval(name, detail)
                } else {
                    ApprovalAnswer::Deny
                }
            },
        )
        .await;
        return match res {
            Ok(turn) => {
                if json_mode {
                    let payload = json!({
                        "version": crate::AGENT_VERSION,
                        "model": cfg.model,
                        "mode": cfg.mode.as_str(),
                        "answer": turn.answer,
                        "toolCalls": turn.tool_calls,
                        "usage": turn.usage,
                    });
                    println!("{payload}");
                } else {
                    println!();
                }
                0
            }
            Err(err) => {
                if json_mode {
                    println!("{}", json!({ "error": err }));
                } else {
                    eprintln!("\nerror: {err}");
                }
                1
            }
        };
    }

    // Lightweight multi-turn line REPL
    println!(
        "{} | model: {} | mode: {} | cwd: {}",
        format_version(false),
        cfg.model,
        cfg.mode.as_str(),
        cfg.cwd.display()
    );
    println!("Type your message, or /help for commands, /exit to quit.");

    let mut history = Vec::new();
    let stdin = io::stdin();
    loop {
        print!("\nollie> ");
        let _ = io::stdout().flush();
        let mut line = String::new();
        match stdin.lock().read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(err) => {
                eprintln!("read error: {err}");
                return 1;
            }
        }
        let input = line.trim();
        if input.is_empty() {
            continue;
        }
        if let Some(cmd) = input.strip_prefix('/') {
            let mut parts = cmd.split_whitespace();
            match parts.next().unwrap_or("") {
                "exit" | "quit" => break,
                "clear" => {
                    history.clear();
                    println!("History cleared.");
                }
                "help" => println!("{HELP}"),
                "mode" => {
                    if let Some(next) = parts.next() {
                        cfg.mode = AgentExecutionMode::parse_flexible(next);
                        println!("Mode set to {}", cfg.mode.as_str());
                    } else {
                        println!("Current mode: {}", cfg.mode.as_str());
                    }
                }
                "model" => {
                    if let Some(next) = parts.next() {
                        cfg.model = next.to_owned();
                        println!("Model set to {}", cfg.model);
                    } else {
                        println!("Current model: {}", cfg.model);
                    }
                }
                other => println!("Unknown command '/{other}'. Try /help."),
            }
            continue;
        }

        let cancel = CancellationToken::new();
        let cancel_sig = cancel.clone();
        let sig_task = tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            cancel_sig.cancel();
        });
        let res = run_turn(
            &http,
            &cfg,
            &mut history,
            input,
            &cancel,
            |delta| {
                print!("{delta}");
                let _ = io::stdout().flush();
            },
            prompt_terminal_approval,
        )
        .await;
        sig_task.abort();
        match res {
            Ok(_) => println!(),
            Err(err) => eprintln!("\nerror: {err}"),
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_core::LlmProtocol;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn mock_openai_server(responses: Vec<String>) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let idx = Arc::new(AtomicUsize::new(0));
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let step = idx.fetch_add(1, Ordering::SeqCst);
                let Some(body) = responses.get(step).cloned() else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    let _ = sock.read(&mut buf).await;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn standalone_turn_runs_tools_and_enforces_approvals() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("hello.txt"), "hello world\n").unwrap();

        let step1 = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "choices": [{
                    "index": 0,
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "id": "call_1",
                            "type": "function",
                            "function": {
                                "name": ollie_core::TOOL_EDIT_FILE,
                                "arguments": json!({
                                    "path": "hello.txt",
                                    "oldText": "hello world",
                                    "newText": "hello ollie"
                                }).to_string()
                            }
                        }]
                    },
                    "finish_reason": "tool_calls"
                }]
            })
        );
        let step2 = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "choices": [{
                    "index": 0,
                    "delta": { "content": "Updated hello.txt" },
                    "finish_reason": "stop"
                }]
            })
        );
        let (base_url, server) = mock_openai_server(vec![step1, step2]).await;

        let cfg = StandaloneConfig {
            protocol: LlmProtocol::OpenaiCompletions,
            base_url,
            api_key: "test-key".into(),
            model: "custom-model".into(),
            effort: None,
            mode: AgentExecutionMode::Supervised,
            cwd: dir.path().canonicalize().unwrap(),
            max_tokens: 1024,
            deepseek: false,
        };
        let http = build_http_client().unwrap();
        let mut history = Vec::new();
        let mut prompted = false;
        let result = run_turn(
            &http,
            &cfg,
            &mut history,
            "update greeting",
            &CancellationToken::new(),
            |_| {},
            |tool, detail| {
                assert_eq!(tool, ollie_core::TOOL_EDIT_FILE);
                assert!(matches!(detail, ApprovalDetail::Edit { path, .. } if path == "hello.txt"));
                prompted = true;
                ApprovalAnswer::AllowOnce
            },
        )
        .await
        .unwrap();
        server.abort();
        assert!(prompted);
        assert_eq!(result.answer, "Updated hello.txt");
        assert_eq!(result.tool_calls, 1);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("hello.txt")).unwrap(),
            "hello ollie\n"
        );
    }

    #[test]
    fn cli_parses_custom_gateway_and_toml_config() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_file = dir.path().join("agent.toml");
        std::fs::write(
            &cfg_file,
            r#"
protocol = "anthropic-messages"
base_url = "http://127.0.0.1:9000/v1"
api_key = "local-token"
model = "internal-claude"
mode = "accept_edits"
"#,
        )
        .unwrap();
        let overrides = parse_cli_args(&[
            "--config".into(),
            cfg_file.to_string_lossy().into_owned(),
            "--cwd".into(),
            dir.path().to_string_lossy().into_owned(),
            "-p".into(),
            "check".into(),
        ])
        .unwrap();
        let cfg = resolve_config(&overrides, false).unwrap();
        assert_eq!(cfg.protocol, LlmProtocol::AnthropicMessages);
        assert_eq!(cfg.base_url, "http://127.0.0.1:9000/v1");
        assert_eq!(cfg.api_key, "local-token");
        assert_eq!(cfg.model, "internal-claude");
        assert_eq!(cfg.mode, AgentExecutionMode::AcceptEdits);
    }

    #[tokio::test]
    async fn multi_tool_decline_emits_tool_results_for_all_calls_in_batch() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "old a\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "old b\n").unwrap();

        let step1 = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "choices": [{
                    "index": 0,
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "call_a",
                                "type": "function",
                                "function": {
                                    "name": ollie_core::TOOL_EDIT_FILE,
                                    "arguments": json!({
                                        "path": "a.txt",
                                        "oldText": "old a",
                                        "newText": "new a"
                                    }).to_string()
                                }
                            },
                            {
                                "index": 1,
                                "id": "call_b",
                                "type": "function",
                                "function": {
                                    "name": ollie_core::TOOL_EDIT_FILE,
                                    "arguments": json!({
                                        "path": "b.txt",
                                        "oldText": "old b",
                                        "newText": "new b"
                                    }).to_string()
                                }
                            }
                        ]
                    },
                    "finish_reason": "tool_calls"
                }]
            })
        );
        let step2 = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "choices": [{
                    "index": 0,
                    "delta": { "content": "Stopped after decline." },
                    "finish_reason": "stop"
                }]
            })
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured_bodies = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let bodies_clone = Arc::clone(&captured_bodies);
        let responses = [step1, step2];
        let idx = Arc::new(AtomicUsize::new(0));
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let step = idx.fetch_add(1, Ordering::SeqCst);
                let Some(body) = responses.get(step).cloned() else {
                    break;
                };
                let bodies_inner = Arc::clone(&bodies_clone);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    if let Some((_, json_part)) = raw.split_once("\r\n\r\n") {
                        if let Ok(val) = serde_json::from_str::<Value>(json_part) {
                            bodies_inner.lock().unwrap().push(val);
                        }
                    }
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let cfg = StandaloneConfig {
            protocol: LlmProtocol::OpenaiCompletions,
            base_url: format!("http://{addr}"),
            api_key: "test-key".into(),
            model: "custom-model".into(),
            effort: None,
            mode: AgentExecutionMode::Supervised,
            cwd: dir.path().canonicalize().unwrap(),
            max_tokens: 1024,
            deepseek: false,
        };
        let http = build_http_client().unwrap();
        let mut history = Vec::new();
        let mut approve_calls = 0usize;
        let res = run_turn(
            &http,
            &cfg,
            &mut history,
            "edit both files",
            &CancellationToken::new(),
            |_| {},
            |_, _| {
                approve_calls += 1;
                ApprovalAnswer::Deny
            },
        )
        .await
        .unwrap();
        server.abort();

        assert_eq!(approve_calls, 1, "second call must not prompt after decline");
        assert_eq!(res.answer, "Stopped after decline.");
        assert_eq!(std::fs::read_to_string(dir.path().join("a.txt")).unwrap(), "old a\n");
        assert_eq!(std::fs::read_to_string(dir.path().join("b.txt")).unwrap(), "old b\n");

        let bodies = captured_bodies.lock().unwrap();
        assert_eq!(bodies.len(), 2);
        let msgs = bodies[1]["messages"].as_array().unwrap();
        let tool_ids: Vec<&str> = msgs
            .iter()
            .filter(|m| m["role"] == "tool")
            .filter_map(|m| m["tool_call_id"].as_str())
            .collect();
        assert_eq!(
            tool_ids,
            vec!["call_a", "call_b"],
            "follow-up request must include tool_result for every call in batch"
        );
    }

    #[test]
    fn repl_history_is_bounded_and_preserves_user_assistant_pairs() {
        let mut history = Vec::new();
        for i in 0..50 {
            push_history_turn(&mut history, &format!("u{i}"), &format!("a{i}"));
        }
        assert_eq!(history.len(), MAX_HISTORY_MESSAGES);
        assert_eq!(history[0]["role"], "user");
        assert_eq!(history[1]["role"], "assistant");
        assert_eq!(history.last().unwrap()["content"], "a49");
    }
}

//! Manual live check. Keep the real desktop account outside the test harness,
//! even when running all ignored tests or inheriting old live-test variables.
use ollie_agents::AgentRuntime;
use ollie_core::{
    CreateProjectInput, CreateThreadInput, EngineEvent, KeepAwakeMode, LlmConfig, LlmProtocol,
    OlliePaths, SendMessageInput, ToolCallStatus, TurnStatus, WorktreePolicy,
};
use ollie_engine::{platform::keep_awake::KeepAwakeController, HostBridge, OllieEngine};
use ollie_storage::OllieStore;
use std::{sync::Arc, time::Duration};
use tokio::sync::mpsc;

struct Bridge(mpsc::UnboundedSender<EngineEvent>);
impl HostBridge for Bridge {
    fn emit_event(&self, event: &EngineEvent) {
        if matches!(
            event,
            EngineEvent::TurnFinished { .. } | EngineEvent::TurnDelta { .. }
        ) {
            let _ = self.0.send(event.clone());
        }
    }
    fn notify(&self, _: &str, _: &str) {}
    fn update_tray(&self, _: usize, _: usize, _: KeepAwakeMode, _: bool) {}
}

fn live_provider(args: &[String]) -> Result<(&'static str, LlmProtocol), &'static str> {
    const USAGE: &str = "Accesses desktop credentials and spends real model quota. Required: --use-keychain <deepseek-openai|deepseek-anthropic|chatgpt>";
    let [flag, provider] = args else {
        return Err(USAGE);
    };
    match (flag.as_str(), provider.as_str()) {
        ("--use-keychain", "deepseek-openai") => Ok(("deepseek", LlmProtocol::OpenaiCompletions)),
        ("--use-keychain", "deepseek-anthropic") => {
            Ok(("deepseek", LlmProtocol::AnthropicMessages))
        }
        ("--use-keychain", "chatgpt") => Ok(("chatgpt", LlmProtocol::OpenaiResponses)),
        _ => Err(USAGE),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (id, protocol) = live_provider(&std::env::args().skip(1).collect::<Vec<_>>())?;
    let paths = OlliePaths::resolve()?;
    let config: LlmConfig = {
        let db = rusqlite::Connection::open_with_flags(
            paths.db_path(),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let raw: String = db.query_row(
            "SELECT value_json FROM settings WHERE key='llm_config_v1'",
            [],
            |row| row.get(0),
        )?;
        serde_json::from_str(&raw)?
    };
    // Never move an existing key to a different URL, protocol, or account.
    let p = config
        .providers
        .iter()
        .find(|p| p.id == id && p.protocol == protocol && p.connected)
        .ok_or("Connect the requested protocol in Ollie first")?;
    let model = p
        .models
        .iter()
        .find(|m| m.enabled && m.tools && (id != "deepseek" || m.id == "deepseek-flash"))
        .ok_or("No enabled test model with tools")?;
    let key = p.model_key(model);
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("fixture");
    std::fs::create_dir(&root)?;
    std::fs::write(root.join("example.txt"), "demo_marker=SUNSET37\n")?;
    let store = Arc::new(OllieStore::open_in_memory()?);
    store.save_llm_config(&config)?;
    let (tx, mut rx) = mpsc::unbounded_channel();
    // ChatGPT's renewable grant is bound to the original OS vault directory.
    let paths = if id == "chatgpt" {
        paths
    } else {
        OlliePaths::new(tmp.path().join("state"))
    };
    let engine = OllieEngine::new(
        paths,
        store,
        Arc::new(AgentRuntime::new()),
        Arc::new(KeepAwakeController::new(KeepAwakeMode::Off)),
        Arc::new(Bridge(tx)),
    );
    if id == "deepseek" {
        engine
            .test_llm_connection(p.clone(), None, model.id.clone())
            .await?;
        eprintln!("Short connection probe succeeded");
    }
    let project = engine
        .create_project(CreateProjectInput {
            name: "Ollie synthetic test".into(),
            repo_root_path: root.to_string_lossy().into_owned(),
            default_agent_id: Some("ollie".into()),
            worktree_policy: Some(WorktreePolicy::SharedInPlace),
            ..Default::default()
        })
        .await?;
    let thread = engine.create_thread(CreateThreadInput {
        project_id: Some(project.project_id),
        agent_id: Some("ollie".into()),
        model_id: Some(key),
        ..Default::default()
    })?;
    for (allow, prompt) in [
        (
            true,
            "Call search_text with the exact query demo_marker. Reply only with its value.",
        ),
        (
            false,
            "Repeat the same value from the previous answer. No other words.",
        ),
    ] {
        let turn = engine
            .send_message(SendMessageInput {
                thread_id: thread.thread_id.clone(),
                prompt: prompt.into(),
                allow_project_read: allow,
                project_read_version: allow.then_some(2),
                reasoning_effort: (id == "deepseek").then(|| Some("none".into())),
                ..Default::default()
            })
            .await?;
        let mut streamed = false;
        let done = tokio::time::timeout(Duration::from_secs(90), async {
            while let Some(event) = rx.recv().await {
                match event {
                    EngineEvent::TurnDelta {
                        text_delta: Some(text),
                        ..
                    } if !text.is_empty() => streamed = true,
                    EngineEvent::TurnFinished { turn: done } if done.turn_id == turn.turn_id => {
                        return Some(done)
                    }
                    _ => {}
                }
            }
            None
        })
        .await?
        .ok_or("No terminal event")?;
        if done.status != TurnStatus::Completed {
            return Err(done
                .error_message
                .unwrap_or_else(|| "Inference failed".into())
                .into());
        }
        assert!(
            streamed && done.assistant_text.contains("SUNSET37"),
            "Missing streamed fixture answer"
        );
        if allow {
            assert!(done
                .tool_calls
                .iter()
                .any(|c| c.name == "search_text" && c.status == ToolCallStatus::Completed));
        } else {
            assert!(done.tool_calls.is_empty());
        }
        eprintln!(
            "Turn {} passed, {} tool calls",
            done.seq,
            done.tool_calls.len()
        );
    }
    assert!(engine.thread_usage(&thread.thread_id)?.context.is_some());
    Ok(())
}

#[test]
fn requires_explicit_keychain_access_and_one_known_provider() {
    assert!(live_provider(&[]).is_err());
    assert!(live_provider(&["deepseek-openai".into()]).is_err());
    assert!(live_provider(&["--use-keychain".into()]).is_err());
    assert!(live_provider(&["--ignored".into(), "chatgpt".into()]).is_err());
    assert!(live_provider(&["--use-keychain".into(), "unknown".into()]).is_err());
    assert!(live_provider(&["--use-keychain".into(), "chatgpt".into(), "extra".into()]).is_err());
    for provider in ["deepseek-openai", "deepseek-anthropic", "chatgpt"] {
        assert!(live_provider(&["--use-keychain".into(), provider.into()]).is_ok());
    }
}

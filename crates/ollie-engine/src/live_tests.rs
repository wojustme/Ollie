//! Opt-in only. Uses the installed CLIs, their own profiles and real inference.
use super::*;
use ollie_core::ContextExecutionMode::{NativeResume, ReplayFolded};
use std::time::{Duration, Instant};

struct Live {
    _tmp: tempfile::TempDir,
    engine: Arc<OllieEngine>,
    bridge: Arc<MockHostBridge>,
    id: String,
}

impl Live {
    async fn new() -> Self {
        assert_eq!(
            std::env::var("OLLIE_LIVE_TEST").as_deref(),
            Ok("1"),
            "Set OLLIE_LIVE_TEST=1 to use real CLI quota"
        );
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let paths = OlliePaths::new(base.join("ollie"));
        paths.ensure_dirs().unwrap();
        let store = Arc::new(OllieStore::open(&paths.db_path()).unwrap());
        let bridge = MockHostBridge::new();
        let engine = OllieEngine::new(
            paths,
            store,
            Arc::new(AgentRuntime::new()),
            Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Off)),
            bridge.clone(),
        );
        let root = base.join("project");
        fs::create_dir(&root).unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.name", "Ollie Tests"],
            vec!["config", "user.email", "test@example.invalid"],
            vec!["config", "commit.gpgsign", "false"],
            vec!["commit", "--allow-empty", "-m", "base"],
        ] {
            ollie_workspace::run_git(&root, &args).await.unwrap();
        }
        let project = engine
            .create_project(CreateProjectInput {
                name: "Ollie Live".into(),
                repo_root_path: root.display().to_string(),
                default_agent_id: Some("codex".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        let id = engine
            .create_thread(CreateThreadInput {
                project_id: Some(project.project_id),
                ..Default::default()
            })
            .unwrap()
            .thread_id;
        Self {
            _tmp: tmp,
            engine,
            bridge,
            id,
        }
    }

    async fn send(
        &self,
        id: &str,
        agent: &str,
        prompt: &str,
        auto_review: bool,
        attachments: Vec<AttachmentRef>,
    ) -> TurnRecord {
        eprintln!(
            "sending {agent}, review={auto_review}, media={}",
            attachments.len()
        );
        self.send_input(SendMessageInput {
            thread_id: id.into(),
            agent_id: Some(agent.into()),
            prompt: prompt.into(),
            auto_review,
            attachments,
            execution_mode: Some(if auto_review || id != self.id {
                AgentExecutionMode::AcceptEdits
            } else {
                AgentExecutionMode::Supervised
            }),
            reasoning_effort: Some(Some("low".into())),
            ..Default::default()
        })
        .await
    }

    async fn send_input(&self, input: SendMessageInput) -> TurnRecord {
        let e = &self.engine;
        let start = Instant::now();
        let mut cursor = self.bridge.events.lock().len();
        let auto_review = input.auto_review;
        let turn = e.send_message(input).await.unwrap();
        let id = &turn.thread_id;
        let target = turn.seq + i64::from(auto_review);
        let mut finished = false;
        let result = tokio::time::timeout(
            Duration::from_secs(if auto_review { 180 } else { 90 }),
            async {
                loop {
                    {
                        let events = self.bridge.events.lock();
                        for ev in &events[cursor..] {
                            match ev {
                                EngineEvent::TurnFinished { turn: t } => {
                                    eprintln!(
                                        "{:.1}s #{} {} {:?} {:?} tools={} answer={:?}",
                                        start.elapsed().as_secs_f64(),
                                        t.seq,
                                        t.agent_id,
                                        t.status,
                                        t.context_mode,
                                        t.tool_calls.len(),
                                        t.assistant_text.chars().take(240).collect::<String>()
                                    );
                                    if t.status != TurnStatus::Completed
                                        || t.assistant_text.trim().is_empty()
                                    {
                                        return Err(format!(
                                            "empty or failed {}: {:?}",
                                            t.agent_id, t.error_message
                                        ));
                                    }
                                    finished |= t.seq == target;
                                }
                                EngineEvent::ReviewSkipped { reason, .. } => {
                                    return Err(reason.clone())
                                }
                                EngineEvent::ApprovalRequested { approval } => {
                                    return Err(format!(
                                        "unexpected approval for {}",
                                        approval.tool_name
                                    ))
                                }
                                EngineEvent::QuestionRequested { .. } => {
                                    return Err("unexpected interactive request".to_owned())
                                }
                                EngineEvent::SystemNotice { message, .. } => eprintln!(
                                    "notice: {}",
                                    message.chars().take(240).collect::<String>()
                                ),
                                _ => {}
                            }
                        }
                        cursor = events.len();
                    }
                    if finished && e.scheduler.exclusive(id).is_ok() {
                        return Ok(e.store.turn_at(id, target).unwrap());
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
        )
        .await
        .unwrap_or_else(|_| Err("turn timeout".to_owned()));
        if let Err(msg) = &result {
            let _ = e.cancel_turn(id);
            e.shutdown().await.unwrap();
            panic!("{msg}");
        }
        result.unwrap()
    }

    async fn recall(&self, id: &str, agent: &str, query: &str, expected: &str) -> TurnRecord {
        let t = self
            .send(
                id,
                agent,
                &format!("{query} Reply with the value only. Use no tools or files."),
                false,
                vec![],
            )
            .await;
        assert_eq!(t.assistant_text.trim().trim_matches('`'), expected);
        assert!(t.tool_calls.is_empty());
        t
    }
}

fn marker() -> String {
    new_id("v")[2..10].to_string()
}

#[tokio::test]
#[ignore = "real conversation settings on Antigravity and Codex; consumes quota"]
async fn live_conversation_config() {
    let h = Live::new().await;
    for (agent, model, effort, speed) in [
        ("antigravity", "gemini-4-carbon", "low", None),
        ("codex", "gpt-6.2-astra", "high", Some("standard")),
    ] {
        for (model, effort, speed, mode) in [
            (Some(model), Some(effort), speed, ReplayFolded),
            // The engine deliberately replays when clearing an override:
            // the native CLI may have persisted it beyond this process.
            (None, None, None, ReplayFolded),
            (None, None, None, NativeResume),
        ] {
            // Explicit nulls reset saved options. The send inherits all of them.
            h.engine
                .update_thread(UpdateThreadInput {
                    thread_id: h.id.clone(),
                    active_agent_id: Some(agent.into()),
                    active_model_id: Some(model.map(str::to_owned)),
                    reasoning_effort: Some(effort.map(str::to_owned)),
                    inference_speed: Some(speed.map(str::to_owned)),
                    ..Default::default()
                })
                .unwrap();
            let token = marker();
            let turn = h
                .send_input(SendMessageInput {
                    thread_id: h.id.clone(),
                    prompt: format!("Do not use tools or access files. Reply exactly {token}"),
                    ..Default::default()
                })
                .await;
            assert_eq!(turn.assistant_text.trim(), token);
            assert!(turn.tool_calls.is_empty());
            assert_eq!(turn.context_mode, mode);
            assert_eq!(turn.agent_id, agent);
            if let Some(m) = model {
                assert_eq!(turn.model_id.as_deref(), Some(m));
            }
            if let Some(e) = effort {
                assert_eq!(turn.reasoning_effort.as_deref(), Some(e));
            }
            if let Some(s) = speed {
                assert_eq!(turn.inference_speed.as_deref(), Some(s));
            }
            let saved = h.engine.store.get_thread(&h.id).unwrap();
            assert_eq!(saved.active_agent_id, agent);
            assert_eq!(saved.active_model_id.as_deref(), model);
            assert_eq!(saved.reasoning_effort.as_deref(), effort);
            assert_eq!(saved.inference_speed.as_deref(), speed);
        }
    }
    h.engine.shutdown().await.unwrap();
}

#[tokio::test]
#[ignore = "real Codex and Antigravity sessions; consumes quota"]
async fn live_handoff() {
    let h = Live::new().await;
    let id = &h.id;
    let (a, b, c) = (marker(), marker(), marker());
    h.recall(
        id,
        "codex",
        &format!("Remember ALPHA={a}. What is ALPHA?"),
        &a,
    )
    .await;
    let t = h
        .recall(
            id,
            "antigravity",
            &format!("Remember BETA={b}. What was ALPHA?"),
            &a,
        )
        .await;
    assert_eq!(t.handoff_from_agent_id.as_deref(), Some("codex"));
    assert_eq!(t.context_mode, ReplayFolded);
    h.engine.agents.trim_idle(Duration::ZERO, 0).await;
    let t = h
        .recall(
            id,
            "codex",
            &format!("Remember GAMMA={c}. What was BETA?"),
            &b,
        )
        .await;
    assert_eq!(t.handoff_from_agent_id.as_deref(), Some("antigravity"));
    assert_eq!(t.context_mode, NativeResume);
    let t = h.recall(id, "antigravity", "What was GAMMA?", &c).await;
    assert_eq!(t.handoff_from_agent_id.as_deref(), Some("codex"));
    assert_eq!(t.context_mode, NativeResume);
    h.engine.shutdown().await.unwrap();
}

#[cfg(target_os = "macos")]
async fn media(agent: &str, audio: bool) {
    let h = Live::new().await;
    let dir = h._tmp.path().join("media");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/live-media.sh");
    let image = "58421";
    let speech = "7924";
    let text = marker();
    assert!(std::process::Command::new("bash")
        .arg(script)
        .arg(&dir)
        .args([image, speech])
        .status()
        .unwrap()
        .success());
    let filename = format!("{}.txt", marker());
    fs::write(dir.join(&filename), format!("Label={text}\n")).unwrap();
    let mut names = vec!["image.png", filename.as_str()];
    let mut expected = format!("{image} {text}");
    let mut query = String::from(
        "Read the attached files. Return only the digits in the image and the Label value in the text file",
    );
    if audio {
        names.push("audio.wav");
        query.push_str(" and then the spoken digits in the audio");
        expected.push_str(&format!(" {speech}"));
    }
    query.push_str(", separated by single spaces. No tools or file access. If an item is unavailable write MISSING in its place.");
    let files = names
        .iter()
        .map(|name| {
            h.engine
                .stage_attachment(dir.join(name).to_str().unwrap())
                .unwrap()
        })
        .collect();
    let t = h.send(&h.id, agent, &query, false, files).await;
    assert_eq!(t.attachments.len(), names.len());
    assert_eq!(t.assistant_text.trim(), expected);
    assert!(t.tool_calls.is_empty());
    // The filename occurs only in attachment metadata, never in either prompt or answer.
    let peer = crate::collaboration::peer(agent).unwrap();
    let next = h.recall(&h.id, peer,
        "What was the exact filename of the previous turn's text attachment, including extension?",
        &filename).await;
    h.engine.shutdown().await.unwrap();
    assert_eq!(next.handoff_from_agent_id.as_deref(), Some(agent));
    assert!(next.attachments.is_empty());
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "real Codex attachment and handoff to Antigravity; consumes quota"]
async fn live_media_codex() {
    media("codex", false).await;
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "real Antigravity attachment and handoff to Codex; consumes quota"]
async fn live_media_antigravity() {
    media("antigravity", true).await;
}

async fn review_and_fork(writer: &str, reviewer: &str) {
    let h = Live::new().await;
    let e = &h.engine;
    let id = &h.id;
    let seal = marker();
    let prompt = format!(
        "Remember SEAL={seal} for my next message only. Never save it to disk. \
         Use the built-in edit tool to create gate.py in the current workspace with exactly \
         these two lines. No other files, shell, or tests. Reply only DONE.\n\n\
         def eligible(count):  # Admit groups of at least 10\n    return count > 10\n"
    );
    let review = h.send(id, writer, &prompt, true, vec![]).await;
    assert_eq!(review.agent_id, reviewer);
    assert_eq!(review.review_of_seq, Some(1));
    assert_eq!(review.execution_mode, AgentExecutionMode::Plan);
    assert!(review.post_snapshot_ref.is_none());
    assert!(review.tool_calls.is_empty());
    assert_eq!(e.list_snapshot_seqs(id).unwrap(), [1]);
    let diff = e.get_thread_diff(id, Some(1)).await.unwrap();
    assert_eq!(diff.files.len(), 1);
    assert_eq!(diff.files[0].path, "gate.py");
    assert!(diff.files[0].patch.contains("+    return count > 10"));
    let report = &review.assistant_text;
    assert!(
        report.contains("10")
            && report.contains("gate.py")
            && (report.contains(">=") || report.contains('≥'))
    );
    let parent = e.store.get_thread(id).unwrap();
    assert_eq!(parent.active_agent_id, writer);
    assert!(parent.native_session_id.is_some());
    let child = e.fork_thread(id, None).await.unwrap();
    assert!(
        child.native_session_id.is_some(),
        "native fork unavailable for {writer}"
    );
    assert_ne!(child.native_session_id, parent.native_session_id);
    let src = Path::new(parent.worktree_path.as_deref().unwrap());
    let dst = Path::new(child.worktree_path.as_deref().unwrap());
    assert_ne!(src, dst);
    assert_eq!(
        fs::read(src.join("gate.py")).unwrap(),
        fs::read(dst.join("gate.py")).unwrap()
    );
    e.agents.trim_idle(Duration::ZERO, 0).await;
    let query = "This is the child workspace. Use the built-in edit tool to create only \
        child.txt here containing the word CHILD. No shell, tests, or other changes. \
        Then reply ONLY with the value of SEAL from our conversation.";
    let t = h.send(&child.thread_id, writer, query, false, vec![]).await;
    e.shutdown().await.unwrap();
    assert_eq!(t.context_mode, NativeResume);
    assert_eq!(t.handoff_from_agent_id.as_deref(), Some(reviewer));
    assert_eq!(t.assistant_text.trim().trim_matches('`'), seal);
    assert_eq!(
        fs::read_to_string(dst.join("child.txt")).unwrap().trim(),
        "CHILD"
    );
    assert!(!src.join("child.txt").exists());
    assert_eq!(
        e.store.get_thread(id).unwrap().native_session_id,
        parent.native_session_id
    );
    assert_eq!(e.store.next_turn_seq(id).unwrap(), 3);
}

#[tokio::test]
#[ignore = "real CLI sessions, review, fork and isolated edits; consumes quota"]
async fn live_review_fork_codex() {
    review_and_fork("codex", "antigravity").await;
}

#[tokio::test]
#[ignore = "real CLI sessions, review, fork and isolated edits; consumes quota"]
async fn live_review_fork_antigravity() {
    review_and_fork("antigravity", "codex").await;
}

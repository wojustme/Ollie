//! Full pipeline tests using executable offline fixtures for the two built-in CLI manifests.
use super::*;
use ollie_core::{AgentOverrideConfig, ContextExecutionMode};
use ollie_workspace::run_git;
use std::{os::unix::fs::PermissionsExt, time::Duration};

const STUB: &str = r#"#!/usr/bin/env python3
import json,os,sys,pathlib
root=pathlib.Path(__file__).parent
agy=pathlib.Path(__file__).name=="agy"
def record(name,data):
    with open(root/name, "a") as f:
        print(json.dumps(data), file=f)
def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0",**fields)),flush=True)
for raw in sys.stdin:
    m=json.loads(raw)
    method,mid,p=m.get("method"),m.get("id"),m.get("params",{})
    if method=="initialize":
        send(id=mid,result={"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{},"fork":{},"close":{}}}})
    elif method=="model/list":
        send(id=mid,result={"data":[]})
    elif method in ("thread/start","thread/resume"):
        cwd=pathlib.Path(p["cwd"])
        sid=p.get("threadId","codex-main")
        send(id=mid,result={"thread":{"id":sid},"model":"mock"})
    elif method in ("thread/fork","session/fork"):
        record("forks",p)
        if agy: send(id=mid,result={"sessionId":"agy-child"})
        else: send(id=mid,result={"thread":{"id":"codex-child","forkedFromId":p["threadId"]},"cwd":p["cwd"]})
    elif method=="turn/start":
        text=p["input"][0]["text"]
        record("codex-prompts",[p["threadId"],text])
        answer="codex-answer"
        if "peer_review" in text:
            assert p["approvalPolicy"]=="never" and p["sandboxPolicy"]["type"]=="readOnly"
            answer="codex-review"
        elif text.endswith("write-one") or text.endswith("write-two"):
            (cwd/"result.txt").write_text(text.splitlines()[-1]+"\n")
            (cwd/".env").write_text("EXCLUDED_VALUE=local")
        send(id=mid,result={"turn":{"id":"turn-a"}})
        send(method="item/agentMessage/delta",params={"threadId":p["threadId"],"turnId":"turn-a","itemId":"msg","delta":answer})
        send(method="turn/completed",params={"threadId":p["threadId"],"turn":{"id":"turn-a","status":"completed"}})
    elif method in ("session/new","session/resume","session/load"):
        sid=p.get("sessionId","agy-main")
        send(id=mid,result={"sessionId":sid})
    elif method=="session/set_mode":
        mode=p["modeId"]
        send(id=mid,result={})
    elif method=="session/prompt":
        text=p["prompt"][0]["text"]
        record("agy-prompts",[sid,text,os.getcwd(),mode,len(p["prompt"])])
        if "peer_review" in text: assert mode=="plan"
        answer="agy-review" if "peer_review" in text else "agy-answer"
        send(method="session/update", params={"sessionId":sid,"update":{"sessionUpdate":"agent_message_chunk","content":{"text":answer}}})
        send(id=mid,result={"stopReason":"end_turn"})
    elif method=="session/close": send(id=mid,result={})
    elif method!="initialized": send(id=mid,error={"code":-32601,"message":"unsupported"})
"#;

async fn fixture(
    git: bool,
) -> (
    tempfile::TempDir,
    Arc<OllieEngine>,
    Arc<MockHostBridge>,
    ThreadRecord,
) {
    let (tmp, e, bridge) = make_test_engine();
    let root = tmp.path().join("project");
    fs::create_dir(&root).unwrap();
    if git {
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.name", "test"],
            vec!["config", "user.email", "test@example.invalid"],
            vec!["config", "commit.gpgsign", "false"],
            vec!["commit", "--allow-empty", "-m", "base"],
        ] {
            run_git(&root, &args).await.unwrap();
        }
    }
    let mut settings = AppSettings::default();
    for (agent, name) in [("codex", "codex"), ("antigravity", "agy")] {
        let file = tmp.path().join(name);
        fs::write(&file, STUB).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
        settings.agent_overrides.insert(
            agent.into(),
            AgentOverrideConfig {
                binary_path: Some(file.display().to_string()),
                ..Default::default()
            },
        );
    }
    e.update_settings(settings).unwrap();
    let project = e
        .create_project(CreateProjectInput {
            name: "fixture".into(),
            repo_root_path: root.display().to_string(),
            default_agent_id: Some("codex".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let thread = e
        .create_thread(CreateThreadInput {
            project_id: Some(project.project_id),
            ..Default::default()
        })
        .unwrap();
    (tmp, e, bridge, thread)
}

async fn wait_for(e: &OllieEngine, id: &str, n: i64) -> TurnRecord {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if let Ok(t) = e.store.turn_at(id, n) {
                if t.status != TurnStatus::Running {
                    assert_eq!(t.status, TurnStatus::Completed, "{:?}", t.error_message);
                    if e.scheduler.exclusive(id).is_ok() {
                        return t;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

async fn send(
    e: &Arc<OllieEngine>,
    id: &str,
    agent: &str,
    prompt: &str,
    automatic: bool,
) -> TurnRecord {
    let turn = e
        .send_message(SendMessageInput {
            thread_id: id.into(),
            prompt: prompt.into(),
            agent_id: Some(agent.into()),
            auto_review: automatic,
            ..Default::default()
        })
        .await
        .unwrap();
    wait_for(e, id, turn.seq + i64::from(automatic)).await
}

fn log_lines(dir: &Path, name: &str) -> Vec<serde_json::Value> {
    fs::read_to_string(dir.join(name))
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

#[tokio::test]
async fn peer_round_trip_incrementally_resumes_both_native_sessions() {
    let (temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    send(&e, id, "codex", "original-request", false).await;
    let second = send(&e, id, "antigravity", "second-request", false).await;
    assert_eq!(second.handoff_from_agent_id.as_deref(), Some("codex"));
    assert_eq!(second.context_mode, ContextExecutionMode::ReplayFolded);
    let third = send(&e, id, "codex", "third-request", false).await;
    assert_eq!(third.context_mode, ContextExecutionMode::NativeResume);
    let fourth = send(&e, id, "antigravity", "fourth-request", false).await;
    assert_eq!(fourth.context_mode, ContextExecutionMode::NativeResume);
    let c = log_lines(temp.path(), "codex-prompts");
    let a = log_lines(temp.path(), "agy-prompts");
    assert!(a[0][1].as_str().unwrap().contains("original-request"));
    let prompt = c[1][1].as_str().unwrap();
    assert!(
        prompt.contains("second-request")
            && prompt.contains("agy-answer")
            && !prompt.contains("original-request")
    );
    let prompt = a[1][1].as_str().unwrap();
    assert!(prompt.contains("third-request") && !prompt.contains("second-request"));
    e.store.bump_history_epoch(id).unwrap();
    let next = send(&e, id, "codex", "after-reset", false).await;
    assert_eq!(next.context_mode, ContextExecutionMode::ReplayFolded);
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn review_session_does_not_acknowledge_handoff_for_the_next_writer() {
    let (_temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    send(&e, id, "codex", "write", true).await;
    let review = send(&e, id, "antigravity", "switch", true).await;
    assert_eq!(review.review_of_seq, Some(3));
    let switched = e.store.turn_at(id, 3).unwrap();
    assert_eq!(switched.handoff_from_agent_id.as_deref(), Some("codex"));
    let resumed = send(&e, id, "codex", "switch back", false).await;
    assert_eq!(resumed.context_mode, ContextExecutionMode::NativeResume);
    assert_eq!(
        resumed.handoff_from_agent_id.as_deref(),
        Some("antigravity")
    );
    let own_turn = send(&e, id, "codex", "continue", false).await;
    assert!(own_turn.handoff_from_agent_id.is_none());
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn attachment_only_turn_shares_metadata_with_review_replay_and_native_handoff() {
    let (temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    let original = temp.path().join("清单.md");
    let secret = "LOCAL_CONTENT_42";
    fs::write(&original, secret).unwrap();
    let file = e.stage_attachment(original.to_str().unwrap()).unwrap();
    let submit = |auto_review| {
        e.send_message(SendMessageInput {
            thread_id: id.clone(),
            agent_id: Some("codex".into()),
            attachments: vec![file.clone()],
            auto_review,
            ..Default::default()
        })
    };
    submit(true).await.unwrap();
    let review = wait_for(&e, id, 2).await;
    assert_eq!(review.review_of_seq, Some(1));
    assert!(review.attachments.is_empty());
    let replay = send(&e, id, "antigravity", "first handoff", false).await;
    assert_eq!(replay.context_mode, ContextExecutionMode::ReplayFolded);
    let writer = submit(false).await.unwrap();
    wait_for(&e, id, writer.seq).await;
    let resumed = send(&e, id, "antigravity", "next handoff", false).await;
    assert_eq!(resumed.context_mode, ContextExecutionMode::NativeResume);

    let prompts = log_lines(temp.path(), "agy-prompts");
    assert_eq!(prompts.len(), 3);
    for row in prompts {
        assert_eq!(row[4], 1, "unexpected extra attachment block");
        let text = row[1].as_str().unwrap();
        assert_eq!(text.matches("清单.md").count(), 1);
        assert!(text.contains("text/markdown"));
        assert!(text.contains(&format!("\"sizeBytes\":{}", secret.len())));
        assert!(text.contains("Original files were not forwarded"));
        assert!(!text.contains(&file.path) && !text.contains(&file.attachment_id));
        assert!(!text.contains(secret));
    }
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn isolated_review_uses_frozen_diff_and_preserves_writer() {
    let (temp, e, bridge, thread) = fixture(true).await;
    let id = &thread.thread_id;
    let review = send(&e, id, "codex", "write-one", true).await;
    assert_eq!(review.review_of_seq, Some(1));
    assert_eq!(review.agent_id, "antigravity");
    assert_eq!(review.execution_mode, AgentExecutionMode::Plan);
    assert_eq!(e.list_snapshot_seqs(id).unwrap(), [1]);
    assert!(review.post_snapshot_ref.is_none());
    let saved = e.store.get_thread(id).unwrap();
    assert_eq!(saved.active_agent_id, "codex");
    assert_eq!(saved.native_session_id.as_deref(), Some("codex-main"));
    let log = log_lines(temp.path(), "agy-prompts");
    assert_eq!(log.len(), 1);
    let text = log[0][1].as_str().unwrap();
    assert!(
        text.contains("+write-one") && text.contains("codex-answer"),
        "{text}"
    );
    assert!(!text.contains("EXCLUDED_VALUE"));
    assert!(!Path::new(log[0][2].as_str().unwrap()).exists());
    assert!(e.review_turn(id, 2).await.is_err());
    {
        let events = bridge.events.lock();
        let queue = events
            .iter()
            .position(|e| matches!(e, EngineEvent::ReviewQueued { turn_seq: 1, .. }))
            .unwrap();
        let done = events
            .iter()
            .position(|e| matches!(e,EngineEvent::TurnFinished{turn} if turn.seq==1))
            .unwrap();
        assert!(queue < done);
    }
    let next = send(&e, id, "codex", "write-two", false).await;
    assert_eq!(next.context_mode, ContextExecutionMode::NativeResume);
    let c = log_lines(temp.path(), "codex-prompts");
    assert!(c[1][1].as_str().unwrap().contains("agy-review"));
    e.review_turn(id, 1).await.unwrap();
    wait_for(&e, id, 4).await;
    let a = log_lines(temp.path(), "agy-prompts");
    assert!(
        a[1][1].as_str().unwrap().contains("+write-one")
            && !a[1][1].as_str().unwrap().contains("write-two")
    );
    assert_eq!(e.list_turns(id).unwrap().len(), 4);
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn fork_uses_selected_files_and_never_sends_history_to_native_tip_fork() {
    let (temp, e, _, thread) = fixture(true).await;
    let id = &thread.thread_id;
    send(&e, id, "codex", "write-one", false).await;
    send(&e, id, "codex", "write-two", false).await;
    let old = e.fork_thread(id, Some(1)).await.unwrap();
    assert!(old.native_session_id.is_none());
    assert!(!temp.path().join("forks").exists());
    let latest = e.fork_thread(id, None).await.unwrap();
    assert_eq!(latest.native_session_id.as_deref(), Some("codex-child"));
    assert_eq!(
        e.store.get_thread(id).unwrap().native_session_id.as_deref(),
        Some("codex-main")
    );
    assert_eq!(log_lines(temp.path(), "forks").len(), 1);
    assert_eq!(e.list_turns(&old.thread_id).unwrap().len(), 1);
    for (child, expected) in [(&old, "write-one"), (&latest, "write-two")] {
        let path = Path::new(child.worktree_path.as_ref().unwrap());
        assert_eq!(
            fs::read_to_string(path.join("result.txt")).unwrap().trim(),
            expected
        );
    }
    assert!(!temp.path().join("project/result.txt").exists());
    let child_next = send(&e, &latest.thread_id, "codex", "follow up", false).await;
    assert_eq!(child_next.context_mode, ContextExecutionMode::NativeResume);
    assert_eq!(
        log_lines(temp.path(), "codex-prompts").last().unwrap()[0],
        "codex-child"
    );
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn fork_after_auto_review_catches_up_once_without_advancing_parent() {
    let (temp, e, _, thread) = fixture(true).await;
    let id = &thread.thread_id;
    send(&e, id, "codex", "write-one", true).await;
    let parent = e.store.get_thread(id).unwrap();
    let historical = e.fork_thread(id, Some(1)).await.unwrap();
    assert!(historical.native_session_id.is_none());
    assert!(!temp.path().join("forks").exists());

    let child = e.fork_thread(id, None).await.unwrap();
    assert_eq!(child.native_session_id.as_deref(), Some("codex-child"));
    assert_eq!(log_lines(temp.path(), "forks")[0]["threadId"], "codex-main");
    assert_eq!(
        e.store.turn_at(&child.thread_id, 2).unwrap().review_of_seq,
        Some(1)
    );
    let first = send(&e, &child.thread_id, "codex", "write-two", false).await;
    assert_eq!(first.context_mode, ContextExecutionMode::NativeResume);
    assert_eq!(first.handoff_from_agent_id.as_deref(), Some("antigravity"));
    send(&e, &child.thread_id, "codex", "child follow up", false).await;
    for (branch, expected) in [(&parent, "write-one"), (&child, "write-two")] {
        let root = Path::new(branch.worktree_path.as_ref().unwrap());
        assert_eq!(
            fs::read_to_string(root.join("result.txt")).unwrap().trim(),
            expected
        );
    }
    assert_eq!(e.list_turns(id).unwrap().len(), 2);
    send(&e, id, "codex", "parent follow up", false).await;
    let prompts = log_lines(temp.path(), "codex-prompts");
    assert_eq!(prompts[1][0], "codex-child");
    assert_eq!(
        prompts[1][1]
            .as_str()
            .unwrap()
            .matches("agy-review")
            .count(),
        1
    );
    assert_eq!(prompts[2][1], "child follow up");
    assert_eq!(prompts[3][0], "codex-main");
    assert!(prompts[3][1].as_str().unwrap().contains("agy-review"));
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn fork_replays_a_later_peer_write_even_if_the_writer_cursor_is_still_bound() {
    let (temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    let mut peer_write = send(&e, id, "codex", "original", false).await;
    // A persisted peer write after the cursor is eligible for a handoff, never a fork.
    peer_write.turn_id = new_id("turn");
    peer_write.seq = 2;
    peer_write.agent_id = "antigravity".into();
    peer_write.prompt = "peer work".into();
    e.store.create_turn(&peer_write).unwrap();
    let child = e.fork_thread(id, None).await.unwrap();
    assert!(child.native_session_id.is_none());
    assert!(!temp.path().join("forks").exists());
    let next = send(&e, &child.thread_id, "codex", "continue", false).await;
    assert_eq!(next.context_mode, ContextExecutionMode::ReplayFolded);
    assert!(log_lines(temp.path(), "codex-prompts")[1][1]
        .as_str()
        .unwrap()
        .contains("peer work"));
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn reverse_review_and_acp_fork_keep_agent_identities_distinct() {
    let (temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    send(&e, id, "antigravity", "task", false).await;
    e.review_turn(id, 1).await.unwrap();
    let review = wait_for(&e, id, 2).await;
    assert_eq!(review.agent_id, "codex");
    assert_eq!(review.review_of_seq, Some(1));
    assert_eq!(
        e.store.get_thread(id).unwrap().active_agent_id,
        "antigravity"
    );
    let fork = e.fork_thread(id, None).await.unwrap();
    assert_eq!(fork.native_session_id.as_deref(), Some("agy-child"));
    let child_next = send(&e, &fork.thread_id, "antigravity", "child question", false).await;
    assert_eq!(child_next.context_mode, ContextExecutionMode::NativeResume);
    let prompts = log_lines(temp.path(), "agy-prompts");
    assert_eq!(prompts[1][0], "agy-child");
    assert!(prompts[1][1].as_str().unwrap().contains("codex-review"));
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn disabled_reviewer_is_skipped_and_writer_is_still_resumable() {
    let (temp, e, bridge, thread) = fixture(false).await;
    let mut settings = e.store.get_settings().unwrap();
    settings
        .agent_overrides
        .get_mut("antigravity")
        .unwrap()
        .enabled = false;
    e.update_settings(settings).unwrap();
    let id = &thread.thread_id;
    e.send_message(SendMessageInput {
        thread_id: id.clone(),
        prompt: "one".into(),
        auto_review: true,
        ..Default::default()
    })
    .await
    .unwrap();
    wait_for(&e, id, 1).await;
    assert!(bridge
        .events
        .lock()
        .iter()
        .any(|ev| matches!(ev, EngineEvent::ReviewSkipped { turn_seq: 1, .. })));
    assert!(!temp.path().join("agy-prompts").exists());
    assert_eq!(e.list_turns(id).unwrap().len(), 1);
    let next = send(&e, id, "codex", "continue", false).await;
    assert_eq!(next.context_mode, ContextExecutionMode::NativeResume);
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn standalone_direct_chat_supports_peer_review_and_native_fork() {
    let (temp, e, _, _project_thread) = fixture(false).await;
    let chat = e
        .create_thread(CreateThreadInput {
            project_id: None,
            title: Some("Standalone Review & Fork".into()),
            agent_id: Some("codex".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(chat.project_id, None);
    let id = &chat.thread_id;

    // 1. Send with auto_review on a standalone chat: writer runs in chats/<id> without snapshots,
    //    and peer reviewer reviews prompt + response without a Git patch.
    let review = send(&e, id, "codex", "write-one", true).await;
    assert_eq!(review.agent_id, "antigravity");
    assert_eq!(review.review_of_seq, Some(1));
    assert!(review.pre_snapshot_ref.is_none());
    assert!(review.post_snapshot_ref.is_none());
    let writer_turn = e.store.turn_at(id, 1).unwrap();
    assert!(writer_turn.pre_snapshot_ref.is_none());
    assert!(writer_turn.post_snapshot_ref.is_none());
    let agy_prompts = log_lines(temp.path(), "agy-prompts");
    assert!(agy_prompts[0][1]
        .as_str()
        .unwrap()
        .contains("No snapshot pair"));

    // 2. Native fork on standalone chat preserves native_session_id, gets its own chats/<child_id>,
    //    and resumes natively on the next turn.
    let child = e.fork_thread(id, None).await.unwrap();
    assert_eq!(child.project_id, None);
    assert_eq!(child.native_session_id.as_deref(), Some("codex-child"));
    assert!(e.paths.chat_workspace_dir(&child.thread_id).is_dir());
    let child_turn = send(&e, &child.thread_id, "codex", "follow-up", false).await;
    assert_eq!(child_turn.context_mode, ContextExecutionMode::NativeResume);

    // 3. Cleanup deletes standalone scratch directories.
    let parent_dir = e.paths.chat_workspace_dir(id);
    let child_dir = e.paths.chat_workspace_dir(&child.thread_id);
    e.delete_thread(id).await.unwrap();
    e.delete_thread(&child.thread_id).await.unwrap();
    assert!(!parent_dir.exists());
    assert!(!child_dir.exists());
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn fork_preserves_session_override_flags_when_clearing_overrides_on_child() {
    let (_temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;

    // Turn 1 with explicit model override binds session with has_model_override = true.
    let turn1 = e
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            prompt: "explicit model".into(),
            agent_id: Some("codex".into()),
            model_id: Some(Some("gpt-override".into())),
            ..Default::default()
        })
        .await
        .unwrap();
    wait_for(&e, id, turn1.seq).await;

    // Fork at tip -> native fork succeeds and preserves has_model_override = true on child.
    let child = e.fork_thread(id, None).await.unwrap();
    assert_eq!(child.native_session_id.as_deref(), Some("codex-child"));
    let child_binding = e.store.latest_session(&child.thread_id).unwrap().unwrap();
    assert!(child_binding.has_model_override);
    assert!(!child_binding.has_effort_override);
    assert!(!child_binding.has_speed_override);

    // Clearing active_model_id back to None on child must replay (not resume stale override session).
    let child_cleared = e
        .send_message(SendMessageInput {
            thread_id: child.thread_id.clone(),
            prompt: "back to cli default".into(),
            model_id: Some(None),
            ..Default::default()
        })
        .await
        .unwrap();
    let child_cleared = wait_for(&e, &child.thread_id, child_cleared.seq).await;
    assert_eq!(
        child_cleared.context_mode,
        ContextExecutionMode::ReplayFolded
    );
    assert_eq!(child_cleared.model_id.as_deref(), Some("mock"));

    // Subsequent turn on child with CLI default resumes natively!
    let child_next = send(&e, &child.thread_id, "codex", "still default", false).await;
    assert_eq!(child_next.context_mode, ContextExecutionMode::NativeResume);

    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn re_edit_cancellation_preserves_git_history_then_success_uses_its_own_pair() {
    let (tmp, e, _, thread) = fixture(true).await;
    let id = &thread.thread_id;
    let original = send(&e, id, "codex", "write-one", false).await;
    let before = e.store.get_thread(id).unwrap();
    let root = Path::new(before.worktree_path.as_ref().unwrap());
    let edit = || SendMessageInput {
        thread_id: id.clone(),
        prompt: "write-two".into(),
        edit_from_seq: Some(1),
        agent_id: Some("codex".into()),
        auto_review: true,
        ..Default::default()
    };
    // Stop Git after the ref update but before preparation returns to the engine.
    let hook = tmp.path().join("reference-transaction");
    fs::write(
        &hook,
        r#"#!/bin/sh
test "$1" = committed || exit 0
grep -q '/turns/1/.*pre$' || exit 0
touch "$0.seen"
i=0
while [ ! -f "$0.release" ] && [ "$i" -lt 500 ]; do
  sleep 0.02
  i=$((i+1))
done
"#,
    )
    .unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
    run_git(
        root,
        &["config", "core.hooksPath", tmp.path().to_str().unwrap()],
    )
    .await
    .unwrap();
    let engine = e.clone();
    let attempt = edit();
    let pending = tokio::spawn(async move { engine.send_message(attempt).await });
    tokio::time::timeout(Duration::from_secs(10), async {
        while !hook.with_extension("seen").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    e.cancel_turn(id).unwrap();
    fs::write(hook.with_extension("release"), "").unwrap();
    assert!(matches!(
        pending.await.unwrap(),
        Err(OllieError::Cancelled(_))
    ));
    fs::remove_file(hook).unwrap();
    let refs = run_git(
        root,
        &["for-each-ref", "--format=%(refname)", "refs/ollie/threads"],
    )
    .await
    .unwrap();
    assert!(!refs.stdout.contains("/edits/"), "{}", refs.stdout);
    assert_eq!(e.store.turn_at(id, 1).unwrap().turn_id, original.turn_id);
    assert_eq!(
        e.store.get_thread(id).unwrap().history_epoch,
        before.history_epoch
    );
    let old = e.get_thread_diff(id, Some(1)).await.unwrap();
    assert!(old.raw_diff.contains("+write-one"), "{}", old.raw_diff);

    e.send_message(edit()).await.unwrap();
    let review = wait_for(&e, id, 2).await;
    assert_eq!(review.review_of_seq, Some(1));
    let edited = e.store.turn_at(id, 1).unwrap();
    for name in [edited.pre_snapshot_ref, edited.post_snapshot_ref] {
        assert!(name.unwrap().contains(&edited.turn_id));
    }
    let diff = e.get_thread_diff(id, Some(1)).await.unwrap();
    assert!(diff.raw_diff.contains("-write-one") && diff.raw_diff.contains("+write-two"));
    let child = e.fork_thread(id, Some(1)).await.unwrap();
    let copy = e.get_thread_diff(&child.thread_id, Some(1)).await.unwrap();
    assert_eq!(copy.raw_diff, diff.raw_diff);
    e.revert_thread_to_turn(id, 0).await.unwrap();
    assert_eq!(
        fs::read_to_string(root.join("result.txt")).unwrap(),
        "write-one\n"
    );
    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn re_edit_replaces_turn_in_place_and_discards_subsequent_context() {
    let (temp, e, _, thread) = fixture(false).await;
    let id = &thread.thread_id;

    // Build a 3-turn conversation on Codex; turns 2 and 3 resume the native session.
    let t1 = send(&e, id, "codex", "first prompt alpha", false).await;
    let t2 = send(&e, id, "codex", "second prompt secret_beta", false).await;
    let t3 = send(&e, id, "codex", "third prompt secret_gamma", false).await;
    assert_eq!(t1.seq, 1);
    assert_eq!(t2.seq, 2);
    assert_eq!(t3.seq, 3);
    assert_eq!(t2.context_mode, ContextExecutionMode::NativeResume);
    assert_eq!(t3.context_mode, ContextExecutionMode::NativeResume);
    let epoch_before = e.store.get_thread(id).unwrap().history_epoch;

    // Invalid edit_from_seq must fail without mutating turns or history_epoch.
    assert!(e
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            prompt: "bad seq".into(),
            edit_from_seq: Some(0),
            ..Default::default()
        })
        .await
        .is_err());
    assert!(e
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            prompt: "missing seq".into(),
            edit_from_seq: Some(99),
            ..Default::default()
        })
        .await
        .is_err());
    assert_eq!(e.store.list_turns(id).unwrap().len(), 3);
    assert_eq!(e.store.get_thread(id).unwrap().history_epoch, epoch_before);

    // Re-edit Turn #2: replaces Turn #2 in place, drops Turn #3, bumps history_epoch,
    // starts a fresh native session with ReplayFolded of Turn #1 only.
    let edited_t2 = e
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            prompt: "second prompt revised_delta".into(),
            agent_id: Some("codex".into()),
            edit_from_seq: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    let edited_t2 = wait_for(&e, id, edited_t2.seq).await;
    assert_eq!(edited_t2.seq, 2);
    assert_eq!(edited_t2.context_mode, ContextExecutionMode::ReplayFolded);
    assert_eq!(edited_t2.prompt, "second prompt revised_delta");

    let turns_after_edit2 = e.store.list_turns(id).unwrap();
    assert_eq!(turns_after_edit2.len(), 2);
    assert_eq!(turns_after_edit2[0].seq, 1);
    assert_eq!(turns_after_edit2[0].prompt, "first prompt alpha");
    assert_eq!(turns_after_edit2[1].seq, 2);
    assert_eq!(turns_after_edit2[1].prompt, "second prompt revised_delta");
    assert_eq!(
        e.store.get_thread(id).unwrap().history_epoch,
        epoch_before + 1
    );

    // Inspect Codex prompt log: the edited Turn #2 only received Turn #1 in its replayed context.
    let codex_prompts = log_lines(temp.path(), "codex-prompts");
    let edited_payload = codex_prompts.last().unwrap()[1].as_str().unwrap();
    assert!(
        edited_payload.contains("first prompt alpha"),
        "expected Turn #1 context to be preserved: {edited_payload}"
    );
    assert!(
        edited_payload.contains("second prompt revised_delta"),
        "expected revised Turn #2 prompt: {edited_payload}"
    );
    assert!(
        !edited_payload.contains("secret_beta") && !edited_payload.contains("secret_gamma"),
        "discarded turns must not leak into re-edited context: {edited_payload}"
    );

    // Next normal message after re-edit resumes the fresh session natively at seq 3.
    let next_t3 = send(&e, id, "codex", "follow up after re-edit", false).await;
    assert_eq!(next_t3.seq, 3);
    assert_eq!(next_t3.context_mode, ContextExecutionMode::NativeResume);

    // Re-edit Turn #1: discards ALL turns and starts completely fresh without Turn #1-#3 context,
    // and updates the heuristic thread title.
    let edited_t1 = e
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            prompt: "brand new start omega".into(),
            agent_id: Some("codex".into()),
            edit_from_seq: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    let edited_t1 = wait_for(&e, id, edited_t1.seq).await;
    assert_eq!(edited_t1.seq, 1);
    assert_eq!(edited_t1.context_mode, ContextExecutionMode::ReplayFolded);
    let turns_after_edit1 = e.store.list_turns(id).unwrap();
    assert_eq!(turns_after_edit1.len(), 1);
    assert_eq!(turns_after_edit1[0].prompt, "brand new start omega");
    assert_eq!(
        e.store.get_thread(id).unwrap().title,
        "brand new start omega"
    );

    let codex_prompts = log_lines(temp.path(), "codex-prompts");
    let last_payload = codex_prompts.last().unwrap()[1].as_str().unwrap();
    assert!(last_payload.contains("brand new start omega"));
    assert!(
        !last_payload.contains("first prompt alpha")
            && !last_payload.contains("revised_delta")
            && !last_payload.contains("follow up after re-edit"),
        "re-editing Turn #1 must discard all prior conversation context: {last_payload}"
    );

    e.shutdown().await.unwrap();
}

#[tokio::test]
async fn recovery_reviews_untracked_changes_archives_chat_and_restores_files_only() {
    let (_tmp, engine, _, thread) = fixture(true).await;
    let id = &thread.thread_id;
    send(&engine, id, "codex", "write-one", false).await;
    send(&engine, id, "codex", "write-two", false).await;
    let source = engine.store.get_thread(id).unwrap();
    let root = Path::new(source.worktree_path.as_ref().unwrap());
    let result = root.join("result.txt");
    let extra = root.join("manual\n文档.txt");
    let target = RecoveryTarget::Turn { seq: 1 };
    let stale = engine.preview_recovery(id, target.clone()).await.unwrap();
    assert_eq!(stale.latest_seq, 2);
    assert!(stale.since_latest.is_empty());
    fs::write(&extra, "external change").unwrap();
    assert!(engine.apply_recovery(stale.stamp).await.is_err());
    assert_eq!(engine.list_turns(id).unwrap().len(), 2);
    assert!(engine.list_rescues(id).await.unwrap().is_empty());
    let plan = engine.preview_recovery(id, target).await.unwrap();
    assert_eq!(plan.changes.len(), 2);
    assert_eq!(plan.since_latest.len(), 1);
    assert_eq!(plan.since_latest[0].path, "manual\n文档.txt");
    assert_eq!(plan.since_latest[0].status, "A");
    assert_eq!(plan.changes[0].status, "D");
    assert_eq!(fs::read_to_string(&result).unwrap(), "write-two\n");
    let reverted = engine.apply_recovery(plan.stamp.clone()).await.unwrap();
    assert!(engine.apply_recovery(plan.stamp).await.is_err());
    assert_eq!(reverted.history_epoch, source.history_epoch + 1);
    assert!(reverted.native_session_id.is_none());
    assert_eq!(engine.list_turns(id).unwrap().len(), 1);
    let archive = engine
        .store
        .list_threads(None, true)
        .unwrap()
        .into_iter()
        .find(|th| th.archived)
        .unwrap();
    assert!(archive.title.contains("Before rollback #2"));
    assert!(archive.worktree_path.is_none() && archive.native_session_id.is_none());
    let saved = engine.list_turns(&archive.thread_id).unwrap();
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[1].prompt, "write-two");
    assert!(saved[1].post_snapshot_ref.is_none());
    assert_eq!(fs::read_to_string(&result).unwrap(), "write-one\n");
    assert!(!extra.exists());
    let snapshots = engine.list_rescues(id).await.unwrap();
    assert_eq!(snapshots.len(), 1);
    assert!(snapshots[0].destination.contains(id));
    let plan = engine
        .preview_recovery(
            id,
            RecoveryTarget::Rescue {
                commit: snapshots[0].commit.clone(),
            },
        )
        .await
        .unwrap();
    assert_eq!(plan.changes.len(), 2);
    let restored = engine.apply_recovery(plan.stamp).await.unwrap();
    assert_eq!(restored.history_epoch, reverted.history_epoch + 1);
    assert_eq!(engine.list_turns(id).unwrap().len(), 1);
    assert_eq!(fs::read_to_string(result).unwrap(), "write-two\n");
    assert_eq!(fs::read_to_string(extra).unwrap(), "external change");
    assert_eq!(engine.list_rescues(id).await.unwrap().len(), 2);
    assert!(engine
        .preview_recovery(
            id,
            RecoveryTarget::Rescue {
                commit: "HEAD".into()
            }
        )
        .await
        .is_err());
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn recovery_revalidates_pending_payload_and_keeps_the_queue() {
    use ollie_core::{QueueEntry, QueueMutation};
    let (_tmp, engine, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    send(&engine, id, "codex", "write-one", false).await;
    let target = RecoveryTarget::Turn { seq: 0 };
    let mut entry = QueueEntry {
        request_id: "m1".into(),
        history_epoch: 0,
        input: SendMessageInput {
            thread_id: id.clone(),
            prompt: "pending".into(),
            agent_id: Some("codex".into()),
            model_id: Some(Some("mock".into())),
            execution_mode: Some(AgentExecutionMode::Supervised),
            ..Default::default()
        },
        project_id: thread.project_id.clone(),
        worktree_path: None,
        worktree_branch: None,
        repo_root_path: None,
        worktree_policy: None,
        default_branch: None,
        ssh_identity: None,
        uncertain: false,
    };
    engine
        .store
        .mutate_message_queue(
            id,
            QueueMutation::Add {
                entry: entry.clone(),
                front: false,
            },
        )
        .unwrap();
    let plan = engine.preview_recovery(id, target.clone()).await.unwrap();
    assert_eq!(plan.pending_request_ids, ["m1"]);
    assert!(plan.stamp.trees.is_none());
    entry.input.prompt = "updated".into();
    engine
        .store
        .mutate_message_queue(id, QueueMutation::Replace { entry })
        .unwrap();
    assert!(engine.apply_recovery(plan.stamp).await.is_err());
    assert_eq!(engine.list_turns(id).unwrap().len(), 1);
    let plan = engine.preview_recovery(id, target).await.unwrap();
    engine.apply_recovery(plan.stamp).await.unwrap();
    assert!(engine.list_turns(id).unwrap().is_empty());
    assert_eq!(
        engine.store.list_pending_messages(Some(id)).unwrap()[0]
            .input
            .prompt,
        "updated"
    );
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn durable_queue_checks_staged_blobs_and_deduplicates_lost_acknowledgements() {
    use ollie_core::{QueueEntry, QueueMutation};

    let (temp, engine, _, thread) = fixture(false).await;
    let id = &thread.thread_id;
    let project = engine.store.get_project(thread.project_id.as_ref().unwrap()).unwrap();
    let file = temp.path().join("input.txt");
    fs::write(&file, "pending").unwrap();
    let blob = engine.stage_attachment(file.to_str().unwrap()).unwrap();
    let mut entry = QueueEntry {
        request_id: "durable".into(),
        input: SendMessageInput {
            thread_id: id.clone(),
            prompt: "queued".into(),
            agent_id: Some(thread.active_agent_id),
            model_id: Some(thread.active_model_id),
            execution_mode: Some(thread.execution_mode),
            attachments: vec![blob.clone()],
            ..Default::default()
        },
        history_epoch: thread.history_epoch,
        project_id: thread.project_id,
        worktree_path: thread.worktree_path,
        worktree_branch: thread.worktree_branch,
        repo_root_path: Some(project.repo_root_path),
        worktree_policy: Some(project.worktree_policy),
        default_branch: project.default_branch,
        ssh_identity: None,
        uncertain: false,
    };
    engine.mutate_message_queue(id, QueueMutation::Add { entry: entry.clone(), front: false }).unwrap();
    fs::remove_file(&blob.path).unwrap();
    assert!(engine.send_queued_message(id, "durable").await.is_err());
    assert_eq!(engine.list_pending_messages(Some(id)).unwrap().len(), 1);
    assert!(!temp.path().join("codex-prompts").exists());
    assert!(engine.queue_receipt(id, "durable").unwrap().is_none());

    entry.input.attachments.clear();
    engine.mutate_message_queue(id, QueueMutation::Replace { entry }).unwrap();
    let first = engine.send_queued_message(id, "durable").await.unwrap();
    wait_for(&engine, id, 1).await;
    let replay = engine.send_queued_message(id, "durable").await.unwrap();
    assert_eq!(first.turn_id, replay.turn_id);
    assert_eq!(log_lines(temp.path(), "codex-prompts").len(), 1);
    assert!(engine.list_pending_messages(Some(id)).unwrap().is_empty());
}

use super::*;
use std::time::Duration;

/// Opt-in live smoke test against a known host and a disposable Git project.
/// Leaves the isolated worktree in place for inspection. Never automatically
/// trust an unknown key, or grant a generic permission to the remote agent.
#[tokio::test]
#[ignore = "real Linux SSH project, helper deployment and Codex usage; consumes quota"]
async fn live_ssh_codex_approval_and_diff() {
    use ollie_core::{SshBinding, SshTarget};
    use ollie_workspace::DiffView;
    use std::env;

    assert_eq!(env::var("OLLIE_LIVE_TEST").as_deref(), Ok("1"));
    let host = env::var("OLLIE_SSH_LIVE_HOST").expect("set a trusted SSH host or alias");
    let repo = env::var("OLLIE_SSH_LIVE_REPO").expect("set an absolute remote Git project");
    let target = SshTarget {
        host,
        user: env::var("OLLIE_SSH_LIVE_USER").ok(),
        port: None,
    };
    let tmp = tempfile::tempdir().unwrap();
    let paths = OlliePaths::new(
        env::var_os("OLLIE_SSH_LIVE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| tmp.path().to_owned()),
    );
    paths.ensure_dirs().unwrap();
    assert!(!paths.db_path().exists(), "use a fresh test profile");
    let store = Arc::new(OllieStore::open(&paths.db_path()).unwrap());
    let bridge = MockHostBridge::new();
    let e = OllieEngine::new(
        paths,
        store,
        Arc::new(AgentRuntime::new()),
        Arc::new(KeepAwakeController::new_simulated(KeepAwakeMode::Off)),
        bridge.clone(),
    );
    let mut probe = e
        .connect_ssh(target.clone(), None, false, None)
        .await
        .unwrap();
    if probe.state == "install_required" {
        assert_eq!(
            env::var("OLLIE_SSH_LIVE_INSTALL").as_deref(),
            Ok("1"),
            "confirm helper installation first"
        );
        probe = e
            .connect_ssh(target.clone(), None, true, Some(&probe.identity))
            .await
            .unwrap();
    }
    assert_eq!(probe.state, "ready");
    let proxy = env::var("OLLIE_SSH_LIVE_PROXY")
        .ok()
        .map(|value| ollie_core::SshProxy {
            port: match value.as_str() {
                "builtin" => None,
                _ => Some(
                    value
                        .parse()
                        .expect("expected builtin or a local HTTP proxy port"),
                ),
            },
        });
    let ssh = SshBinding {
        mcp_servers: Vec::new(),
        proxy,
        target,
        address: probe.address,
        identity: probe.identity,
    };
    let root = e.list_remote_dirs(&ssh, repo.clone()).await.unwrap().path;
    let name = root.rsplit('/').next().unwrap().to_string();
    let p = e
        .create_project(CreateProjectInput {
            name,
            ..ssh_create_input(ssh.clone(), repo)
        })
        .await
        .unwrap();
    assert_eq!(root, p.repo_root_path);
    let id = e
        .create_thread(CreateThreadInput {
            project_id: Some(p.project_id),
            title: Some("SSH · Codex / Git Diff".into()),
            ..Default::default()
        })
        .unwrap()
        .thread_id;
    eprintln!("SSH ready, remote repository verified");
    const COMMAND: &str = "echo OLLIE_SSH_OK > ollie-ssh-check.txt";
    let prompt = format!(
        "This is a single-command approval test in an empty disposable worktree. \
         Request user approval for this exact command via the shell tool with \
         sandbox_permissions=require_escalated and a brief justification: `{COMMAND}`. \
         Use the current worktree and no other commands, tools or files. Do not ask \
         for persistent permission. If refused, stop. On success reply only OLLIE_SSH_OK."
    );
    let turn = e
        .send_message(SendMessageInput {
            thread_id: id.clone(),
            execution_mode: Some(AgentExecutionMode::Supervised),
            prompt,
            ..Default::default()
        })
        .await
        .unwrap();
    let worktree = e.store.get_thread(&id).unwrap().worktree_path.unwrap();
    eprintln!("Remote isolated worktree: {worktree}");
    let mut approved = false;
    let wait = tokio::time::timeout(Duration::from_secs(120), async {
        while e.running_turns.lock().contains_key(&id) {
            for req in e.store.list_pending_approvals(Some(&id)).unwrap() {
                let command = req.detail["command"].as_str().unwrap_or("");
                let cwd = req.detail["cwd"].as_str();
                let exact = command == COMMAND
                    || ["/bin/bash", "/usr/bin/bash", "/bin/sh", "bash"]
                        .iter()
                        .any(|shell| command == format!("{shell} -lc '{COMMAND}'"));
                let allow = !approved
                    && req.turn_id == turn.turn_id
                    && matches!(
                        req.tool_name.as_str(),
                        "command" | "item/commandExecution/requestApproval"
                    )
                    && exact
                    && cwd == Some(worktree.as_str());
                let decision = if allow {
                    ApprovalDecision::Allow
                } else {
                    ApprovalDecision::Deny
                };
                eprintln!(
                    "Approval {decision:?} (exact command: {exact}, matching cwd: {})",
                    cwd == Some(worktree.as_str())
                );
                e.resolve_approval(&req.approval_id, decision, None)
                    .unwrap();
                approved |= allow;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    if wait.is_err() {
        let _ = e.cancel_turn(&id);
        e.shutdown().await.unwrap();
        panic!("SSH turn timed out");
    }
    let result = e.store.get_turn(&turn.turn_id).unwrap();
    eprintln!(
        "Turn {:?}, answer {:?}, error {:?}",
        result.status,
        result.assistant_text.chars().take(140).collect::<String>(),
        result
            .error_message
            .as_deref()
            .unwrap_or("")
            .chars()
            .take(220)
            .collect::<String>()
    );
    assert_eq!(result.status, TurnStatus::Completed);
    assert!(approved);
    assert!(bridge
        .events
        .lock()
        .iter()
        .any(|ev| matches!(ev,EngineEvent::TurnDelta{turn_id,..} if turn_id==&result.turn_id)));
    assert!(result.assistant_text.contains("OLLIE_SSH_OK"));
    let single = e.get_thread_diff(&id, Some(1)).await.unwrap();
    assert_eq!(single.files.len(), 1);
    assert!(single.files[0].patch.contains("+OLLIE_SSH_OK"));
    e.disconnect_ssh(&ssh).unwrap();
    assert!(e.get_thread_diff(&id, None).await.is_err());
    e.connect_ssh(ssh.target.clone(), None, false, Some(&ssh.identity))
        .await
        .unwrap();
    let summary = e
        .get_thread_diff_view(&id, None, DiffView::Summary)
        .await
        .unwrap();
    assert_eq!(summary.files.len(), 1);
    assert_eq!(summary.files[0].path, "ollie-ssh-check.txt");
    let file = e
        .get_thread_diff_view(
            &id,
            None,
            DiffView::File {
                path: "ollie-ssh-check.txt",
                old_path: None,
                head_ref: Some(&summary.head_ref),
            },
        )
        .await
        .unwrap();
    assert_eq!(file.files[0].patch, single.files[0].patch);
    eprintln!(
        "Verified single-turn and reconnected live Diff, +{} -{}",
        summary.total_additions, summary.total_deletions
    );
    e.shutdown().await.unwrap();
}

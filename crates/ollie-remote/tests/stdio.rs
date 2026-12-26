//! Spawn the actual helper, using a disposable home, live Git, and a local
//! Codex protocol fixture. No SSH login, real user config or model access.
#![cfg(unix)]

use ollie_agents::{AgentRuntimeEvent, AgentTurnRequest, TurnOutcomeStatus};
use ollie_core::{AgentExecutionMode, ApprovalDecision};
use ollie_remote::{
    read_frame, write_frame, Control, Request, Response, Run, Status, View, Workspace,
};
use ollie_workspace::run_git;
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Stdio, time::Duration};
use tempfile::TempDir;
use tokio::{
    io::BufReader,
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

struct Call {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Call {
    async fn start(home: &TempDir, request: &Request) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_ollie-remote"))
            .arg("stdio")
            .env_clear()
            .env("HOME", home.path())
            .env(
                "PATH",
                format!(
                    "{}:{}",
                    home.path().display(),
                    std::env::var("PATH").unwrap()
                ),
            )
            .env("SSH_AUTH_SOCK", "must-not-propagate")
            .current_dir(home.path())
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        write_frame(&mut stdin, request).await.unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin: Some(stdin),
            stdout,
        }
    }

    async fn next(&mut self) -> Response {
        timeout(Duration::from_secs(15), read_frame(&mut self.stdout))
            .await
            .unwrap()
            .unwrap()
    }

    async fn control(&mut self, control: Control) {
        write_frame(self.stdin.as_mut().unwrap(), &control)
            .await
            .unwrap();
    }

    async fn wait(mut self) {
        // Keep stdin open to catch helpers waiting for EOF after completion.
        let status = timeout(Duration::from_secs(5), self.child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success(), "{status}");
    }
}

async fn rpc(home: &TempDir, req: Request) -> Response {
    let mut call = Call::start(home, &req).await;
    let response = call.next().await;
    call.wait().await;
    response
}

async fn fixture() -> (TempDir, Workspace) {
    let home = tempfile::tempdir().unwrap();
    let codex = home.path().join("codex");
    fs::write(&codex, include_str!("fixtures/codex.py")).unwrap();
    fs::set_permissions(codex, fs::Permissions::from_mode(0o700)).unwrap();
    let repo = home.path().join("测试 repo; $(false)");
    fs::create_dir(&repo).unwrap();
    run_git(&repo, &["init", "-b", "main"]).await.unwrap();
    let path = repo.to_str().unwrap().to_owned();
    assert!(matches!(
        rpc(&home, Request::Inspect { path: path.clone() }).await,
        Response::Error(_)
    ));
    run_git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ],
    )
    .await
    .unwrap();
    let Response::Repository(info) = rpc(&home, Request::Inspect { path }).await else {
        panic!()
    };
    let workspace = Workspace {
        repo_root: info.path,
        project_id: "project_01".into(),
        thread_id: "thread_01".into(),
        default_branch: info.default_branch,
        worktree_path: None,
    };
    (home, workspace)
}

async fn prepare(home: &TempDir, ws: &mut Workspace, seq: i64) -> Request {
    let response = rpc(
        home,
        Request::Prepare {
            workspace: ws.clone(),
            seq,
        },
    )
    .await;
    let Response::Prepared(wt) = response else {
        panic!("{response:?}")
    };
    assert_ne!(wt.worktree_path, ws.repo_root);
    assert!(wt.pre_snapshot_ref.ends_with(&format!("/{seq}/pre")));
    ws.worktree_path = Some(wt.worktree_path.clone());
    let mut req = AgentTurnRequest::new(
        &ws.thread_id,
        format!("turn_{seq}"),
        "codex",
        wt.worktree_path,
        "Test",
    );
    if seq > 1 {
        req.native_session_id = Some("remote-native-id".into())
    }
    Request::Run(Box::new(Run::new(ws.clone(), seq, &req)))
}

async fn approve(home: &TempDir, req: &Request, decision: ApprovalDecision) -> String {
    let mut call = Call::start(home, req).await;
    let mut stream = String::new();
    let mut gates = 0;
    loop {
        match call.next().await {
            Response::Approval {
                id,
                prompt,
                permissions,
            } => {
                assert!(!permissions);
                assert_eq!(prompt.thread_id, "thread_01");
                assert_eq!(gates, 0);
                let request = Request::Status {
                    turn_id: prompt.turn_id,
                };
                assert!(matches!(
                    rpc(home, request).await,
                    Response::Status(Status::Running)
                ));
                call.control(Control::Ping).await;
                call.control(Control::Approve { id, decision }).await;
                gates += 1;
            }
            Response::Question { id, prompt } => {
                assert!(prompt.prompt.contains("Continue?"));
                assert_eq!(gates, 1);
                call.control(Control::Answer {
                    id,
                    answer: Some("yes".into()),
                })
                .await;
                gates += 1;
            }
            Response::Event(AgentRuntimeEvent::TextDelta { delta }) => stream.push_str(&delta),
            Response::Event(_) => (),
            Response::Finished(f) => {
                assert_eq!(gates, 2, "{f:?}");
                let outcome = f.outcome.unwrap();
                assert_eq!(outcome.status, TurnOutcomeStatus::Completed);
                assert_eq!(
                    outcome.native_session_id.as_deref(),
                    Some("remote-native-id")
                );
                assert_eq!(outcome.answer_text, stream);
                assert!(f.post_snapshot_ref.is_some());
                call.wait().await;
                return stream;
            }
            other => panic!("{other:?}"),
        }
    }
}

#[tokio::test]
async fn remote_codex_gates_history_and_diffs() {
    let (home, mut ws) = fixture().await;
    let Response::Probe(probe) = rpc(&home, Request::Probe).await else {
        panic!()
    };
    assert!(probe.git_version.is_some() && probe.codex_logged_in);
    let Response::Directories(dirs) = rpc(&home, Request::List { path: "~".into() }).await else {
        panic!()
    };
    assert!(dirs
        .entries
        .iter()
        .any(|e| e.name.starts_with("测试") && e.is_git));
    let req = prepare(&home, &mut ws, 1).await;
    let diff = |ws: &Workspace, turn_seq, view| Request::Diff {
        workspace: ws.clone(),
        turn_seq,
        view,
    };
    assert!(matches!(
        rpc(&home, diff(&ws, Some(1), View::Full)).await,
        Response::Error(_)
    ));
    assert_eq!(
        approve(&home, &req, ApprovalDecision::Allow).await,
        "decision=accept answer=yes"
    );
    // Duplicate turn IDs return the prior outcome without replaying any gate or edit.
    assert!(matches!(rpc(&home, req).await, Response::Finished(_)));
    assert!(matches!(
        rpc(
            &home,
            Request::Status {
                turn_id: "turn_1".into()
            }
        )
        .await,
        Response::Status(Status::Finished(_))
    ));
    let second = prepare(&home, &mut ws, 2).await;
    let answer = approve(&home, &second, ApprovalDecision::AllowAlways).await;
    assert!(!answer.contains("accept"));
    let file = Path::new(ws.worktree_path.as_deref().unwrap()).join("result.txt");
    assert_eq!(fs::read_to_string(&file).unwrap(), "approved\n");
    assert!(!Path::new(&ws.repo_root).join("result.txt").exists());
    let Response::Diff(summary) = rpc(&home, diff(&ws, None, View::Summary)).await else {
        panic!()
    };
    assert_eq!(summary.files.len(), 1);
    assert!(summary.files[0].patch.is_empty());
    fs::write(&file, "other edit\n").unwrap();
    for (seq, view) in [
        (
            None,
            View::File {
                path: "result.txt".into(),
                old_path: None,
                head_ref: Some(summary.head_ref),
            },
        ),
        (Some(1), View::Full),
        (
            Some(1),
            View::Preview {
                preferred_path: None,
            },
        ),
    ] {
        let Response::Diff(patch) = rpc(&home, diff(&ws, seq, view)).await else {
            panic!()
        };
        assert!(patch.files[0].patch.contains("+approved"));
        assert!(!patch.files[0].patch.contains("other edit"));
    }
    let Response::Diff(count) = rpc(
        &home,
        diff(
            &ws,
            Some(2),
            View::Count {
                after_turn_seq: None,
            },
        ),
    )
    .await
    else {
        panic!()
    };
    assert!(count.files.is_empty());
}

#[tokio::test]
async fn interrupted_approval_closes_worker_and_preserves_status() {
    let (home, mut ws) = fixture().await;
    let req = prepare(&home, &mut ws, 1).await;
    let mut call = Call::start(&home, &req).await;
    loop {
        match call.next().await {
            Response::Approval { .. } => break,
            Response::Event(_) => (),
            other => panic!("{other:?}"),
        }
    }
    let competing = Request::Prepare {
        workspace: ws.clone(),
        seq: 2,
    };
    assert!(matches!(rpc(&home, competing).await, Response::Error(_)));
    drop(call.stdin.take());
    while let Response::Event(_) = call.next().await {}
    call.wait().await;
    let Response::Status(Status::Finished(finished)) = rpc(
        &home,
        Request::Status {
            turn_id: "turn_1".into(),
        },
    )
    .await
    else {
        panic!()
    };
    assert!(finished.cancelled, "{finished:?}");
    assert!(!Path::new(ws.worktree_path.as_deref().unwrap())
        .join("result.txt")
        .exists());
    let Request::Run(mut run) = req else { panic!() };
    run.execution_mode = AgentExecutionMode::Auto;
    assert!(matches!(
        rpc(&home, Request::Run(run)).await,
        Response::Error(_)
    ));
    assert!(matches!(
        rpc(
            &home,
            Request::Status {
                turn_id: "../invalid".into()
            }
        )
        .await,
        Response::Error(_)
    ));
}

#[tokio::test]
async fn diff_includes_committed_changes_without_a_default_branch() {
    let (home, mut workspace) = fixture().await;
    workspace.default_branch = None;
    prepare(&home, &mut workspace, 1).await;
    let root = Path::new(workspace.worktree_path.as_deref().unwrap());
    fs::write(root.join("added.txt"), "committed change\n").unwrap();
    run_git(root, &["add", "added.txt"]).await.unwrap();
    run_git(
        root,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "change",
        ],
    )
    .await
    .unwrap();
    let Response::Diff(diff) = rpc(
        &home,
        Request::Diff {
            workspace,
            turn_seq: None,
            view: View::Summary,
        },
    )
    .await
    else {
        panic!("expected committed change")
    };
    assert_eq!(diff.files.len(), 1);
    assert_eq!(diff.files[0].path, "added.txt");
}

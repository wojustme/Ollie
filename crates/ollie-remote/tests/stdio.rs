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
        snapshot_edits: Default::default(),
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
    assert_eq!(
        wt.pre_snapshot_ref,
        ws.snapshot_ref(seq, ollie_workspace::SnapshotPhase::Pre)
    );
    ws.worktree_path = Some(wt.worktree_path.clone());
    let mut req = AgentTurnRequest::new(
        &ws.thread_id,
        ws.snapshot_edits
            .get(&seq)
            .cloned()
            .unwrap_or_else(|| format!("turn_{seq}")),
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

#[tokio::test]
async fn re_edit_remote_preparation_and_run_leave_original_snapshot_pair_intact() {
    use ollie_remote::{WorktreeAction as Action, WorktreeReply as Reply};
    use ollie_workspace::SnapshotPhase;

    let (home, mut ws) = fixture().await;
    let original = prepare(&home, &mut ws, 1).await;
    approve(&home, &original, ApprovalDecision::Allow).await;
    let file = Path::new(ws.worktree_path.as_ref().unwrap()).join("result.txt");
    fs::write(&file, "external edit\n").unwrap();
    let mut edited = ws.clone();
    edited.snapshot_edits.insert(1, "turn_edited".into());
    prepare(&home, &mut edited, 1).await;
    let discard = Request::Worktree {
        workspace: edited.clone(),
        action: Action::DiscardEditPre { seq: 1 },
    };
    assert!(matches!(
        rpc(&home, discard.clone()).await,
        Response::Worktree(Reply::DiscardedEditPre)
    ));
    // A new prepare is create-only and succeeds only if the candidate was removed.
    let replacement = prepare(&home, &mut edited, 1).await;
    let diff = |workspace: &Workspace| Request::Diff {
        workspace: workspace.clone(),
        turn_seq: Some(1),
        view: View::Full,
    };
    let Response::Diff(before) = rpc(&home, diff(&ws)).await else {
        panic!("original pair unavailable during preparation")
    };
    assert!(before.raw_diff.contains("+approved"));
    assert!(!before.raw_diff.contains("external edit"));
    assert!(matches!(
        rpc(&home, diff(&edited)).await,
        Response::Error(_)
    ));
    approve(&home, &replacement, ApprovalDecision::Allow).await;
    assert!(matches!(rpc(&home, discard).await, Response::Error(_)));
    let Response::Diff(after) = rpc(&home, diff(&edited)).await else {
        panic!("edited pair unavailable")
    };
    assert!(after.raw_diff.contains(" external edit") && after.raw_diff.contains("+approved"));
    let Response::Diff(old) = rpc(&home, diff(&ws)).await else {
        panic!("original pair unavailable after run")
    };
    assert_eq!(old.raw_diff, before.raw_diff);
    let worktree = |action| Request::Worktree {
        workspace: edited.clone(),
        action,
    };
    let fork = worktree(Action::Fork {
        child_id: "edited_child".into(),
        writer_seq: 1,
    });
    let Response::Worktree(Reply::Forked {
        child_id,
        worktree_path,
    }) = rpc(&home, fork).await
    else {
        panic!("failed to fork the edited writer")
    };
    let child = Workspace {
        thread_id: child_id,
        worktree_path: Some(worktree_path),
        ..ws
    };
    let Response::Diff(copy) = rpc(&home, diff(&child)).await else {
        panic!("missing child pair")
    };
    assert_eq!(copy.raw_diff, after.raw_diff);
    let revert = worktree(Action::Revert {
        turn_seq: 0,
        latest_writer: 1,
        latest_phase: SnapshotPhase::Post,
    });
    assert!(matches!(
        rpc(&home, revert).await,
        Response::Worktree(Reply::Reverted { turn_seq: 0 })
    ));
    assert_eq!(fs::read_to_string(&file).unwrap(), "external edit\n");
}

#[tokio::test]
async fn worktree_fork_and_guarded_revert_use_remote_snapshots_only() {
    use ollie_remote::{WorktreeAction as Action, WorktreeReply as Reply};
    use ollie_workspace::{capture_snapshot, SnapshotPhase};

    let (home, mut ws) = fixture().await;
    prepare(&home, &mut ws, 1).await;
    let root = Path::new(ws.worktree_path.as_ref().unwrap());
    let edited = root.join("untouched.txt");
    fs::write(&edited, "selected writer\n").unwrap();
    capture_snapshot(root, &ws.thread_id, 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    fs::write(&edited, "external edit\n").unwrap();
    let req = |action| Request::Worktree {
        workspace: ws.clone(),
        action,
    };
    let revert = req(Action::Revert {
        turn_seq: 0,
        latest_writer: 1,
        latest_phase: SnapshotPhase::Post,
    });
    let error = rpc(&home, revert.clone()).await;
    assert!(
        matches!(error, Response::Error(ref reason) if reason.contains("outside the latest snapshot")),
        "{error:?}"
    );
    let fork = req(Action::Fork {
        child_id: "fork_01".into(),
        writer_seq: 1,
    });
    let response = rpc(&home, fork.clone()).await;
    let Response::Worktree(Reply::Forked {
        child_id,
        worktree_path,
    }) = response
    else {
        panic!("{response:?}");
    };
    assert_eq!(child_id, "fork_01");
    let child = Path::new(&worktree_path);
    assert_ne!(child, root);
    assert_eq!(
        fs::read_to_string(child.join("untouched.txt")).unwrap(),
        "selected writer\n"
    );
    assert!(matches!(rpc(&home, fork).await, Response::Error(_)));
    assert_eq!(fs::read_to_string(&edited).unwrap(), "external edit\n");
    fs::write(&edited, "selected writer\n").unwrap();
    let lock = fs::File::open(home.path().join(".ollie/remote/locks/thread_01.lock")).unwrap();
    lock.try_lock().unwrap();
    assert!(matches!(
        rpc(&home, revert.clone()).await,
        Response::Error(_)
    ));
    assert!(edited.exists());
    drop(lock);
    for _ in 0..2 {
        assert!(matches!(
            rpc(&home, revert.clone()).await,
            Response::Worktree(Reply::Reverted { turn_seq: 0 })
        ));
    }
    assert!(!edited.exists());
    assert!(child.join("untouched.txt").exists());
    let fork_ws = Workspace {
        thread_id: child_id,
        worktree_path: Some(worktree_path),
        ..ws
    };
    let Response::Diff(diff) = rpc(
        &home,
        Request::Diff {
            workspace: fork_ws,
            turn_seq: Some(1),
            view: View::Full,
        },
    )
    .await
    else {
        panic!("missing independent snapshot pair on child")
    };
    assert_eq!(diff.files[0].path, "untouched.txt");
}

#[tokio::test]
async fn worktree_landing_requires_fresh_remote_preview_and_applies_selection() {
    use ollie_remote::{WorktreeAction as Action, WorktreeReply as Reply};
    let (home, mut ws) = fixture().await;
    prepare(&home, &mut ws, 1).await;
    let root = Path::new(ws.worktree_path.as_ref().unwrap());
    let dest = Path::new(&ws.repo_root);
    fs::write(root.join("a.txt"), "include me\n").unwrap();
    fs::write(root.join("b.txt"), "exclude me\n").unwrap();
    let req = |action| Request::Worktree {
        workspace: ws.clone(),
        action,
    };
    let preview = req(Action::PreviewLanding {
        target_branch: "main".to_owned(),
    });
    let Response::Worktree(Reply::Preview(plan)) = rpc(&home, preview.clone()).await else {
        panic!("missing preview")
    };
    assert_eq!(plan.diff.files.len(), 2);
    let patch = req(Action::LandingPatch {
        base_ref: plan.diff.base_ref,
        head_ref: plan.diff.head_ref,
        path: "a.txt".into(),
        old_path: None,
    });
    assert!(
        matches!(rpc(&home, patch).await, Response::Worktree(Reply::Patch(p)) if p.contains("+include me"))
    );
    let land = |revision| {
        req(Action::Land(ollie_core::LandingRequest {
            revision,
            target_branch: "main".into(),
            selected_paths: vec!["a.txt".into()],
            commit_message: None,
        }))
    };
    fs::write(root.join("b.txt"), "changed externally\n").unwrap();
    let stale = rpc(&home, land(plan.revision)).await;
    assert!(
        matches!(stale, Response::Error(ref reason) if reason.contains("stale")),
        "{stale:?}"
    );
    assert!(!dest.join("a.txt").exists());
    let Response::Worktree(Reply::Preview(plan)) = rpc(&home, preview).await else {
        panic!("missing refreshed preview")
    };
    let landed = rpc(&home, land(plan.revision)).await;
    assert!(
        matches!(landed, Response::Worktree(Reply::Landed(ref result)) if result.files_changed == 1),
        "{landed:?}"
    );
    assert_eq!(
        fs::read_to_string(dest.join("a.txt")).unwrap(),
        "include me\n"
    );
    assert!(!dest.join("b.txt").exists());
    assert_eq!(
        fs::read_to_string(root.join("b.txt")).unwrap(),
        "changed externally\n"
    );
}

#[tokio::test]
async fn remote_non_codex_discovery_and_supervised_agents() {
    let (home, mut workspace) = fixture().await;
    // Override any other CLIs on the test host's PATH. This remote user has
    // three working agents and a Codex without a valid login.
    fs::write(
        home.path().join("codex"),
        "#!/bin/sh\n[ \"$1\" = --version ]\n",
    )
    .unwrap();
    for name in ["claude", "agy", "dsh"] {
        let path = home.path().join(name);
        fs::write(&path, include_str!("fixtures/agent.py")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let Response::Probe(probe) = rpc(&home, Request::Probe).await else {
        panic!("expected helper probe")
    };
    assert!(!probe.codex_logged_in);
    assert_eq!(probe.agent_ids, ["claude", "antigravity", "dsh"]);
    for (index, agent) in probe.agent_ids.iter().enumerate() {
        let Request::Run(mut run) = prepare(&home, &mut workspace, index as i64 + 1).await else {
            panic!("expected run")
        };
        run.native_session_id = None;
        run.agent_id = "custom-agent".into();
        assert!(matches!(
            rpc(&home, Request::Run(run.clone())).await,
            Response::Error(_)
        ));
        run.agent_id = agent.clone();
        run.execution_mode = AgentExecutionMode::AcceptEdits;
        assert!(matches!(
            rpc(&home, Request::Run(run.clone())).await,
            Response::Error(_)
        ));
        run.execution_mode = AgentExecutionMode::Supervised;
        let mut call = Call::start(&home, &Request::Run(run)).await;
        let mut approved = false;
        loop {
            match call.next().await {
                Response::Approval { id, prompt, .. } => {
                    assert_eq!(prompt.agent_id, *agent);
                    approved = true;
                    call.control(Control::Approve {
                        id,
                        decision: ApprovalDecision::Deny,
                    })
                    .await;
                }
                Response::Event(_) => (),
                Response::Finished(done) => {
                    assert!(approved, "{agent} {done:?}");
                    let outcome = done.outcome.unwrap();
                    assert_eq!(outcome.status, TurnOutcomeStatus::Completed, "{outcome:?}");
                    assert_eq!(outcome.answer_text, format!("{agent} remote"));
                    assert!(done.post_snapshot_ref.is_some());
                    break;
                }
                other => panic!("{agent} {other:?}"),
            }
        }
        call.wait().await;
    }
}

#[tokio::test]
async fn remote_steering_reports_actual_cli_acknowledgement() {
    let (home, mut workspace) = fixture().await;
    let Request::Run(mut run) = prepare(&home, &mut workspace, 1).await else {
        panic!("expected run")
    };
    run.prompt = "wait for steering".into();
    let mut call = Call::start(&home, &Request::Run(run)).await;
    let mut acked = false;
    loop {
        match call.next().await {
            Response::Event(AgentRuntimeEvent::TextDelta { delta }) if delta == "waiting" => {
                call.control(Control::Steer {
                    id: 1,
                    note: "reject".into(),
                })
                .await;
            }
            Response::Steered {
                id: 1,
                error: Some(reason),
            } => {
                assert!(reason.contains("mock reject"));
                call.control(Control::Steer {
                    id: 2,
                    note: "continue".into(),
                })
                .await;
            }
            Response::Steered { id: 2, error: None } => acked = true,
            Response::Event(_) => (),
            Response::Finished(done) => {
                assert!(acked, "{done:?}");
                assert_eq!(done.outcome.unwrap().answer_text, "waiting continue");
                break;
            }
            other => panic!("{other:?}"),
        }
    }
    call.wait().await;
}

#[tokio::test]
async fn recovery_ssh_previews_guarded_history_and_restores_a_rescue() {
    use ollie_remote::{
        RecoveryRequest, RecoveryTarget, WorktreeAction as Action, WorktreeReply as Reply,
    };
    use ollie_workspace::{capture_snapshot, SnapshotPhase};
    let (home, mut ws) = fixture().await;
    prepare(&home, &mut ws, 1).await;
    let root = Path::new(ws.worktree_path.as_ref().unwrap());
    let file = root.join("added.txt");
    fs::write(&file, "snapshot").unwrap();
    capture_snapshot(root, &ws.thread_id, 1, SnapshotPhase::Post)
        .await
        .unwrap()
        .unwrap();
    let req = |action| Request::Worktree {
        workspace: ws.clone(),
        action,
    };
    let recover = |target, reviewed| {
        req(Action::ReviewRecovery(Box::new(RecoveryRequest {
            target,
            latest: Some((1, SnapshotPhase::Post)),
            reviewed,
        })))
    };
    let target = RecoveryTarget::Turn { seq: 0 };
    let Response::Worktree(Reply::Recovery(plan)) = rpc(&home, recover(target.clone(), None)).await
    else {
        panic!("missing remote preview")
    };
    assert!(plan.since_latest.is_empty());
    fs::write(&file, "manual").unwrap();
    assert!(matches!(
        rpc(&home, recover(target.clone(), Some(plan.trees.clone()))).await,
        Response::Error(_)
    ));
    let Response::Worktree(Reply::Recovery(dirty)) =
        rpc(&home, recover(target.clone(), None)).await
    else {
        panic!("missing dirty preview")
    };
    assert_eq!(dirty.since_latest[0].path, "added.txt");
    assert!(
        matches!(rpc(&home,recover(target.clone(),Some(dirty.trees))).await,Response::Error(reason) if reason.contains("outside the latest snapshot"))
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), "manual");
    fs::write(&file, "snapshot").unwrap();
    assert!(matches!(
        rpc(&home, recover(target, Some(plan.trees))).await,
        Response::Worktree(Reply::Recovery(_))
    ));
    assert!(!file.exists());
    let Response::Worktree(Reply::Rescues(mut rescues)) =
        rpc(&home, req(Action::ListRescues)).await
    else {
        panic!("missing rescues")
    };
    let target = RecoveryTarget::Rescue {
        commit: rescues.pop().unwrap().commit,
    };
    let Response::Worktree(Reply::Recovery(plan)) = rpc(&home, recover(target.clone(), None)).await
    else {
        panic!("missing rescue preview")
    };
    assert_eq!(plan.changes[0].path, "added.txt");
    assert!(matches!(
        rpc(&home, recover(target, Some(plan.trees))).await,
        Response::Worktree(Reply::Recovery(_))
    ));
    assert_eq!(fs::read_to_string(file).unwrap(), "snapshot");
}

#[tokio::test]
async fn ollie_agent_binary_reports_version_and_runs_remote_workspace_tool_session() {
    use ollie_agent::VersionInfo;
    use ollie_remote::{
        AgentSessionInit, AgentToolCommand, AgentToolReply, RecoveryRequest, RecoveryTarget,
        WorktreeAction as Action, WorktreeReply as Reply,
    };
    use ollie_workspace::SnapshotPhase;

    // 1. Verify `--version --json` contract on the unified `ollie-agent` binary
    let ver_out = Command::new(env!("CARGO_BIN_EXE_ollie-agent"))
        .args(["--version", "--json"])
        .output()
        .await
        .unwrap();
    assert!(ver_out.status.success());
    let ver: VersionInfo = serde_json::from_slice(&ver_out.stdout).unwrap();
    assert_eq!(ver.name, "ollie-agent");
    assert_eq!(ver.version, env!("CARGO_PKG_VERSION"));
    assert_eq!(ver.protocol_version, ollie_remote::PROTOCOL_VERSION);

    // 2. Run a full `BeginAgentSession` over `ollie-agent remote-stdio`
    let (home, mut ws) = fixture().await;
    let Response::Probe(probe) = rpc(&home, Request::Probe).await else {
        panic!("expected probe");
    };
    assert_eq!(probe.ollie_agent_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(probe.protocol_version, ollie_remote::PROTOCOL_VERSION);

    prepare(&home, &mut ws, 1).await;
    let mut child = Command::new(env!("CARGO_BIN_EXE_ollie-agent"))
        .arg("remote-stdio")
        .env_clear()
        .env("HOME", home.path())
        .env("PATH", std::env::var("PATH").unwrap())
        .current_dir(home.path())
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let init = Request::BeginAgentSession(Box::new(AgentSessionInit {
        workspace: ws.clone(),
        seq: 1,
        turn_id: "turn_agent_1".into(),
        mcp_servers: vec![],
        allow_actions: true,
    }));
    write_frame(&mut stdin, &init).await.unwrap();
    let ready: Response = read_frame(&mut stdout).await.unwrap();
    let Response::AgentSessionReady {
        worktree_path,
        agent_version,
    } = ready
    else {
        panic!("expected AgentSessionReady, got {ready:?}");
    };
    assert_eq!(agent_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(Some(worktree_path.clone()), ws.worktree_path);

    // Prepare + Execute `ollie_tool_create_file`
    write_frame(
        &mut stdin,
        &AgentToolCommand::PrepareAction {
            call_id: "c1".into(),
            name: ollie_core::TOOL_CREATE_FILE.into(),
            arguments: serde_json::json!({
                "path": "remote_agent_note.txt",
                "content": "hello from remote ollie-agent\n"
            })
            .to_string(),
        },
    )
    .await
    .unwrap();
    let prep: AgentToolReply = read_frame(&mut stdout).await.unwrap();
    assert!(matches!(
        prep,
        AgentToolReply::Prepared { ref call_id, approval: Some(_), .. } if call_id == "c1"
    ));

    write_frame(
        &mut stdin,
        &AgentToolCommand::ExecuteAction {
            call_id: "c1".into(),
        },
    )
    .await
    .unwrap();
    let exec_out: AgentToolReply = read_frame(&mut stdout).await.unwrap();
    assert!(matches!(
        exec_out,
        AgentToolReply::Output { ref call_id, ref output } if call_id == "c1" && output.ok
    ));

    // Read back via 1-RTT `RunRead`
    write_frame(
        &mut stdin,
        &AgentToolCommand::RunRead {
            call_id: "c2".into(),
            name: ollie_core::TOOL_READ_FILE.into(),
            arguments: serde_json::json!({ "path": "remote_agent_note.txt" }).to_string(),
        },
    )
    .await
    .unwrap();
    let read_out: AgentToolReply = read_frame(&mut stdout).await.unwrap();
    let AgentToolReply::Output { output, .. } = read_out else {
        panic!("expected read output, got {read_out:?}");
    };
    assert!(output.content.contains("hello from remote ollie-agent"));

    // Finish session & verify post snapshot + receipt
    write_frame(
        &mut stdin,
        &AgentToolCommand::Finish {
            outcome: None,
            error: None,
            cancelled: false,
        },
    )
    .await
    .unwrap();
    let fin: AgentToolReply = read_frame(&mut stdout).await.unwrap();
    let AgentToolReply::Finished(done) = fin else {
        panic!("expected Finished, got {fin:?}");
    };
    assert!(done.post_snapshot_ref.is_some());
    assert!(child.wait().await.unwrap().success());

    // 3. Verify `BeforeTurn` recovery works remotely for Ollie Agent turns
    let before_turn = Request::Worktree {
        workspace: ws.clone(),
        action: Action::ReviewRecovery(Box::new(RecoveryRequest {
            target: RecoveryTarget::BeforeTurn { seq: 1 },
            latest: Some((1, SnapshotPhase::Post)),
            reviewed: None,
        })),
    };
    let Response::Worktree(Reply::Recovery(plan)) = rpc(&home, before_turn).await else {
        panic!("expected remote BeforeTurn recovery preview");
    };
    assert_eq!(plan.changes.len(), 1);
    assert_eq!(plan.changes[0].path, "remote_agent_note.txt");
    let apply = Request::Worktree {
        workspace: ws,
        action: Action::ReviewRecovery(Box::new(RecoveryRequest {
            target: RecoveryTarget::BeforeTurn { seq: 1 },
            latest: Some((1, SnapshotPhase::Post)),
            reviewed: Some(plan.trees),
        })),
    };
    assert!(matches!(
        rpc(&home, apply).await,
        Response::Worktree(Reply::Recovery(_))
    ));
    assert!(!Path::new(&worktree_path).join("remote_agent_note.txt").exists());
}

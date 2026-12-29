use ollie_agents::{AgentTurnRequest, ResolvedMcpServer};
use ollie_remote::{
    read_frame, write_frame, Request, Run, Workspace, MAX_FRAME_BYTES, PROTOCOL_VERSION,
};
use std::io::ErrorKind;

#[tokio::test]
async fn rejects_partial_oversized_and_mismatched_frames() {
    let mut partial = Vec::new();
    write_frame(&mut partial, &Request::Probe).await.unwrap();
    partial.pop();
    let err = read_frame::<_, Request>(&mut partial.as_slice())
        .await
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::UnexpectedEof);
    // A v2 peer silently ignores the snapshot version on an edit.
    for version in [2, PROTOCOL_VERSION + 1] {
        let wrong = format!(r#"{{"version":{version},"message":"Probe"}}"#) + "\n";
        let err = read_frame::<_, Request>(&mut wrong.as_bytes())
            .await
            .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidData);
    }
    let long = vec![b'x'; MAX_FRAME_BYTES + 1];
    let err = read_frame::<_, Request>(&mut long.as_slice())
        .await
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::InvalidData);
}

#[tokio::test]
async fn only_forwards_remote_turn_fields() {
    let workspace = Workspace {
        repo_root: "/repo".into(),
        project_id: "project".into(),
        thread_id: "thread".into(),
        default_branch: Some("main".into()),
        worktree_path: Some("/worktree".into()),
        snapshot_edits: Default::default(),
    };
    let mut local = AgentTurnRequest::new(
        "thread",
        "turn",
        "codex",
        "/private-machine-path",
        "multi\nline",
    );
    local.api_key_secret = Some("private-key".into());
    local.extra_env.insert("ENV".into(), "private-env".into());
    local.mcp_servers.push(ResolvedMcpServer {
        id: "local".into(),
        command: "/private-binary".into(),
        url: None,
        args: vec![],
        env: Default::default(),
    });
    let run = Request::Run(Box::new(Run::new(workspace, 1, &local)));
    let mut bytes = Vec::new();
    write_frame(&mut bytes, &run).await.unwrap();
    let text = std::str::from_utf8(&bytes).unwrap();
    assert_eq!(text.lines().count(), 1);
    assert!(!text.contains("private"));
    let Request::Run(decoded) = read_frame(&mut bytes.as_slice()).await.unwrap() else {
        panic!()
    };
    assert_eq!(decoded.prompt, local.prompt);
}

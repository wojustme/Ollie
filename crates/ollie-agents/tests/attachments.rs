//! Verify the exact JSON sent to a local CLI. No model calls or accounts are needed.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ollie_agents::{
    AgentRuntime, AgentRuntimeEvent, AgentTurnRequest, CancelQuestionGate,
    FailClosedPermissionGate, TurnOutcomeStatus,
};
use ollie_core::{
    attachments::mime_type, sha256_hex, AgentProtocolKind, AttachmentRef, CustomAgentConfig,
};
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Arc, time::Duration};
use tokio::sync::mpsc;

const STUB: &str = r#"
import json, sys
def send(**args):
    print(json.dumps(dict(jsonrpc="2.0", **args)), flush=True)
for line in sys.stdin.buffer:
    req = json.loads(line)
    mid = req.get("id")
    method = req["method"]
    if method == "initialize":
        caps = {} if sys.argv[1]=="limited" else {"image":True,"audio":True,"embeddedContext":True}
        send(id=mid,result={"protocolVersion":1,"agentCapabilities":{"promptCapabilities":caps}})
    elif method == "model/list":
        modalities = ["text"] if sys.argv[1]=="limited" else ["text","image"]
        send(id=mid,result={"data":[{"id":"demo","model":"demo","inputModalities":modalities}]})
    elif method=="thread/start":
        send(id=mid,result={"thread":{"id":"child"},"model":"demo"})
    elif method=="session/new":
        send(id=mid,result={"sessionId":"child"})
    elif method in ("session/prompt","turn/start"):
        with open("wire.json","w") as f:
            json.dump(req["params"].get("prompt") or req["params"]["input"],f)
        if method=="session/prompt":
            send(id=mid,result={"stopReason":"end_turn"})
        else:
            send(id=mid,result={"turn":{"id":"turn"}})
            send(method="turn/completed",params={"threadId":"child","turn":{"id":"turn","status":"completed"}})
"#;

fn file(dir: &Path, name: &str, data: &[u8]) -> AttachmentRef {
    let hash = sha256_hex(data);
    let path = dir
        .join(&hash[..2])
        .join(&hash)
        .with_extension(Path::new(name).extension().unwrap());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, data).unwrap();
    AttachmentRef {
        attachment_id: "receipt".into(),
        name: name.into(),
        path: path.display().to_string(),
        size_bytes: data.len() as u64,
        mime_type: mime_type(name).into(),
    }
}

const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XgAAAABJRU5ErkJggg==";
const WAV: &[u8] =
    b"RIFF\x24\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\0\0\0\0";

async fn dispatch(
    protocol: AgentProtocolKind,
    scenario: &str,
) -> Option<(Value, Vec<String>, Vec<AttachmentRef>)> {
    let py = ["python3", "python"]
        .into_iter()
        .find(|p| which::which(p).is_ok())?;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let script = dir.join("mock.py");
    fs::write(&script, STUB).unwrap();
    let cli = AgentRuntime::new();
    cli.upsert_custom_agent(CustomAgentConfig {
        agent_id: "mock".into(),
        display_name: "Attachments".into(),
        command: vec![py.into(), script.display().to_string(), scenario.into()],
        protocol,
        env_allowlist: vec![],
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".into(),
    });
    let mut req = AgentTurnRequest::new("thread", "turn", "mock", dir, "");
    let files = if scenario == "text" {
        vec![
            file(dir, "first.md", &vec![b'a'; 65536]),
            file(dir, "next.md", &vec![b'b'; 65536]),
            file(dir, "overflow.md", b"never inline this"),
            file(dir, "large.md", &vec![b'c'; 65537]),
            file(dir, "binary.md", b"\x80"),
        ]
    } else {
        vec![
            file(dir, "screenshot.png", &STANDARD.decode(PNG).unwrap()),
            file(dir, "sound.wav", WAV),
            file(dir, "说明.md", "提示".as_bytes()),
        ]
    };
    req.attachments = files.clone();
    let (tx, mut rx) = mpsc::channel(128);
    let outcome = tokio::time::timeout(
        Duration::from_secs(8),
        cli.run_turn(
            req,
            tx,
            Arc::new(FailClosedPermissionGate),
            Arc::new(CancelQuestionGate),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(outcome.status, TurnOutcomeStatus::Completed, "{outcome:?}");
    cli.shutdown().await;
    let mut notices = vec![];
    while let Ok(ev) = rx.try_recv() {
        if let AgentRuntimeEvent::AttachmentNotice { message } = ev {
            notices.push(message);
        }
    }
    let wire = serde_json::from_slice(&fs::read(dir.join("wire.json")).unwrap()).unwrap();
    Some((wire, notices, files))
}

#[tokio::test]
async fn native_codex_uses_local_image_and_falls_back_for_audio() {
    let Some((wire, notices, files)) = dispatch(AgentProtocolKind::CodexAppServer, "native").await
    else {
        return;
    };
    assert!(wire[0]["text"].as_str().unwrap().contains(&files[1].path));
    assert_eq!(wire[1], json!({"type":"localImage","path":files[0].path}));
    assert!(wire[2]["text"].as_str().unwrap().contains("提示"));
    assert_eq!(notices.len(), 1);
    assert!(!notices[0].contains("sound.wav") && !notices[0].contains(&files[1].path));
}

#[tokio::test]
async fn acp_encodes_negotiated_media_and_embedded_context() {
    let Some((wire, notices, _)) = dispatch(AgentProtocolKind::Acp, "native").await else {
        return;
    };
    assert!(notices.is_empty());
    let text = wire[0]["text"].as_str().unwrap();
    assert!(text.starts_with("Please inspect the attached files."));
    assert!(
        text.contains("screenshot.png") && text.contains("sound.wav") && text.contains("说明.md")
    );
    assert_eq!(
        wire[1],
        json!({"type":"image","data":PNG,"mimeType":"image/png"})
    );
    assert_eq!(
        wire[2],
        json!({"type":"audio","data":STANDARD.encode(WAV),"mimeType":"audio/wav"})
    );
    assert_eq!(wire[3]["type"], "resource");
    assert_eq!(wire[3]["resource"]["text"], "提示");
    assert_eq!(wire[3]["resource"]["mimeType"], "text/markdown");
    assert!(wire[3]["resource"]["uri"]
        .as_str()
        .unwrap()
        .starts_with("file:///"));
}

#[tokio::test]
async fn missing_acp_capabilities_and_text_only_codex_use_paths_without_binary_data() {
    for protocol in [AgentProtocolKind::CodexAppServer, AgentProtocolKind::Acp] {
        let Some((wire, notices, files)) = dispatch(protocol, "limited").await else {
            return;
        };
        let text = wire[0]["text"].as_str().unwrap();
        assert!(
            text.contains(&files[0].path) && text.contains(&files[1].path),
            "{wire}"
        );
        assert!(wire.as_array().unwrap().iter().all(|b| b["type"] == "text"));
        assert!(!wire.to_string().contains(PNG));
        assert_eq!(notices.len(), 1);
    }
}

#[tokio::test]
async fn text_is_embedded_without_truncation_or_overflow() {
    let Some((wire, notices, files)) = dispatch(AgentProtocolKind::Acp, "text").await else {
        return;
    };
    assert_eq!(notices.len(), 1);
    let blocks = wire.as_array().unwrap();
    assert_eq!(blocks.len(), 3);
    assert_eq!(blocks[1]["resource"]["text"].as_str().unwrap().len(), 65536);
    assert_eq!(blocks[2]["resource"]["text"].as_str().unwrap().len(), 65536);
    let summary = blocks[0]["text"].as_str().unwrap();
    assert!(!summary.contains("never inline this"));
    for file in &files[2..] {
        assert!(summary.contains(&file.path));
    }
}

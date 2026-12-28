#!/usr/bin/env python3
"""Offline Claude / ACP fixtures for the SSH helper. Run only with a disposable HOME."""
import json
import os
from pathlib import Path
import sys


def emit(**frame):
    print(json.dumps(frame), flush=True)


def rpc(**frame):
    emit(jsonrpc="2.0", **frame)


agent = {"claude": "claude", "agy": "antigravity", "dsh": "dsh"}[Path(sys.argv[0]).name]
if sys.argv[1:] == ["--version"]:
    print(f"{agent} 0.0.0-test")
    sys.exit(0)

assert "SSH_AUTH_SOCK" not in os.environ
assert not os.environ.get("HTTPS_PROXY", "").startswith("http://ollie:")
review = Path.cwd().name.startswith("ollie-review-")
assert review or ".ollie/worktrees/" in Path.cwd().as_posix()
reply = agent + (" remote review" if review else " remote")

if agent == "claude":
    assert sys.argv[sys.argv.index("--permission-mode") + 1] == "default"
    assert json.loads(sys.stdin.readline())["type"] == "user"
    emit(type="system", session_id="claude-session")
    emit(type="control_request", request_id="perm-1",
         request={"subtype": "can_use_tool", "tool_name": "Write", "input": {"path": "a.txt"}})
    assert json.loads(sys.stdin.readline())["response"]["response"]["behavior"] == "deny"
    emit(type="stream_event", event={"type": "content_block_delta",
                                     "delta": {"type": "text_delta", "text": reply}})
    emit(type="result", is_error=False, session_id="claude-session", result=reply)
    sys.exit(0)

assert "acp" in sys.argv
if agent == "dsh":
    assert os.environ["DSH_PERMISSION_MODE"] == "read-only"
session = agent + "-session"
for line in sys.stdin:
    msg = json.loads(line)
    key = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        rpc(id=key, result={"protocolVersion": 1})
    elif method == "session/new":
        rpc(id=key, result={"sessionId": session, "configOptions": [
            {"id": "mode", "currentValue": "default", "options": ["default", "plan"]}]})
    elif method in ("session/set_config_option", "session/set_mode"):
        rpc(id=key, result={"ok": True})
    elif method == "session/prompt":
        if not review:
            rpc(id=9050, method="session/request_permission", params={
                "sessionId": session, "toolCall": {"kind": "shell", "title": "echo hi"},
                "options": [{"optionId": "allow_1", "kind": "allow_once", "name": "Allow"},
                            {"optionId": "deny_1", "kind": "reject_once", "name": "Deny"}]})
            response = json.loads(sys.stdin.readline())
            assert response["result"]["outcome"].get("optionId") != "allow_1"
        rpc(method="session/update", params={"sessionId": session, "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": reply}}})
        rpc(id=key, result={"stopReason": "end_turn"})

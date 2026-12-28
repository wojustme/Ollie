#!/usr/bin/env python3
"""Offline Codex app-server fixture. Run only in a temporary test worktree."""
import base64
import json
import os
from pathlib import Path
import re
import socket
import sys

if sys.argv[1:] == ["--version"]:
    print("codex-cli 0.0.0-test")
    sys.exit(0)
if sys.argv[1:] == ["login", "status"]:
    print("Logged in using a test account", file=sys.stderr)
    sys.exit(0)

assert "app-server" in sys.argv
assert "SSH_AUTH_SOCK" not in os.environ
assert ".ollie/worktrees/" in Path.cwd().as_posix()
servers = [arg for arg in sys.argv if "mcp_servers." in arg]
assert not any("must-stay-local" in arg for arg in sys.argv)
assert "TOKEN" not in os.environ


def check_proxy(url):
    match = re.fullmatch(r"http://(ollie:[0-9a-fA-F]{32})@127\.0\.0\.1:(\d+)", url)
    if not match:
        raise RuntimeError("Expected a temporary loopback proxy")
    auth = base64.b64encode(match[1].encode("ascii"))
    with socket.create_connection(("127.0.0.1", int(match[2])), timeout=5) as conn:
        conn.sendall(b"CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n"
                     b"Proxy-Authorization: Basic " + auth + b"\r\n\r\n")
        with conn.makefile("rb") as reply:
            if (reply.readline(256) != b"HTTP/1.1 200 Connection Established\r\n" or
                    reply.readline(256) != b"\r\n"):
                raise RuntimeError("SSH proxy rejected CONNECT")
            conn.sendall(b"ollie-ping\n")
            if reply.readline(256) != b"ollie-pong\n":
                raise RuntimeError("SSH proxy did not reach the offline upstream")


if os.environ.get("HTTPS_PROXY", "").startswith("http://ollie:"):
    check_proxy(os.environ["HTTPS_PROXY"])


def emit(**kwargs):
    print(json.dumps(dict(jsonrpc="2.0", **kwargs)), flush=True)


thread = "remote-native-id"
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    key = msg.get("id")
    if method == "initialize":
        emit(id=key, result={"ok": True})
    elif method == "model/list":
        emit(id=key, result={"data": []})
    elif method in ("thread/start", "thread/resume"):
        if method == "thread/resume":
            assert msg["params"]["threadId"] == thread
        emit(id=key, result={"thread": {"id": thread}})
    elif method == "turn/start":
        emit(id=key, result={"turnId": "native-turn"})
        if "verify ssh payload" in str(msg["params"]):
            assert servers == ['mcp_servers.portable.command="example-mcp"', 'mcp_servers.portable.args=["--stdio"]'], servers
            assert "fixture-ship-content" in str(msg["params"])
            images = [Path(item["path"]) for item in msg["params"]["input"] if item["type"] == "localImage"]
            assert len(images) == 1 and "ollie-input-" in str(images[0])
            assert images[0].read_bytes().startswith(b"\x89PNG")
            emit(method="item/agentMessage/delta", params={"threadId": thread, "delta": "verified ssh payload"})
            emit(method="turn/completed", params={"threadId": thread, "turn": {"status": "completed"}})
            continue
        assert not servers
        if "wait for steering" in str(msg["params"]):
            emit(method="item/agentMessage/delta", params={"threadId": thread, "delta": "waiting"})
            continue
        emit(id=77, method="item/commandExecution/requestApproval",
             params={"threadId": thread, "command": "echo approved >> result.txt",
                     "cwd": os.getcwd()})
    elif method == "turn/steer":
        assert msg["params"]["expectedTurnId"] == "native-turn"
        note = msg["params"]["input"][0]["text"]
        if note == "reject":
            emit(id=key, error={"code": -32001, "message": "mock reject"})
        else:
            emit(id=key, result={"turnId": "native-turn"})
            emit(method="item/agentMessage/delta", params={"threadId": thread, "delta": " " + note})
            emit(method="turn/completed", params={"threadId": thread, "turn": {"status": "completed"}})
    elif method == "turn/interrupt":
        emit(id=key, result={})
        emit(method="turn/completed", params={"threadId": thread, "turn": {"status": "interrupted"}})
    elif key == 77:
        decision = msg["result"]["decision"]
        if decision == "accept":
            with open("result.txt", "a", encoding="utf-8") as f:
                f.write("approved\n")
        emit(id=78, method="item/tool/requestUserInput",
             params={"threadId": thread, "questions": [{"id": "q", "question": "Continue?"}]})
    elif key == 78:
        answer = msg["result"].get("answers", {}).get("q", {}).get("answers", ["none"])[0]
        emit(method="item/agentMessage/delta",
             params={"threadId": thread, "delta": f"decision={decision} answer={answer}"})
        emit(method="turn/completed", params={"threadId": thread, "turn": {"status": "completed"}})

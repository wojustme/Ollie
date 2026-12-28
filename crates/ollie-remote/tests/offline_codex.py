"""Opt-in smoke test with the installed macOS Codex CLI and offline Responses fixture.

    cargo build -p ollie-remote
    python3 crates/ollie-remote/tests/offline_codex.py

Uses a disposable home, an isolated Git repository and the actual helper binary.
The macOS process sandbox restricts helper/CLI outbound traffic to the loopback
fixture. No sign-in, user credentials or inference service are needed.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import threading


class Responses(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls += 1
        response = {"id": f"resp_{self.server.calls}", "status": "in_progress"}
        events = [{"type": "response.created", "response": response}]
        if self.server.calls == 1:
            tools = {tool.get("name") for tool in payload["tools"]}
            if "exec_command" in tools:
                name, field = "exec_command", "cmd"
            elif "shell_command" in tools:
                name, field = "shell_command", "command"
            else:
                raise RuntimeError("This Codex build has no supported shell tool")
            item = {
                "type": "function_call",
                "name": name,
                "id": "fc_test",
                "call_id": "call_test",
                "arguments": json.dumps({
                    field: "printf 'approved\\n' > proof.txt",
                    "sandbox_permissions": "require_escalated",
                    "justification": "Write the isolated test file?",
                }),
            }
        else:
            text = "Offline test complete."
            item = {
                "id": "msg_test", "type": "message", "role": "assistant",
                "content": [{"type": "output_text", "text": text}],
            }
            events.extend([
                {"type": "response.output_item.added", "item": dict(item, content=[])},
                {"type": "response.output_text.delta", "delta": text},
            ])
        events.extend([
            {"type": "response.output_item.done", "item": item},
            {"type": "response.completed",
             "response": dict(response, status="completed", output=[item])},
        ])
        body = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(body.encode())


def smoke_test(home, server, codex, helper):
    port = server.server_port
    profile = f'(version 1)(allow default)(deny network*)(allow network-outbound (remote tcp "localhost:{port}"))'
    cli_home = home / ".codex"
    cli_home.mkdir()
    (home / "codex").symlink_to(codex)
    (cli_home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "test"
cli_auth_credentials_store = "file"
check_for_update_on_startup = false

[model_providers.test]
name = "Offline fixture"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false

[analytics]
enabled = false
[feedback]
enabled = false
""")
    env = {
        "HOME": str(home), "CODEX_HOME": str(cli_home), "SHELL": "/bin/sh",
        "PATH": f"{home}:/usr/bin:/bin", "LANG": "en_US.UTF-8",
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    cmd = ["/usr/bin/sandbox-exec", "-p", profile, str(helper), "stdio"]

    def send(proc, message):
        proc.stdin.write(json.dumps({"version": 2, "message": message}).encode() + b"\n")

    def read(proc):
        if not select.select([proc.stdout], [], [], 30)[0]:
            raise TimeoutError(f"No helper response. Mock API calls: {server.calls}")
        response = json.loads(proc.stdout.readline())["message"]
        if "Error" in response:
            raise RuntimeError(response["Error"])
        return response

    def invoke(request):
        approvals = 0
        with subprocess.Popen(cmd, cwd=home, env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, bufsize=0) as proc:
            try:
                send(proc, request)
                while True:
                    response = read(proc)
                    if "Approval" in response:
                        approval = response["Approval"]
                        assert not approvals and not approval["permissions"]
                        assert "proof.txt" in approval["prompt"]["targetSummary"]
                        approvals += 1
                        send(proc, {"Approve": {"id": approval["id"], "decision": "allow"}})
                    elif "Event" not in response:
                        if "Finished" in response:
                            finished = response["Finished"]
                            outcome = finished["outcome"]
                            assert outcome and outcome["status"] == "completed", finished
                            assert "Offline test complete." in outcome["answerText"]
                            assert approvals == 1, "Codex never requested command approval"
                        return response
            finally:
                proc.stdin.close()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()

    repo = home / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, env=env, check=True)
    subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "commit", "-q", "--allow-empty", "-m", "init"], cwd=repo, env=env, check=True)
    workspace = {"repo_root": str(repo), "project_id": "proj_test", "thread_id": "thread_test",
                 "default_branch": "main", "worktree_path": None}
    prepared = invoke({"Prepare": {"workspace": workspace, "seq": 1}})["Prepared"]
    workspace["worktree_path"] = prepared["worktree_path"]
    invoke({"Run": {
        "workspace": workspace, "seq": 1, "turn_id": "turn_test", "agent_id": "codex",
        "prompt": "Request permission to write proof.txt in this temporary worktree.",
        "context_blocks": [], "model_id": "gpt-5.4", "execution_mode": "supervised",
    }})
    patch = invoke({"Diff": {"workspace": workspace, "turn_seq": 1, "view": "Full"}})["Diff"]
    assert len(patch["files"]) == 1 and patch["files"][0]["path"] == "proof.txt"
    assert "+approved" in patch["files"][0]["patch"]
    assert not (repo / "proof.txt").exists()
    print(f"Passed: real CLI, {server.calls} local Responses requests, approval, worktree, Git Diff.")


if __name__ == "__main__":
    if sys.platform != "darwin" or not Path("/usr/bin/sandbox-exec").exists():
        sys.exit("This offline test requires macOS sandbox-exec for loopback-only networking.")
    codex = shutil.which("codex")
    if not codex:
        sys.exit("Install the Codex CLI first.")
    helper = Path(os.environ.get("OLLIE_REMOTE_BIN", "target/debug/ollie-remote")).resolve(strict=True)
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Responses) as server:
        server.calls = 0
        threading.Thread(target=server.serve_forever, daemon=True).start()
        smoke_test(Path(tmp).resolve(), server, Path(codex).resolve(), helper)

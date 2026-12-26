#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["jsonschema==4.25.1"]
# ///
"""Validate Ollie's test traffic against Codex and probe ACP without sending prompts."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf8"))["version"]


def cli(work, binary, *args, stdin=""):
    # Do not expose project configuration, credentials or a user's agent home.
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "LANG") if k in os.environ}
    env.update(HOME=str(work), USERPROFILE=str(work), CODEX_HOME=str(work),
               GEMINI_CLI_HOME=str(work), TMPDIR=str(work))
    path = shutil.which(binary)
    if not path:
        raise ValueError(f"{binary} missing from PATH")
    return subprocess.run([path, *args], input=stdin, env=env, cwd=work, timeout=30,
                          stdout=subprocess.PIPE, text=True, check=True).stdout.strip()


def check_acp(work):
    request = {"jsonrpc": "2.0", "method": "initialize", "id": 1, "params": {
        "protocolVersion": 1, "clientCapabilities": {},
        "clientInfo": {"name": "ollie", "version": VERSION},
    }}
    output = cli(work, "agy", "acp", "--disable-telemetry", "--sandbox", "--cli_dir_name=ollie-test",
                 f"--app-data-dir={work / 'agy'}", f"--gemini-dir={work / 'gemini'}",
                 stdin=json.dumps(request) + "\n")
    replies = [json.loads(line) for line in output.splitlines() if line.strip()]
    matching = [r for r in replies if r.get("id") == 1 and type(r["id"]) is int]
    if len(matching) != 1 or matching[0].get("jsonrpc") != "2.0" or "error" in matching[0]:
        raise ValueError("expected one successful ACP initialize response with id=1")
    result = matching[0]["result"]
    version = result["protocolVersion"]
    if type(version) is not int or version != 1:
        raise ValueError(f"expected ACP v1, received {version!r}")
    caps = result["agentCapabilities"]
    sessions = caps.get("sessionCapabilities", caps.get("session_capabilities", {}))
    prompt = caps.get("promptCapabilities", caps.get("prompt_capabilities", {}))
    # Empty objects advertise ACP capabilities. Explicit false is unsupported.
    def advertised(value):
        return isinstance(value, dict) or value is True

    features = {k: advertised(sessions.get(k)) for k in ("resume", "load", "fork", "close")}
    features["load"] |= advertised(caps.get("loadSession", caps.get("load_session")))
    features.update(image=prompt.get("image") is True, audio=prompt.get("audio") is True,
                    embeddedContext=prompt.get("embeddedContext", prompt.get("embedded_context")) is True)
    missing = [name for name, ok in features.items() if not ok]
    if missing:
        raise ValueError("ACP missing advertised capabilities: " + ", ".join(missing))
    return "ACP v1 " + ", ".join(features)


def load_schema(path):
    # Draft 7 permits extra properties by default. A removed optional field like
    # serviceTierForTurn would then validate but have no effect in the CLI.
    def strict(obj):
        if "$ref" in obj and not obj["$ref"].startswith("#/"):
            raise ValueError(f"unexpected external schema reference in {path.name}")
        if "properties" in obj and obj.get("type") == "object":
            obj.setdefault("additionalProperties", False)
        return obj

    return json.loads(path.read_text(encoding="utf8"), object_hook=strict)


class CodexContract:
    def __init__(self, directory):
        try:
            from jsonschema import Draft7Validator
        except ImportError:
            raise ValueError("install jsonschema or run uv run scripts/check-cli.py") from None
        self.validators = {}
        for name in ("ClientRequest", "ClientNotification", "ServerRequest", "ServerNotification"):
            schema = load_schema(directory / f"{name}.json")
            validator = Draft7Validator(schema)
            # Resolve the exact method first so a failure names the offending
            # parameter instead of printing every unrelated JSON-RPC branch.
            for branch in schema["oneOf"]:
                for method in branch["properties"]["method"]["enum"]:
                    self.validators[name, method] = validator.evolve(schema=branch)
        for name in ("PermissionsRequestApprovalResponse", "ToolRequestUserInputResponse",
                     "CommandExecutionRequestApprovalResponse", "FileChangeRequestApprovalResponse",
                     "v2/TurnStartResponse", "v2/TurnSteerResponse", "v2/TurnInterruptResponse"):
            self.validators[name] = Draft7Validator(load_schema(directory / f"{name}.json"))

    def check(self, name, data):
        if name not in self.validators:
            raise ValueError(f"missing from generated schema: {name}")
        error = next(self.validators[name].iter_errors(data), None)
        if error:
            raise ValueError(f"{name} {error.json_path}: {error.message}")

    def check_frame(self, frame):
        if frame.pop("jsonrpc", None) != "2.0":
            raise ValueError("expected JSON-RPC 2.0 envelope")
        if "method" in frame:
            method = frame["method"]
            self.check(("ClientRequest" if "id" in frame else "ClientNotification", method), frame)
            return method
        result = frame["result"]
        if "permissions" in result:
            self.check("PermissionsRequestApprovalResponse", result)
            if result.get("scope") != "turn":
                raise ValueError("permissions must be scoped to the current turn")
            return "grant" if result["permissions"] else "deny"
        self.check("ToolRequestUserInputResponse", result)
        return "answer"

    def examples(self):
        # Supplement the captured Rust traffic with optional fields, peer
        # review, native fork, incoming frames and both permission formats.
        def request(method, **params):
            self.check(("ClientRequest", method), {"id": 1, "method": method, "params": params})

        cwd = "/tmp/ollie"
        request("thread/fork", cwd=cwd, threadId="parent", sandbox="workspace-write",
                approvalPolicy="on-request", approvalsReviewer="user", excludeTurns=True)
        for sandbox, policy in [("read-only", "on-request"), ("workspace-write", "untrusted"),
                                ("workspace-write", "on-request")]:
            request("thread/start", cwd=cwd, sandbox=sandbox, approvalPolicy=policy,
                    approvalsReviewer="user")
        request("thread/start", cwd=cwd, ephemeral=True, sandbox="read-only", approvalPolicy="never")
        request("model/list", cursor="next")
        for speed in ("priority", "default"):
            request("turn/start", threadId="thread", cwd=cwd, approvalPolicy="on-request",
                    sandboxPolicy={"type": "workspaceWrite"}, effort="xhigh", model="sample",
                    serviceTierForTurn=speed, input=[{"type": "localImage", "path": cwd + "/a.png"}])
        turn = {"id": "t", "items": [], "status": "inProgress"}
        self.check("v2/TurnStartResponse", {"turn": turn})
        self.check("v2/TurnSteerResponse", {"turnId": "t"})
        self.check("v2/TurnInterruptResponse", {})
        for status in ("completed", "interrupted", "failed"):
            self.check(("ServerNotification", "turn/completed"), {
                "method": "turn/completed", "params": {"threadId": "thread", "turn": dict(turn, status=status)}
            })
        for kind in ("CommandExecution", "FileChange"):
            for decision in ("accept", "decline"):
                self.check(kind + "RequestApprovalResponse", {"decision": decision})
        for files in ({"read": [cwd]}, {"entries": [
                {"access": "write", "path": {"type": "path", "path": cwd + "/file"}}]}):
            profile = {"network": {"enabled": True}, "fileSystem": files}
            method = "item/permissions/requestApproval"
            self.check(("ServerRequest", method), {"id": 2, "method": method, "params": {
                "threadId": "thread", "turnId": "t", "itemId": "i", "cwd": cwd,
                "startedAtMs": 1, "permissions": profile, "reason": "test",
            }})
            self.check("PermissionsRequestApprovalResponse", {"permissions": profile, "scope": "turn"})


def check_codex(work):
    schemas = work / "schema"
    cli(work, "codex", "app-server", "generate-json-schema", "--experimental", "--out", schemas)
    contract = CodexContract(schemas)
    contract.examples()
    wire = work / "wire"
    wire.mkdir()
    subprocess.run(["cargo", "test", "--locked", "-p", "ollie-agents", "--test",
                    "protocol_regression", "codex_"], cwd=ROOT, check=True,
                   env=dict(os.environ, OLLIE_TEST_WIRE_DIR=str(wire)))
    frames = [contract.check_frame(json.loads(line)) for path in wire.glob("*.jsonl")
              for line in path.read_text(encoding="utf8").splitlines()]
    expected = {"initialize", "initialized", "thread/start", "thread/resume", "model/list",
                "config/read", "turn/start", "turn/steer", "turn/interrupt", "grant", "deny", "answer"}
    missing = expected.difference(frames)
    if missing:
        raise ValueError("missing test traffic: " + ", ".join(sorted(missing)))
    return f"schema examples and {len(frames)} Rust frames ({', '.join(sorted(set(frames)))})"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", choices=["codex", "antigravity", "both"], default="both")
    args = parser.parse_args()
    print(f"Ollie {VERSION} · {platform.system()} {platform.machine()}", flush=True)
    failed = False
    for agent, binary, probe in (("codex", "codex", check_codex), ("antigravity", "agy", check_acp)):
        if args.agent not in ("both", agent):
            continue
        with tempfile.TemporaryDirectory(prefix="ollie-schema-") as temp:
            version = "unknown"
            try:
                version = cli(Path(temp), binary, "--version")
                detail = probe(Path(temp))
                print(f"PASS {agent} {version} · {detail}", flush=True)
            except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
                print(f"FAIL {agent} {version} · {exc}", file=sys.stderr)
                failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())

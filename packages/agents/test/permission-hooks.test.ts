import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateAgentDriver, type AgentPermissionRequest, type AgentRuntimeEvent } from "@ollie/agent-sdk";
import {
  BUILTIN_AGENT_MANIFESTS,
  DSH_HEADLESS_COMMAND,
  buildClaudeSpawnArgs,
  CliProcessAgentDriver,
  createDefaultDriverRegistry,
  formatClaudePermissionResponse,
  formatDshPermissionResponse,
  parseCliProtocolLine,
} from "../src/index.ts";

test("claude and dsh manifests declare native permissionHook and pass validateAgentDriver", () => {
  assert.equal(BUILTIN_AGENT_MANIFESTS.claude.capabilities.permissionHook, "native");
  assert.equal(BUILTIN_AGENT_MANIFESTS.dsh.capabilities.permissionHook, "native");

  const registry = createDefaultDriverRegistry({ baseEnv: { PATH: "" } });
  for (const driver of registry.values()) {
    assert.doesNotThrow(() => validateAgentDriver(driver));
  }

  const bidirArgs = buildClaudeSpawnArgs(
    BUILTIN_AGENT_MANIFESTS.claude.command,
    null,
    { turnId: "t1", promptText: "hi", modelId: "default" },
    { bidirectionalStream: true },
  );
  assert.ok(bidirArgs.includes("--input-format"));
  assert.equal(bidirArgs[bidirArgs.indexOf("--input-format") + 1], "stream-json");
});

test("formatClaudePermissionResponse and formatDshPermissionResponse encode allow/deny fail-closed", () => {
  const controlParsed = parseCliProtocolLine(
    JSON.stringify({
      type: "control_request",
      request_id: "ctrl_1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "pnpm test" },
      },
    }),
  );
  assert.equal(controlParsed.kind, "permission_request");
  assert.equal(controlParsed.permissionId, "ctrl_1");
  assert.equal(controlParsed.permissionFrameType, "control_request");
  assert.equal(controlParsed.toolName, "Bash");
  assert.equal(controlParsed.summary, "pnpm test");

  const allowCtrl = formatClaudePermissionResponse(controlParsed, {
    decision: "allow",
    reason: "Approved by user",
  });
  assert.deepEqual(allowCtrl, {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "ctrl_1",
      response: {
        behavior: "allow",
        updatedInput: { command: "pnpm test" },
      },
    },
  });

  const denyCtrl = formatClaudePermissionResponse(controlParsed, {
    decision: "deny",
    reason: "Timed out (fail-closed)",
  });
  assert.deepEqual(denyCtrl, {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "ctrl_1",
      response: {
        behavior: "deny",
        message: "Timed out (fail-closed)",
      },
    },
  });

  const dshParsed = parseCliProtocolLine(
    JSON.stringify({
      type: "permission_request",
      requestId: "dsh_req_9",
      tool: "shell",
      input: { command: "rm -rf /tmp/demo" },
    }),
  );
  assert.equal(dshParsed.kind, "permission_request");
  assert.equal(dshParsed.permissionId, "dsh_req_9");
  assert.equal(dshParsed.toolName, "shell");
  assert.equal(dshParsed.summary, "rm -rf /tmp/demo");

  assert.deepEqual(
    formatDshPermissionResponse(dshParsed, { decision: "allow", reason: "ok" }),
    {
      type: "permission_response",
      requestId: "dsh_req_9",
      request_id: "dsh_req_9",
      decision: "allow",
      approved: true,
      reason: "ok",
    },
  );
  assert.deepEqual(
    formatDshPermissionResponse(dshParsed, { decision: "deny", reason: "blocked" }),
    {
      type: "permission_response",
      requestId: "dsh_req_9",
      request_id: "dsh_req_9",
      decision: "deny",
      approved: false,
      reason: "blocked",
    },
  );
});

test("Claude bidirectional stream-json runner intercepts control_request/permission_request and fails closed on timeout or error", async () => {
  const fakeBinDir = await mkdtemp(join(tmpdir(), "ollie-claude-perm-"));
  try {
    const fakeClaudePath = join(fakeBinDir, "claude");
    const fakeClaudeScript = `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let stage = "await_user";

rl.on("line", (raw) => {
  const msg = JSON.parse(raw);
  if (stage === "await_user") {
    if (msg.type !== "user" || !msg.message || !msg.message.content) {
      console.log(JSON.stringify({ type: "error", message: "Expected stream-json user frame" }));
      process.exit(1);
    }
    const prompt = msg.message.content;
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-perm-sess" }));
    if (prompt.includes("CASE_ALLOW")) {
      stage = "await_ctrl";
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "ctrl_allow_1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo ok" } }
      }));
      return;
    }
    if (prompt.includes("CASE_TIMEOUT")) {
      stage = "await_perm_timeout";
      console.log(JSON.stringify({
        type: "permission_request",
        request_id: "perm_to_1",
        tool_name: "Bash",
        command: "sudo reboot"
      }));
      return;
    }
    if (prompt.includes("CASE_ERROR")) {
      stage = "await_ctrl_err";
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "ctrl_err_1",
        request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/etc/hosts" } }
      }));
      return;
    }
  } else if (stage === "await_ctrl") {
    const behavior = msg?.response?.response?.behavior;
    const reqId = msg?.response?.request_id;
    const cmd = msg?.response?.response?.updatedInput?.command;
    console.log(JSON.stringify({
      type: "result",
      session_id: "claude-perm-sess",
      result: "CONTROL:" + reqId + ":" + behavior + ":" + cmd
    }));
    process.exit(0);
  } else if (stage === "await_perm_timeout") {
    console.log(JSON.stringify({
      type: "result",
      session_id: "claude-perm-sess",
      result: "PERM:" + msg.request_id + ":" + msg.decision
    }));
    process.exit(0);
  } else if (stage === "await_ctrl_err") {
    const behavior = msg?.response?.response?.behavior;
    const reqId = msg?.response?.request_id;
    console.log(JSON.stringify({
      type: "result",
      session_id: "claude-perm-sess",
      result: "ERR_CTRL:" + reqId + ":" + behavior
    }));
    process.exit(0);
  }
});
`;
    await writeFile(fakeClaudePath, fakeClaudeScript, "utf8");
    await chmod(fakeClaudePath, 0o755);

    const driver = new CliProcessAgentDriver(BUILTIN_AGENT_MANIFESTS.claude, {
      baseEnv: { PATH: fakeBinDir },
      permissionTimeoutMs: 60,
    });

    const sessionRef = await driver.ensureSession(null, {
      threadId: "th_cperm",
      projectId: null,
      workspaceRoot: fakeBinDir,
      modelId: "claude-sonnet-4-6",
      purpose: "coding",
    });

    // 1. Allow path via control_request -> control_response
    const seenRequests: AgentPermissionRequest[] = [];
    const events: AgentRuntimeEvent[] = [];
    const allowOutcome = await driver.runTurn(
      sessionRef,
      { turnId: "t_allow", promptText: "CASE_ALLOW", modelId: "claude-sonnet-4-6" },
      [],
      {
        async emit(ev) {
          events.push(ev);
        },
        async requestPermission(req) {
          seenRequests.push(req);
          return { decision: "allow", reason: "Allowed in test" };
        },
      },
    );
    assert.equal(allowOutcome.status, "completed");
    assert.equal(allowOutcome.answerText, "CONTROL:ctrl_allow_1:allow:echo ok");
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]?.toolName, "Bash");
    assert.equal(seenRequests[0]?.targetSummary, "echo ok");
    assert.ok(events.some((e) => e.type === "session.ready" && e.nativeSessionRef === "claude-perm-sess"));

    // 2. Timeout path -> fail-closed deny
    const timeoutOutcome = await driver.runTurn(
      sessionRef,
      { turnId: "t_timeout", promptText: "CASE_TIMEOUT", modelId: "claude-sonnet-4-6" },
      [],
      {
        async emit() {},
        async requestPermission() {
          return new Promise(() => {
            // 永不响应以触发 Fail-Closed 超时兜底
          });
        },
      },
    );
    assert.equal(timeoutOutcome.status, "completed");
    assert.equal(timeoutOutcome.answerText, "PERM:perm_to_1:deny");

    // 3. Bridge exception path -> fail-closed deny
    const errorOutcome = await driver.runTurn(
      sessionRef,
      { turnId: "t_err", promptText: "CASE_ERROR", modelId: "claude-sonnet-4-6" },
      [],
      {
        async emit() {},
        async requestPermission() {
          throw new Error("approval channel disconnected");
        },
      },
    );
    assert.equal(errorOutcome.status, "completed");
    assert.equal(errorOutcome.answerText, "ERR_CTRL:ctrl_err_1:deny");
  } finally {
    await rm(fakeBinDir, { recursive: true, force: true });
  }
});

test("DSH headless runner intercepts permission_request frames and enforces fail-closed stdin responses", async () => {
  const fakeBinDir = await mkdtemp(join(tmpdir(), "ollie-dsh-perm-"));
  try {
    const fakeDshPath = join(fakeBinDir, "dsh");
    const fakeDshScript = `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let stage = "await_prompt";

rl.on("line", (raw) => {
  if (stage === "await_prompt") {
    console.log(JSON.stringify({ type: "session", sessionId: "dsh-perm-sess" }));
    if (raw.includes("DSH_ALLOW")) {
      stage = "await_resp";
      console.log(JSON.stringify({
        type: "permission_request",
        requestId: "dsh_p1",
        tool: "shell",
        input: { command: "git status" }
      }));
      return;
    }
    if (raw.includes("DSH_TIMEOUT")) {
      stage = "await_resp";
      console.log(JSON.stringify({
        type: "permission_request",
        requestId: "dsh_p2",
        tool: "shell",
        command: "rm -rf /"
      }));
      return;
    }
  } else if (stage === "await_resp") {
    const resp = JSON.parse(raw);
    console.log(JSON.stringify({
      type: "final",
      sessionId: "dsh-perm-sess",
      text: "DSH:" + resp.type + ":" + resp.requestId + ":" + resp.decision + ":" + String(resp.approved)
    }));
    process.exit(0);
  }
});
`;
    await writeFile(fakeDshPath, fakeDshScript, "utf8");
    await chmod(fakeDshPath, 0o755);

    const driver = new CliProcessAgentDriver(
      {
        ...BUILTIN_AGENT_MANIFESTS.dsh,
        command: [...DSH_HEADLESS_COMMAND],
        protocol: "dsh-headless",
      },
      {
        baseEnv: { PATH: fakeBinDir },
        permissionTimeoutMs: 60,
      },
    );

    const sessionRef = await driver.ensureSession(null, {
      threadId: "th_dperm",
      projectId: null,
      workspaceRoot: fakeBinDir,
      modelId: "deepseek-flash",
      purpose: "coding",
    });

    const allowOutcome = await driver.runTurn(
      sessionRef,
      { turnId: "t_d1", promptText: "DSH_ALLOW", modelId: "deepseek-flash" },
      [],
      {
        async emit() {},
        async requestPermission(req) {
          assert.equal(req.requestId, "dsh_p1");
          assert.equal(req.toolName, "shell");
          assert.equal(req.targetSummary, "git status");
          return { decision: "allow", reason: "Allowed" };
        },
      },
    );
    assert.equal(allowOutcome.status, "completed");
    assert.equal(allowOutcome.answerText, "DSH:permission_response:dsh_p1:allow:true");

    const denyOutcome = await driver.runTurn(
      sessionRef,
      { turnId: "t_d2", promptText: "DSH_TIMEOUT", modelId: "deepseek-flash" },
      [],
      {
        async emit() {},
        async requestPermission() {
          return new Promise(() => {});
        },
      },
    );
    assert.equal(denyOutcome.status, "completed");
    assert.equal(denyOutcome.answerText, "DSH:permission_response:dsh_p2:deny:false");
  } finally {
    await rm(fakeBinDir, { recursive: true, force: true });
  }
});

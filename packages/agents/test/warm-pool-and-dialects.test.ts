import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRuntimeEvent } from "@ollie/agent-sdk";
import {
  BUILTIN_AGENT_MANIFESTS,
  CliProcessAgentDriver,
  createCustomAgentDriver,
  mapExecutionModeToAcp,
  prepareIsolatedAccountHome,
  probeAccountAuth,
} from "../src/index.ts";

test("Codex warm server pool reuses a single process across turns and streams tool output + plan + question", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ollie-codex-warm-"));
  try {
    const fakeCodexPath = join(dir, "codex");
    const script = `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let turnCount = 0;

rl.on("line", (raw) => {
  const msg = JSON.parse(raw);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
    return;
  }
  if (msg.method === "model/list") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", isDefault: true }] } }));
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "cdx-th-1" } } }));
    return;
  }
  if (msg.method === "turn/start") {
    turnCount += 1;
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: "t-" + turnCount } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/plan/updated", params: { threadId: "cdx-th-1", plan: [{ id: "p1", step: "Inspect repo", status: "completed" }, { id: "p2", step: "Run tests", status: "in_progress" }] } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/started", params: { threadId: "cdx-th-1", item: { id: "c1", type: "commandExecution", command: "echo hi" } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/commandExecution/outputDelta", params: { threadId: "cdx-th-1", itemId: "c1", delta: "hi-stream" } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "cdx-th-1", item: { id: "c1", type: "commandExecution", command: "echo hi", exitCode: 0 } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "cdx-th-1", delta: "PID=" + process.pid + " TURN=" + turnCount + " SANDBOX=" + msg.params.sandbox } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "cdx-th-1", turn: { status: "completed" } } }));
    return;
  }
});
`;
    await writeFile(fakeCodexPath, script, "utf8");
    await chmod(fakeCodexPath, 0o755);

    const driver = new CliProcessAgentDriver(BUILTIN_AGENT_MANIFESTS.codex, {
      baseEnv: { PATH: dir },
      idleTimeoutMs: 60_000,
    });
    const ref = await driver.ensureSession(null, {
      threadId: "th_w1",
      projectId: null,
      workspaceRoot: dir,
      modelId: "gpt-6.1-sol",
      purpose: "coding",
    });

    const events1: AgentRuntimeEvent[] = [];
    const out1 = await driver.runTurn(
      ref,
      { turnId: "t1", promptText: "plan it", modelId: "gpt-6.1-sol", agentMode: "plan" },
      [],
      {
        async emit(ev) {
          events1.push(ev);
        },
        async requestPermission() {
          return { decision: "deny", reason: "unexpected" };
        },
      },
    );
    const out2 = await driver.runTurn(
      ref,
      { turnId: "t2", promptText: "build it", modelId: "gpt-6.1-sol", agentMode: "accept_edits" },
      [],
      {
        async emit() {},
        async requestPermission() {
          return { decision: "deny", reason: "unexpected" };
        },
      },
    );

    assert.equal(out1.status, "completed");
    assert.equal(out2.status, "completed");
    assert.ok(out1.answerText.includes("TURN=1 SANDBOX=read-only"));
    assert.ok(out2.answerText.includes("TURN=2 SANDBOX=workspace-write"));
    // Both turns ran inside the EXACT SAME warm codex app-server PID!
    const pid1 = /PID=(\d+)/.exec(out1.answerText)?.[1];
    const pid2 = /PID=(\d+)/.exec(out2.answerText)?.[1];
    assert.ok(pid1 && pid1 === pid2, `Expected same PID across warm turns, got ${pid1} vs ${pid2}`);
    assert.ok(events1.some((e) => e.type === "tool.output_delta" && e.delta === "hi-stream"));
    assert.ok(events1.some((e) => e.type === "plan.updated" && e.steps.length === 2));
    assert.ok(events1.some((e) => e.type === "models.discovered" && e.models.length === 1));

    await driver.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Warm ACP runner reuses process across turns, discovers configOptions models, and honors explicit optionId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ollie-acp-warm-"));
  try {
    const fakeAcpPath = join(dir, "my-acp");
    const script = `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let turnCount = 0;
let pendingPromptId = null;

rl.on("line", (raw) => {
  const msg = JSON.parse(raw);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    return;
  }
  if (msg.method === "session/new") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-warm-1",
        configOptions: [
          { id: "model", currentValue: "custom-model-v2", options: [{ value: "custom-model-v2", name: "Custom Model v2" }] },
          { id: "mode", currentValue: "default", options: [{ value: "default" }, { value: "accept-edits" }] }
        ]
      }
    }));
    return;
  }
  if (msg.method === "session/set_config_option") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    return;
  }
  if (msg.method === "session/prompt") {
    turnCount += 1;
    pendingPromptId = msg.id;
    if (turnCount === 1) {
      // Request permission with explicit options
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-acp-1",
        method: "session/request_permission",
        params: {
          toolCall: { kind: "bash", title: "pnpm test" },
          options: [
            { optionId: "opt_once", name: "Allow Once", kind: "allow_once" },
            { optionId: "opt_always", name: "Always Allow", kind: "allow_always" },
            { optionId: "opt_deny", name: "Deny", kind: "reject_once" }
          ]
        }
      }));
      return;
    }
    const text = msg.params.prompt[0].text;
    const hasPlanFallback = text.includes('<ollie_mode_policy mode="plan">');
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-warm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PID=" + process.pid + " FALLBACK=" + hasPlanFallback } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    return;
  }
  if (msg.id === "perm-acp-1" && msg.result) {
    const picked = msg.result.outcome.optionId;
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-warm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PID=" + process.pid + " PICKED=" + picked } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: pendingPromptId, result: {} }));
  }
});
`;
    await writeFile(fakeAcpPath, script, "utf8");
    await chmod(fakeAcpPath, 0o755);

    const driver = createCustomAgentDriver(
      {
        agentId: "my-acp",
        displayName: "My Custom ACP",
        protocol: "acp",
        command: [fakeAcpPath],
      },
      { idleTimeoutMs: 60_000 },
    );

    const ref = await driver.ensureSession(null, {
      threadId: "th_acp",
      projectId: null,
      workspaceRoot: dir,
      modelId: "default",
      purpose: "coding",
    });

    const events: AgentRuntimeEvent[] = [];
    const out1 = await driver.runTurn(
      ref,
      { turnId: "t1", promptText: "run check", modelId: "default", agentMode: "supervised" },
      [],
      {
        async emit(ev) {
          events.push(ev);
        },
        async requestPermission(req) {
          assert.equal(req.options?.length, 3);
          return { decision: "allow", reason: "Always", optionId: "opt_always" };
        },
      },
    );
    const out2 = await driver.runTurn(
      ref,
      { turnId: "t2", promptText: "design architecture", modelId: "default", agentMode: "plan" },
      [],
      {
        async emit() {},
        async requestPermission() {
          return { decision: "deny", reason: "plan" };
        },
      },
    );

    assert.equal(out1.status, "completed");
    assert.ok(out1.answerText.includes("PICKED=opt_always"));
    assert.equal(out2.status, "completed");
    assert.ok(out2.answerText.includes("FALLBACK=true"));

    const pid1 = /PID=(\d+)/.exec(out1.answerText)?.[1];
    const pid2 = /PID=(\d+)/.exec(out2.answerText)?.[1];
    assert.ok(pid1 && pid1 === pid2);

    // Passive model catalog learned from configOptions
    const models = await driver.listModels();
    assert.equal(models[0]?.id, "custom-model-v2");
    assert.ok(events.some((e) => e.type === "models.discovered"));

    // Verify dialect fallback helper
    const mapped = mapExecutionModeToAcp("generic", "plan", ["default", "accept-edits"]);
    assert.equal(mapped.requiresPromptPlanFallback, true);

    await driver.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prepareIsolatedAccountHome mirrors non-credential user assets and skips credentials; probeAccountAuth verifies passively", async () => {
  const root = await mkdtemp(join(tmpdir(), "ollie-byos-mirror-"));
  try {
    const fakeHostHome = join(root, "host-home");
    const hostCodexDir = join(fakeHostHome, ".codex");
    const isolatedDir = join(root, "isolated-acc");
    await mkdir(join(hostCodexDir, "skills"), { recursive: true });
    await writeFile(join(hostCodexDir, "AGENTS.md"), "# User Global Rules", "utf8");
    await writeFile(join(hostCodexDir, "auth.json"), '{"secret":"do-not-mirror"}', "utf8");

    const mirrored = await prepareIsolatedAccountHome(
      BUILTIN_AGENT_MANIFESTS.codex,
      { isolatedHomePath: isolatedDir },
      fakeHostHome,
    );
    assert.ok(mirrored.includes("AGENTS.md"));
    assert.ok(mirrored.includes("skills"));
    assert.ok(!mirrored.includes("auth.json"));

    const statAgents = await lstat(join(isolatedDir, "AGENTS.md"));
    assert.equal(statAgents.isSymbolicLink(), true);

    const acc = {
      accountId: "acc_test_1",
      agentId: "codex" as const,
      label: "Test",
      isolatedHomePath: isolatedDir,
      status: "healthy" as const,
      cooldownUntil: null,
      priority: 1,
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const unauthProbe = await probeAccountAuth(BUILTIN_AGENT_MANIFESTS.codex, acc, { HOME: fakeHostHome });
    assert.equal(unauthProbe.authenticated, false);
    assert.equal(unauthProbe.status, "auth_expired");

    await writeFile(join(isolatedDir, "auth.json"), '{"token":"ok"}', "utf8");
    const authProbe = await probeAccountAuth(BUILTIN_AGENT_MANIFESTS.codex, acc, { HOME: fakeHostHome });
    assert.equal(authProbe.authenticated, true);
    assert.equal(authProbe.status, "healthy");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

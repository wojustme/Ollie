import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRuntimeEvent } from "@ollie/agent-sdk";
import {
  BUILTIN_AGENT_MANIFESTS,
  BUILTIN_AGENT_MODELS,
  BUILTIN_AGENT_MODES,
  DSH_HEADLESS_COMMAND,
  buildClaudeSpawnArgs,
  buildDshSpawnArgs,
  buildPromptWithContext,
  buildSanitizedAgentEnv,
  CliProcessAgentDriver,
  createDefaultDriverRegistry,
  parseCliProtocolLine,
  parseCliProtocolLineEvents,
  truncateOutputPreview,
} from "../src/index.ts";

test("all 5 built-in manifests, models, modes, and drivers register and probe cleanly", async () => {
  const expectedIds = ["antigravity", "claude", "codex", "dsh", "traex"] as const;
  assert.deepEqual(Object.keys(BUILTIN_AGENT_MANIFESTS).sort(), [...expectedIds]);

  const registry = createDefaultDriverRegistry({ baseEnv: { PATH: "" } });
  assert.equal(registry.size, 5);

  for (const id of expectedIds) {
    const manifest = BUILTIN_AGENT_MANIFESTS[id];
    const driver = registry.get(id);
    assert.ok(driver, `Missing driver for ${id}`);
    assert.equal(manifest.capabilities.resume, true);
    assert.equal(manifest.capabilities.structuredEvents, true);
    assert.equal(manifest.capabilities.multimodalAttachments, true);

    const models = await driver.listModels?.();
    assert.ok(models && models.length >= 3, `${id} should expose model catalog`);
    assert.ok(models.some((m) => m.isDefault), `${id} should have a default model`);
    assert.deepEqual(models, BUILTIN_AGENT_MODELS[id]);

    const modes = await driver.listModes?.();
    assert.ok(modes && modes.length >= 2, `${id} should expose mode catalog`);
    assert.deepEqual(modes, BUILTIN_AGENT_MODES[id]);

    const probe = await driver.detectInstallation();
    assert.deepEqual(probe, { installed: false, binaryPath: null, version: null });
  }

  // Verify Claude Code manifest specifics
  assert.deepEqual(BUILTIN_AGENT_MANIFESTS.claude.command, [
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
  ]);
  assert.ok(BUILTIN_AGENT_MANIFESTS.claude.envAllowlist.includes("ANTHROPIC_API_KEY"));
  assert.ok(BUILTIN_AGENT_MANIFESTS.claude.envAllowlist.includes("CLAUDE_CONFIG_DIR"));
  assert.ok(BUILTIN_AGENT_MANIFESTS.claude.envAllowlist.includes("PATH"));
  assert.ok(BUILTIN_AGENT_MANIFESTS.claude.envAllowlist.includes("HOME"));

  // Probe detection against a temporary fake executable binary for traex and dsh
  const fakeBinDir = await mkdtemp(join(tmpdir(), "ollie-agent-probe-"));
  try {
    for (const [agentId, binName, versionStr] of [
      ["traex", "traex", "traecli 1.2.3"],
      ["dsh", "dsh", "0.2.2-rc.5"],
    ] as const) {
      const binPath = join(fakeBinDir, binName);
      await writeFile(binPath, `#!/bin/sh\necho "${versionStr}"\n`, "utf8");
      await chmod(binPath, 0o755);

      const drv = new CliProcessAgentDriver(BUILTIN_AGENT_MANIFESTS[agentId], {
        baseEnv: { PATH: fakeBinDir },
      });
      const probe = await drv.detectInstallation();
      assert.equal(probe.installed, true);
      assert.equal(probe.binaryPath, binPath);
      assert.equal(probe.version, versionStr);
    }
  } finally {
    await rm(fakeBinDir, { recursive: true, force: true });
  }
});

test("buildSanitizedAgentEnv enforces strict allowlists for Claude, Traex, and DSH", () => {
  const claudeEnv = buildSanitizedAgentEnv(
    BUILTIN_AGENT_MANIFESTS.claude,
    {
      PATH: "/usr/local/bin",
      HOME: "/Users/alice",
      ANTHROPIC_API_KEY: "sk-ant-test",
      CLAUDE_CONFIG_DIR: "/Users/alice/.claude",
      OPENAI_API_KEY: "sk-openai-leak",
      FEISHU_APP_SECRET: "secret-leak",
    },
    {
      accountId: "claude_acc_1",
      agentId: "claude",
      label: "Team",
      isolatedHomePath: "/tmp/ollie-byos/claude/acc_1",
      status: "healthy",
      cooldownUntil: null,
      priority: 1,
      updatedAt: "2026-12-19T08:00:00Z",
    },
  );
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, "sk-ant-test");
  assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, "/tmp/ollie-byos/claude/acc_1");
  assert.equal(claudeEnv.HOME, "/Users/alice");
  assert.equal(claudeEnv.OPENAI_API_KEY, undefined);
  assert.equal(claudeEnv.FEISHU_APP_SECRET, undefined);

  const dshEnv = buildSanitizedAgentEnv(BUILTIN_AGENT_MANIFESTS.dsh, {
    PATH: "/usr/bin",
    DSH_HOME: "/Users/alice/.dsh",
    DEEPSEEK_API_KEY: "sk-ds-test",
    ANTHROPIC_API_KEY: "sk-ant-leak",
  });
  assert.equal(dshEnv.DSH_HOME, "/Users/alice/.dsh");
  assert.equal(dshEnv.DEEPSEEK_API_KEY, "sk-ds-test");
  assert.equal(dshEnv.ANTHROPIC_API_KEY, undefined);
});

test("buildPromptWithContext and CLI spawn args include mounted attachment paths cleanly", () => {
  const attachments = [
    { name: "diagram.png", mime: "image/png", mountedPath: "/tmp/ollie/mounted-attachments/t1/diagram.png" },
    { name: "spec.md", mime: "text/markdown", mountedPath: "/tmp/ollie/mounted-attachments/t1/spec.md" },
  ] as const;

  const compiled = buildPromptWithContext(
    {
      turnId: "t1",
      promptText: "Review these files",
      modelId: "claude-sonnet-4-6",
      attachments,
    },
    [{ blockId: "ctx_1", kind: "cold_checkpoint", content: "Prior summary" }],
  );
  assert.ok(compiled.includes('<ollie_context kind="cold_checkpoint" id="ctx_1">'));
  assert.ok(compiled.includes("<ollie_attachments>"));
  assert.ok(compiled.includes("- diagram.png (image/png): /tmp/ollie/mounted-attachments/t1/diagram.png"));
  assert.ok(compiled.includes("- spec.md (text/markdown): /tmp/ollie/mounted-attachments/t1/spec.md"));
  assert.ok(compiled.endsWith("Review these files"));

  // Attachment-only prompt still provides clear instruction
  const attachOnly = buildPromptWithContext(
    { turnId: "t2", promptText: "   ", modelId: "claude-sonnet-4-6", attachments },
    [],
  );
  assert.ok(attachOnly.includes("<ollie_attachments>"));
  assert.ok(attachOnly.includes("Please inspect the attached files"));

  const claudeArgs = buildClaudeSpawnArgs(BUILTIN_AGENT_MANIFESTS.claude.command, "sess_prev_9", {
    turnId: "t1",
    promptText: "Review",
    modelId: "claude-opus-4-6",
    reasoningEffort: "high",
    agentMode: "acceptEdits",
    attachments,
  });
  assert.deepEqual(claudeArgs, [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--resume",
    "sess_prev_9",
    "--model",
    "claude-opus-4-6",
    "--effort",
    "high",
    "--permission-mode",
    "acceptEdits",
    "--add-dir",
    "/tmp/ollie/mounted-attachments/t1",
  ]);

  const dshArgs = buildDshSpawnArgs(DSH_HEADLESS_COMMAND, "dsh-sess-42", {
    turnId: "t1",
    promptText: "Review",
    modelId: "deepseek-flash",
    agentMode: "workspace-write",
    attachments,
  });
  assert.deepEqual(dshArgs, [
    "--profile",
    "headless",
    "--json",
    "--session-id",
    "dsh-sess-42",
    "--permission-mode",
    "workspace-write",
    "--add-dir",
    "/tmp/ollie/mounted-attachments/t1",
    "-",
  ]);
});

test("parseCliProtocolLineEvents parses Claude stream-json tool_use, tool_result, usage, and assistant blocks", () => {
  const assistantLine = JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "Running unit tests now." },
        { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "pnpm test" } },
      ],
      usage: { input_tokens: 1200, cache_read_input_tokens: 800, output_tokens: 45 },
    },
  });
  const events = parseCliProtocolLineEvents(assistantLine);
  assert.equal(events.length, 3);
  assert.equal(events[0]?.kind, "text_delta");
  assert.equal(events[0]?.text, "Running unit tests now.");
  assert.equal(events[0]?.isMessageSnapshot, true);
  assert.equal(events[1]?.kind, "tool_started");
  assert.equal(events[1]?.callId, "toolu_01");
  assert.equal(events[1]?.toolName, "Bash");
  assert.equal(events[1]?.summary, "pnpm test");
  assert.equal(events[2]?.kind, "usage");
  assert.equal(events[2]?.usage?.inputTokens, 1200);
  assert.equal(events[2]?.usage?.cachedInputTokens, 800);
  assert.equal(events[2]?.usage?.outputTokens, 45);

  const longOutput = "PASS ".repeat(120);
  const userResultLine = JSON.stringify({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_01",
          content: [{ type: "text", text: longOutput }],
          is_error: false,
        },
      ],
    },
  });
  const resEvents = parseCliProtocolLineEvents(userResultLine);
  assert.equal(resEvents.length, 1);
  assert.equal(resEvents[0]?.kind, "tool_completed");
  assert.equal(resEvents[0]?.callId, "toolu_01");
  assert.equal(resEvents[0]?.status, "completed");
  assert.ok(resEvents[0]?.outputPreview && resEvents[0].outputPreview.length <= 400);
  assert.ok(resEvents[0]?.outputPreview?.endsWith("…"));

  // Standalone tool_result with error
  const errTool = parseCliProtocolLine(
    JSON.stringify({
      type: "tool_result",
      tool_use_id: "toolu_02",
      name: "Read",
      content: "ENOENT: file not found",
      is_error: true,
    }),
  );
  assert.equal(errTool.kind, "tool_completed");
  assert.equal(errTool.status, "failed");
  assert.equal(errTool.outputPreview, "ENOENT: file not found");

  // Wrapped stream_event content_block_delta
  const wrappedDelta = parseCliProtocolLine(
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi!" } },
    }),
  );
  assert.equal(wrappedDelta.kind, "text_delta");
  assert.equal(wrappedDelta.text, "Hi!");
});

test("parseCliProtocolLine enriches Codex app-server and ACP v1 tool events with summary and truncated outputPreview", () => {
  // Codex ignores non-tool item/started types
  assert.equal(
    parseCliProtocolLine(JSON.stringify({ method: "item/started", params: { item: { type: "agentMessage", id: "m1" } } })).kind,
    "ignore",
  );
  assert.equal(
    parseCliProtocolLine(JSON.stringify({ method: "item/started", params: { item: { type: "reasoning", id: "r1" } } })).kind,
    "ignore",
  );

  // Codex commandExecution started + completed with long output
  const codexStart = parseCliProtocolLine(
    JSON.stringify({
      method: "item/started",
      params: { item: { id: "cmd_1", type: "commandExecution", command: "git status --short" } },
    }),
  );
  assert.equal(codexStart.kind, "tool_started");
  assert.equal(codexStart.callId, "cmd_1");
  assert.equal(codexStart.toolName, "commandExecution");
  assert.equal(codexStart.summary, "git status --short");

  const hugeStdout = "M packages/agents/src/runtime.ts\n".repeat(30);
  const codexDone = parseCliProtocolLine(
    JSON.stringify({
      method: "item/completed",
      params: {
        item: {
          id: "cmd_1",
          type: "commandExecution",
          command: "git status --short",
          exitCode: 0,
          aggregatedOutput: hugeStdout,
          status: "completed",
        },
      },
    }),
  );
  assert.equal(codexDone.kind, "tool_completed");
  assert.equal(codexDone.summary, "git status --short");
  assert.equal(codexDone.status, "completed");
  assert.ok(codexDone.outputPreview && codexDone.outputPreview.length <= 400);
  assert.deepEqual(codexDone.commandRun, { command: "git status --short", exitCode: 0 });

  // Codex failed exit code marks status="failed"
  const codexFail = parseCliProtocolLine(
    JSON.stringify({
      method: "item/completed",
      params: {
        item: {
          id: "cmd_2",
          type: "commandExecution",
          command: "pnpm test",
          exitCode: 1,
          stderr: "AssertionError: expected 5",
        },
      },
    }),
  );
  assert.equal(codexFail.status, "failed");
  assert.equal(codexFail.outputPreview, "AssertionError: expected 5");

  // ACP v1 (`agy acp` / `traex acp serve`) tool_call + tool_call_update
  const acpStart = parseCliProtocolLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp_1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_7",
          kind: "read",
          title: "Read packages/agents/src/index.ts",
          locations: [{ path: "packages/agents/src/index.ts" }],
        },
      },
    }),
  );
  assert.equal(acpStart.kind, "tool_started");
  assert.equal(acpStart.callId, "tc_7");
  assert.equal(acpStart.toolName, "read");
  assert.equal(acpStart.summary, "Read packages/agents/src/index.ts");

  const acpDone = parseCliProtocolLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp_1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_7",
          kind: "read",
          title: "Read packages/agents/src/index.ts",
          status: "completed",
          locations: [{ path: "packages/agents/src/index.ts" }],
          content: [{ type: "content", content: { type: "text", text: "export const BUILTIN_AGENT_MANIFESTS = ..." } }],
        },
      },
    }),
  );
  assert.equal(acpDone.kind, "tool_completed");
  assert.equal(acpDone.status, "completed");
  assert.equal(acpDone.summary, "Read packages/agents/src/index.ts");
  assert.equal(acpDone.outputPreview, "export const BUILTIN_AGENT_MANIFESTS = ...");
  assert.deepEqual(acpDone.filesRead, ["packages/agents/src/index.ts"]);
});

test("parseCliProtocolLine handles DSH headless JSON events and plain-text fallback", () => {
  const sess = parseCliProtocolLine(JSON.stringify({ type: "session", sessionId: "dsh_sess_1", cwd: "/repo" }));
  assert.equal(sess.kind, "session_ready");
  assert.equal(sess.sessionRef, "dsh_sess_1");

  const tc = parseCliProtocolLine(
    JSON.stringify({ type: "tool_call", callId: "d1", tool: "shell", input: { command: "ls -la" } }),
  );
  assert.equal(tc.kind, "tool_started");
  assert.equal(tc.toolName, "shell");
  assert.equal(tc.summary, "ls -la");

  const tr = parseCliProtocolLine(
    JSON.stringify({ type: "tool_result", callId: "d1", status: "completed", result: "README.md\npackage.json" }),
  );
  assert.equal(tr.kind, "tool_completed");
  assert.equal(tr.status, "completed");
  assert.equal(tr.outputPreview, "README.md\npackage.json");

  const stepUsage = parseCliProtocolLine(
    JSON.stringify({
      type: "status",
      phase: "step_end",
      usage: { inputTokens: 500, cacheReadTokens: 120, outputTokens: 88 },
    }),
  );
  assert.equal(stepUsage.kind, "usage");
  assert.equal(stepUsage.usage?.inputTokens, 500);
  assert.equal(stepUsage.usage?.cachedInputTokens, 120);
  assert.equal(stepUsage.usage?.outputTokens, 88);

  const fin = parseCliProtocolLine(
    JSON.stringify({ type: "final", sessionId: "dsh_sess_1", reason: "stop", text: "All green." }),
  );
  assert.equal(fin.kind, "final_answer");
  assert.equal(fin.text, "All green.");
  assert.equal(fin.sessionRef, "dsh_sess_1");

  const plain = parseCliProtocolLine("Plain output line from CLI");
  assert.equal(plain.kind, "text_delta");
  assert.equal(plain.text, "Plain output line from CLI\n");

  assert.equal(truncateOutputPreview("a".repeat(500), 400)?.length, 400);
});

test("CliProcessAgentDriver correlates Claude stream-json tool_use/tool_result, deduplicates partial text, and emits usage", async () => {
  const mockClaudeScript = `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.method !== "turn/start") return;
      if (!msg.params.prompt.includes("/tmp/attached.png")) {
        console.log(JSON.stringify({ type: "error", message: "Missing attachment path" }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-real-77" }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Inspecting " } } }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "attachment." } } }));
      console.log(JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Inspecting attachment." },
            { type: "tool_use", id: "toolu_abc", name: "Read", input: { file_path: "/tmp/attached.png" } }
          ]
        }
      }));
      console.log(JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_abc", content: "PNG image 1280x720", is_error: false }
          ]
        }
      }));
      console.log(JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "claude-real-77",
        result: "Inspecting attachment. Looks great!",
        duration_ms: 420,
        usage: { input_tokens: 900, cache_read_input_tokens: 300, output_tokens: 60 }
      }));
      process.exit(0);
    });
  `;

  const driver = new CliProcessAgentDriver({
    ...BUILTIN_AGENT_MANIFESTS.claude,
    command: [process.execPath, "-e", mockClaudeScript],
    protocol: "generic-stdio",
  });

  const sessionRef = await driver.ensureSession(null, {
    threadId: "th_claude",
    projectId: null,
    workspaceRoot: process.cwd(),
    modelId: "claude-sonnet-4-6",
    purpose: "coding",
  });

  const events: AgentRuntimeEvent[] = [];
  const outcome = await driver.runTurn(
    sessionRef,
    {
      turnId: "turn_c1",
      promptText: "Check this screenshot",
      modelId: "claude-sonnet-4-6",
      attachments: [{ name: "attached.png", mime: "image/png", mountedPath: "/tmp/attached.png" }],
    },
    [],
    {
      async emit(ev) {
        events.push(ev);
      },
      async requestPermission() {
        return { decision: "deny", reason: "unexpected" };
      },
    },
  );

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.answerText, "Inspecting attachment. Looks great!");
  assert.equal(outcome.usage?.inputTokens, 900);
  assert.equal(outcome.usage?.cachedInputTokens, 300);
  assert.equal(outcome.usage?.outputTokens, 60);

  // Text deltas must NOT duplicate the assistant snapshot text!
  const textCombined = events
    .filter((e): e is Extract<AgentRuntimeEvent, { type: "text.delta" }> => e.type === "text.delta")
    .map((e) => e.delta)
    .join("");
  assert.equal(textCombined, "Inspecting attachment.");

  const sessionReady = events.find((e) => e.type === "session.ready");
  assert.ok(sessionReady && sessionReady.type === "session.ready");
  assert.equal(sessionReady.nativeSessionRef, "claude-real-77");

  const toolStarted = events.find((e) => e.type === "tool.started");
  assert.ok(toolStarted && toolStarted.type === "tool.started");
  assert.equal(toolStarted.callId, "toolu_abc");
  assert.equal(toolStarted.toolName, "Read");
  assert.equal(toolStarted.summary, "/tmp/attached.png");

  const toolCompleted = events.find((e) => e.type === "tool.completed");
  assert.ok(toolCompleted && toolCompleted.type === "tool.completed");
  assert.equal(toolCompleted.callId, "toolu_abc");
  assert.equal(toolCompleted.toolName, "Read");
  assert.equal(toolCompleted.summary, "/tmp/attached.png");
  assert.equal(toolCompleted.outputPreview, "PNG image 1280x720");
  assert.equal(toolCompleted.status, "completed");
  assert.deepEqual(toolCompleted.filesRead, ["/tmp/attached.png"]);

  const usageEvent = events.find((e) => e.type === "usage");
  assert.ok(usageEvent && usageEvent.type === "usage");
  assert.equal(usageEvent.usage.inputTokens, 900);
});

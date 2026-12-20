import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  AgentDriver,
  AgentEventSink,
  AgentSessionOptions,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import type { AgentId, EventEnvelope, OllieCommand } from "@ollie/contracts";
import { OllieDaemon } from "../src/index.ts";
import {
  buildAutoTitlePrompt,
  deriveFallbackSemanticTitle,
  isDefaultThreadTitle,
  sanitizeGeneratedTitle,
} from "../src/daemon/title-worker.ts";

function createTestDriver(
  id: AgentId,
  handlers: {
    ensureSession?: (existing: string | null, options: AgentSessionOptions) => Promise<string>;
    runTurn: (
      sessionRef: string,
      input: AgentTurnInput,
      contextBlocks: readonly ContextHandoffBlock[],
      sink: AgentEventSink,
    ) => Promise<AgentTurnOutcome>;
    abort?: (sessionRef: string) => Promise<void>;
    dispose?: (sessionRef: string) => Promise<void>;
  },
): AgentDriver {
  const baseManifest =
    BUILTIN_AGENT_MANIFESTS[id as keyof typeof BUILTIN_AGENT_MANIFESTS] ??
    BUILTIN_AGENT_MANIFESTS.codex;
  return {
    manifest: { ...baseManifest, id },
    async detectInstallation() {
      return { installed: true, binaryPath: `/usr/bin/${id}`, version: "test-1.0" };
    },
    ensureSession:
      handlers.ensureSession ??
      (async (existing, options) => existing ?? `sess_${id}_${options.purpose}_${Date.now()}`),
    runTurn: handlers.runTurn,
    abort: handlers.abort ?? (async () => {}),
    dispose: handlers.dispose ?? (async () => {}),
  };
}

function sendCmd(daemon: OllieDaemon, idempotencyKey: string, command: OllieCommand): void {
  let errMsg: string | null = null;
  daemon.handleRpcFrame(
    {
      type: "cmd",
      requestId: `req-${idempotencyKey}`,
      envelope: {
        idempotencyKey,
        actorUserId: "usr_local_owner",
        issuedAt: new Date().toISOString(),
        command,
      },
    },
    (frame) => {
      if (frame.type === "res" && !frame.ok) {
        errMsg = frame.error.message;
      }
    },
  );
  if (errMsg) {
    throw new Error(`Command ${command.type} failed: ${errMsg}`);
  }
}

function getStoredThread(daemon: OllieDaemon, threadId: string) {
  return daemon.store.listThreads().find((t) => t.threadId === threadId) ?? null;
}

test("auto-title pure helpers classify default titles, sanitize LLM outputs, and derive clean fallbacks", () => {
  // Default placeholder title detection
  assert.equal(isDefaultThreadTitle("Scratch #1"), true);
  assert.equal(isDefaultThreadTitle("Scratch #42"), true);
  assert.equal(isDefaultThreadTitle("Quick Chat"), true);
  assert.equal(isDefaultThreadTitle("New TUI Session"), true);
  assert.equal(isDefaultThreadTitle("Untitled Thread"), true);
  assert.equal(isDefaultThreadTitle("MeOllie #3", "MeOllie"), true);
  assert.equal(isDefaultThreadTitle("Auth Refactor", "MeOllie"), false);
  assert.equal(isDefaultThreadTitle("Arena A · Compare", "MeOllie"), false);
  assert.equal(isDefaultThreadTitle("Scratch"), false);

  // LLM title sanitization
  assert.equal(sanitizeGeneratedTitle("近7日英伟达与Meta美股走势。"), "近7日英伟达与Meta美股走势");
  assert.equal(sanitizeGeneratedTitle('标题："WebSocket 断线重连游标排查"'), "WebSocket 断线重连游标排查");
  assert.equal(
    sanitizeGeneratedTitle('```json\n{"title": "Fix OAuth Token Refresh Race"}\n```'),
    "Fix OAuth Token Refresh Race",
  );
  assert.equal(sanitizeGeneratedTitle('{"title": "「侧栏拖拽调宽优化」"}'), "侧栏拖拽调宽优化");
  assert.equal(sanitizeGeneratedTitle("   "), null);

  // Fallback semantic title derivation
  assert.equal(
    deriveFallbackSemanticTitle("请帮我查一下最近 7 天英伟达和 Meta 的美股收盘价。谢谢！"),
    "最近 7 天英伟达和 Meta 的美股收盘价",
  );
  assert.equal(
    deriveFallbackSemanticTitle("Please can you help me debug WebSocket reconnect cursor drift in sync-store.ts?"),
    "debug WebSocket reconnect cursor drift…",
  );
  assert.equal(deriveFallbackSemanticTitle("", ["architecture.png"]), "分析 architecture.png");
  assert.equal(
    deriveFallbackSemanticTitle("", ["spec.pdf", "schema.sql"]),
    "spec.pdf 等 2 个附件",
  );

  assert.match(buildAutoTitlePrompt("检查部署失败原因", ["logs.txt"]), /Attached files: logs\.txt/);
});

test("first turn on default placeholder thread triggers read-only utility semantic title_gen, broadcasts thread.renamed, and ignores second turn", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "ollie-autotitle-llm-"));
  const seenPurposes: string[] = [];
  let utilityPermissionDecision: string | null = null;
  let utilityCalls = 0;

  const stubDriver = createTestDriver("codex", {
    ensureSession: async (existing, options) => {
      seenPurposes.push(options.purpose);
      return existing ?? `sess_${options.purpose}_${seenPurposes.length}`;
    },
    runTurn: async (sessionRef, input, _blocks, sink) => {
      if (sessionRef.includes("_utility_")) {
        utilityCalls += 1;
        // Verify permission requests are fail-closed denied in read-only title generation
        const perm = await sink.requestPermission({
          approvalId: "apr_probe",
          toolName: "bash",
          targetSummary: "ls",
          riskDetail: { command: "ls" },
          cwd: homeDir,
        });
        utilityPermissionDecision = perm.decision;
        assert.equal(input.agentMode, "plan");
        return {
          status: "completed",
          answerText: "「近7日美股科技股收盘价分析」",
          usage: null,
        };
      }
      return {
        status: "completed",
        answerText: "这是本轮回答。",
        usage: null,
      };
    },
  });

  const daemon = new OllieDaemon(
    {
      homeDir,
      databasePath: ":memory:",
      autoStartReactor: false,
    },
    { drivers: new Map([["codex", stubDriver]]) },
  );

  const renamedEvents: EventEnvelope[] = [];
  daemon.subscribe((env) => {
    if (env.event.type === "thread.renamed") {
      renamedEvents.push(env);
    }
  });

  try {
    sendCmd(daemon, "th-1", {
      type: "thread.create",
      threadId: "th_scratch_1",
      projectId: null,
      title: "Scratch #1",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });

    sendCmd(daemon, "turn-1", {
      type: "turn.submit",
      turnId: "turn_1",
      threadId: "th_scratch_1",
      promptText: "帮我查一下最近 7 天英伟达和 Meta 的美股收盘价并做对比",
    });

    await daemon.pumpReactor(4);
    await daemon.waitForIdle();

    assert.equal(utilityCalls, 1);
    assert.equal(utilityPermissionDecision, "deny");
    assert.ok(seenPurposes.includes("utility"));
    assert.ok(seenPurposes.includes("coding"));
    assert.equal(getStoredThread(daemon, "th_scratch_1")?.title, "近7日美股科技股收盘价分析");
    assert.equal(renamedEvents.length, 1);

    // Second turn must NOT re-trigger title_gen
    sendCmd(daemon, "turn-2", {
      type: "turn.submit",
      turnId: "turn_2",
      threadId: "th_scratch_1",
      promptText: "再补充一下苹果的同期数据",
    });
    await daemon.pumpReactor(4);
    await daemon.waitForIdle();

    assert.equal(utilityCalls, 1);
    assert.equal(getStoredThread(daemon, "th_scratch_1")?.title, "近7日美股科技股收盘价分析");
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("manual thread.rename wins race over in-flight title_gen, explicit titles skip title_gen, and LLM failure falls back cleanly", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "ollie-autotitle-race-"));
  let releaseSlowTitle!: () => void;
  let titleCallIndex = 0;

  const stubDriver = createTestDriver("codex", {
    runTurn: async (sessionRef) => {
      if (sessionRef.includes("_utility_")) {
        titleCallIndex += 1;
        if (titleCallIndex === 1) {
          // Race scenario: wait until user manually renames before returning
          await new Promise<void>((resolve) => {
            releaseSlowTitle = resolve;
          });
          return {
            status: "completed",
            answerText: "晚到的自动标题",
            usage: null,
          };
        }
        // Fallback scenario: utility LLM fails
        return {
          status: "failed",
          answerText: "",
          usage: null,
          failureReason: "Utility model unavailable",
        };
      }
      return {
        status: "completed",
        answerText: "Done",
        usage: null,
      };
    },
  });

  const daemon = new OllieDaemon(
    {
      homeDir,
      databasePath: ":memory:",
      autoStartReactor: false,
    },
    { drivers: new Map([["codex", stubDriver]]) },
  );

  try {
    // 1. Explicit user title should NOT enqueue title_gen
    sendCmd(daemon, "th-explicit", {
      type: "thread.create",
      threadId: "th_explicit",
      projectId: null,
      title: "Fix OAuth Token Race",
      sourceSurface: "tui",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCmd(daemon, "turn-explicit", {
      type: "turn.submit",
      turnId: "turn_explicit",
      threadId: "th_explicit",
      promptText: "Investigate token refresh concurrency",
    });
    await daemon.pumpReactor(4);
    await daemon.waitForIdle();
    assert.equal(titleCallIndex, 0);
    assert.equal(getStoredThread(daemon, "th_explicit")?.title, "Fix OAuth Token Race");

    // 2. Manual rename during in-flight title_gen must win
    sendCmd(daemon, "th-race", {
      type: "thread.create",
      threadId: "th_race",
      projectId: null,
      title: "Scratch #2",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCmd(daemon, "turn-race", {
      type: "turn.submit",
      turnId: "turn_race",
      threadId: "th_race",
      promptText: "帮我排查登录接口 500 报错",
    });
    await daemon.pumpReactor(4);
    // User manually renames while slow title_gen is still running
    sendCmd(daemon, "rename-race", {
      type: "thread.rename",
      threadId: "th_race",
      title: "我手动定的标题",
    });
    releaseSlowTitle();
    await daemon.waitForIdle();
    assert.equal(getStoredThread(daemon, "th_race")?.title, "我手动定的标题");

    // 3. LLM failure falls back to deterministic semantic excerpt
    sendCmd(daemon, "th-fallback", {
      type: "thread.create",
      threadId: "th_fallback",
      projectId: null,
      title: "Scratch #3",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCmd(daemon, "turn-fallback", {
      type: "turn.submit",
      turnId: "turn_fallback",
      threadId: "th_fallback",
      promptText: "请帮我优化数据库索引查询性能，减少慢查询数量",
    });
    await daemon.pumpReactor(4);
    await daemon.waitForIdle();
    assert.equal(getStoredThread(daemon, "th_fallback")?.title, "优化数据库索引查询性能，减少慢查询数量");
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

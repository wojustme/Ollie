import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
    manifest: {
      ...baseManifest,
      id,
    },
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

function completeManualTurn(
  daemon: OllieDaemon,
  input: {
    threadId: string;
    turnId: string;
    promptText: string;
    answerText: string;
    steering?: string[];
    contextWindow?: number;
    inputTokens?: number;
    outputTokens?: number;
  },
): void {
  sendCmd(daemon, `sub-${input.turnId}`, {
    type: "turn.submit",
    turnId: input.turnId,
    threadId: input.threadId,
    promptText: input.promptText,
  });
  sendCmd(daemon, `start-${input.turnId}`, {
    type: "turn.mark_started",
    threadId: input.threadId,
    turnId: input.turnId,
    accountId: null,
    executionMode: "platform_replay",
    nativeSessionRef: `sess_manual_${input.turnId}`,
    nativeSessionKey: null,
    preGitRef: null,
  });
  for (let i = 0; i < (input.steering ?? []).length; i++) {
    sendCmd(daemon, `steer-${input.turnId}-${i}`, {
      type: "turn.steer",
      threadId: input.threadId,
      turnId: input.turnId,
      steeringText: input.steering![i]!,
    });
  }
  sendCmd(daemon, `comp-${input.turnId}`, {
    type: "turn.complete",
    threadId: input.threadId,
    turnId: input.turnId,
    answerText: input.answerText,
    postGitRef: null,
    usage: {
      inputTokens: input.inputTokens ?? 200,
      cachedInputTokens: 0,
      outputTokens: input.outputTokens ?? 100,
      contextWindow: input.contextWindow ?? 100_000,
      durationMs: 15,
    },
  });
}

test("Cold L1 compaction discards no_gain results without creating or superseding existing active checkpoints", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-nogain-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: join(homeDir, "state", "ollie.db"),
    homeDir,
    autoStartReactor: false,
  });

  const compactionEvents: EventEnvelope[] = [];
  daemon.subscribe((env) => {
    if (env.event.type === "thread.compaction_created") {
      compactionEvents.push(env);
    }
  });

  try {
    sendCmd(daemon, "prj-1", {
      type: "project.create",
      projectId: "prj_ng",
      slug: "no-gain-repo",
      name: "No Gain Repo",
      repoRootPath: repoDir,
      worktreePolicy: "shared_in_place",
      defaultAgent: "codex",
      defaultModel: "gpt-5.4",
      compaction: {
        enabled: true,
        hotTailTurns: 2,
        warmTailTurns: 2,
        minHotTailTurns: 2,
        asyncThresholdRatio: 0.6,
        syncThresholdRatio: 0.9,
      },
    });
    sendCmd(daemon, "th-1", {
      type: "thread.create",
      threadId: "th_tiny",
      projectId: "prj_ng",
      title: "Tiny Turns Thread",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });

    // 1. 4 ultra-short turns -> triggers compaction job, but summary > rawTokens => no_gain discard!
    for (let i = 1; i <= 4; i++) {
      completeManualTurn(daemon, {
        threadId: "th_tiny",
        turnId: `tiny_${i}`,
        promptText: `hi ${i}`,
        answerText: `ok ${i}`,
      });
    }
    // Drain skipped agent_run jobs + compaction job
    for (let i = 0; i < 6; i++) {
      await daemon.pumpReactor(2);
      await daemon.waitForIdle();
    }

    assert.equal(compactionEvents.length, 0, "no_gain compaction must not broadcast checkpoint");
    assert.equal(
      daemon.store.listActiveCheckpoints("th_tiny").length,
      0,
      "no_gain compaction must not write a checkpoint",
    );

    // 2. Existing active checkpoint MUST NOT be superseded if a subsequent bloated LLM compaction has savedTokens <= 0
    const daemonWithBloatedLlm = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "ollie-bloated.db"),
      homeDir,
      autoStartReactor: false,
      compactionLlm: {
        enabled: true,
        agentId: "codex",
        modelId: "gpt-5-mini",
        timeoutMs: 2_000,
      },
    });

    let llmCalls = 0;
    daemonWithBloatedLlm.registerDriver(
      createTestDriver("codex", {
        async runTurn() {
          llmCalls += 1;
          if (llmCalls === 1) {
            // First compaction: super concise summary -> positive savedTokens!
            return {
              status: "completed",
              answerText: "## Cold L1 Summary\n- Built auth module cleanly.",
              usage: null,
              failureReason: null,
            };
          }
          // Second compaction: bloated summary larger than raw turns -> savedTokens <= 0 => no_gain!
          return {
            status: "completed",
            answerText: `## Bloated Summary\n${"extremely verbose repetition ".repeat(200)}`,
            usage: null,
            failureReason: null,
          };
        },
      }),
    );

    try {
      sendCmd(daemonWithBloatedLlm, "prj-2", {
        type: "project.create",
        projectId: "prj_bloat",
        slug: "bloat-repo",
        name: "Bloat Repo",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonWithBloatedLlm, "th-2", {
        type: "thread.create",
        threadId: "th_bloat",
        projectId: "prj_bloat",
        title: "Keep Active On No Gain",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });

      for (let i = 1; i <= 4; i++) {
        completeManualTurn(daemonWithBloatedLlm, {
          threadId: "th_bloat",
          turnId: `b_${i}`,
          promptText: `Implement feature step ${i}`,
          answerText: `Completed detailed work for step ${i}: ${"implementation notes ".repeat(25)}`,
        });
      }
      for (let i = 0; i < 6; i++) {
        await daemonWithBloatedLlm.pumpReactor(2);
        await daemonWithBloatedLlm.waitForIdle();
      }

      const activeBefore = daemonWithBloatedLlm.store.listActiveCheckpoints("th_bloat");
      assert.equal(activeBefore.length, 1);
      const originalCheckpointId = activeBefore[0]!.checkpointId;
      assert.equal(llmCalls, 1);

      // Add 2 more turns (uncovered = b_3, b_4, b_5, b_6 = 4 >= 2+2) -> triggers 2nd compaction job (bloated LLM)
      for (let i = 5; i <= 6; i++) {
        completeManualTurn(daemonWithBloatedLlm, {
          threadId: "th_bloat",
          turnId: `b_${i}`,
          promptText: `Implement feature step ${i}`,
          answerText: `Completed detailed work for step ${i}: ${"implementation notes ".repeat(25)}`,
        });
      }
      for (let i = 0; i < 6; i++) {
        await daemonWithBloatedLlm.pumpReactor(2);
        await daemonWithBloatedLlm.waitForIdle();
      }

      assert.equal(llmCalls, 2);
      const activeAfter = daemonWithBloatedLlm.store.listActiveCheckpoints("th_bloat");
      assert.equal(activeAfter.length, 1);
      assert.equal(
        activeAfter[0]!.checkpointId,
        originalCheckpointId,
        "no_gain second compaction must NOT supersede existing active checkpoint",
      );
    } finally {
      daemonWithBloatedLlm.close();
    }
  } finally {
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Cold L1 auxiliary LLM summarizer uses purpose='compaction' read-only session, preserves steering, and falls back on failure/timeout/unavailability", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-aux-llm-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await mkdir(repoDir, { recursive: true });

  try {
    // --- Case 1: Successful auxiliary LLM summarization (read-only + steering invariant) ---
    let observedSessionOpts: AgentSessionOptions | null = null;
    let observedExistingRef: string | null = "not-called";
    let observedPermissionDecision: string | null = null;
    let disposedRef: string | null = null;

    const daemonSuccess = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "aux-ok.db"),
      homeDir,
      autoStartReactor: false,
      compactionLlm: {
        enabled: true,
        agentId: "codex",
        modelId: "gpt-5-mini",
        timeoutMs: 2_000,
      },
    });
    daemonSuccess.registerDriver(
      createTestDriver("codex", {
        async ensureSession(existing, options) {
          observedExistingRef = existing;
          observedSessionOpts = options;
          return "sess_compaction_clean_1";
        },
        async runTurn(_ref, _input, _blocks, sink) {
          // Probe permission sink to verify Fail-Closed read-only enforcement
          const perm = await sink.requestPermission({
            requestId: "req_ro_probe",
            turnId: "t_ro",
            toolName: "Bash",
            targetSummary: "rm -rf /",
          });
          observedPermissionDecision = perm.decision;
          return {
            status: "completed",
            // Intentionally omit the steering text to verify worker enforces Protected User Steering invariant!
            answerText: "## Aux LLM Digest\n- Implemented OAuth refactor across turns 1-2.",
            usage: null,
            failureReason: null,
          };
        },
        async dispose(ref) {
          disposedRef = ref;
        },
      }),
    );

    try {
      sendCmd(daemonSuccess, "prj-ok", {
        type: "project.create",
        projectId: "prj_ok",
        slug: "aux-ok",
        name: "Aux OK",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonSuccess, "th-ok", {
        type: "thread.create",
        threadId: "th_ok",
        projectId: "prj_ok",
        title: "Aux Success",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });
      for (let i = 1; i <= 4; i++) {
        completeManualTurn(daemonSuccess, {
          threadId: "th_ok",
          turnId: `ok_${i}`,
          promptText: `Refactor module part ${i}`,
          answerText: `Extensive implementation details for part ${i}: ${"detail ".repeat(40)}`,
          steering: i === 2 ? ["NEVER_DROP_THIS_STEERING_RULE"] : [],
        });
      }
      for (let i = 0; i < 6; i++) {
        await daemonSuccess.pumpReactor(2);
        await daemonSuccess.waitForIdle();
      }

      assert.equal(observedExistingRef, null, "compaction must open a clean session (ref === null)");
      assert.equal(observedSessionOpts?.purpose, "compaction");
      assert.equal(observedSessionOpts?.modelId, "gpt-5-mini");
      assert.equal(observedPermissionDecision, "deny", "compaction session must be strictly read-only");
      assert.equal(disposedRef, "sess_compaction_clean_1", "compaction session must be disposed");

      const ckpt = daemonSuccess.store.listActiveCheckpoints("th_ok")[0];
      assert.ok(ckpt);
      assert.match(ckpt.summaryMarkdown, /## Aux LLM Digest/);
      assert.match(ckpt.summaryMarkdown, /NEVER_DROP_THIS_STEERING_RULE/);
      assert.ok(ckpt.savedTokens > 0);
    } finally {
      daemonSuccess.close();
    }

    // --- Case 2: Timeout fallback (aborts slow LLM, disposes session, falls back to deterministic digest) ---
    let abortedRef: string | null = null;
    let disposedSlowRef: string | null = null;
    const daemonTimeout = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "aux-timeout.db"),
      homeDir,
      autoStartReactor: false,
      compactionLlm: {
        enabled: true,
        agentId: "codex",
        modelId: "gpt-5-mini",
        timeoutMs: 60,
      },
    });
    daemonTimeout.registerDriver(
      createTestDriver("codex", {
        async ensureSession() {
          return "sess_slow_compact";
        },
        async runTurn() {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1_500);
            t.unref();
          });
          return {
            status: "completed",
            answerText: "Too late",
            usage: null,
            failureReason: null,
          };
        },
        async abort(ref) {
          abortedRef = ref;
        },
        async dispose(ref) {
          disposedSlowRef = ref;
        },
      }),
    );

    try {
      sendCmd(daemonTimeout, "prj-to", {
        type: "project.create",
        projectId: "prj_to",
        slug: "aux-to",
        name: "Aux Timeout",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonTimeout, "th-to", {
        type: "thread.create",
        threadId: "th_to",
        projectId: "prj_to",
        title: "Aux Timeout Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });
      for (let i = 1; i <= 4; i++) {
        completeManualTurn(daemonTimeout, {
          threadId: "th_to",
          turnId: `to_${i}`,
          promptText: `Timeout fallback step ${i}`,
          answerText: `Detailed output for step ${i}: ${"analysis ".repeat(40)}`,
        });
      }
      const startedAt = Date.now();
      for (let i = 0; i < 6; i++) {
        await daemonTimeout.pumpReactor(2);
        await daemonTimeout.waitForIdle();
      }
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 1_000, `timed out compaction should fallback rapidly, took ${elapsedMs}ms`);
      assert.equal(abortedRef, "sess_slow_compact");
      assert.equal(disposedSlowRef, "sess_slow_compact");

      const ckpt = daemonTimeout.store.listActiveCheckpoints("th_to")[0];
      assert.ok(ckpt, "timeout must fall back to deterministic Cold L1 checkpoint");
      assert.match(ckpt.summaryMarkdown, /Cold L1 Compaction Checkpoint/);
      assert.match(ckpt.summaryMarkdown, /Timeout fallback step 1/);
    } finally {
      daemonTimeout.close();
    }

    // --- Case 3: Missing / failing driver fallback to deterministic digest ---
    const daemonUnavail = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "aux-unavail.db"),
      homeDir,
      autoStartReactor: false,
      compactionLlm: {
        enabled: true,
        agentId: "nonexistent-aux-driver",
        modelId: "tiny",
        timeoutMs: 500,
      },
    });
    try {
      sendCmd(daemonUnavail, "prj-un", {
        type: "project.create",
        projectId: "prj_un",
        slug: "aux-un",
        name: "Aux Unavail",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonUnavail, "th-un", {
        type: "thread.create",
        threadId: "th_un",
        projectId: "prj_un",
        title: "Aux Unavail Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });
      for (let i = 1; i <= 4; i++) {
        completeManualTurn(daemonUnavail, {
          threadId: "th_un",
          turnId: `un_${i}`,
          promptText: `Fallback step ${i}`,
          answerText: `Detailed output for step ${i}: ${"work ".repeat(45)}`,
        });
      }
      for (let i = 0; i < 6; i++) {
        await daemonUnavail.pumpReactor(2);
        await daemonUnavail.waitForIdle();
      }
      const ckpt = daemonUnavail.store.listActiveCheckpoints("th_un")[0];
      assert.ok(ckpt, "missing auxiliary driver must fall back cleanly to deterministic digest");
      assert.match(ckpt.summaryMarkdown, /Cold L1 Compaction Checkpoint/);
    } finally {
      daemonUnavail.close();
    }

    // --- Case 4: Failing/throwing auxiliary driver falls back cleanly to deterministic digest ---
    const daemonFail = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "aux-fail.db"),
      homeDir,
      autoStartReactor: false,
      compactionLlm: {
        enabled: true,
        agentId: "codex",
        modelId: "gpt-5-mini",
        timeoutMs: 500,
      },
    });
    daemonFail.registerDriver(
      createTestDriver("codex", {
        async runTurn() {
          return {
            status: "failed",
            answerText: "",
            usage: null,
            failureReason: "Upstream 503",
          };
        },
      }),
    );
    try {
      sendCmd(daemonFail, "prj-fl", {
        type: "project.create",
        projectId: "prj_fl",
        slug: "aux-fl",
        name: "Aux Fail",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonFail, "th-fl", {
        type: "thread.create",
        threadId: "th_fl",
        projectId: "prj_fl",
        title: "Aux Fail Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });
      for (let i = 1; i <= 4; i++) {
        completeManualTurn(daemonFail, {
          threadId: "th_fl",
          turnId: `fl_${i}`,
          promptText: `Fail fallback step ${i}`,
          answerText: `Detailed output for step ${i}: ${"work ".repeat(45)}`,
        });
      }
      for (let i = 0; i < 6; i++) {
        await daemonFail.pumpReactor(2);
        await daemonFail.waitForIdle();
      }
      const ckpt = daemonFail.store.listActiveCheckpoints("th_fl")[0];
      assert.ok(ckpt, "failed auxiliary driver must fall back cleanly to deterministic digest");
      assert.match(ckpt.summaryMarkdown, /Cold L1 Compaction Checkpoint/);
      assert.match(ckpt.summaryMarkdown, /Fail fallback step 1/);
    } finally {
      daemonFail.close();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("agent-runner 90% sync hook waits for in-flight compaction before planning, and bounds wait before applying 90% sync trimming", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-sync-hook-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await mkdir(repoDir, { recursive: true });

  try {
    // --- Part A: In-flight compaction finishes within syncCompactionWaitMs -> agent-runner receives fresh cold_checkpoint ---
    let capturedBlocksPartA: readonly ContextHandoffBlock[] = [];
    const daemonA = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "sync-a.db"),
      homeDir,
      autoStartReactor: false,
      syncCompactionWaitMs: 1_000,
      compactionLlm: {
        enabled: true,
        agentId: "claude",
        modelId: "haiku",
        timeoutMs: 1_000,
      },
    });
    // Codex handles main turn; Claude handles auxiliary compaction with an intentional 70ms delay
    daemonA.registerDriver(
      createTestDriver("codex", {
        async runTurn(_ref, _input, contextBlocks) {
          capturedBlocksPartA = contextBlocks;
          return {
            status: "completed",
            answerText: "Turn 5 completed after waiting for compaction.",
            usage: {
              inputTokens: 500,
              cachedInputTokens: 0,
              outputTokens: 100,
              contextWindow: 10_000,
              durationMs: 10,
            },
            failureReason: null,
          };
        },
      }),
    );
    daemonA.registerDriver(
      createTestDriver("claude", {
        async runTurn() {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 70);
            t.unref();
          });
          return {
            status: "completed",
            answerText: "## Cold L1 Freshly Waited Checkpoint\n- Compacted turns 1..2.",
            usage: null,
            failureReason: null,
          };
        },
      }),
    );

    try {
      sendCmd(daemonA, "prj-a", {
        type: "project.create",
        projectId: "prj_a",
        slug: "sync-a",
        name: "Sync A",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonA, "th-a", {
        type: "thread.create",
        threadId: "th_a",
        projectId: "prj_a",
        title: "Sync Wait Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });

      // 4 turns where Turn 4 reports 9500 / 10000 (95% >= 90% syncThresholdRatio), enqueuing a pending compaction job
      for (let i = 1; i <= 4; i++) {
        completeManualTurn(daemonA, {
          threadId: "th_a",
          turnId: `sa_${i}`,
          promptText: `Step ${i}`,
          answerText: `Detailed output for step ${i}: ${"work ".repeat(40)}`,
          contextWindow: 10_000,
          inputTokens: i === 4 ? 9_000 : 500,
          outputTokens: i === 4 ? 500 : 100,
        });
      }
      // Drain the 4 skipped agent_run jobs without running compaction yet
      for (let i = 0; i < 4; i++) {
        await daemonA.pumpReactor(1);
        await daemonA.waitForIdle();
      }
      const pendingCompactions = daemonA.store
        .listReactorJobs("pending")
        .filter((j) => j.queueKind === "compaction");
      assert.equal(pendingCompactions.length, 1);

      // Now submit Turn 5 and pump BOTH agent_run and compaction concurrently via pumpReactor(2)!
      sendCmd(daemonA, "sub-sa-5", {
        type: "turn.submit",
        turnId: "sa_5",
        threadId: "th_a",
        promptText: "Proceed with step 5",
      });
      await daemonA.pumpReactor(2);
      await daemonA.waitForIdle();

      const coldBlock = capturedBlocksPartA.find((b) => b.kind === "cold_checkpoint");
      assert.ok(
        coldBlock,
        "agent-runner must wait for in-flight compaction at >=90% watermark and inject resulting cold_checkpoint",
      );
      assert.match(coldBlock.content, /Cold L1 Freshly Waited Checkpoint/);
    } finally {
      daemonA.close();
    }

    // --- Part B: Compaction job does NOT finish within syncCompactionWaitMs -> bounded timeout + 90% sync trimming ---
    let capturedBlocksPartB: readonly ContextHandoffBlock[] = [];
    const daemonB = new OllieDaemon({
      mode: "local_solo",
      databasePath: join(homeDir, "state", "sync-b.db"),
      homeDir,
      autoStartReactor: false,
      syncCompactionWaitMs: 100,
    });
    daemonB.registerDriver(
      createTestDriver("codex", {
        async runTurn(_ref, _input, contextBlocks) {
          capturedBlocksPartB = contextBlocks;
          return {
            status: "completed",
            answerText: "Completed after bounded sync wait and trimming.",
            usage: {
              inputTokens: 400,
              cachedInputTokens: 0,
              outputTokens: 50,
              contextWindow: 1_200,
              durationMs: 10,
            },
            failureReason: null,
          };
        },
      }),
    );

    try {
      sendCmd(daemonB, "prj-b", {
        type: "project.create",
        projectId: "prj_b",
        slug: "sync-b",
        name: "Sync B",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        systemPrompt: "POLICY_INVARIANT_B",
        compaction: {
          enabled: true,
          hotTailTurns: 4,
          warmTailTurns: 2,
          minHotTailTurns: 2,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      });
      sendCmd(daemonB, "th-b", {
        type: "thread.create",
        threadId: "th_b",
        projectId: "prj_b",
        title: "Sync Timeout Fallback Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      });

      // 5 turns with contextWindow=1200 (90% budget = 1080 tokens) and huge answers (>2500 tokens total)
      for (let i = 1; i <= 5; i++) {
        completeManualTurn(daemonB, {
          threadId: "th_b",
          turnId: `sb_${i}`,
          promptText: `Large task ${i}`,
          answerText: `START_${i} ${"massive log line ".repeat(150)} END_${i}`,
          steering: i === 4 ? ["STEERING_INVARIANT_B_TURN4"] : [],
          contextWindow: 1_200,
          inputTokens: 1_100,
          outputTokens: 100,
        });
      }
      // Drain the 5 skipped agent_run jobs, leaving the compaction job pending (unpumped!)
      for (let i = 0; i < 5; i++) {
        await daemonB.pumpReactor(1);
        await daemonB.waitForIdle();
      }
      assert.equal(
        daemonB.store.listReactorJobs("pending").filter((j) => j.queueKind === "compaction").length,
        1,
      );

      // Submit Turn 6 and pump ONLY agent_run (maxBatch=1) so compaction stays pending -> exercises bounded wait timeout!
      sendCmd(daemonB, "sub-sb-6", {
        type: "turn.submit",
        turnId: "sb_6",
        threadId: "th_b",
        promptText: "Continue after timeout",
      });
      const started = Date.now();
      await daemonB.pumpReactor(1);
      await daemonB.waitForIdle();
      const elapsed = Date.now() - started;

      assert.ok(elapsed >= 80, `expected bounded wait near 100ms, got ${elapsed}ms`);
      assert.ok(elapsed < 1_000, `expected bounded wait to return promptly, got ${elapsed}ms`);

      // Verify planTurnContext applied 90% sync trimming with resolved contextWindowTokens=1200 while keeping Protected Invariants
      const policyBlock = capturedBlocksPartB.find((b) => b.kind === "system_policy");
      const allContent = capturedBlocksPartB.map((b) => b.content).join("\n");
      assert.equal(policyBlock?.content, "POLICY_INVARIANT_B");
      assert.match(allContent, /\[Protected User Steering\]: STEERING_INVARIANT_B_TURN4/);
      assert.match(allContent, /\[Sync watermark truncated \d+ chars\]/);
    } finally {
      daemonB.close();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

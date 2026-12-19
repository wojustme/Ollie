import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import type {
  AgentDriver,
  AgentEventSink,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import type {
  AgentId,
  EventEnvelope,
  ThreadDetailView,
  TurnToolActivity,
  WorkbenchBootstrapView,
} from "@ollie/contracts";
import { OllieClientSyncStore, OllieRpcWebSocketClient } from "../../../packages/client/src/index.ts";
import { OllieDaemon, OllieHttpServer, resolveOllieHome } from "../src/index.ts";

function createStubDriver(
  id: AgentId,
  handlers: {
    runTurn: (
      sessionRef: string,
      input: AgentTurnInput,
      contextBlocks: readonly ContextHandoffBlock[],
      sink: AgentEventSink,
    ) => Promise<AgentTurnOutcome>;
    abort?: (sessionRef: string) => Promise<void>;
  },
): AgentDriver {
  const baseManifest = BUILTIN_AGENT_MANIFESTS[id as keyof typeof BUILTIN_AGENT_MANIFESTS] ?? BUILTIN_AGENT_MANIFESTS.codex;
  return {
    manifest: {
      ...baseManifest,
      id,
    },
    async detectInstallation() {
      return { installed: true, binaryPath: `/usr/bin/${id}`, version: "stub-1.0" };
    },
    async ensureSession(existing, options) {
      return existing ?? `sess_${id}_${options.threadId}`;
    },
    runTurn: handlers.runTurn,
    abort: handlers.abort ?? (async () => {}),
    async dispose() {},
  };
}

test("Project update/delete and Thread rename/delete (including aborting active turn & cleaning scratch dir)", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-p1-crud-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await mkdir(repoDir, { recursive: true });

  let abortCalledForSession: string | null = null;
  let releaseRunningTurn: (() => void) | null = null;
  let turnEnteredRun: (() => void) | null = null;
  const runEnteredPromise = new Promise<void>((res) => {
    turnEnteredRun = res;
  });

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: true,
  });
  daemon.registerDriver(
    createStubDriver("codex", {
      async runTurn(_sessionRef, _input, _ctx, sink) {
        await sink.emit({ type: "text.delta", turnId: _input.turnId, delta: "Working..." });
        turnEnteredRun?.();
        await new Promise<void>((res) => {
          releaseRunningTurn = res;
        });
        return {
          status: "cancelled",
          answerText: "Working...",
          usage: null,
          failureReason: "Aborted due to thread delete",
        };
      },
      async abort(sessionRef) {
        abortCalledForSession = sessionRef;
        releaseRunningTurn?.();
      },
    }),
  );

  const server = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0 });
  const store = new OllieClientSyncStore("web");
  let client: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();
    client = new OllieRpcWebSocketClient({ url: bound.wsRpcUrl, store, autoReconnect: false });
    await client.connect();

    // 1. Create project & update all mutable fields
    await client.sendCommand({
      idempotencyKey: "crud-prj-create",
      actorUserId: "",
      issuedAt: "2026-12-19T10:00:00Z",
      command: {
        type: "project.create",
        projectId: "prj_crud",
        slug: "crud-demo",
        name: "Original Project",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
      },
    });

    await client.sendCommand({
      idempotencyKey: "crud-prj-update",
      actorUserId: "",
      issuedAt: "2026-12-19T10:01:00Z",
      command: {
        type: "project.update",
        projectId: "prj_crud",
        name: "Updated Project",
        defaultAgent: "claude",
        defaultModel: "claude-sonnet-4-6",
        worktreePolicy: "isolated_worktree",
        approvalPolicy: "workspace_auto",
        systemPrompt: "Always write concise tests.",
        compaction: { hotTailTurns: 3, warmTailTurns: 3 },
      },
    });

    const updatedProj = store.projects.get("prj_crud");
    assert.equal(updatedProj?.name, "Updated Project");
    assert.equal(updatedProj?.defaultAgent, "claude");
    assert.equal(updatedProj?.defaultModel, "claude-sonnet-4-6");
    assert.equal(updatedProj?.worktreePolicy, "isolated_worktree");
    assert.equal(updatedProj?.approvalPolicy, "workspace_auto");
    assert.equal(updatedProj?.systemPrompt, "Always write concise tests.");
    assert.equal(updatedProj?.compaction.hotTailTurns, 3);
    assert.equal(updatedProj?.compaction.warmTailTurns, 3);
    assert.equal(updatedProj?.version, 2);

    // 2. Create project thread & rename it
    await client.sendCommand({
      idempotencyKey: "crud-th-1",
      actorUserId: "",
      issuedAt: "2026-12-19T10:02:00Z",
      command: {
        type: "thread.create",
        threadId: "th_keep_scratch",
        projectId: "prj_crud",
        title: "Old Title",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });

    await client.sendCommand({
      idempotencyKey: "crud-th-rename",
      actorUserId: "",
      issuedAt: "2026-12-19T10:02:30Z",
      command: {
        type: "thread.rename",
        threadId: "th_keep_scratch",
        title: "Renamed Feature Thread",
      },
    });
    assert.equal(store.threads.get("th_keep_scratch")?.title, "Renamed Feature Thread");
    assert.equal(store.threads.get("th_keep_scratch")?.version, 2);

    // 3. Delete project -> thread seamlessly stays alive as an unassigned Scratch chat!
    await client.sendCommand({
      idempotencyKey: "crud-prj-del",
      actorUserId: "",
      issuedAt: "2026-12-19T10:03:00Z",
      command: {
        type: "project.delete",
        projectId: "prj_crud",
      },
    });
    assert.equal(store.projects.has("prj_crud"), false);
    const preserved = store.threads.get("th_keep_scratch");
    assert.ok(preserved);
    assert.equal(preserved?.projectId, null);
    assert.equal(preserved?.worktreeId, null);

    // 4. Create a scratch thread, start a running turn (which creates scratchDir/<shortId>), then delete it!
    await client.sendCommand({
      idempotencyKey: "crud-th-running",
      actorUserId: "",
      issuedAt: "2026-12-19T10:04:00Z",
      command: {
        type: "thread.create",
        threadId: "th_running_del",
        projectId: null,
        title: "Disposable Scratch",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });

    await client.sendCommand({
      idempotencyKey: "crud-turn-running",
      actorUserId: "",
      issuedAt: "2026-12-19T10:04:05Z",
      command: {
        type: "turn.submit",
        turnId: "turn_running_del",
        threadId: "th_running_del",
        promptText: "Long running scratch task",
      },
    });

    await runEnteredPromise;
    const layout = resolveOllieHome(homeDir);
    const shortId = "th_running_del".replace(/^th_/, "").slice(0, 12);
    const scratchDir = join(layout.scratchDir, shortId);
    // Scratch directory was created when the turn resolved its workspace
    await access(scratchDir);

    await client.sendCommand({
      idempotencyKey: "crud-th-delete",
      actorUserId: "",
      issuedAt: "2026-12-19T10:04:10Z",
      command: {
        type: "thread.delete",
        threadId: "th_running_del",
      },
    });

    await daemon.waitForIdle();
    // Wait a tick for best-effort async rm(scratchDir)
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(abortCalledForSession, "active CLI driver must be aborted on thread.delete");
    assert.equal(store.threads.has("th_running_del"), false);
    assert.equal(store.threads.has("th_keep_scratch"), true);
    await assert.rejects(() => access(scratchDir), "scratch dir should be removed best-effort");

    // 5. Restart daemon against SQLite and verify exact persisted projections
    client.disconnect();
    await server.close();
    daemon.close();

    const restarted = new OllieDaemon({ mode: "local_solo", databasePath: dbPath, homeDir });
    try {
      let bootstrap: WorkbenchBootstrapView | undefined;
      restarted.handleRpcFrame(
        { type: "qry", requestId: "q-boot", query: { type: "workbench.bootstrap" } },
        (frame) => {
          if (frame.type === "res" && frame.ok) {
            bootstrap = frame.data as WorkbenchBootstrapView;
          }
        },
      );
      assert.ok(bootstrap);
      assert.equal(bootstrap.projects.length, 0);
      assert.equal(bootstrap.recentThreads.length, 1);
      assert.equal(bootstrap.recentThreads[0]?.threadId, "th_keep_scratch");
      assert.equal(bootstrap.recentThreads[0]?.title, "Renamed Feature Thread");
      assert.equal(bootstrap.recentThreads[0]?.projectId, null);
    } finally {
      restarted.close();
    }
  } finally {
    releaseRunningTurn?.();
    client?.disconnect();
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("turn.cancel aborts active CLI driver, unblocks pending approval, and keeps state cancelled", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-p1-cancel-"));
  const homeDir = join(workDir, "home");
  await mkdir(join(homeDir, "state"), { recursive: true });

  let abortCount = 0;
  let approvalDecisionReceived: string | null = null;

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: ":memory:",
    homeDir,
    autoStartReactor: true,
    approvalTimeoutMs: 10_000,
  });

  daemon.registerDriver(
    createStubDriver("codex", {
      async runTurn(_sessionRef, input, _ctx, sink) {
        const outcome = await sink.requestPermission({
          requestId: "perm-cancel-1",
          turnId: input.turnId,
          toolName: "bash",
          targetSummary: "rm -rf build",
        });
        approvalDecisionReceived = outcome.decision;
        // Simulate CLI exiting with failure code after SIGTERM abort
        return {
          status: "failed",
          answerText: "",
          usage: null,
          failureReason: "Process killed by SIGTERM",
        };
      },
      async abort() {
        abortCount += 1;
      },
    }),
  );

  const server = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0 });
  const store = new OllieClientSyncStore("web");
  let client: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();
    client = new OllieRpcWebSocketClient({ url: bound.wsRpcUrl, store, autoReconnect: false });
    await client.connect();

    await client.sendCommand({
      idempotencyKey: "cancel-th-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId: "th_cancel",
        projectId: null,
        title: "Cancel Test",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });

    const approvalReceivedOnClient = new Promise<void>((res) => {
      const unsub = store.subscribe(() => {
        if (store.pendingApprovals.size === 1) {
          unsub();
          res();
        }
      });
    });

    await client.sendCommand({
      idempotencyKey: "cancel-turn-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_cancel_1",
        threadId: "th_cancel",
        promptText: "Run dangerous command",
      },
    });

    await approvalReceivedOnClient;
    assert.equal(store.pendingApprovals.size, 1);

    const cancelledOnClient = new Promise<void>((res) => {
      const unsub = store.subscribe(() => {
        const t = store.turnsByThread.get("th_cancel")?.[0];
        if (t?.state === "cancelled" && store.pendingApprovals.size === 0) {
          unsub();
          res();
        }
      });
    });

    await client.sendCommand(
      store.buildCancelTurnCommand("th_cancel", "turn_cancel_1", "User clicked Stop"),
    );

    await cancelledOnClient;
    await daemon.waitForIdle();

    assert.equal(abortCount, 1);
    assert.equal(approvalDecisionReceived, "deny");
    assert.equal(store.pendingApprovals.size, 0);
    assert.equal(store.threads.get("th_cancel")?.runningTurnId, null);
    const turn = store.turnsByThread.get("th_cancel")?.[0];
    assert.equal(turn?.state, "cancelled");
    assert.equal(turn?.failureReason, "User clicked Stop");
  } finally {
    client?.disconnect();
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Tool activity streaming (turn.tool_activity) and SQLite persistence across reload for completed & failed turns", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-p1-tools-"));
  const homeDir = join(workDir, "home");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: true,
  });

  let callNum = 0;
  daemon.registerDriver(
    createStubDriver("claude", {
      async runTurn(_sessionRef, input, _ctx, sink) {
        callNum += 1;
        if (callNum === 1) {
          await sink.emit({
            type: "thinking.delta",
            turnId: input.turnId,
            delta: "Checking server implementation first. ",
          });
          await sink.emit({
            type: "tool.started",
            turnId: input.turnId,
            callId: "tc_read_1",
            toolName: "Read",
            summary: "Reading src/server.ts",
          });
          await sink.emit({
            type: "tool.completed",
            turnId: input.turnId,
            callId: "tc_read_1",
            toolName: "Read",
            summary: "Read src/server.ts (42 lines)",
            outputPreview: "export class OllieHttpServer { ... }",
            status: "completed",
            filesRead: ["src/server.ts"],
          });
          await sink.emit({
            type: "thinking.delta",
            turnId: input.turnId,
            delta: "Now running test suite to verify.",
          });
          await sink.emit({
            type: "tool.started",
            turnId: input.turnId,
            callId: "tc_bash_2",
            toolName: "Bash",
            summary: "Running pnpm test",
          });
          await sink.emit({
            type: "tool.completed",
            turnId: input.turnId,
            callId: "tc_bash_2",
            toolName: "Bash",
            summary: "pnpm test (exit 0)",
            outputPreview: "pass 12, fail 0",
            status: "completed",
            commandRun: { command: "pnpm test", exitCode: 0 },
          });
          await sink.emit({
            type: "usage",
            turnId: input.turnId,
            usage: {
              inputTokens: 1200,
              cachedInputTokens: 400,
              outputTokens: 350,
              contextWindow: 200_000,
              durationMs: 0,
            },
          });
          return {
            status: "completed",
            answerText: "All tests pass.",
            usage: null,
            failureReason: null,
          };
        }

        // Second turn fails while a tool is still running
        await sink.emit({
          type: "thinking.delta",
          turnId: input.turnId,
          delta: "Attempting script execution.",
        });
        await sink.emit({
          type: "tool.started",
          turnId: input.turnId,
          callId: "tc_fail_1",
          toolName: "Bash",
          summary: "Running broken script",
        });
        return {
          status: "failed",
          answerText: "",
          usage: null,
          failureReason: "Command crashed",
        };
      },
    }),
  );

  const server = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0 });
  const store = new OllieClientSyncStore("web");
  const liveActivities: TurnToolActivity[] = [];
  const liveThinkingDeltas: string[] = [];
  const unsubDaemon = daemon.subscribe((env: EventEnvelope) => {
    if (env.event.type === "turn.tool_activity") {
      liveActivities.push(env.event.activity);
    } else if (env.event.type === "turn.thinking_delta") {
      liveThinkingDeltas.push(env.event.deltaText);
    }
  });
  let client: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();
    client = new OllieRpcWebSocketClient({ url: bound.wsRpcUrl, store, autoReconnect: false });
    await client.connect();

    await client.sendCommand({
      idempotencyKey: "tool-th-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId: "th_tools",
        projectId: null,
        title: "Tool Timeline Thread",
        sourceSurface: "web",
        preferredAgent: "claude",
        preferredModel: "claude-sonnet-4-6",
      },
    });

    const waitForTurnState = (turnId: string, expected: "completed" | "failed") =>
      new Promise<void>((res) => {
        const unsub = store.subscribe(() => {
          const t = (store.turnsByThread.get("th_tools") ?? []).find((x) => x.turnId === turnId);
          if (t?.state === expected) {
            unsub();
            res();
          }
        });
      });

    const t1Done = waitForTurnState("turn_tools_1", "completed");
    await client.sendCommand({
      idempotencyKey: "tool-turn-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_tools_1",
        threadId: "th_tools",
        promptText: "Inspect server and run tests",
      },
    });
    await t1Done;
    await daemon.waitForIdle();

    // Live stream emitted running -> completed for both tool calls & thinking deltas
    assert.equal(liveActivities.length, 4);
    assert.equal(liveActivities[0]?.status, "running");
    assert.equal(liveActivities[1]?.status, "completed");
    assert.equal(liveActivities[1]?.outputPreview, "export class OllieHttpServer { ... }");
    assert.equal(liveActivities[3]?.status, "completed");
    assert.deepEqual(liveThinkingDeltas, [
      "Checking server implementation first. ",
      "Now running test suite to verify.",
    ]);

    const t1 = (store.turnsByThread.get("th_tools") ?? []).find((t) => t.turnId === "turn_tools_1");
    assert.equal(t1?.toolActivities?.length, 2);
    assert.equal(
      t1?.thinkingText,
      "Checking server implementation first. Now running test suite to verify.",
    );
    assert.equal(t1?.usage?.inputTokens, 1200);
    assert.equal(t1?.usage?.cachedInputTokens, 400);
    assert.ok((t1?.usage?.durationMs ?? 0) >= 1, "durationMs fallback must populate when 0");

    // Submit failing turn -> dangling running tool is finalized as failed
    const t2Failed = waitForTurnState("turn_tools_2", "failed");
    await client.sendCommand({
      idempotencyKey: "tool-turn-2",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_tools_2",
        threadId: "th_tools",
        promptText: "Run failing script",
      },
    });
    await t2Failed;
    await daemon.waitForIdle();

    const t2 = (store.turnsByThread.get("th_tools") ?? []).find((t) => t.turnId === "turn_tools_2");
    assert.equal(t2?.toolActivities?.length, 1);
    assert.equal(t2?.toolActivities?.[0]?.status, "failed");
    assert.ok(t2?.toolActivities?.[0]?.finishedAt);
    assert.equal(t2?.thinkingText, "Attempting script execution.");

    // Restart daemon & verify toolActivities + thinkingText survive reload in SQLite + thread.get!
    unsubDaemon();
    client.disconnect();
    await server.close();
    daemon.close();

    const restarted = new OllieDaemon({ mode: "local_solo", databasePath: dbPath, homeDir });
    try {
      let detail: ThreadDetailView | undefined;
      restarted.handleRpcFrame(
        { type: "qry", requestId: "q-detail", query: { type: "thread.get", threadId: "th_tools" } },
        (frame) => {
          if (frame.type === "res" && frame.ok) {
            detail = frame.data as ThreadDetailView;
          }
        },
      );
      assert.ok(detail);
      assert.equal(detail.turns.length, 2);
      assert.equal(detail.turns[0]?.toolActivities?.length, 2);
      assert.equal(detail.turns[0]?.toolActivities?.[0]?.callId, "tc_read_1");
      assert.equal(detail.turns[0]?.toolActivities?.[1]?.outputPreview, "pass 12, fail 0");
      assert.equal(
        detail.turns[0]?.thinkingText,
        "Checking server implementation first. Now running test suite to verify.",
      );
      assert.ok((detail.turns[0]?.usage?.durationMs ?? 0) >= 1);
      assert.equal(detail.turns[1]?.toolActivities?.[0]?.status, "failed");
      assert.equal(detail.turns[1]?.thinkingText, "Attempting script execution.");
    } finally {
      restarted.close();
    }
  } finally {
    unsubDaemon();
    client?.disconnect();
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Attachments upload (raw & multipart), authenticated blob reads (?token=, ?mime=, sniffing, Cache-Control), and mounted-attachments materialization", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-p1-blobs-"));
  const homeDir = join(workDir, "home");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });

  const receivedAttachments: NonNullable<AgentTurnInput["attachments"]>[number][] = [];
  const authToken = "secret-blob-token";

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: true,
  });

  daemon.registerDriver(
    createStubDriver("codex", {
      async runTurn(_sessionRef, input) {
        for (const att of input.attachments ?? []) {
          receivedAttachments.push(att);
        }
        return {
          status: "completed",
          answerText: `Received ${input.attachments?.length ?? 0} attachments`,
          usage: null,
          failureReason: null,
        };
      },
    }),
  );

  const server = new OllieHttpServer(daemon, {
    host: "127.0.0.1",
    port: 0,
    authToken,
  });

  const store = new OllieClientSyncStore("web");
  let client: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();

    // Minimal valid PNG header + bytes
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
    const webpBytes = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.from("VP8 ", "ascii"),
    ]);
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>', "utf8");
    const txtBytes = Buffer.from("Hello attachment notes!\nLine 2\n", "utf8");

    // 1. Raw binary upload with X-Ollie-Filename & Content-Type
    const pngUpload = await fetch(`${bound.httpBaseUrl}/v2/blobs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "image/png",
        "X-Ollie-Filename": encodeURIComponent("架构图.png"),
      },
      body: pngBytes,
    });
    assert.equal(pngUpload.status, 201);
    const pngMeta = (await pngUpload.json()) as {
      sha256: string;
      sizeBytes: number;
      mime: string;
      name: string;
    };
    assert.equal(pngMeta.sizeBytes, pngBytes.byteLength);
    assert.equal(pngMeta.mime, "image/png");
    assert.equal(pngMeta.name, "架构图.png");

    // 2. Multipart file upload
    const form = new FormData();
    form.append("file", new Blob([txtBytes], { type: "text/plain" }), "notes.txt");
    const mpUpload = await fetch(`${bound.httpBaseUrl}/v2/blobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
      body: form,
    });
    assert.equal(mpUpload.status, 201);
    const txtMeta = (await mpUpload.json()) as { sha256: string; sizeBytes: number; name?: string };
    assert.equal(txtMeta.sizeBytes, txtBytes.byteLength);
    assert.equal(txtMeta.name, "notes.txt");

    // Upload JPEG, GIF, WebP, SVG to test magic-byte sniffing
    const uploadRaw = async (buf: Buffer) => {
      const res = await fetch(`${bound.httpBaseUrl}/v2/blobs`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
        body: new Uint8Array(buf),
      });
      assert.equal(res.status, 201);
      return ((await res.json()) as { sha256: string }).sha256;
    };
    const [jpegSha, gifSha, webpSha, svgSha] = await Promise.all([
      uploadRaw(jpegBytes),
      uploadRaw(gifBytes),
      uploadRaw(webpBytes),
      uploadRaw(svgBytes),
    ]);

    // 3. Unauthorized GET rejected (401)
    const unauthRes = await fetch(`${bound.httpBaseUrl}/v2/blobs/${pngMeta.sha256}`);
    assert.equal(unauthRes.status, 401);

    // 4. Authenticated GET via ?token=<authToken> sets sniffed Content-Type & Cache-Control
    const pngGet = await fetch(
      `${bound.httpBaseUrl}/v2/blobs/${pngMeta.sha256}?token=${encodeURIComponent(authToken)}`,
    );
    assert.equal(pngGet.status, 200);
    assert.equal(pngGet.headers.get("content-type"), "image/png");
    assert.equal(pngGet.headers.get("cache-control"), "private, max-age=3600");
    assert.deepEqual(Buffer.from(await pngGet.arrayBuffer()), pngBytes);

    // Verify sniffing for JPEG, GIF, WebP, SVG, text & explicit ?mime= override
    const checkMime = async (sha: string, expected: string, extraQuery = "") => {
      const res = await fetch(
        `${bound.httpBaseUrl}/v2/blobs/${sha}?token=${encodeURIComponent(authToken)}${extraQuery}`,
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), expected);
    };
    await checkMime(jpegSha, "image/jpeg");
    await checkMime(gifSha, "image/gif");
    await checkMime(webpSha, "image/webp");
    await checkMime(svgSha, "image/svg+xml");
    await checkMime(txtMeta.sha256, "text/plain; charset=utf-8");
    await checkMime(txtMeta.sha256, "text/markdown", "&mime=text%2Fmarkdown");

    // 5. Submit turn with attachments -> materialized into stateDir/mounted-attachments/<turnId>/<safeName>
    client = new OllieRpcWebSocketClient({
      url: bound.wsRpcUrl,
      token: authToken,
      store,
      autoReconnect: false,
    });
    await client.connect();

    await client.sendCommand({
      idempotencyKey: "att-th-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId: "th_attach",
        projectId: null,
        title: "Attachments Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });

    const completed = new Promise<void>((res) => {
      const unsub = store.subscribe(() => {
        const t = store.turnsByThread.get("th_attach")?.[0];
        if (t?.state === "completed") {
          unsub();
          res();
        }
      });
    });

    await client.sendCommand({
      idempotencyKey: "att-turn-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_attach_1",
        threadId: "th_attach",
        promptText: "Review these attachments",
        attachments: [
          {
            name: "架构图.png",
            mime: "image/png",
            sizeBytes: pngMeta.sizeBytes,
            blobSha256: pngMeta.sha256,
          },
          {
            name: "../../evil/notes.txt",
            mime: "text/plain",
            sizeBytes: txtMeta.sizeBytes,
            blobSha256: txtMeta.sha256,
          },
        ],
      },
    });

    await completed;
    await daemon.waitForIdle();

    assert.equal(receivedAttachments.length, 2);
    const layout = resolveOllieHome(homeDir);
    const expectedMountRoot = resolve(layout.stateDir, "mounted-attachments", "turn_attach_1");
    for (const att of receivedAttachments) {
      assert.ok(
        resolve(att.mountedPath).startsWith(expectedMountRoot),
        `mounted path ${att.mountedPath} must stay inside ${expectedMountRoot}`,
      );
    }
    assert.equal(receivedAttachments[0]?.name, "架构图.png");
    assert.equal(basename(receivedAttachments[0]!.mountedPath), "attachment-1.png");
    assert.deepEqual(await readFile(receivedAttachments[0]!.mountedPath), pngBytes);

    assert.equal(receivedAttachments[1]?.name, "../../evil/notes.txt");
    assert.equal(basename(receivedAttachments[1]!.mountedPath), "notes.txt");
    assert.deepEqual(await readFile(receivedAttachments[1]!.mountedPath), txtBytes);

    // Verify attachments persisted in SQLite across reload
    client.disconnect();
    await server.close();
    daemon.close();

    const restarted = new OllieDaemon({ mode: "local_solo", databasePath: dbPath, homeDir });
    try {
      let detail: ThreadDetailView | undefined;
      restarted.handleRpcFrame(
        { type: "qry", requestId: "q-att", query: { type: "thread.get", threadId: "th_attach" } },
        (frame) => {
          if (frame.type === "res" && frame.ok) {
            detail = frame.data as ThreadDetailView;
          }
        },
      );
      assert.equal(detail?.turns[0]?.attachments?.length, 2);
      assert.equal(detail?.turns[0]?.attachments?.[0]?.blobSha256, pngMeta.sha256);
      assert.ok((detail?.turns[0]?.usage?.durationMs ?? 0) >= 1, "missing usage populates durationMs");
    } finally {
      restarted.close();
    }
  } finally {
    client?.disconnect();
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Cold L1 compaction worker executes, broadcasts thread.compaction_created, supersedes older checkpoints, feeds planTurnContext, and hydrates via bootstrap & thread.get", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-p1-compact-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const capturedContextBlocksByTurn = new Map<string, readonly ContextHandoffBlock[]>();

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });

  const makeEchoDriver = (agentId: AgentId) =>
    createStubDriver(agentId, {
      async runTurn(_sessionRef, input, contextBlocks, sink) {
        capturedContextBlocksByTurn.set(input.turnId, contextBlocks);
        await sink.emit({
          type: "tool.completed",
          turnId: input.turnId,
          callId: `call_${input.turnId}`,
          toolName: "Bash",
          summary: `Checked ${input.turnId}`,
          filesRead: [`src/${input.turnId}.ts`],
          commandRun: { command: `test ${input.turnId}`, exitCode: 0 },
        });
        return {
          status: "completed",
          answerText: `Detailed answer for ${input.turnId}: ${"analysis ".repeat(25)}`,
          usage: {
            inputTokens: 1000,
            cachedInputTokens: 0,
            outputTokens: 200,
            contextWindow: 128_000,
            durationMs: 25,
          },
          failureReason: null,
        };
      },
    });

  daemon.registerDriver(makeEchoDriver("codex"));
  daemon.registerDriver(makeEchoDriver("claude"));

  const server = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0 });
  const store = new OllieClientSyncStore("web");
  const compactionEvents: EventEnvelope[] = [];
  const unsubEvents = daemon.subscribe((env) => {
    if (env.event.type === "thread.compaction_created") {
      compactionEvents.push(env);
    }
  });
  let client: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();
    client = new OllieRpcWebSocketClient({ url: bound.wsRpcUrl, store, autoReconnect: false });
    await client.connect();

    // Project with hotTailTurns=2, warmTailTurns=2 -> triggers compaction at 4 uncovered completed turns
    await client.sendCommand({
      idempotencyKey: "cmp-prj-1",
      actorUserId: "",
      issuedAt: "2026-12-19T11:00:00Z",
      command: {
        type: "project.create",
        projectId: "prj_cmp",
        slug: "compact-repo",
        name: "Compact Repo",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
        compaction: {
          enabled: true,
          hotTailTurns: 2,
          warmTailTurns: 2,
          minHotTailTurns: 1,
          asyncThresholdRatio: 0.6,
          syncThresholdRatio: 0.9,
        },
      },
    });

    await client.sendCommand({
      idempotencyKey: "cmp-th-1",
      actorUserId: "",
      issuedAt: "2026-12-19T11:00:05Z",
      command: {
        type: "thread.create",
        threadId: "th_cmp",
        projectId: "prj_cmp",
        title: "Long Session",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });

    // Helper to submit and execute one turn deterministically (without pumping compaction yet)
    const runOneTurn = async (idx: number, agentOverride?: AgentId) => {
      const turnId = `turn_cmp_${idx}`;
      await client!.sendCommand({
        idempotencyKey: `cmp-submit-${idx}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "turn.submit",
          turnId,
          threadId: "th_cmp",
          promptText: `Step ${idx}: implement feature part ${idx}`,
          ...(agentOverride ? { agentOverride } : {}),
        },
      });
      await daemon.pumpReactor(1);
      await daemon.waitForIdle();
      return turnId;
    };

    // Run 3 turns -> below threshold (3 < 2 + 2) -> no compaction job yet
    // On Turn 2, add a protected steering note before completing to verify Cold L1 preserves steering!
    await runOneTurn(1);
    await client.sendCommand({
      idempotencyKey: "cmp-submit-2",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_cmp_2",
        threadId: "th_cmp",
        promptText: "Step 2: implement feature part 2",
      },
    });
    await client.sendCommand({
      idempotencyKey: "cmp-start-2",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.mark_started",
        threadId: "th_cmp",
        turnId: "turn_cmp_2",
        accountId: null,
        executionMode: "platform_replay",
        nativeSessionRef: "sess_manual_2",
        nativeSessionKey: null,
        preGitRef: null,
      },
    });
    await client.sendCommand({
      idempotencyKey: "cmp-steer-2",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.steer",
        threadId: "th_cmp",
        turnId: "turn_cmp_2",
        steeringText: "Never break backwards compatibility on /v2/rpc",
      },
    });
    await client.sendCommand({
      idempotencyKey: "cmp-complete-2",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.complete",
        threadId: "th_cmp",
        turnId: "turn_cmp_2",
        answerText: "Preserved /v2/rpc backwards compatibility.",
        postGitRef: null,
        usage: {
          inputTokens: 900,
          cachedInputTokens: 0,
          outputTokens: 150,
          contextWindow: 128_000,
          durationMs: 20,
        },
        footprint: {
          turnId: "turn_cmp_2",
          filesRead: ["src/rpc.ts"],
          filesChanged: [{ path: "src/rpc.ts", insertions: 12, deletions: 2 }],
          commandsRun: [{ command: "pnpm test", exitCode: 0 }],
          summaryLine: "changed=1 read=1 cmds=1",
        },
      },
    });
    // Drain the skipped agent_run job for turn_cmp_2 (state is already completed)
    await daemon.pumpReactor(1);
    await daemon.waitForIdle();
    await runOneTurn(3);
    const pendingBefore4 = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "compaction");
    assert.equal(pendingBefore4.length, 0);

    // Run 4th turn -> reaches threshold (4 >= 2 + 2) -> enqueues exactly 1 compaction job!
    await runOneTurn(4);
    const pendingAfter4 = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "compaction");
    assert.equal(pendingAfter4.length, 1);

    // Run 5th turn before pumping compaction -> deduplicated (still only 1 pending compaction job!)
    await runOneTurn(5);
    const pendingAfter5 = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "compaction");
    assert.equal(pendingAfter5.length, 1);

    // Pump compaction worker and wait for WS client to receive thread.compaction_created
    const ckpt1Received = new Promise<void>((res) => {
      const unsub = store.subscribe(() => {
        if ((store.checkpointsByThread.get("th_cmp") ?? []).some((c) => c.coveredToTurnId === "turn_cmp_3")) {
          unsub();
          res();
        }
      });
    });
    const launched = await daemon.pumpReactor(2);
    assert.equal(launched, 1);
    await daemon.waitForIdle();
    await ckpt1Received;

    assert.equal(compactionEvents.length, 1);
    const ckpt1 = store.checkpointsByThread.get("th_cmp")?.[0];
    assert.ok(ckpt1);
    assert.equal(ckpt1.status, "active");
    // 5 completed turns minus hotTailTurns(2) = 3 older turns covered (#1..#3)
    assert.equal(ckpt1.coveredTurnCount, 3);
    assert.equal(ckpt1.coveredToTurnId, "turn_cmp_3");
    assert.match(ckpt1.summaryMarkdown, /Cold L1 Compaction Checkpoint/);
    assert.match(ckpt1.summaryMarkdown, /Step 1: implement feature part 1/);
    assert.match(ckpt1.summaryMarkdown, /Never break backwards compatibility on \/v2\/rpc/);
    assert.match(ckpt1.summaryMarkdown, /src\/rpc\.ts/);
    assert.match(ckpt1.summaryMarkdown, /src\/turn_cmp_1\.ts/);
    assert.match(ckpt1.summaryMarkdown, /test turn_cmp_1/);

    // Switch agent to claude on Turn 6 so planTurnContext runs platform_replay and injects Cold L1 checkpoint!
    await runOneTurn(6, "claude");
    const t6Blocks = capturedContextBlocksByTurn.get("turn_cmp_6") ?? [];
    const coldBlock = t6Blocks.find((b) => b.kind === "cold_checkpoint");
    assert.ok(coldBlock, "planTurnContext should inject active Cold L1 checkpoint block");
    assert.match(coldBlock.content, /Historical Checkpoint covering 3 turns/);

    // Run Turn 7 -> now uncovered turns after turn_cmp_3 are #4, #5, #6, #7 (count = 4 >= 2 + 2) -> triggers rolling compaction #2!
    await runOneTurn(7, "claude");
    const pendingSecondWave = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "compaction");
    assert.equal(pendingSecondWave.length, 1);

    const ckpt2Received = new Promise<void>((res) => {
      const unsub = store.subscribe(() => {
        if ((store.checkpointsByThread.get("th_cmp") ?? []).some((c) => c.coveredToTurnId === "turn_cmp_5")) {
          unsub();
          res();
        }
      });
    });
    await daemon.pumpReactor(2);
    await daemon.waitForIdle();
    await ckpt2Received;

    assert.equal(compactionEvents.length, 2);
    const activeInSqlite = daemon.store.listActiveCheckpoints("th_cmp");
    assert.equal(activeInSqlite.length, 1, "older checkpoint must be superseded");
    assert.equal(activeInSqlite[0]?.coveredTurnCount, 5);
    assert.equal(activeInSqlite[0]?.coveredToTurnId, "turn_cmp_5");
    assert.equal(store.checkpointsByThread.get("th_cmp")?.[0]?.status, "active");
    assert.equal(store.checkpointsByThread.get("th_cmp")?.[1]?.status, "superseded");

    // Verify thread.get and workbench.bootstrap hydrate active checkpoints
    const detail = await client.sendQuery<ThreadDetailView>({
      type: "thread.get",
      threadId: "th_cmp",
    });
    assert.equal(detail.checkpoints?.length, 1);
    assert.equal(detail.checkpoints?.[0]?.checkpointId, activeInSqlite[0]?.checkpointId);

    const bootstrap = await client.sendQuery<WorkbenchBootstrapView>({
      type: "workbench.bootstrap",
    });
    assert.equal(bootstrap.checkpoints?.length, 1);
    assert.equal(bootstrap.checkpoints?.[0]?.checkpointId, activeInSqlite[0]?.checkpointId);

    // Token-threshold trigger test: create a second thread with high hotTailTurns but high token usage
    await client.sendCommand({
      idempotencyKey: "cmp-th-tok",
      actorUserId: "",
      issuedAt: "2026-12-19T11:05:00Z",
      command: {
        type: "thread.create",
        threadId: "th_tok",
        projectId: "prj_cmp",
        title: "Token Trigger Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });
    // Manually submit & complete 3 turns where the 3rd reports usage > 0.6 * contextWindow (80k / 100k)
    for (let i = 1; i <= 3; i++) {
      const tid = `turn_tok_${i}`;
      await client.sendCommand({
        idempotencyKey: `tok-sub-${i}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "turn.submit",
          turnId: tid,
          threadId: "th_tok",
          promptText: `Large prompt ${i}`,
        },
      });
      await client.sendCommand({
        idempotencyKey: `tok-comp-${i}`,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "turn.complete",
          threadId: "th_tok",
          turnId: tid,
          answerText: `Answer ${i}`,
          postGitRef: null,
          usage: {
            inputTokens: i === 3 ? 75_000 : 1000,
            cachedInputTokens: 0,
            outputTokens: i === 3 ? 5_000 : 200,
            contextWindow: 100_000,
            durationMs: 10,
          },
        },
      });
    }
    const tokJobs = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "compaction" && j.payload.threadId === "th_tok");
    assert.equal(tokJobs.length, 1, "token ratio watermark should enqueue compaction job");

    // Restart daemon and confirm checkpoint hydration from SQLite
    unsubEvents();
    client.disconnect();
    await server.close();
    daemon.close();

    const restarted = new OllieDaemon({ mode: "local_solo", databasePath: dbPath, homeDir });
    try {
      let rehydratedBoot: WorkbenchBootstrapView | undefined;
      restarted.handleRpcFrame(
        { type: "qry", requestId: "q-boot-2", query: { type: "workbench.bootstrap" } },
        (frame) => {
          if (frame.type === "res" && frame.ok) {
            rehydratedBoot = frame.data as WorkbenchBootstrapView;
          }
        },
      );
      assert.equal(rehydratedBoot?.checkpoints?.length, 1);
      assert.equal(rehydratedBoot?.checkpoints?.[0]?.coveredTurnCount, 5);
    } finally {
      restarted.close();
    }
  } finally {
    unsubEvents();
    client?.disconnect();
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

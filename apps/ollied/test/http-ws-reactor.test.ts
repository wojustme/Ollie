import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { BUILTIN_AGENT_MANIFESTS, CliProcessAgentDriver } from "@ollie/agents";
import type { ThreadDetailView, ThreadDiffView } from "@ollie/contracts";
import { OllieClientSyncStore, OllieRpcWebSocketClient } from "../../../packages/client/src/index.ts";
import { OllieDaemon, OllieHttpServer } from "../src/index.ts";

const execFileAsync = promisify(execFile);

test("OllieHttpServer + WebSocket RPC + AgentRunReactor end-to-end streaming, Git diff, approval sync, and SQLite hydration", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-e2e-"));
  const repoDir = join(workDir, "repo");
  const homeDir = join(workDir, "home");
  const dbPath = join(homeDir, "ollie.db");

  await execFileAsync("mkdir", ["-p", repoDir, homeDir]);
  await execFileAsync("git", ["init"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "ollie@local"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Ollie Bot"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "# Demo\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

  // Mock CLI agent subprocess: handles initialize + turn/start, modifies README.md, streams deltas, requests permission
  const mockAgentScript = `
    const fs = require("node:fs");
    const path = require("node:path");
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (raw) => {
      const incoming = JSON.parse(raw);
      if (incoming.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: incoming.id, result: {} }));
        return;
      }
      if (incoming.method === "turn/start") {
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/ready", params: { sessionId: "cli-sess-42" } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "text/delta", params: { delta: "Inspecting repo... " } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: "perm-99", method: "item/commandExecution/requestApproval", params: { toolName: "bash", command: "pnpm test" } }));
        return;
      }
      fs.appendFileSync(path.join(process.cwd(), "README.md"), "Updated by Ollie\\n", "utf8");
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "tool/completed", params: { callId: "call-1", toolName: "bash", filesRead: ["README.md"], commandRun: { command: "pnpm test", exitCode: 0 } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "text/delta", params: { delta: "Approval=" + incoming.result.decision + ". Done!" } }));
      process.exit(0);
    });
  `;

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: true,
    approvalTimeoutMs: 10_000,
  });
  daemon.registerDriver(
    new CliProcessAgentDriver({
      ...BUILTIN_AGENT_MANIFESTS.codex,
      command: [process.execPath, "-e", mockAgentScript],
      protocol: "generic-stdio",
    }),
  );

  const authToken = "loopback-secret-token";
  const server = new OllieHttpServer(daemon, {
    host: "127.0.0.1",
    port: 0,
    authToken,
    blobsDir: join(homeDir, "blobs"),
  });

  const tuiStore = new OllieClientSyncStore("tui");
  const webStore = new OllieClientSyncStore("web");
  let tuiClient: OllieRpcWebSocketClient | null = null;
  let webClient: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();

    // 1. Check /healthz and /v2/blobs REST endpoints
    const healthRes = await fetch(`${bound.httpBaseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { status: string; reactorRunning: boolean };
    assert.equal(healthJson.status, "ok");
    assert.equal(healthJson.reactorRunning, true);

    const blobUpload = await fetch(`${bound.httpBaseUrl}/v2/blobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
      body: "hello blob payload",
    });
    assert.equal(blobUpload.status, 201);
    const { sha256 } = (await blobUpload.json()) as { sha256: string };
    const blobDownload = await fetch(`${bound.httpBaseUrl}/v2/blobs/${sha256}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.equal(await blobDownload.text(), "hello blob payload");

    // 2. Connect TUI and Web over real WebSocket RPC
    tuiClient = new OllieRpcWebSocketClient({
      url: bound.wsRpcUrl,
      token: authToken,
      store: tuiStore,
      autoReconnect: false,
    });
    webClient = new OllieRpcWebSocketClient({
      url: bound.wsRpcUrl,
      token: authToken,
      store: webStore,
      autoReconnect: false,
    });
    await Promise.all([tuiClient.connect(), webClient.connect()]);

    // 3. Create project + thread from TUI client
    await tuiClient.sendCommand({
      idempotencyKey: "e2e-prj-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "project.create",
        projectId: "prj_e2e",
        slug: "demo-repo",
        name: "Demo Repo",
        repoRootPath: repoDir,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "o3",
      },
    });

    await tuiClient.sendCommand({
      idempotencyKey: "e2e-th-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId: "th_e2e",
        projectId: "prj_e2e",
        title: "End-to-end Reactor Run",
        sourceSurface: "tui",
        preferredAgent: "codex",
        preferredModel: "o3",
      },
    });

    // 4. Submit turn -> wait for approval request to arrive on Web client -> approve from Web!
    const approvalSeen = new Promise<string>((resolveApproval) => {
      const unsub = webStore.subscribe(() => {
        const apr = [...webStore.pendingApprovals.values()][0];
        if (apr) {
          unsub();
          resolveApproval(apr.shortCode);
        }
      });
    });

    const turnCompleted = new Promise<void>((resolveDone) => {
      const unsub = tuiStore.subscribe(() => {
        const t = tuiStore.turnsByThread.get("th_e2e")?.[0];
        if (t && t.state === "completed") {
          unsub();
          resolveDone();
        }
      });
    });

    await tuiClient.sendCommand({
      idempotencyKey: "e2e-turn-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_e2e_1",
        threadId: "th_e2e",
        promptText: "Update README and run tests",
      },
    });

    const shortCode = await approvalSeen;
    assert.match(shortCode, /^A\d+$/);

    // Approve from Web surface -> unblocks running CLI subprocess!
    await webClient.sendCommand(
      webStore.buildApprovalDecisionCommand({
        idempotencyKey: "e2e-apr-allow",
        approvalRef: shortCode,
        decision: "allowed",
        surface: "web",
      }),
    );

    await turnCompleted;
    await daemon.waitForIdle();

    const completedTurn = tuiStore.turnsByThread.get("th_e2e")?.[0];
    assert.equal(completedTurn?.state, "completed");
    assert.equal(completedTurn?.answerText, "Inspecting repo... Approval=allow. Done!");
    assert.ok(completedTurn?.preGitRef);
    assert.ok(completedTurn?.postGitRef);

    // 5. Query `thread.get` & `thread.diff` over WebSocket RPC
    const detail = await webClient.sendQuery<ThreadDetailView>({
      type: "thread.get",
      threadId: "th_e2e",
    });
    assert.equal(detail.turns.length, 1);
    assert.equal(detail.footprints["turn_e2e_1"]?.filesChanged[0]?.path, "README.md");

    const diff = await webClient.sendQuery<ThreadDiffView>({
      type: "thread.diff",
      threadId: "th_e2e",
      turnSeq: 1,
    });
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0]?.path, "README.md");
    assert.match(diff.files[0]?.patch ?? "", /\+Updated by Ollie/);

    tuiClient.disconnect();
    webClient.disconnect();
    await server.close();
    daemon.close();

    // 6. Restart daemon against same SQLite file and verify full state hydration
    const restarted = new OllieDaemon({
      mode: "local_solo",
      databasePath: dbPath,
      homeDir,
    });
    try {
      const health = restarted.getHealthSummary();
      assert.equal(health.projectsCount, 1);
      assert.equal(health.threadsCount, 1);
      assert.ok(health.currentSeq >= 6);
    } finally {
      restarted.close();
    }
  } finally {
    tuiClient?.disconnect();
    webClient?.disconnect();
    await server.close().catch(() => {});
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("OllieDaemon supports empty-project (unassigned) threads end-to-end", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-empty-proj-"));
  const homeDir = join(workDir, "ollie-home");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });

  const stubDriver: AgentDriver = {
    manifest: {
      id: "codex",
      displayName: "Codex Stub",
      command: ["codex"],
      processModel: "per-session",
      maxConcurrency: 2,
      envAllowlist: ["PATH"],
      accountHomeEnvKeys: [],
      capabilities: {
        resume: true,
        steer: false,
        permissionMode: "interactive",
        structuredEvents: true,
        multimodalAttachments: false,
      },
    },
    async probe() {
      return { installed: true, binaryPath: "/usr/bin/codex", version: "stub" };
    },
    async ensureSession(_existing, opts) {
      assert.equal(opts.projectId, null);
      assert.ok(opts.workspaceRoot.includes("scratch"));
      return `sess_${opts.threadId}`;
    },
    async runTurn(_sessionRef, turn, _context, sink) {
      await sink.emit({ type: "text.delta", text: "Hello from empty project!" });
      return {
        status: "completed",
        answerText: `Echo: ${turn.promptText}`,
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 5,
          contextWindow: 128_000,
          durationMs: 12,
        },
      };
    },
    async abort() {},
  };

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: true,
  });
  daemon.registerDriver(stubDriver);
  const server = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0 });
  let client: OllieRpcWebSocketClient | undefined;

  try {
    const bound = await server.listen();
    const store = new OllieClientSyncStore("web");
    client = new OllieRpcWebSocketClient({ url: bound.wsRpcUrl, store, autoReconnect: false });
    await client.connect();

    const bootstrap = await client.sendQuery<WorkbenchBootstrapView>({
      type: "workbench.bootstrap",
    });
    store.applyBootstrap(bootstrap);
    assert.equal(store.projects.size, 0);

    await client.sendCommand({
      idempotencyKey: "empty-th-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId: "th_empty_1",
        projectId: null,
        title: "Quick Chat #1",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-5.4",
      },
    });

    const created = store.threads.get("th_empty_1");
    assert.ok(created);
    assert.equal(created?.projectId, null);

    const completed = new Promise<void>((resolve, reject) => {
      const unsub = store.subscribe(() => {
        const t = store.turnsByThread.get("th_empty_1")?.[0];
        if (t?.state === "completed") {
          unsub();
          resolve();
        } else if (t?.state === "failed") {
          unsub();
          reject(new Error(`Turn failed: ${t.failureReason ?? "unknown"}`));
        }
      });
    });

    await client.sendCommand({
      idempotencyKey: "empty-turn-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_empty_1",
        threadId: "th_empty_1",
        promptText: "Say hi without a repo",
      },
    });

    await completed;
    await daemon.waitForIdle();

    const turn = store.turnsByThread.get("th_empty_1")?.[0];
    assert.equal(turn?.state, "completed");
    assert.equal(turn?.answerText, "Echo: Say hi without a repo");
    assert.equal(turn?.preGitRef, null);
    assert.equal(turn?.postGitRef, null);

    const diff = await client.sendQuery<ThreadDiffView>({
      type: "thread.diff",
      threadId: "th_empty_1",
    });
    assert.deepEqual(diff.files, []);

    // Promote scratch thread to a tracked project (T3 Code / Orca workflow)
    const promotedRepo = join(workDir, "promoted-repo");
    await mkdir(promotedRepo, { recursive: true });
    await client.sendCommand({
      idempotencyKey: "empty-prj-promote",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "project.create",
        projectId: "prj_promoted",
        slug: "promoted-repo",
        name: "Promoted Repo",
        repoRootPath: promotedRepo,
        worktreePolicy: "shared_in_place",
        defaultAgent: "codex",
        defaultModel: "gpt-5.4",
      },
    });
    await client.sendCommand({
      idempotencyKey: "empty-assign-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.assign_project",
        threadId: "th_empty_1",
        projectId: "prj_promoted",
      },
    });
    assert.equal(store.threads.get("th_empty_1")?.projectId, "prj_promoted");

    client.disconnect();
    await server.close();
    daemon.close();

    // Verify persistence across daemon restart
    const restarted = new OllieDaemon({
      mode: "local_solo",
      databasePath: dbPath,
      homeDir,
    });
    try {
      const health = restarted.getHealthSummary();
      assert.equal(health.projectsCount, 1);
      assert.equal(health.threadsCount, 1);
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

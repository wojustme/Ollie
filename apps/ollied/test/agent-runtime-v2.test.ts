import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { AgentDriver } from "@ollie/agent-sdk";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import { OllieClientSyncStore, OllieRpcWebSocketClient } from "../../../packages/client/src/index.ts";
import type {
  AccountProbeResult,
  CustomAgentConfig,
  ThreadDetailView,
  ThreadSearchHit,
  WorkbenchBootstrapView,
} from "@ollie/contracts";
import { OllieDaemon, OllieHttpServer } from "../src/index.ts";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Ollie Test"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "ollie@example.com"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "# Demo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: dir });
}

test("Agent Runtime v2 E2E: 4-gear ApprovalGate, QuestionGate, 50ms coalescer + pruning, MCP delegation wakeup, search, custom agents, and worktree ops", async () => {
  const root = await mkdtemp(join(tmpdir(), "ollie-v2-e2e-"));
  const repoDir = join(root, "repo");
  const homeDir = join(root, "ollie-home");
  await mkdir(repoDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await initTempGitRepo(repoDir);

  let capturedMcpUrl = "";
  let capturedMcpToken = "";
  let observedPlanDenialReason = "";
  let observedAcceptEditDecision = "";
  let observedQuestionAnswer = "";
  let delegatedChildId = "";

  const stubDriver: AgentDriver = {
    manifest: {
      ...BUILTIN_AGENT_MANIFESTS.codex,
      capabilities: { ...BUILTIN_AGENT_MANIFESTS.codex.capabilities, steer: false },
    },
    async detectInstallation() {
      return { installed: true, binaryPath: "/usr/bin/codex", version: "1.0.0" };
    },
    async ensureSession(_ref, opts) {
      if (opts.extraEnv?.OLLIE_MCP_URL) capturedMcpUrl = opts.extraEnv.OLLIE_MCP_URL;
      if (opts.extraEnv?.OLLIE_MCP_TOKEN) capturedMcpToken = opts.extraEnv.OLLIE_MCP_TOKEN;
      return `stub-sess-${opts.threadId}`;
    },
    async runTurn(_ref, input, _blocks, sink) {
      if (input.promptText.includes("TEST_PLAN_MODE")) {
        const res = await sink.requestPermission({
          requestId: "p-plan",
          turnId: input.turnId,
          toolName: "Write",
          targetSummary: "README.md",
          touchedPaths: ["README.md"],
        });
        observedPlanDenialReason = res.reason;
        await sink.emit({
          type: "plan.updated",
          turnId: input.turnId,
          steps: [{ id: "s1", title: "Draft plan", status: "completed" }],
        });
        await sink.emit({ type: "text.delta", turnId: input.turnId, delta: "Part 1 " });
        await sink.emit({ type: "text.delta", turnId: input.turnId, delta: "Part 2" });
        return { status: "completed", answerText: "Part 1 Part 2", usage: null, failureReason: null };
      }

      if (input.promptText.includes("TEST_ACCEPT_EDITS_AND_QUESTION")) {
        // In-workspace write should auto-allow without prompting user
        const writeRes = await sink.requestPermission({
          requestId: "p-write-ok",
          turnId: input.turnId,
          toolName: "Write",
          targetSummary: "README.md",
          touchedPaths: ["README.md"],
        });
        observedAcceptEditDecision = writeRes.decision;

        // Structured question round-trip
        if (sink.requestQuestion) {
          const qRes = await sink.requestQuestion({
            requestId: "q-1",
            turnId: input.turnId,
            questions: [
              {
                id: "framework",
                header: "Choice",
                question: "Which test runner?",
                options: [{ label: "node:test" }, { label: "vitest" }],
              },
            ],
          });
          observedQuestionAnswer = (qRes.answers.framework ?? []).join(",");
        }
        return {
          status: "completed",
          answerText: `WRITE=${writeRes.decision} Q=${observedQuestionAnswer}`,
          usage: null,
          failureReason: null,
        };
      }

      if (input.promptText.includes("TEST_MCP_DELEGATE")) {
        const resp = await fetch(capturedMcpUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${capturedMcpToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "ollie_delegate_task",
              arguments: {
                agentId: "codex",
                title: "Child Worker",
                prompt: "CHILD_SUBTASK_RUN",
                mode: "auto",
              },
            },
          }),
        });
        const body = (await resp.json()) as { result: { content: { text: string }[] } };
        const parsed = JSON.parse(body.result.content[0]!.text) as { childThreadId: string; mode: string };
        delegatedChildId = parsed.childThreadId;
        return {
          status: "completed",
          answerText: `DELEGATED=${parsed.childThreadId} CHILD_MODE=${parsed.mode}`,
          usage: null,
          failureReason: null,
        };
      }

      if (input.promptText.includes("CHILD_SUBTASK_RUN")) {
        return { status: "completed", answerText: "Child subtask finished cleanly", usage: null, failureReason: null };
      }

      if (input.promptText.includes("<ollie_subtask_result")) {
        return { status: "completed", answerText: "Parent received child wakeup!", usage: null, failureReason: null };
      }

      return { status: "completed", answerText: "OK", usage: null, failureReason: null };
    },
    async abort() {},
    async dispose() {},
  };

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: join(homeDir, "state.db"),
    homeDir,
    autoStartReactor: true,
    approvalTimeoutMs: 5_000,
  });
  daemon.registerDriver(stubDriver);

  const server = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0, blobsDir: join(homeDir, "blobs") });
  const store = new OllieClientSyncStore("web");
  let client: OllieRpcWebSocketClient | null = null;

  try {
    const bound = await server.listen();
    client = new OllieRpcWebSocketClient({ url: bound.wsRpcUrl, store, autoReconnect: false });
    await client.connect();

    // 1. Create project with defaultExecutionMode=plan and maxExecutionMode=accept_edits
    await client.sendCommand({
      idempotencyKey: "v2-prj-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "project.create",
        projectId: "prj_v2",
        slug: "v2-repo",
        name: "V2 Repo",
        repoRootPath: repoDir,
        worktreePolicy: "isolated_worktree",
        defaultAgent: "codex",
        defaultModel: "gpt-6.1-sol",
        defaultExecutionMode: "plan",
        maxExecutionMode: "accept_edits",
      },
    });

    // 2. Create thread (inherits default plan) and run TEST_PLAN_MODE -> Write is auto-denied by ApprovalGate!
    await client.sendCommand({
      idempotencyKey: "v2-th-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId: "th_v2",
        projectId: "prj_v2",
        title: "V2 Main Thread",
        sourceSurface: "web",
        preferredAgent: "codex",
        preferredModel: "gpt-6.1-sol",
      },
    });

    await client.sendCommand({
      idempotencyKey: "v2-t1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_v2_1",
        threadId: "th_v2",
        promptText: "TEST_PLAN_MODE",
      },
    });

    await daemon.waitForIdle();
    assert.ok(observedPlanDenialReason.includes("Plan (read-only)"));

    // Verify ephemeral stream_delta rows were pruned after turn.complete while final answer & planSteps persisted!
    const remainingDeltas = daemon.store.db
      .prepare(`SELECT COUNT(*) AS cnt FROM events WHERE event_type = 'turn.stream_delta'`)
      .get() as { cnt: number };
    assert.equal(remainingDeltas.cnt, 0);

    const detail1 = await client.sendQuery<ThreadDetailView>({ type: "thread.get", threadId: "th_v2" });
    assert.equal(detail1.turns[0]?.answerText, "Part 1 Part 2");
    assert.equal(detail1.turns[0]?.planSteps?.length, 1);

    // 3. Switch mode to "auto" -> clamped by project ceiling to "accept_edits"
    await client.sendCommand({
      idempotencyKey: "v2-sw-1",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.switch_agent",
        threadId: "th_v2",
        agentId: "codex",
        modelId: "gpt-6.1-sol",
        agentMode: "auto",
      },
    });
    const detailAfterSwitch = await client.sendQuery<ThreadDetailView>({ type: "thread.get", threadId: "th_v2" });
    assert.equal(detailAfterSwitch.thread.preferredAgentMode, "accept_edits");

    // 4. Run TEST_ACCEPT_EDITS_AND_QUESTION -> in-workspace edit auto-allowed; answer pending question via RPC!
    await client.sendCommand({
      idempotencyKey: "v2-t2",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_v2_2",
        threadId: "th_v2",
        promptText: "TEST_ACCEPT_EDITS_AND_QUESTION",
      },
    });

    // Wait for pending question to arrive in client sync store, then answer it
    for (let i = 0; i < 60 && store.pendingQuestions.size === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const pendingQ = [...store.pendingQuestions.values()][0];
    assert.ok(pendingQ, "Expected pending question in sync store");
    await client.sendCommand(
      store.buildAnswerQuestionCommand({
        idempotencyKey: "v2-q-ans-1",
        questionRef: pendingQ.shortCode,
        answers: { framework: "node:test" },
        surface: "web",
      }),
    );
    await daemon.waitForIdle();
    assert.equal(observedAcceptEditDecision, "allow");
    assert.equal(observedQuestionAnswer, "node:test");

    // 5. MCP Delegation + Mode Clamping + Parent Reactive Wakeup
    await client.sendCommand({
      idempotencyKey: "v2-t3",
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "turn.submit",
        turnId: "turn_v2_3",
        threadId: "th_v2",
        promptText: "TEST_MCP_DELEGATE",
      },
    });
    // Wait for parent turn + child turn + parent reactive wakeup turn to settle
    for (let i = 0; i < 80; i++) {
      await daemon.waitForIdle();
      const d = await client.sendQuery<ThreadDetailView>({ type: "thread.get", threadId: "th_v2" });
      if (d.turns.some((t) => t.answerText.includes("Parent received child wakeup!"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(delegatedChildId, "Expected childThreadId from MCP ollie_delegate_task");
    const detailAfterDelegate = await client.sendQuery<ThreadDetailView>({ type: "thread.get", threadId: "th_v2" });
    assert.ok(detailAfterDelegate.turns.some((t) => t.answerText.includes("CHILD_MODE=accept_edits")));
    assert.ok(detailAfterDelegate.turns.some((t) => t.answerText.includes("Parent received child wakeup!")));
    assert.ok(detailAfterDelegate.childThreads?.some((c) => c.threadId === delegatedChildId));

    // 6. Full-text search (`search.threads`)
    const hits = await client.sendQuery<ThreadSearchHit[]>({ type: "search.threads", query: "Child subtask finished" });
    assert.ok(hits.some((h) => h.threadId === delegatedChildId));

    // 7. Custom ACP Agent registration & removal
    const customCfg: CustomAgentConfig = {
      agentId: "local-opencode",
      displayName: "Local OpenCode",
      protocol: "acp",
      command: ["opencode", "acp"],
    };
    await client.sendCommand(
      store.buildRegisterCustomAgentCommand({ idempotencyKey: "v2-cag-1", agent: customCfg }),
    );
    assert.ok(daemon.drivers.has("local-opencode"));
    const boot = await client.sendQuery<WorkbenchBootstrapView>({ type: "workbench.bootstrap" });
    assert.ok(boot.customAgents?.some((a) => a.agentId === "local-opencode"));
    await client.sendCommand(
      store.buildRemoveCustomAgentCommand({ idempotencyKey: "v2-cag-rm", agentId: "local-opencode" }),
    );
    assert.equal(daemon.drivers.has("local-opencode"), false);

    // 8. Account probe RPC (`account.probe`)
    await client.sendCommand(
      store.buildRegisterAccountCommand({
        idempotencyKey: "v2-acc-1",
        accountId: "acc_probe_1",
        agentId: "claude",
        label: "Claude Probe",
      }),
    );
    const probeResults = await client.sendQuery<AccountProbeResult[]>({
      type: "account.probe",
      accountId: "acc_probe_1",
    });
    assert.equal(probeResults.length, 1);
    assert.equal(probeResults[0]?.accountId, "acc_probe_1");

    // 9. Worktree status, commit, revert_file (plus path-traversal rejection)
    const wtStatus = await client.sendQuery<{ dirtyFiles: number }>({
      type: "worktree.status",
      threadId: "th_v2",
    });
    assert.equal(typeof wtStatus.dirtyFiles, "number");

    const wtRecord = daemon.store.listWorktrees().find((w) => w.threadId === "th_v2");
    assert.ok(wtRecord, "Expected isolated worktree for th_v2");
    await writeFile(join(wtRecord.path, "README.md"), "# Modified\n", "utf8");

    // Revert file back to original
    await client.sendCommand(
      store.buildWorktreeRevertFileCommand({
        idempotencyKey: "v2-wt-rev",
        threadId: "th_v2",
        filePath: "README.md",
      }),
    );
    const revertedContent = await readFile(join(wtRecord.path, "README.md"), "utf8");
    assert.equal(revertedContent, "# Demo\n");

    // Path traversal must fail closed
    await assert.rejects(() =>
      client!.sendCommand(
        store.buildWorktreeRevertFileCommand({
          idempotencyKey: "v2-wt-rev-bad",
          threadId: "th_v2",
          filePath: "../outside.txt",
        }),
      ),
    );
  } finally {
    client?.disconnect();
    await server.close();
    daemon.close();
    await rm(root, { recursive: true, force: true });
  }
});

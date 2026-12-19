import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentDriver } from "@ollie/agent-sdk";
import { OllieClientSyncStore } from "../../../packages/client/src/index.ts";
import type {
  AccountProbeResult,
  RpcServerFrame,
  ThreadDetailView,
  ThreadSearchHit,
  WorkbenchBootstrapView,
  WorktreeStatusView,
} from "@ollie/contracts";
import { deriveApprovalAllowPattern, matchesApprovalAllowlist } from "@ollie/core";
import { OllieDaemon } from "../src/index.ts";

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ollied-enh-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Ollie Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "ollie@example.com"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "index.ts"), "export const value = 'orig';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function sendSyncRpc(daemon: OllieDaemon, frame: Parameters<OllieDaemon["handleRpcFrame"]>[0]): Promise<RpcServerFrame> {
  return new Promise((resolve) => {
    daemon.handleRpcFrame(frame, (res) => {
      if (res.type === "res") resolve(res);
    });
  });
}

test("OllieDaemon syncs thread.worktree_bound, executes worktree landing RPCs, full-text search, session approval allowlist, and BYOS account.probe", async () => {
  const repoDir = initTempGitRepo();
  const homeDir = mkdtempSync(join(tmpdir(), "ollied-enh-home-"));

  const permissionRequestsSeen: string[] = [];
  const mockDriver: AgentDriver = {
    manifest: {
      id: "codex",
      displayName: "Codex Mock",
      command: ["codex"],
      protocol: "app-server",
      capabilities: {
        streaming: true,
        steer: true,
        resume: true,
        contextInjection: "native",
        permissionHook: "native",
      },
      envAllowlist: ["PATH"],
    },
    async detectInstallation() {
      return { installed: true, binaryPath: "/usr/bin/codex", version: "1.0.0" };
    },
    async ensureSession() {
      return "sess_enh_1";
    },
    async runTurn(_sessionRef, turnInput, _blocks, callbacks) {
      // Request permission twice for matching pnpm test commands
      const p1 = await callbacks.requestPermission({
        toolName: "bash",
        targetSummary: "pnpm test --filter core",
        riskDetail: { command: "pnpm test --filter core" },
      });
      permissionRequestsSeen.push(`p1:${p1.decision}`);

      const p2 = await callbacks.requestPermission({
        toolName: "bash",
        targetSummary: "pnpm test --filter web",
        riskDetail: { command: "pnpm test --filter web" },
      });
      permissionRequestsSeen.push(`p2:${p2.decision}`);

      return {
        status: "completed",
        answerText: `Completed ${turnInput.promptText} with 并发修复检查`,
        usage: {
          inputTokens: 100,
          cachedInputTokens: 20,
          outputTokens: 40,
          contextWindow: 128_000,
          durationMs: 120,
        },
      };
    },
    async closeSession() {},
  };

  const daemon = new OllieDaemon(
    { mode: "local_solo", databasePath: ":memory:", homeDir, autoStartReactor: false },
    { drivers: new Map([["codex", mockDriver]]) },
  );
  const clientStore = new OllieClientSyncStore("web");
  daemon.subscribe((env) => clientStore.applyServerFrame({ type: "evt", envelope: env }));

  try {
    const now = new Date().toISOString();
    // 1. Create project & thread
    await sendSyncRpc(daemon, {
      type: "cmd",
      requestId: "r-prj",
      envelope: {
        idempotencyKey: "idem-prj-1",
        actorUserId: "",
        issuedAt: now,
        command: {
          type: "project.create",
          projectId: "prj_enh",
          slug: "enh-repo",
          name: "Enh Repo",
          repoRootPath: repoDir,
          worktreePolicy: "isolated_worktree",
          defaultAgent: "codex",
          defaultModel: "default",
        },
      },
    });
    await sendSyncRpc(daemon, {
      type: "cmd",
      requestId: "r-th",
      envelope: {
        idempotencyKey: "idem-th-1",
        actorUserId: "",
        issuedAt: now,
        command: {
          type: "thread.create",
          threadId: "th_enh_1",
          projectId: "prj_enh",
          title: "Token Race Investigation",
          sourceSurface: "web",
        },
      },
    });

    // 2. Submit turn; driver triggers first approval -> decide with rememberForSession: true -> second matching command auto-allows!
    await sendSyncRpc(daemon, {
      type: "cmd",
      requestId: "r-turn",
      envelope: {
        idempotencyKey: "idem-turn-1",
        actorUserId: "",
        issuedAt: now,
        command: {
          type: "turn.submit",
          turnId: "turn_enh_1",
          threadId: "th_enh_1",
          promptText: "Fix refresh mutex race",
        },
      },
    });

    await daemon.pumpReactor();
    // Wait until worktree setup + pre-snapshot completes and first approval arrives
    for (let i = 0; i < 120 && clientStore.pendingApprovals.size === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(clientStore.pendingApprovals.size, 1);
    const pendingApr = [...clientStore.pendingApprovals.values()][0]!;

    await sendSyncRpc(daemon, {
      type: "cmd",
      requestId: "r-apr-dec",
      envelope: {
        idempotencyKey: "idem-apr-remember",
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command: {
          type: "approval.decide",
          approvalRef: pendingApr.shortCode,
          threadId: "th_enh_1",
          decision: "allowed",
          surface: "web",
          rememberForSession: true,
        },
      },
    });

    await daemon.waitForIdle();

    // Both permissions allowed (second one automatically via session allowlist!)
    assert.deepEqual(permissionRequestsSeen, ["p1:allow", "p2:allow"]);
    const updatedThread = clientStore.threads.get("th_enh_1")!;
    assert.ok(updatedThread.approvalAllowlist?.includes("bash:pnpm test*"));
    assert.equal(deriveApprovalAllowPattern("bash", "pnpm test --filter core"), "bash:pnpm test*");
    assert.ok(matchesApprovalAllowlist(updatedThread.approvalAllowlist, "bash", "pnpm test --filter web"));

    // 3. Worktree was auto-bound and broadcast via thread.worktree_bound!
    const boundWt = clientStore.getThreadWorktree("th_enh_1");
    assert.ok(boundWt);
    assert.ok(boundWt.branchName.startsWith("ollie/"));

    // Bootstrap & thread.get both expose worktree records
    const bootRes = await sendSyncRpc(daemon, {
      type: "qry",
      requestId: "q-boot",
      query: { type: "workbench.bootstrap" },
    });
    assert.equal(bootRes.type === "res" && bootRes.ok, true);
    const bootData = (bootRes as Extract<RpcServerFrame, { type: "res"; ok: true }>).data as WorkbenchBootstrapView;
    assert.equal(bootData.worktrees?.length, 1);

    const detailRes = await sendSyncRpc(daemon, {
      type: "qry",
      requestId: "q-det",
      query: { type: "thread.get", threadId: "th_enh_1" },
    });
    const detailData = (detailRes as Extract<RpcServerFrame, { type: "res"; ok: true }>).data as ThreadDetailView;
    assert.equal(detailData.worktree?.worktreeId, boundWt.worktreeId);

    // 4. Modify file in isolated worktree -> query worktree.status -> apply_to_main -> commit -> merge
    writeFileSync(join(boundWt.path, "index.ts"), "export const value = 'patched';\n", "utf8");
    const wtStatusRes = await sendSyncRpc(daemon, {
      type: "qry",
      requestId: "q-wt-st",
      query: { type: "worktree.status", threadId: "th_enh_1" },
    });
    const wtStatus = (wtStatusRes as Extract<RpcServerFrame, { type: "res"; ok: true }>).data as WorktreeStatusView;
    assert.equal(wtStatus.dirtyFiles, 1);
    assert.equal(wtStatus.hasChanges, true);

    const applyRes = await sendSyncRpc(daemon, {
      type: "cmd",
      requestId: "c-wt-apply",
      envelope: {
        idempotencyKey: "idem-wt-apply",
        actorUserId: "",
        issuedAt: "2026-12-20T01:01:00Z",
        command: { type: "worktree.apply_to_main", threadId: "th_enh_1" },
      },
    });
    assert.equal(applyRes.type === "res" && applyRes.ok, true);
    assert.equal(readFileSync(join(repoDir, "index.ts"), "utf8"), "export const value = 'patched';\n");

    // 5. Full-text search across title, English prompt, and Chinese answer
    const searchRes = await sendSyncRpc(daemon, {
      type: "qry",
      requestId: "q-search",
      query: { type: "search.threads", query: "并发修复" },
    });
    const hits = (searchRes as Extract<RpcServerFrame, { type: "res"; ok: true }>).data as ThreadSearchHit[];
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.threadId, "th_enh_1");
    assert.equal(hits[0]?.matchedIn, "answer");

    // 6. BYOS account.probe detects empty vs populated isolated HOME
    await sendSyncRpc(daemon, {
      type: "cmd",
      requestId: "c-acc-1",
      envelope: {
        idempotencyKey: "idem-acc-1",
        actorUserId: "",
        issuedAt: "2026-12-20T01:02:00Z",
        command: {
          type: "account.register",
          accountId: "acc_codex_probe",
          agentId: "codex",
          label: "Codex Probe",
        },
      },
    });

    const probe1Res = await sendSyncRpc(daemon, {
      type: "qry",
      requestId: "q-probe-1",
      query: { type: "account.probe", accountId: "acc_codex_probe" },
    });
    const probe1 = (probe1Res as Extract<RpcServerFrame, { type: "res"; ok: true }>).data as AccountProbeResult[];
    assert.equal(probe1.length, 1);
    assert.equal(probe1[0]?.authenticated, false);

    // Populate credential file in isolated HOME and re-probe
    const accHome = daemon.state.accounts.get("acc_codex_probe")!.isolatedHomePath;
    mkdirSync(join(accHome, ".codex"), { recursive: true });
    writeFileSync(join(accHome, ".codex", "auth.json"), '{"token":"ok"}\n', "utf8");

    const probe2Res = await sendSyncRpc(daemon, {
      type: "qry",
      requestId: "q-probe-2",
      query: { type: "account.probe", accountId: "acc_codex_probe" },
    });
    const probe2 = (probe2Res as Extract<RpcServerFrame, { type: "res"; ok: true }>).data as AccountProbeResult[];
    assert.equal(probe2[0]?.authenticated, true);
  } finally {
    daemon.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type {
  AgentDriver,
  AgentEventSink,
  AgentTurnInput,
  AgentTurnOutcome,
  ContextHandoffBlock,
} from "@ollie/agent-sdk";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import type { AgentId, OllieCommand } from "@ollie/contracts";
import { DEFAULT_MAX_RECOVERY_AGE_MS, LocalGitWorkspaceEngine } from "@ollie/workspace";
import { OllieDaemon } from "../src/index.ts";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "ollie-test@local"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Ollie Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "index.ts"), "export const version = 1;\n", "utf8");
  await execFileAsync("git", ["add", "index.ts"], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir });
}

function sendCommand(daemon: OllieDaemon, idempotencyKey: string, command: OllieCommand): void {
  let failed: string | null = null;
  daemon.handleRpcFrame(
    {
      type: "cmd",
      requestId: `req-${idempotencyKey}`,
      envelope: {
        idempotencyKey,
        actorUserId: "",
        issuedAt: new Date().toISOString(),
        command,
      },
    },
    (frame) => {
      if (frame.type === "res" && !frame.ok) {
        failed = `${frame.error?.code}: ${frame.error?.message}`;
      }
    },
  );
  assert.equal(failed, null, `Command ${command.type} failed: ${failed}`);
}

function createStubDriver(
  id: AgentId,
  handlers: {
    ensureSession?: AgentDriver["ensureSession"];
    runTurn: (
      sessionRef: string,
      input: AgentTurnInput,
      contextBlocks: readonly ContextHandoffBlock[],
      sink: AgentEventSink,
    ) => Promise<AgentTurnOutcome>;
  },
): AgentDriver {
  const baseManifest =
    BUILTIN_AGENT_MANIFESTS[id as keyof typeof BUILTIN_AGENT_MANIFESTS] ??
    BUILTIN_AGENT_MANIFESTS.codex;
  return {
    manifest: { ...baseManifest, id },
    async detectInstallation() {
      return { installed: true, binaryPath: `/usr/bin/${id}`, version: "stub" };
    },
    ensureSession:
      handlers.ensureSession ??
      (async (existing, opts) => existing ?? `sess_${id}_${opts.threadId}`),
    runTurn: handlers.runTurn,
    async abort() {},
    async dispose() {},
  };
}

test("thread.delete atomically enqueues git_snapshot cleanup_worktree, removes worktree/branch/orphan refs, marks worktree cleaned, and preserves active threads & user refs", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-gc-delete-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await initTempGitRepo(repoDir);
  await execFileAsync("git", ["branch", "feature/keep-branch"], { cwd: repoDir });
  await execFileAsync("git", ["tag", "v1.0.0"], { cwd: repoDir });

  const workspacesByThread = new Map<string, string>();
  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });

  daemon.registerDriver(
    createStubDriver("codex", {
      async ensureSession(_existing, opts) {
        workspacesByThread.set(opts.threadId, opts.workspaceRoot);
        return `sess_${opts.threadId}`;
      },
      async runTurn(_sessionRef, input) {
        const ws = [...workspacesByThread.values()].at(-1)!;
        await writeFile(join(ws, `${input.turnId}.txt`), `created by ${input.turnId}\n`, "utf8");
        return {
          status: "completed",
          answerText: `Finished ${input.turnId}`,
          usage: null,
          failureReason: null,
        };
      },
    }),
  );

  try {
    sendCommand(daemon, "gc-prj", {
      type: "project.create",
      projectId: "prj_iso",
      slug: "iso-repo",
      name: "Isolated Repo",
      repoRootPath: repoDir,
      worktreePolicy: "isolated_worktree",
      defaultAgent: "codex",
      defaultModel: "gpt-5.4",
    });

    sendCommand(daemon, "gc-th-keep", {
      type: "thread.create",
      threadId: "th_keep_wt",
      projectId: "prj_iso",
      title: "Keep Thread",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCommand(daemon, "gc-th-del", {
      type: "thread.create",
      threadId: "th_del_wt",
      projectId: "prj_iso",
      title: "Delete Thread",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });

    // Execute one turn in each thread to provision isolated worktrees + hidden snapshot refs
    sendCommand(daemon, "gc-turn-keep", {
      type: "turn.submit",
      turnId: "turn_keep_1",
      threadId: "th_keep_wt",
      promptText: "Edit keep worktree",
    });
    await daemon.pumpReactor(1);
    await daemon.waitForIdle();

    sendCommand(daemon, "gc-turn-del", {
      type: "turn.submit",
      turnId: "turn_del_1",
      threadId: "th_del_wt",
      promptText: "Edit disposable worktree",
    });
    await daemon.pumpReactor(1);
    await daemon.waitForIdle();

    const keepWt = daemon.store.listWorktrees().find((w) => w.threadId === "th_keep_wt");
    const delWt = daemon.store.listWorktrees().find((w) => w.threadId === "th_del_wt");
    assert.ok(keepWt && delWt);
    assert.notEqual(keepWt.path, delWt.path);
    await access(keepWt.path);
    await access(delWt.path);

    // Verify both threads have hidden refs before deletion
    const engine = new LocalGitWorkspaceEngine();
    const refsBefore = await engine.listHiddenRefs(repoDir, "refs/ollie/threads/");
    assert.ok(refsBefore.some((r) => r.refName.startsWith("refs/ollie/threads/th_keep_wt/")));
    assert.ok(refsBefore.some((r) => r.refName.startsWith("refs/ollie/threads/th_del_wt/")));

    // Delete th_del_wt -> cleanup_worktree job MUST be enqueued atomically in SQLite
    sendCommand(daemon, "gc-del-cmd", {
      type: "thread.delete",
      threadId: "th_del_wt",
    });

    const pendingGitJobs = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "git_snapshot");
    assert.equal(pendingGitJobs.length, 1);
    assert.equal(pendingGitJobs[0]?.payload.action, "cleanup_worktree");
    assert.equal(pendingGitJobs[0]?.payload.worktreeId, delWt.worktreeId);
    assert.equal(pendingGitJobs[0]?.concurrencyKey, `worktree:${delWt.worktreeId}`);

    // Pump reactor to run git_snapshot cleanup_worktree
    const launched = await daemon.pumpReactor(2);
    assert.equal(launched, 1);
    await daemon.waitForIdle();

    // Deleted worktree directory & branch are gone; SQLite record is marked cleaned
    await assert.rejects(() => access(delWt.path), "deleted thread worktree directory must be removed");
    const { stdout: wtList } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
    });
    assert.equal(wtList.includes(delWt.path), false);
    assert.equal(wtList.includes(keepWt.path), true);

    const { stdout: branches } = await execFileAsync("git", ["branch", "--list"], { cwd: repoDir });
    assert.equal(branches.includes(delWt.branchName), false);
    assert.equal(branches.includes(keepWt.branchName), true);
    assert.equal(branches.includes("feature/keep-branch"), true);
    assert.equal(branches.includes("main"), true);

    const { stdout: tags } = await execFileAsync("git", ["tag", "--list"], { cwd: repoDir });
    assert.equal(tags.includes("v1.0.0"), true);

    const updatedDelWt = daemon.store.listWorktrees().find((w) => w.worktreeId === delWt.worktreeId);
    assert.equal(updatedDelWt?.status, "cleaned");
    assert.equal(updatedDelWt?.threadId, null);

    // Orphan refs for th_del_wt were pruned while th_keep_wt refs remain intact
    const refsAfter = await engine.listHiddenRefs(repoDir, "refs/ollie/threads/");
    assert.equal(
      refsAfter.some((r) => r.refName.startsWith("refs/ollie/threads/th_del_wt/")),
      false,
    );
    assert.equal(
      refsAfter.some((r) => r.refName.startsWith("refs/ollie/threads/th_keep_wt/")),
      true,
    );
  } finally {
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("OllieDaemon startup enqueues deduplicated gc_orphan_refs for bound Git projects and cleans orphan thread & expired recovery refs", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-gc-startup-"));
  const homeDir = join(workDir, "home");
  const repoDir = join(workDir, "repo");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await initTempGitRepo(repoDir);
  await execFileAsync("git", ["branch", "feature/keep"], { cwd: repoDir });

  const engine = new LocalGitWorkspaceEngine();
  const initial = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });

  try {
    sendCommand(initial, "st-prj", {
      type: "project.create",
      projectId: "prj_gc",
      slug: "gc-repo",
      name: "GC Repo",
      repoRootPath: repoDir,
      worktreePolicy: "shared_in_place",
      defaultAgent: "codex",
      defaultModel: "gpt-5.4",
    });
    sendCommand(initial, "st-th-alive", {
      type: "thread.create",
      threadId: "th_alive",
      projectId: "prj_gc",
      title: "Alive Thread",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });

    // Seed active thread ref, ghost orphan thread ref, expired recovery ref, and fresh recovery ref
    const aliveSnap = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_alive",
      turnSeq: 1,
      phase: "post",
    });
    const ghostSnap = await engine.captureHiddenSnapshot({
      workspacePath: repoDir,
      threadId: "th_ghost_deleted",
      turnSeq: 1,
      phase: "post",
    });
    const oldTag = String(Date.now() - (DEFAULT_MAX_RECOVERY_AGE_MS + 2 * 24 * 60 * 60 * 1000));
    const freshTag = String(Date.now());
    const expiredRecovery = await engine.rollbackToRef({
      workspacePath: repoDir,
      targetRef: aliveSnap.refName,
      recoveryTag: oldTag,
    });
    const freshRecovery = await engine.rollbackToRef({
      workspacePath: repoDir,
      targetRef: aliveSnap.refName,
      recoveryTag: freshTag,
    });

    initial.close();

    // First restart -> enqueues 1 deduplicated gc_orphan_refs job
    const restarted1 = new OllieDaemon({
      mode: "local_solo",
      databasePath: dbPath,
      homeDir,
      autoStartReactor: false,
    });
    const pending1 = restarted1.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "git_snapshot" && j.payload.action === "gc_orphan_refs");
    assert.equal(pending1.length, 1);
    restarted1.close();

    // Second restart before running -> still deduplicated to 1 pending job!
    const restarted2 = new OllieDaemon({
      mode: "local_solo",
      databasePath: dbPath,
      homeDir,
      autoStartReactor: false,
    });
    try {
      const pending2 = restarted2.store
        .listReactorJobs("pending")
        .filter((j) => j.queueKind === "git_snapshot" && j.payload.action === "gc_orphan_refs");
      assert.equal(pending2.length, 1);

      const launched = await restarted2.pumpReactor(4);
      assert.equal(launched, 1);
      await restarted2.waitForIdle();

      const remaining = (await engine.listHiddenRefs(repoDir)).map((r) => r.refName);
      assert.equal(remaining.includes(aliveSnap.refName), true);
      assert.equal(remaining.includes(freshRecovery.recoveryRef), true);
      assert.equal(remaining.includes(ghostSnap.refName), false);
      assert.equal(remaining.includes(expiredRecovery.recoveryRef), false);

      const { stdout: branches } = await execFileAsync("git", ["branch", "--list"], {
        cwd: repoDir,
      });
      assert.equal(branches.includes("feature/keep"), true);
      assert.equal(branches.includes("main"), true);
    } finally {
      restarted2.close();
    }
  } finally {
    initial.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("shared_in_place serializes cross-thread agent_run jobs on worktree:<resolvedPath> while isolated_worktree and Scratch threads run in full parallel", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-mutex-parallel-"));
  const homeDir = join(workDir, "home");
  const sharedRepoDir = join(workDir, "shared-repo");
  const isoRepoDir = join(workDir, "iso-repo");
  const dbPath = join(homeDir, "state", "ollie.db");
  await mkdir(join(homeDir, "state"), { recursive: true });
  await initTempGitRepo(sharedRepoDir);
  await initTempGitRepo(isoRepoDir);

  let sharedActive = 0;
  let sharedMaxConcurrent = 0;
  const sharedOrder: string[] = [];
  const sharedReleases = new Map<string, () => void>();
  const sharedEntered = new Map<string, () => void>();
  const waitSharedEntered = (turnId: string) =>
    new Promise<void>((res) => sharedEntered.set(turnId, res));

  let isoActive = 0;
  let isoMaxConcurrent = 0;
  const isoWorkspaces = new Map<string, string>();
  let releaseBothIso: (() => void) | null = null;
  const bothIsoEntered = new Promise<void>((res) => {
    releaseBothIso = res;
  });

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });

  daemon.registerDriver(
    createStubDriver("codex", {
      async ensureSession(_existing, opts) {
        if (opts.threadId.startsWith("th_iso_")) {
          isoWorkspaces.set(opts.threadId, opts.workspaceRoot);
        }
        return `sess_${opts.threadId}`;
      },
      async runTurn(_sessionRef, input) {
        if (input.turnId.startsWith("turn_shared_")) {
          sharedActive += 1;
          sharedMaxConcurrent = Math.max(sharedMaxConcurrent, sharedActive);
          sharedOrder.push(`start:${input.turnId}`);
          sharedEntered.get(input.turnId)?.();
          await new Promise<void>((res) => sharedReleases.set(input.turnId, res));
          sharedOrder.push(`end:${input.turnId}`);
          sharedActive -= 1;
          return {
            status: "completed",
            answerText: `Shared done ${input.turnId}`,
            usage: null,
            failureReason: null,
          };
        }

        if (input.turnId.startsWith("turn_iso_") || input.turnId === "turn_scratch_1") {
          isoActive += 1;
          isoMaxConcurrent = Math.max(isoMaxConcurrent, isoActive);
          if (isoActive >= 3) {
            releaseBothIso?.();
          }
          // Barrier: ONLY resolves once all 3 (2 isolated_worktree + 1 scratch) execute concurrently!
          await Promise.race([
            bothIsoEntered,
            new Promise<never>((_, rej) =>
              setTimeout(() => rej(new Error("Expected concurrent execution for isolated/scratch threads")), 5000),
            ),
          ]);
          isoActive -= 1;
          return {
            status: "completed",
            answerText: `Parallel done ${input.turnId}`,
            usage: null,
            failureReason: null,
          };
        }

        return { status: "completed", answerText: "ok", usage: null, failureReason: null };
      },
    }),
  );

  try {
    // 1. shared_in_place project with two threads -> MUST serialize on worktree:<resolvedPath>
    sendCommand(daemon, "m-prj-shared", {
      type: "project.create",
      projectId: "prj_shared",
      slug: "shared-repo",
      name: "Shared Repo",
      repoRootPath: `${sharedRepoDir}/`,
      worktreePolicy: "shared_in_place",
      defaultAgent: "codex",
      defaultModel: "gpt-5.4",
    });
    sendCommand(daemon, "m-th-s1", {
      type: "thread.create",
      threadId: "th_shared_1",
      projectId: "prj_shared",
      title: "Shared 1",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCommand(daemon, "m-th-s2", {
      type: "thread.create",
      threadId: "th_shared_2",
      projectId: "prj_shared",
      title: "Shared 2",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });

    sendCommand(daemon, "m-turn-s1", {
      type: "turn.submit",
      turnId: "turn_shared_1",
      threadId: "th_shared_1",
      promptText: "First in-place edit",
    });
    sendCommand(daemon, "m-turn-s2", {
      type: "turn.submit",
      turnId: "turn_shared_2",
      threadId: "th_shared_2",
      promptText: "Second in-place edit",
    });

    const expectedSharedKey = `worktree:${resolve(sharedRepoDir)}`;
    const sharedJobs = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "agent_run");
    assert.equal(sharedJobs.length, 2);
    assert.equal(sharedJobs[0]?.concurrencyKey, expectedSharedKey);
    assert.equal(sharedJobs[1]?.concurrencyKey, expectedSharedKey);

    const s1Entered = waitSharedEntered("turn_shared_1");
    const launchedFirst = await daemon.pumpReactor(4);
    assert.equal(launchedFirst, 1, "shared_in_place mutex must lease only 1 job at a time");
    await s1Entered;

    // Pumping again while turn_shared_1 is still running MUST NOT lease turn_shared_2
    const launchedWhileBusy = await daemon.pumpReactor(4);
    assert.equal(launchedWhileBusy, 0);
    assert.equal(sharedMaxConcurrent, 1);

    // Release turn_shared_1 -> completes -> turn_shared_2 can now run
    sharedReleases.get("turn_shared_1")?.();
    await daemon.waitForIdle();

    const s2Entered = waitSharedEntered("turn_shared_2");
    const launchedSecond = await daemon.pumpReactor(4);
    assert.equal(launchedSecond, 1);
    await s2Entered;
    sharedReleases.get("turn_shared_2")?.();
    await daemon.waitForIdle();

    assert.equal(sharedMaxConcurrent, 1);
    assert.deepEqual(sharedOrder, [
      "start:turn_shared_1",
      "end:turn_shared_1",
      "start:turn_shared_2",
      "end:turn_shared_2",
    ]);

    // 2. isolated_worktree project (2 threads) + Scratch thread -> MUST run fully in parallel!
    sendCommand(daemon, "m-prj-iso", {
      type: "project.create",
      projectId: "prj_iso_par",
      slug: "iso-par-repo",
      name: "Isolated Parallel Repo",
      repoRootPath: isoRepoDir,
      worktreePolicy: "isolated_worktree",
      defaultAgent: "codex",
      defaultModel: "gpt-5.4",
    });
    sendCommand(daemon, "m-th-i1", {
      type: "thread.create",
      threadId: "th_iso_1",
      projectId: "prj_iso_par",
      title: "Iso 1",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCommand(daemon, "m-th-i2", {
      type: "thread.create",
      threadId: "th_iso_2",
      projectId: "prj_iso_par",
      title: "Iso 2",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });
    sendCommand(daemon, "m-th-scr", {
      type: "thread.create",
      threadId: "th_scratch_par",
      projectId: null,
      title: "Scratch",
      sourceSurface: "web",
      preferredAgent: "codex",
      preferredModel: "gpt-5.4",
    });

    sendCommand(daemon, "m-turn-i1", {
      type: "turn.submit",
      turnId: "turn_iso_1",
      threadId: "th_iso_1",
      promptText: "Iso parallel 1",
    });
    sendCommand(daemon, "m-turn-i2", {
      type: "turn.submit",
      turnId: "turn_iso_2",
      threadId: "th_iso_2",
      promptText: "Iso parallel 2",
    });
    sendCommand(daemon, "m-turn-scr", {
      type: "turn.submit",
      turnId: "turn_scratch_1",
      threadId: "th_scratch_par",
      promptText: "Scratch parallel",
    });

    const parallelJobs = daemon.store
      .listReactorJobs("pending")
      .filter((j) => j.queueKind === "agent_run");
    assert.deepEqual(
      parallelJobs.map((j) => j.concurrencyKey).sort(),
      ["thread:th_iso_1", "thread:th_iso_2", "thread:th_scratch_par"],
    );

    const launchedParallel = await daemon.pumpReactor(4);
    assert.equal(launchedParallel, 3, "isolated_worktree and Scratch threads must launch in parallel");
    await daemon.waitForIdle();

    assert.equal(isoMaxConcurrent, 3);
    assert.ok(isoWorkspaces.get("th_iso_1"));
    assert.ok(isoWorkspaces.get("th_iso_2"));
    assert.notEqual(isoWorkspaces.get("th_iso_1"), isoWorkspaces.get("th_iso_2"));
  } finally {
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

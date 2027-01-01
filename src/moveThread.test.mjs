import assert from "node:assert/strict";
import test from "node:test";
import { deferred, registerTestModules, settle } from "../scripts/test-support.mjs";
import fixtures from "./ipc/fixtures.json" with { type: "json" };

registerTestModules();

const { createOllieStore } = await import("./ipc/store/create.ts");
const { queueContextChanged } = await import("./ipc/store/shared.ts");
const { previewBackend } = await import("./ipc/preview.ts");

function makeProject(overrides = {}) {
  return {
    ...structuredClone(fixtures.project),
    ...overrides,
  };
}

function makeThread(overrides = {}) {
  return {
    ...structuredClone(fixtures.thread),
    ...overrides,
  };
}

function makeStoreFixture(bootstrapPatch = {}, apiOverrides = {}) {
  const calls = [];
  const listeners = new Set();
  const baseBootstrap = {
    ...structuredClone(fixtures.bootstrap),
    ...bootstrapPatch,
  };

  const methods = {
    isTauriRuntime: () => false,
    subscribeEngineEvents: async (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bootstrapState: async () => structuredClone(baseBootstrap),
    listPendingMessages: async () => [],
    listTurnsPage: async () => [],
    getThreadDiffCount: async () => 0,
    runAgentDoctor: async () => [
      {
        agentId: "codex",
        displayName: "Codex",
        protocol: "codex-app-server",
        custom: false,
        installed: true,
        binaryPath: null,
        version: null,
        models: [],
        modelsLive: false,
        supportedEfforts: [],
        supportedSpeeds: [],
        error: null,
      },
    ],
    getComputerControlStatus: async () => structuredClone(fixtures.control),
    mutateMessageQueue: async () => {},
    moveThread: async (threadId, targetProjectId, _keepWorkspaces = true) => {
      const state = store.getState();
      const th = state.threads.find((item) => item.threadId === threadId);
      if (!th) throw new Error("Thread not found");
      return {
        ...th,
        projectId: targetProjectId,
        archived: false,
        status: th.status === "archived" ? "idle" : th.status,
        historyEpoch: th.historyEpoch + 1,
        nativeSessionId: null,
        nativeSessionAgentId: null,
        worktreePath: null,
        worktreeBranch: null,
        updatedAt: new Date(Date.parse(th.updatedAt) + 1000).toISOString(),
      };
    },
    ...apiOverrides,
  };

  const api = new Proxy(methods, {
    get(target, name) {
      return (...args) => {
        calls.push([name, ...args]);
        if (!(name in target)) {
          throw new Error(`Unexpected mock command: ${String(name)}`);
        }
        return target[name](...args);
      };
    },
  });

  const store = createOllieStore({
    api,
    getLlmConfig: async () => structuredClone(fixtures.llm),
  });
  return {
    store,
    calls,
    emit: (event) => listeners.forEach((listener) => listener(event)),
  };
}

test("moving a background thread preserves active thread focus, tab, and diff drawer", async (t) => {
  const projA = makeProject({ projectId: "proj_a", name: "Alpha" });
  const projB = makeProject({ projectId: "proj_b", name: "Beta" });
  const active = makeThread({ threadId: "thr_active", projectId: "proj_a", title: "Active" });
  const bg = makeThread({ threadId: "thr_bg", projectId: "proj_a", title: "Background" });

  const f = makeStoreFixture({ projects: [projA, projB], threads: [active, bg] });
  t.after(() => f.store.dispose());
  await f.store.actions.init();

  f.store.actions.selectThread("thr_active", { tab: "diff" });
  f.store.actions.setDiffCount("thr_bg", 4, { additions: 10, deletions: 2 });

  const moved = await f.store.actions.moveThread("thr_bg", "proj_b", false);
  assert.ok(moved);
  assert.equal(moved.projectId, "proj_b");

  const s = f.store.getState();
  assert.equal(s.activeThreadId, "thr_active");
  assert.equal(s.activeTab, "diff");
  assert.equal(s.diffCountByThread["thr_bg"], undefined);
  assert.equal(s.diffStatsByThread["thr_bg"], undefined);
  assert.deepEqual(s.lastMovedTarget, { projectId: "proj_b", seq: 1 });
});

test("moving the active thread resets diff/workbench tabs and closes diff drawer", async (t) => {
  const projA = makeProject({ projectId: "proj_a", name: "Alpha" });
  const projB = makeProject({ projectId: "proj_b", name: "Beta" });
  const active = makeThread({ threadId: "thr_active", projectId: "proj_a", title: "Active" });

  const f = makeStoreFixture({ projects: [projA, projB], threads: [active] });
  t.after(() => f.store.dispose());
  await f.store.actions.init();

  // Case 1: activeTab = "workbench" -> move to another project -> falls back to "chat"
  f.store.actions.selectThread("thr_active", { tab: "chat" });
  f.store.actions.openWorkbench("files");
  assert.equal(f.store.getState().activeTab, "workbench");

  await f.store.actions.moveThread("thr_active", "proj_b", true);
  assert.equal(f.store.getState().activeThreadId, "thr_active");
  assert.equal(f.store.getState().activeTab, "chat");
  assert.equal(f.store.getState().diffDrawerOpen, false);

  // Case 2: diffDrawerOpen = true -> move to Direct Chat -> drawer closed
  f.store.actions.toggleDiffDrawer(true);
  assert.equal(f.store.getState().diffDrawerOpen, true);

  await f.store.actions.moveThread("thr_active", null, true);
  assert.equal(f.store.getState().activeTab, "chat");
  assert.equal(f.store.getState().diffDrawerOpen, false);
  assert.equal(f.store.getState().lastMovedTarget?.projectId, null);
});

test("batch move toast Undo restores each thread to its distinct previous projectId with keepWorkspaces=true", async (t) => {
  const projA = makeProject({ projectId: "proj_a", name: "Alpha" });
  const projB = makeProject({ projectId: "proj_b", name: "Beta" });
  const thrDirect = makeThread({ threadId: "thr_direct", projectId: null, title: "Direct" });
  const thrA = makeThread({ threadId: "thr_a", projectId: "proj_a", title: "From A" });

  const f = makeStoreFixture({ projects: [projA, projB], threads: [thrDirect, thrA] });
  t.after(() => f.store.dispose());
  await f.store.actions.init();

  const res = await f.store.actions.moveThreads(["thr_direct", "thr_a"], "proj_b", false);
  assert.equal(res.moved.length, 2);
  assert.equal(res.failed.length, 0);

  const toast = f.store.getState().toasts.at(-1);
  assert.ok(toast?.action, "Expected toast with Undo action");
  assert.equal(toast.placement, "top-center");

  // Trigger Undo twice to verify idempotency guard
  toast.action.onClick();
  toast.action.onClick();
  await settle();
  assert.equal(f.store.getState().toasts.at(-1)?.placement, "top-center");

  const moveCalls = f.calls.filter(([name]) => name === "moveThread");
  assert.equal(moveCalls.length, 4);
  assert.deepEqual(moveCalls[0], ["moveThread", "thr_direct", "proj_b", false]);
  assert.deepEqual(moveCalls[1], ["moveThread", "thr_a", "proj_b", false]);
  assert.deepEqual(moveCalls[2], ["moveThread", "thr_direct", null, true]);
  assert.deepEqual(moveCalls[3], ["moveThread", "thr_a", "proj_a", true]);

  const byId = new Map(f.store.getState().threads.map((th) => [th.threadId, th]));
  assert.equal(byId.get("thr_direct")?.projectId, null);
  assert.equal(byId.get("thr_a")?.projectId, "proj_a");
});

test("moveThread awaits pending threadUpdates, pauses/flushes queue, and triggers queueContextChanged", async (t) => {
  const projA = makeProject({ projectId: "proj_a", name: "Alpha" });
  const projB = makeProject({ projectId: "proj_b", name: "Beta" });
  const thr = makeThread({ threadId: "thr_q", projectId: "proj_a", title: "Queued", historyEpoch: 1 });
  const pendingUpdate = deferred();
  const order = [];

  const f = makeStoreFixture(
    { projects: [projA, projB], threads: [thr] },
    {
      updateThread: async (input) => {
        order.push("updateThread:start");
        await pendingUpdate.promise;
        order.push("updateThread:done");
        return { ...thr, title: input.title ?? thr.title, updatedAt: new Date(Date.parse(thr.updatedAt) + 500).toISOString() };
      },
      moveThread: async (threadId, targetProjectId) => {
        order.push("moveThread");
        const cur = f.store.getState().threads.find((x) => x.threadId === threadId);
        return {
          ...cur,
          projectId: targetProjectId,
          historyEpoch: cur.historyEpoch + 1,
          worktreePath: null,
          worktreeBranch: null,
          updatedAt: new Date(Date.parse(cur.updatedAt) + 1000).toISOString(),
        };
      },
    }
  );
  t.after(() => f.store.dispose());
  await f.store.actions.init();

  // Enqueue a pending message while running, then transition to idle and immediately move
  f.emit({ type: "thread_updated", thread: { ...thr, status: "running", updatedAt: new Date(Date.parse(thr.updatedAt) + 100).toISOString() } });
  await f.store.actions.sendOrQueueMessage({ threadId: "thr_q", prompt: "follow up", attachments: [] });
  f.emit({ type: "thread_updated", thread: { ...thr, status: "idle", updatedAt: new Date(Date.parse(thr.updatedAt) + 200).toISOString() } });

  // Kick off an async title update and immediately invoke moveThread before the queue microtask runs
  const updatePromise = f.store.actions.updateThread({ threadId: "thr_q", title: "Renamed" });
  const movePromise = f.store.actions.moveThread("thr_q", "proj_b", true);
  await settle();

  assert.deepEqual(order, ["updateThread:start"]);
  pendingUpdate.resolve();
  await Promise.all([updatePromise, movePromise]);

  assert.deepEqual(order, ["updateThread:start", "updateThread:done", "moveThread"]);
  const queue = f.store.getState().messageQueues["thr_q"];
  assert.ok(queue, "Queued message should remain preserved for user review");
  assert.equal(queue.paused, true);

  const movedThread = f.store.getState().threads.find((x) => x.threadId === "thr_q");
  assert.equal(queueContextChanged(queue.items[0], movedThread, projB), true);
});

test("pendingMoveAfterCreateProject persists across project/ssh toggle and clears on closeModal", async (t) => {
  const f = makeStoreFixture();
  t.after(() => f.store.dispose());
  await f.store.actions.init();

  f.store.actions.beginCreateProjectForMove(["thr_1", "thr_2"], false);
  assert.equal(f.store.getState().activeModal, "project");
  assert.deepEqual(f.store.getState().pendingMoveAfterCreateProject, {
    threadIds: ["thr_1", "thr_2"],
    keepWorkspaces: false,
  });

  // Switching to SSH tab in Create Project modal preserves pending move
  f.store.actions.openModal("ssh");
  assert.equal(f.store.getState().activeModal, "ssh");
  assert.deepEqual(f.store.getState().pendingMoveAfterCreateProject, {
    threadIds: ["thr_1", "thr_2"],
    keepWorkspaces: false,
  });

  // Canceling clears pending move
  f.store.actions.closeModal();
  assert.equal(f.store.getState().activeModal, null);
  assert.equal(f.store.getState().pendingMoveAfterCreateProject, null);
});

test("previewBackend.moveThread enforces busy guard, unarchives, clamps mode, and clears snapshots", async () => {
  // Busy thread is rejected
  await assert.rejects(
    () => previewBackend.moveThread("thr_direct_live", "proj_ollie", true),
    /finish before moving/i
  );

  // Create an archived thread with mode 'auto' in Direct Chat, then move to proj_ollie (maxExecutionMode = 'accept_edits')
  const created = await previewBackend.createThread({
    projectId: null,
    title: "Archived auto thread",
    executionMode: "auto",
  });
  await previewBackend.updateThread({ threadId: created.threadId, archived: true });

  const movedToProj = await previewBackend.moveThread(created.threadId, "proj_ollie", false);
  assert.equal(movedToProj.projectId, "proj_ollie");
  assert.equal(movedToProj.archived, false);
  assert.equal(movedToProj.status, "idle");
  assert.equal(movedToProj.historyEpoch, created.historyEpoch + 1);
  assert.equal(movedToProj.executionMode, "accept_edits");
  assert.equal(movedToProj.nativeSessionId, null);
  assert.equal(movedToProj.worktreePath, null);
  assert.equal(movedToProj.worktreeBranch, null);

  // Move back to Direct Chat
  const movedToDirect = await previewBackend.moveThread(created.threadId, null, true);
  assert.equal(movedToDirect.projectId, null);
  assert.equal(movedToDirect.historyEpoch, movedToProj.historyEpoch + 1);

  // Move to an SSH project clamps executionMode to <= supervised and falls back custom agents
  const probe = await previewBackend.connectSsh({ target: { host: "gpu-lab" } });
  assert.equal(probe.state, "ready");
  const sshProj = await previewBackend.createProject({
    name: "Remote GPU",
    repoRootPath: "/home/lin/code/atlas-api",
    ssh: {
      target: probe.target,
      identity: probe.identity,
      address: probe.address,
      proxy: null,
      mcpServers: [],
    },
    defaultAgentId: "codex",
    defaultExecutionMode: "supervised",
    maxExecutionMode: null,
    worktreePolicy: "isolated_worktree",
  });
  await previewBackend.updateThread({
    threadId: created.threadId,
    activeAgentId: "kimi-acp",
    executionMode: "auto",
  });
  const movedToSsh = await previewBackend.moveThread(created.threadId, sshProj.projectId, true);
  assert.equal(movedToSsh.projectId, sshProj.projectId);
  assert.equal(movedToSsh.executionMode, "supervised");
  assert.equal(movedToSsh.activeAgentId, "codex");

  // Cleanup preview thread & ssh project
  await previewBackend.deleteThread(created.threadId);
  await previewBackend.deleteProject(sshProj.projectId);
  await previewBackend.disconnectSsh(sshProj.ssh);
});

import assert from "node:assert/strict";
import test from "node:test";
import { deferred, registerTestModules, settle } from "../../../scripts/test-support.mjs";
import fixtures from "../fixtures.json" with { type: "json" };
registerTestModules();
const { createOllieStore } = await import("./create.ts");
const { IpcCommandError } = await import("../errors.ts");

const id = fixtures.thread.threadId;
const record = (status = "running", turnId = "turn_fixture", seq = 1) => ({
  ...structuredClone(fixtures.turn), turnId, seq, status,
  assistantText: status === "running" ? "" : "retained terminal answer",
  completedAt: status === "running" ? null : fixtures.turn.completedAt,
});

function fixture(overrides = {}) {
  const calls = [], listeners = new Set();
  const methods = {
    isTauriRuntime: () => false,
    subscribeEngineEvents: async (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    bootstrapState: async () => structuredClone(fixtures.bootstrap),
    listPendingMessages: async () => [],
    listTurnsPage: async () => [],
    getThreadDiffCount: async () => 0,
    runAgentDoctor: async () => [{
      agentId: "codex", displayName: "Fixture", protocol: "codex-app-server", custom: false,
      installed: true, binaryPath: null, version: null, models: [], modelsLive: false,
      supportedEfforts: [], supportedSpeeds: [], error: null,
    }],
    getComputerControlStatus: async () => structuredClone(fixtures.control),
    ...overrides,
  };
  const api = new Proxy(methods, {
    get(target, name) {
      return (...args) => {
        calls.push([name, ...args]);
        if (!(name in target)) throw new Error(`Unexpected mock command: ${String(name)}`);
        return target[name](...args);
      };
    },
  });
  const store = createOllieStore({ api, getLlmConfig: async () => structuredClone(fixtures.llm) });
  return { store, calls, listeners, emit: (event) => listeners.forEach((listener) => listener(event)) };
}
async function ready(t, overrides) {
  const f = fixture(overrides);
  t.after(() => f.store.dispose());
  await f.store.actions.init();
  await f.store.actions.runDoctor();
  return f;
}

test("store instances own subscriptions, drafts and request state independently", async (t) => {
  const a = await ready(t), b = await ready(t);
  a.store.actions.startDraftThread();
  a.store.currentComposerDraft("__draft__:direct").setPrompt("only A");
  assert.equal(b.store.getState().draftThread, null);
  assert.equal(b.store.currentComposerDraft("__draft__:direct").read().prompt, "");
  let aChanges = 0, bChanges = 0;
  a.store.subscribe(() => aChanges++);
  b.store.subscribe(() => bChanges++);
  a.emit({ type: "power_changed", onBattery: true });
  assert.equal(aChanges, 1);
  assert.equal(bChanges, 0);
  a.store.dispose();
  assert.equal(a.listeners.size, 0);
  assert.equal(b.listeners.size, 1);
});

test("teardown during subscription acquisition releases the late listener without loading data", async () => {
  const subscription = deferred();
  let stopped = 0;
  const f = fixture({ subscribeEngineEvents: () => subscription.promise });
  const init = f.store.actions.init();
  const snapshot = f.store.getState();
  f.store.dispose();
  subscription.resolve(() => stopped++);
  await init;
  assert.equal(stopped, 1);
  assert.equal(f.store.getState(), snapshot);
  assert.ok(!f.calls.some(([name]) => name === "bootstrapState"));
});

test("bootstrap overflow fails visibly, releases the listener and retries with a fresh snapshot", async (t) => {
  const snapshot = deferred();
  let attempts = 0;
  const f = fixture({ bootstrapState: () => ++attempts === 1
    ? snapshot.promise : Promise.resolve(structuredClone(fixtures.bootstrap)) });
  t.after(() => f.store.dispose());
  const first = f.store.actions.init();
  await settle();
  const oldListener = [...f.listeners][0];
  for (let i = 0; i < 4097; i++) f.emit({ type: "power_changed", onBattery: true });
  snapshot.resolve(structuredClone(fixtures.bootstrap));
  await first;
  assert.equal(f.store.getState().bootstrapped, false);
  assert.match(f.store.getState().bootstrapError, /buffer/i);
  assert.equal(f.listeners.size, 0);
  await f.store.actions.init();
  assert.equal(f.store.getState().bootstrapped, true);
  oldListener({ type: "thread_deleted", threadId: id });
  assert.ok(f.store.getState().threads.some((thread) => thread.threadId === id));
  assert.equal(f.listeners.size, 1);
});

test("history singleflight and forced replacement ignore an older out-of-order reply", async (t) => {
  const first = deferred(), second = deferred();
  let reads = 0;
  const f = await ready(t, { listTurnsPage: () => (++reads === 1 ? first : second).promise });
  const a = f.store.actions.loadTurns(id);
  const shared = f.store.actions.loadTurns(id);
  assert.equal(reads, 1);
  const b = f.store.actions.loadTurns(id, true);
  second.resolve([record("completed", "new", 2)]);
  await b;
  first.resolve([record("running", "old", 1)]);
  await Promise.all([a, shared]);
  assert.equal(f.store.getState().turnsByThread[id][0].turnId, "new");
});

test("a terminal event received during a forced history read cannot be rolled back by that read", async (t) => {
  const page = deferred();
  const f = await ready(t, { listTurnsPage: () => page.promise });
  f.emit({ type: "turn_started", turn: record() });
  const pending = f.store.actions.loadTurns(id, true);
  f.emit({ type: "turn_finished", turn: record("completed") });
  page.resolve([record()]);
  await pending;
  assert.equal(f.store.getState().turnsByThread[id][0].status, "completed");
  assert.equal(f.store.getState().turnsByThread[id][0].assistantText, "retained terminal answer");
});

test("deletion invalidates in-flight history and computer-scope reads", async (t) => {
  const page = deferred(), scope = deferred();
  const f = await ready(t, {
    listTurnsPage: () => page.promise, getThreadComputerScope: () => scope.promise,
  });
  const history = f.store.actions.loadTurns(id);
  const computer = f.store.actions.fetchThreadComputerScope(id);
  f.emit({ type: "thread_deleted", threadId: id });
  page.resolve([record()]);
  scope.resolve({ mode: "full_desktop" });
  await Promise.all([history, computer]);
  assert.equal(f.store.getState().turnsByThread[id], undefined);
  assert.equal(f.store.getState().threadComputerScopes[id], undefined);
});

test("a newer scope event takes precedence over an older scope query", async (t) => {
  const scope = deferred();
  const f = await ready(t, { getThreadComputerScope: () => scope.promise });
  const pending = f.store.actions.fetchThreadComputerScope(id);
  f.emit({ type: "thread_computer_scope_changed", threadId: id, scope: { mode: "paused" } });
  scope.resolve({ mode: "full_desktop" });
  await pending;
  assert.equal(f.store.getState().threadComputerScopes[id].mode, "paused");
});

test("duplicated starts and late deltas cannot resurrect a finished turn", async (t) => {
  const f = await ready(t);
  f.emit({ type: "turn_started", turn: record() });
  f.emit({ type: "turn_finished", turn: record("completed") });
  f.emit({ type: "turn_started", turn: record() });
  f.emit({ type: "turn_delta", threadId: id, turnId: "turn_fixture", textDelta: "late", reasoningDelta: null });
  const turn = f.store.getState().turnsByThread[id][0];
  assert.equal(turn.status, "completed");
  assert.equal(turn.assistantText, "retained terminal answer");
});

test("a failed settings write cannot swallow the next serialized patch", async (t) => {
  const first = deferred(), writes = [];
  const f = await ready(t, { updateSettings: async (settings) => {
    writes.push(structuredClone(settings));
    if (writes.length === 1) return first.promise;
    return settings;
  } });
  const a = f.store.actions.updateSettings({ theme: "dark" });
  const b = f.store.actions.updateSettings({ locale: "en-US" });
  assert.equal(writes.length, 1);
  first.reject(new IpcCommandError("storage", "simulated write failure"));
  assert.equal(await a, false);
  assert.equal(await b, true);
  assert.equal(writes[1].theme, fixtures.bootstrap.settings.theme);
  assert.equal(f.store.getState().settings.locale, "en-US");
});

test("a failed outbox write stops dependent mutations and does not dispatch either message", async (t) => {
  const write = deferred();
  let mutations = 0;
  const f = await ready(t, { mutateMessageQueue: () => { mutations++; return write.promise; } });
  f.emit({ type: "thread_updated", thread: { ...fixtures.thread, status: "running" } });
  f.emit({ type: "turn_started", turn: record() });
  const first = f.store.actions.sendOrQueueMessage({ threadId: id, prompt: "first", attachments: [] });
  const second = f.store.actions.sendOrQueueMessage({ threadId: id, prompt: "second", attachments: [] });
  assert.equal(mutations, 1);
  write.reject(new IpcCommandError("storage", "simulated disk failure"));
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(mutations, 1);
  assert.ok(!f.calls.some(([name]) => name === "sendMessage"));
});

test("send cancellation uses the error code, not localized or misleading wording", async (t) => {
  let error = new IpcCommandError("cancelled", "用户结束任务");
  const f = await ready(t, { sendMessage: async () => { throw error; } });
  assert.equal(await f.store.actions.sendMessage({ threadId: id, prompt: "fixture", attachments: [] }), false);
  assert.equal(f.store.getState().toasts.length, 0);
  error = new IpcCommandError("permission_denied", "not cancelled");
  assert.equal(await f.store.actions.sendMessage({ threadId: id, prompt: "fixture", attachments: [] }), false);
  assert.match(f.store.getState().toasts.at(-1).message, /not cancelled/);
});

test("a delayed browser probe cannot undo a more recent close operation", async (t) => {
  const probe = deferred();
  const closed = {
    installed: true, binaryPath: "/fixture", version: "fixture", managedRunning: false,
    managedHeadless: null, activeEndpoint: null, error: null,
  };
  const f = await ready(t, {
    probeBrowserDoctor: () => probe.promise, closeManagedBrowser: async () => closed,
  });
  const pending = f.store.actions.probeBrowserDoctor();
  await f.store.actions.closeManagedBrowser();
  probe.resolve({ ...closed, managedRunning: true });
  await pending;
  assert.equal(f.store.getState().browserStatus.managedRunning, false);
});

test("a lost send acknowledgement checks its receipt and never resubmits a delivered message", async (t) => {
  let sends = 0;
  const f = await ready(t, {
    mutateMessageQueue: async () => {},
    sendMessage: async () => { sends++; throw new IpcCommandError("io", "acknowledgement lost", true); },
    queueReceipt: async () => "delivered",
    listTurnsPage: async () => [record("running", "delivered", 2)],
  });
  f.emit({ type: "thread_updated", thread: { ...fixtures.thread, status: "running" } });
  f.emit({ type: "turn_started", turn: record() });
  await f.store.actions.sendOrQueueMessage({ threadId: id, prompt: "once", attachments: [] });
  f.emit({ type: "turn_finished", turn: record("completed") });
  f.emit({ type: "thread_updated", thread: fixtures.thread });
  await settle();
  assert.equal(sends, 1);
  assert.equal(f.store.getState().turnsByThread[id].at(-1).turnId, "delivered");
  assert.ok(f.calls.some(([name]) => name === "queueReceipt"));
  assert.ok(!f.store.getState().messageQueues[id]?.items.length);
});

test("reentrant init from a synchronous subscriber shares the same startup attempt", async (t) => {
  const f = fixture();
  t.after(() => f.store.dispose());
  let nested;
  const unsubscribe = f.store.subscribe(() => {
    unsubscribe();
    nested = f.store.actions.init();
  });
  const first = f.store.actions.init();
  await first;
  assert.equal(nested, first);
  assert.equal(f.calls.filter(([name]) => name === "subscribeEngineEvents").length, 1);
  assert.equal(f.store.getState().bootstrapped, true);
});

test("disposing during a snapshot read releases the listener once even if the read rejects", async () => {
  const snapshot = deferred();
  let stops = 0;
  const f = fixture({
    subscribeEngineEvents: async () => () => { stops++; },
    bootstrapState: () => snapshot.promise,
  });
  const pending = f.store.actions.init();
  await settle();
  f.store.dispose();
  snapshot.reject(new Error("late read failure"));
  await pending;
  assert.equal(stops, 1);
  assert.equal(f.store.getState().bootstrapError, null);
});

test("overflow triggered while notifying startup subscribers requires a new snapshot", async (t) => {
  const f = fixture();
  t.after(() => f.store.dispose());
  const unsubscribe = f.store.subscribe(() => {
    if (!f.store.getState().threads.length) return;
    unsubscribe();
    for (let i = 0; i < 4097; i++) f.emit({ type: "power_changed", onBattery: true });
  });
  await f.store.actions.init();
  assert.equal(f.store.getState().bootstrapped, false);
  assert.match(f.store.getState().bootstrapError, /buffer/i);
  assert.equal(f.listeners.size, 0);
  await f.store.actions.init();
  assert.equal(f.store.getState().bootstrapped, true);
});

test("remote queue_updated and turn_steered events sync live into desktop messageQueues and running turns", async (t) => {
  const f = await ready(t);
  f.emit({ type: "thread_updated", thread: { ...fixtures.thread, status: "running" } });
  f.emit({ type: "turn_started", turn: record("running", "turn-live", 1) });

  const project = fixtures.bootstrap.projects[0];
  const makeEntry = (requestId, prompt) => ({
    requestId,
    uncertain: false,
    historyEpoch: fixtures.thread.historyEpoch,
    projectId: fixtures.thread.projectId,
    worktreePath: fixtures.thread.worktreePath,
    worktreeBranch: fixtures.thread.worktreeBranch,
    repoRootPath: project?.repoRootPath ?? null,
    worktreePolicy: project?.worktreePolicy ?? null,
    defaultBranch: project?.defaultBranch ?? null,
    sshIdentity: null,
    input: {
      threadId: id,
      prompt,
      attachments: [],
      agentId: fixtures.thread.activeAgentId,
      modelId: fixtures.thread.activeModelId,
      reasoningEffort: null,
      inferenceSpeed: null,
      executionMode: fixtures.thread.executionMode,
      allowProjectRead: false,
      projectReadVersion: null,
      toolGrants: [],
      ollieSkill: null,
      autoReview: false,
      editFromSeq: null,
    },
  });

  // Mobile queues 2 messages -> Desktop shows both immediately
  f.emit({
    type: "queue_updated",
    threadId: id,
    paused: false,
    editingBy: null,
    revision: 1,
    entries: [makeEntry("m-1", "from phone 1"), makeEntry("m-2", "from phone 2")],
  });
  let q = f.store.getState().messageQueues[id];
  assert.ok(q);
  assert.equal(q.paused, false);
  assert.deepEqual(
    q.items.map((item) => item.input.prompt),
    ["from phone 1", "from phone 2"]
  );
  const firstLocalId = q.items[0].id;

  // Mobile reorders & pauses -> Desktop updates order, preserves local item ID, reflects paused
  f.emit({
    type: "queue_updated",
    threadId: id,
    paused: true,
    editingBy: null,
    revision: 2,
    entries: [makeEntry("m-2", "from phone 2"), makeEntry("m-1", "from phone 1")],
  });
  q = f.store.getState().messageQueues[id];
  assert.equal(q.paused, true);
  assert.deepEqual(
    q.items.map((item) => item.requestId),
    ["m-2", "m-1"]
  );
  assert.equal(q.items[1].id, firstLocalId);

  // Mobile steers directly -> Desktop sees turn_steered immediately + updated queue
  f.emit({ type: "turn_steered", threadId: id, turnId: "turn-live", note: "from phone 2" });
  f.emit({
    type: "queue_updated",
    threadId: id,
    paused: true,
    editingBy: null,
    revision: 3,
    entries: [makeEntry("m-1", "from phone 1")],
  });
  assert.deepEqual(f.store.getState().turnsByThread[id].at(-1).steeringNotes, ["from phone 2"]);
  assert.deepEqual(
    f.store.getState().messageQueues[id].items.map((item) => item.requestId),
    ["m-1"]
  );

  // Emptying queue removes it from Desktop messageQueues
  f.emit({
    type: "queue_updated",
    threadId: id,
    paused: false,
    editingBy: null,
    revision: 4,
    entries: [],
  });
  assert.equal(f.store.getState().messageQueues[id], undefined);
});

test("startDraftThread preserves liveTrajectoryByTurn and trajectoryVersionByThread for background threads", async (t) => {
  const f = await ready(t);
  f.emit({ type: "turn_started", turn: record("running", "turn-bg-1", 1) });
  f.emit({
    type: "turn_delta",
    threadId: id,
    turnId: "turn-bg-1",
    textDelta: "streaming in background",
    reasoningDelta: null,
  });
  f.emit({ type: "turn_finished", turn: record("completed", "turn-bg-0", 0) });
  const beforeLive = f.store.getState().liveTrajectoryByTurn["turn-bg-1"];
  const beforeVer = f.store.getState().trajectoryVersionByThread[id];
  assert.ok(Array.isArray(beforeLive) && beforeLive.length > 0);
  assert.ok(beforeVer >= 1);

  f.store.actions.startDraftThread(null);
  assert.equal(f.store.getState().activeThreadId, null);
  assert.ok(f.store.getState().draftThread);
  assert.deepEqual(f.store.getState().liveTrajectoryByTurn["turn-bg-1"], beforeLive);
  assert.equal(f.store.getState().trajectoryVersionByThread[id], beforeVer);
});

test("thread deletion, turn_save_failed, and applyRecovery clean up trajectory, prototype, and gate state", async (t) => {
  const recovered = { ...fixtures.thread, historyEpoch: fixtures.thread.historyEpoch + 1 };
  const f = await ready(t, {
    applyRecovery: async () => recovered,
    listTurnsPage: async () => [record("completed", "turn-1", 1)],
  });
  const forgotten = [];
  const unsubForget = f.store.subscribeForgetThreads((ids) => forgotten.push([...ids]));
  t.after(unsubForget);

  // Start two turns and accumulate live trajectory, prototype revision, approval & question
  f.emit({ type: "turn_started", turn: record("running", "turn-1", 1) });
  f.emit({ type: "turn_finished", turn: record("completed", "turn-1", 1) });
  f.emit({ type: "turn_started", turn: record("running", "turn-2", 2) });
  f.emit({ type: "turn_delta", threadId: id, turnId: "turn-2", textDelta: "hi", reasoningDelta: null });
  assert.ok("turn-2" in f.store.getState().liveTrajectoryByTurn);

  // turn_save_failed clears liveTrajectoryByTurn for that turn
  f.emit({
    type: "turn_save_failed",
    failure: { turn: record("completed", "turn-2", 2), error: "disk full" },
  });
  assert.equal(f.store.getState().liveTrajectoryByTurn["turn-2"], undefined);

  // applyRecovery prunes leftover liveTrajectoryByTurn entries for removed turns (seq > target.seq)
  f.emit({ type: "turn_started", turn: record("running", "turn-orphan", 2) });
  f.emit({ type: "turn_delta", threadId: id, turnId: "turn-orphan", textDelta: "orphan", reasoningDelta: null });
  f.emit({ type: "turn_started", turn: record("running", "turn-3", 3) });
  f.emit({ type: "turn_finished", turn: record("completed", "turn-3", 3) });
  f.emit({ type: "thread_updated", thread: { ...fixtures.thread, status: "idle" } });
  assert.ok("turn-orphan" in f.store.getState().liveTrajectoryByTurn);
  await f.store.actions.applyRecovery({ threadId: id, target: { kind: "turn", seq: 1 }, token: "tok" });
  assert.equal(f.store.getState().turnsByThread[id].every((turn) => turn.seq <= 1), true);
  assert.equal(f.store.getState().liveTrajectoryByTurn["turn-orphan"], undefined);

  // Populate liveTrajectory, prototypeRevision, approval, question on thread `id`, plus another thread
  f.emit({ type: "turn_started", turn: record("running", "turn-live-del", 2) });
  f.emit({ type: "turn_delta", threadId: id, turnId: "turn-live-del", textDelta: "x", reasoningDelta: null });
  f.emit({ type: "prototype_changed", threadId: id });
  f.emit({
    type: "approval_requested",
    approval: {
      approvalId: "appr_del",
      threadId: id,
      turnId: "turn-live-del",
      agentId: "codex",
      toolName: "Bash",
      riskLevel: "low",
      summary: "run",
      detail: {},
      status: "pending",
      createdAt: "2026-01-01T00:00:00Z",
    },
  });
  f.emit({
    type: "approval_requested",
    approval: {
      approvalId: "appr_keep",
      threadId: "thr_other",
      turnId: "turn_other",
      agentId: "codex",
      toolName: "Bash",
      riskLevel: "low",
      summary: "keep",
      detail: {},
      status: "pending",
      createdAt: "2026-01-01T00:00:00Z",
    },
  });
  f.emit({
    type: "question_requested",
    question: {
      questionId: "q_del",
      threadId: id,
      turnId: "turn-live-del",
      agentId: "codex",
      prompt: "?",
      options: [],
      status: "pending",
      createdAt: "2026-01-01T00:00:00Z",
    },
  });

  f.emit({ type: "thread_deleted", threadId: id });
  const after = f.store.getState();
  assert.equal(after.liveTrajectoryByTurn["turn-live-del"], undefined);
  assert.equal(after.trajectoryVersionByThread[id], undefined);
  assert.equal(after.prototypeRevisionByThread[id], undefined);
  assert.deepEqual(after.pendingApprovals.map((a) => a.approvalId), ["appr_keep"]);
  assert.deepEqual(after.pendingQuestions, []);
  assert.deepEqual(forgotten, [[id]]);
});

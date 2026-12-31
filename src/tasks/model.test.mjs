import assert from "node:assert/strict";
import test from "node:test";
import { loadOverview, locate, perform } from "./actions.ts";
import { taskRows } from "./model.ts";
import { previews, rendered, scopeKey, selected, terminalChanges } from "../workbench/terminals.ts";

const key = (projectId) => "__draft__:" + (projectId ?? "direct");
const overview = () => ({ chatsDir: "/ollie/chats", scheduled: [], terminals: [], workbench: [] });
const thread = (threadId, projectId, status = "idle") =>
  ({ threadId, projectId, title: "Title " + threadId, activeAgentId: "codex", status });
const scheduled = (threadId, taskId) => ({ threadId, taskId, waiting: false, stopping: false, autoReview: false });
const queue = (id, paused = false) => ({ items: [{ id, input: { prompt: "private" } }], paused });
function state() {
  return {
    projects: [
      { projectId: "p", name: "Shared", repoRootPath: "/shared" },
      { projectId: "isolated", name: "Repo", repoRootPath: "/main", isGitRepo: true,
        worktreePolicy: "isolated_worktree" },
    ],
    threads: [thread("direct", null), thread("one", "p"),
      { ...thread("two", "isolated"), archived: true, worktreePath: "/wt/feature" }],
    turnsByThread: {}, preparingThreads: {}, forkingThreads: {}, messageQueues: {},
    pendingApprovals: [], pendingQuestions: [], connectedSsh: new Set(), isPreviewMode: false,
  };
}

test("overview spans archived and direct chats, gates and queues without reading text or history", () => {
  const s = state();
  const data = overview();
  s.threads[0].status = "awaiting_question";
  s.turnsByThread.one = [{ turnId: "turn", seq: 4, status: "running", agentId: "claude",
    get assistantText() { throw new Error("Unexpected output read"); } }];
  s.pendingApprovals = ["pending", "expired", "pending"].map((status) =>
    ({ threadId: "one", status, detail: { command: "private" } }));
  s.pendingQuestions = [{ threadId: "two", status: "pending", prompt: "private" }];
  s.messageQueues.one = queue(12);
  s.messageQueues.two = { ...queue(32, true), restored: true };
  data.scheduled.push(scheduled("one", "job-a"), scheduled("two", "job-b"));
  const rows = taskRows(s, data, true, key);
  assert.equal(rows.length, 5);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  const [direct, one, two] = rows.filter((r) => r.type === "agent");
  assert.equal(direct.cwd, "/ollie/chats/direct");
  assert.equal(direct.reason, "等待回答");
  assert.equal(one.cwd, "/shared");
  assert.equal(one.reason, "等待审批 × 2");
  assert.equal(one.turnSeq, 4);
  assert.equal(two.cwd, "/wt/feature");
  assert.equal(two.reason, "等待回答");
  const queued = rows.filter((r) => r.type === "queue");
  assert.match(queued[0].reason, /重启.*暂停/);
  assert.equal(queued[1].reason, one.reason);
});

test("preparation, automatic review, pending slots, SSH and unfinished worktrees give specific reasons", () => {
  const s = state();
  const data = overview();
  s.projects[0].ssh = { identity: "remote", target: { user: "dev", host: "host", port: 2201 } };
  s.messageQueues.one = queue(1);
  s.messageQueues.two = queue(2);
  s.preparingThreads.two = { kind: "review", agentId: "antigravity", turnSeq: 10 };
  s.preparingThreads[key("isolated")] = { kind: "message" };
  data.scheduled.push({ ...scheduled("two", "review"), waiting: true, autoReview: true });
  const rows = taskRows(s, data, false, key);
  const remote = rows.find((r) => r.threadId === "one");
  assert.match(remote.project, /dev@host:2201/);
  assert.equal(remote.reason, "SSH disconnected");
  const review = rows.find((r) => r.threadId === "two" && r.type === "agent");
  assert.equal(review.label, "Auto review · antigravity");
  assert.equal(review.reason, "Waiting for an execution slot");
  assert.ok(review.canStop);
  assert.equal(rows.find((r) => r.threadId === "two" && r.type === "queue").reason, "Waiting for review");
  const draft = rows.find((r) => r.threadKey === key("isolated"));
  assert.equal(draft.reason, "Preparing");
  assert.equal(draft.cwd, "Workspace not ready");
  delete s.preparingThreads.two;
  s.turnsByThread.two = [{ agentId: "antigravity", status: "running", reviewOfSeq: 10, turnId: "rev", seq: 11 }];
  data.scheduled[0].waiting = false;
  const current = taskRows(s, data, false, key).find((r) => r.taskId === "review");
  assert.equal(current.reason, "Running");
  assert.equal(current.turnSeq, 11);
  assert.equal(current.label, review.label);
});

test("pause applies to the displayed head only, restored and uncertain queues can only open chat", async () => {
  const s = state();
  s.messageQueues.one = queue(6);
  s.messageQueues.two = queue(9, true);
  s.messageQueues.two.items[0].uncertain = true;
  s.messageQueues.two.items[0].worktreePath = "/old";
  const [restored, active] = taskRows(s, overview(), false, key);
  const calls = [];
  const actions = {
    pauseMessageQueue: (id) => calls.push(["pause", id]),
    selectThread: (id, opts) => calls.push([id, opts.tab]), closeModal: () => calls.push("close"),
  };
  assert.equal(restored.cwd, "/old");
  assert.match(restored.reason, /uncertain/);
  assert.equal(await perform(restored, s, actions), false);
  assert.ok(locate(restored, s, actions));
  assert.ok(await perform(active, s, actions));
  s.messageQueues.one = queue(7);
  assert.equal(await perform(active, s, actions), false);
  assert.deepEqual(calls, [["two", "chat"], "close", ["pause", "one"]]);
});

test("a metadata-only IPC poll and scoped stop never read or stop another task", async () => {
  const s = state();
  const data = overview();
  s.turnsByThread.one = [{ status: "running", turnId: "original", seq: 1 }];
  data.scheduled.push(scheduled("one", "lease"));
  data.workbench.push(
    { projectId: "p", threadId: null, cwd: "/shared", taskId: "server", kind: "server", ports: [4321] },
    { projectId: "isolated", threadId: "two", cwd: "/tmp/landing", taskId: "test", kind: "test",
      checkName: "Quick", landingTarget: "next", ports: [] },
  );
  data.terminals.push({ projectId: "p", threadId: "one", id: "pty", shell: "zsh", cwd: "/shared" });
  data.workbench = data.workbench.map((task) => ({ stopping: false, checkName: null, landingTarget: null, ...task }));
  const calls = [];
  let accepted = false;
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (method, args) => {
    calls.push([method, args]);
    return method === "list_global_tasks" ? data : method === "stop_scheduled_task" ? accepted : null;
  } } };
  try {
    const [agent, server, check, terminal] = taskRows(s, await loadOverview(), true, key);
    assert.deepEqual(calls.map(([cmd]) => cmd), ["list_global_tasks"]);
    assert.match(server.reason, /4321/);
    assert.equal(check.cwd, "/tmp/landing");
    assert.equal(check.label, "测试 · Quick · → next");
    const navigation = [];
    const actions = {
      selectThread: (id) => navigation.push(id), startDraftThread: (project) => navigation.push(project),
      openWorkbench: (tool, target) => navigation.push([tool, target.id]),
      pauseMessageQueue: (id) => calls.push(["pause", id]),
    };
    for (const row of [server, check, terminal]) assert.ok(locate(row, s, actions));
    assert.deepEqual(navigation, ["p", ["services", "server"], "two", ["checks", "test"], "one", ["terminal", "pty"]]);
    assert.equal(calls.length, 1);
    assert.equal(await perform(agent, s, actions), false);
    accepted = true;
    for (const row of [agent, server, check, terminal]) assert.ok(await perform(row, s, actions));
    s.turnsByThread.one[0].turnId = "another";
    assert.equal(await perform(agent, s, actions), false);
    const stop = ["stop_scheduled_task", { threadId: "one", taskId: "lease" }];
    assert.deepEqual(calls.slice(1), [stop, stop, ["pause", "one"],
      ["stop_workbench_task", { projectId: "p", threadId: undefined, taskId: "server" }],
      ["stop_workbench_task", { projectId: "isolated", threadId: "two", taskId: "test" }],
      ["close_terminal", { projectId: "p", threadId: "one", id: "pty" }]]);
    s.threads[1].projectId = "isolated";
    assert.equal(locate(terminal, s, actions), false);
  } finally { delete globalThis.window; }
});

test("preview closes the requested terminal and invalidates only its selection and replay cursor", async () => {
  const k = scopeKey({ projectId: "p", threadId: "one" });
  previews.set(k, ["a", "b"].map((id) => ({ id, shell: "demo", cwd: "/shared" })));
  selected.set(k, "b");
  rendered.set("a", 10);
  rendered.set("b", 20);
  let closed;
  terminalChanges.addEventListener(k, (e) => { closed = e.detail; }, { once: true });
  try {
    const s = state();
    const [tab] = taskRows(s, await loadOverview(), false, key);
    assert.ok(await perform(tab, s, {}));
    assert.equal(closed, "a");
    assert.equal(selected.get(k), "b");
    assert.equal(rendered.get("b"), 20);
    assert.equal(rendered.has("a"), false);
    assert.deepEqual((await loadOverview()).terminals.map((t) => t.id), ["b"]);
  } finally { previews.clear(); selected.clear(); rendered.clear(); }
});

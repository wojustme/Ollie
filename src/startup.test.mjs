import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { build } from "vite";

test("desktop and HUD entry graphs exclude the browser preview database", async (t) => {
  // Inspect the actual production graph, including shared/manual chunks.
  // A static import through another component would defeat a lazy IPC path.
  const { output } = await build({ logLevel: "error", build: { write: false } });
  const chunks = new Map(output.filter((file) => file.type === "chunk").map((c) => [c.fileName, c]));
  const initial = new Set();
  function visit(chunk, seen = initial) {
    if (seen.has(chunk)) return;
    seen.add(chunk);
    for (const name of chunk.imports) {
      const dependency = chunks.get(name);
      if (dependency) visit(dependency, seen);
    }
  }
  for (const chunk of chunks.values()) {
    if (chunk.isEntry) visit(chunk);
  }
  const bytes = [...initial].reduce((size, c) => size + Buffer.byteLength(c.code), 0);
  const zipped = [...initial].reduce((size, c) => size + gzipSync(c.code).length, 0);
  t.diagnostic(`Static JavaScript: ${bytes} bytes, ${zipped} bytes gzipped`);
  assert.ok(initial.size);
  const preview = [...chunks.values()].filter((c) =>
    c.moduleIds.some((id) => id.replaceAll("\\", "/").endsWith("/src/ipc/preview.ts")));
  assert.equal(preview.length, 1, "all browser IPC calls should share one preview module");
  assert.equal(initial.has(preview[0]), false, "the preview database is reachable at desktop startup");
  assert.ok(preview[0].isDynamicEntry);
  const overview = [...chunks.values()].find((chunk) =>
    chunk.moduleIds.some((id) => id.replaceAll("\\", "/").endsWith("/src/tasks/TaskOverview.tsx")));
  assert.ok(overview?.isDynamicEntry);
  assert.equal(initial.has(overview), false, "task polling must stay out of the startup graph");
  const taskImports = new Set();
  visit(overview, taskImports);
  for (const chunk of taskImports) {
    assert.equal(chunk.moduleIds.some((id) => id.replaceAll("\\", "/").includes("/@xterm/")), false,
      "listing tasks must not load the terminal renderer");
  }
});

test("native commands use IPC and preserve empty project and false archive filters", async () => {
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (name, args) => {
        calls.push([name, args]);
        return [];
      },
    },
  };
  try {
    const cmd = await import("./ipc/commands.ts");
    await cmd.bootstrapState();
    await cmd.getComputerControlStatus();
    await cmd.searchThreads("term", 24, { projectId: "", agentId: "codex", archived: false });
    assert.deepEqual(calls.map(([name]) => name), ["bootstrap_state", "get_computer_control_status", "search_threads"]);
    assert.deepEqual(calls.at(-1)[1], { query: "term", limit: 24, projectId: "", agentId: "codex", archived: false });
    await cmd.getOlliePaused("chat", "current");
    await cmd.setOlliePaused("chat", "current", false);
    await cmd.steerTurn("chat", "add tests", undefined, "current");
    assert.deepEqual(calls.slice(-3), [
      ["get_ollie_paused", { threadId: "chat", turnId: "current" }],
      ["set_ollie_paused", { threadId: "chat", turnId: "current", paused: false }],
      ["steer_turn", { threadId: "chat", turnId: "current", note: "add tests", requestId: undefined }],
    ]);
  } finally {
    delete globalThis.window;
  }
});

test("concurrent browser startup shares preview events, history and filtered search", async () => {
  const cmd = await import("./ipc/commands.ts");
  const events = [];
  const [unlisten, boot] = await Promise.all([
    cmd.subscribeEngineEvents((event) => events.push(event)),
    cmd.bootstrapState(),
    cmd.getComputerControlStatus(),
  ]);
  assert.ok(boot.threads.length);
  const project = await cmd.createProject({ name: "Search", repoRootPath: "/tmp/search-fixture" });
  const projectId = project.projectId;
  const title = "Neptune-测试短语";
  const thread = await cmd.createThread({ projectId, title, agentId: "codex" });
  const direct = await cmd.createThread({ title, agentId: "claude" });
  const { threadId } = thread;
  try {
    assert.ok(events.some((event) => event.type === "thread_updated" && event.thread.threadId === threadId));
    const turn = await cmd.sendMessage({ threadId, prompt: "trace src/data/model.rs" });
    await cmd.steerTurn(threadId, "定位慢查询");
    await cmd.cancelTurn(threadId);
    await cmd.updateThread({ threadId, archived: true, activeAgentId: "claude" });
    const hits = await cmd.searchThreads("测试短", 1, { projectId, archived: true });
    assert.deepEqual(hits.map((hit) => [hit.threadId, hit.turnId]), [[threadId, null]]);
    const standalone = await cmd.searchThreads("Neptune", 24, { projectId: "", archived: false });
    assert.deepEqual(standalone.map((hit) => hit.threadId), [direct.threadId]);
    assert.deepEqual(await cmd.searchThreads(title, 24, { agentId: "codex" }), []);
    assert.deepEqual(await cmd.searchThreads("src/data/model.rs", 24, { agentId: "claude" }), []);
    const notes = await cmd.searchThreads("慢查询", 24, { agentId: "codex", archived: true });
    assert.deepEqual(notes.map((hit) => hit.turnId), [turn.turnId]);
    assert.match(notes[0].snippet, /定位慢查询/);
    assert.deepEqual(await cmd.searchThreads("慢查询", 24, { archived: false }), []);
    await cmd.updateThread({ threadId, title: "Updated" });
    assert.deepEqual(await cmd.searchThreads(title, 24, { projectId }), []);
  } finally {
    unlisten();
    await cmd.deleteThread(direct.threadId, true);
    await cmd.deleteProject(projectId, true, [threadId]);
  }
});

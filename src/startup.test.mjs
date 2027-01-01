import wireFixtures from "./ipc/fixtures.json" with { type: "json" };
import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { build } from "vite";

test("desktop and HUD entry graphs exclude the browser preview database and isolate HUD bundles", async (t) => {
  // Inspect the actual production graph, including shared/manual chunks.
  // A static import through another component would defeat a lazy IPC path.
  const { output } = await build({ logLevel: "error", build: { write: false } });
  const chunks = new Map(output.filter((file) => file.type === "chunk").map((c) => [c.fileName, c]));
  const hasModule = (chunk, suffix) =>
    chunk.moduleIds.some((id) => id.replaceAll("\\", "/").endsWith(suffix));
  const hasModuleSegment = (chunk, segment) =>
    chunk.moduleIds.some((id) => id.replaceAll("\\", "/").includes(segment));

  function collectGraph(roots) {
    const seen = new Set();
    const visit = (chunk) => {
      if (!chunk || seen.has(chunk)) return;
      seen.add(chunk);
      for (const name of chunk.imports) {
        const dependency = chunks.get(name);
        if (dependency) visit(dependency);
      }
    };
    for (const root of roots) visit(root);
    return seen;
  }

  const entries = [...chunks.values()].filter((c) => c.isEntry);
  const desktopEntries = entries.filter((c) => hasModule(c, "/src/main.tsx"));
  const mobileEntries = entries.filter((c) => hasModule(c, "/src/mobile/main.tsx"));
  assert.equal(desktopEntries.length, 1, "desktop build should emit one index.html entry");
  assert.equal(mobileEntries.length, 1, "mobile build should emit one mobile.html entry");

  const desktopRoot = [...chunks.values()].find((c) => hasModule(c, "/src/DesktopApp.tsx"));
  assert.ok(desktopRoot?.isDynamicEntry, "desktop shell should load via a dedicated dynamic entry");
  const initial = collectGraph([...desktopEntries, desktopRoot]);
  const bytes = [...initial].reduce((size, c) => size + Buffer.byteLength(c.code), 0);
  const zipped = [...initial].reduce((size, c) => size + gzipSync(c.code).length, 0);
  t.diagnostic(`Desktop startup JavaScript: ${bytes} bytes, ${zipped} bytes gzipped`);
  assert.ok(initial.size);
  for (const chunk of initial) {
    assert.equal(hasModule(chunk, "/src/mobile/MobileApp.tsx"), false, "desktop startup must not load MobileApp.tsx");
  }

  const mobileGraph = collectGraph(mobileEntries);
  const mobileBytes = [...mobileGraph].reduce((size, c) => size + Buffer.byteLength(c.code), 0);
  t.diagnostic(`Mobile startup JavaScript: ${mobileBytes} bytes`);
  for (const chunk of mobileGraph) {
    assert.equal(hasModule(chunk, "/src/App.tsx"), false, "mobile entry must not load desktop App.tsx");
    assert.equal(hasModule(chunk, "/src/ipc/preview.ts"), false, "mobile entry must not load desktop preview.ts");
    assert.equal(hasModule(chunk, "/src/ipc/commands.ts"), false, "mobile entry must not load desktop commands.ts");
    assert.equal(hasModuleSegment(chunk, "/@xterm/"), false, "mobile entry must not load xterm");
  }

  const preview = [...chunks.values()].filter((c) => hasModule(c, "/src/ipc/preview.ts"));
  assert.equal(preview.length, 1, "all browser IPC calls should share one preview module");
  assert.equal(initial.has(preview[0]), false, "the preview database is reachable at desktop startup");
  assert.ok(preview[0].isDynamicEntry);

  const overview = [...chunks.values()].find((c) => hasModule(c, "/src/tasks/TaskOverview.tsx"));
  assert.ok(overview?.isDynamicEntry);
  assert.equal(initial.has(overview), false, "task polling must stay out of the startup graph");
  const taskImports = collectGraph([overview]);
  for (const chunk of taskImports) {
    assert.equal(
      hasModuleSegment(chunk, "/@xterm/"),
      false,
      "listing tasks must not load the terminal renderer"
    );
  }

  // HUD WebViews must stay isolated from the main desktop App shell and heavy chat dependencies.
  const hudRoot = [...chunks.values()].find((c) => hasModule(c, "/src/components/ComputerHudWindow.tsx"));
  assert.ok(hudRoot?.isDynamicEntry, "computer HUD must be a dynamic entry");
  const hudGraph = collectGraph([...desktopEntries, hudRoot]);
  const hudBytes = [...hudGraph].reduce((size, c) => size + Buffer.byteLength(c.code), 0);
  t.diagnostic(`Computer HUD JavaScript: ${hudBytes} bytes`);
  for (const chunk of hudGraph) {
    assert.equal(hasModule(chunk, "/src/App.tsx"), false, "computer HUD must not load App.tsx");
    assert.equal(hasModule(chunk, "/src/ipc/preview.ts"), false, "computer HUD must not load preview.ts");
    assert.equal(hasModuleSegment(chunk, "/react-virtuoso/"), false, "computer HUD must not load react-virtuoso");
    assert.equal(hasModuleSegment(chunk, "/marked/"), false, "computer HUD must not load marked");
  }

  const rippleRoot = [...chunks.values()].find((c) => hasModule(c, "/src/components/ComputerRippleWindow.tsx"));
  assert.ok(rippleRoot?.isDynamicEntry, "click ripple HUD must be a dynamic entry");
  const rippleGraph = collectGraph([...desktopEntries, rippleRoot]);
  const rippleBytes = [...rippleGraph].reduce((size, c) => size + Buffer.byteLength(c.code), 0);
  t.diagnostic(`Click Ripple HUD JavaScript: ${rippleBytes} bytes`);
  for (const chunk of rippleGraph) {
    assert.equal(hasModule(chunk, "/src/App.tsx"), false, "click ripple HUD must not load App.tsx");
    assert.equal(hasModule(chunk, "/src/ipc/commands.ts"), false, "click ripple HUD must not load commands.ts");
    assert.equal(hasModule(chunk, "/src/i18n/index.ts"), false, "click ripple HUD must not load i18n");
    assert.equal(hasModuleSegment(chunk, "/lucide-react/"), false, "click ripple HUD must not load lucide-react");
  }
});

test("native commands use IPC and preserve empty project and false archive filters", async () => {
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (name, args) => {
        calls.push([name, args]);
        if (name === "bootstrap_state") return structuredClone(wireFixtures.bootstrap);
        if (name === "get_computer_control_status") return structuredClone(wireFixtures.control);
        if (name === "get_ollie_paused") return false;
        return name === "search_threads" ? [] : null;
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

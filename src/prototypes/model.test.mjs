import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prototypePrompt, prototypeRefreshKey, prototypesForTurn, prototypeStatus, requestsPrototype } from "./model.ts";
import { previewPrototypes, previewPrototype, publishPreviewPrototype, forkPreviewPrototypes, prunePreviewPrototypes } from "./preview.ts";
import { checkedResponse } from "../ipc/transport.ts";

const summary = (version, turnId = `turn${version}`) => ({
  prototypeId: "proto_fixture", threadId: "thread", turnId, version, title: "Demo", createdAt: "fixture",
});

test("prototype IPC responses use generated bounded metadata/source shapes", () => {
  const item = summary(1);
  assert.deepEqual(checkedResponse("list_prototypes", [item]), [item]);
  assert.deepEqual(checkedResponse("get_prototype", { summary: item, html: "<html></html>" }), { summary: item, html: "<html></html>" });
  assert.throws(() => checkedResponse("get_prototype", { summary: item, html: { unsafe: true } }));
  assert.throws(() => checkedResponse("list_prototypes", [{ ...item, version: "1" }]));
});

test("historical cards keep their own revision and updates are not new artifacts", () => {
  const versions = [summary(1), summary(2), summary(3, "turn2"), { ...summary(1, "turn2"), prototypeId: "another" }];
  assert.deepEqual(prototypesForTurn(versions, "turn1"), [versions[0]]);
  assert.deepEqual(prototypesForTurn(versions, "turn2"), [versions[2], versions[3]]);
  const prompt = prototypePrompt(true, versions[0]);
  assert.match(prompt, /proto_fixture/);
  assert.match(prompt, /V1/);
  assert.match(prompt, /同一个原型/);
  assert.match(prototypePrompt(true, undefined, 7), /#7/);
});

test("catalog refresh follows durable publications not every streamed token", () => {
  const turn = { turnId: "t", status: "running", toolCalls: [] };
  assert.equal(prototypeRefreshKey([turn]), prototypeRefreshKey([{ ...turn, assistantText: "delta" }]));
  const calls = [{ name: "publish_prototype", callId: "c", status: "running" }];
  assert.notEqual(prototypeRefreshKey([{ ...turn, toolCalls: calls }]),
    prototypeRefreshKey([{ ...turn, toolCalls: [{ ...calls[0], status: "completed" }] }]));
  const patchCalls = [{ name: "patch_prototype", callId: "p", status: "running" }];
  assert.notEqual(prototypeRefreshKey([{ ...turn, toolCalls: patchCalls }]),
    prototypeRefreshKey([{ ...turn, toolCalls: [{ ...patchCalls[0], status: "completed" }] }]));
  assert.notEqual(prototypeRefreshKey([turn]), prototypeRefreshKey([{ ...turn, status: "completed" }]));
});

test("sandbox protocol only accepts bounded display status for the current frame session", () => {
  assert.equal(prototypeStatus({ type: "run_command", session: "s" }, "s"), null);
  assert.equal(prototypeStatus({ type: "ollie-prototype-status", session: "other", kind: "rendered", message: "" }, "s"), null);
  assert.equal(prototypeStatus({ type: "ollie-prototype-status", session: "s", kind: "invoke", message: "x" }, "s"), null);
  assert.equal(prototypeStatus({ type: "ollie-prototype-status", session: "s", kind: "error", message: "x".repeat(500) }, "s").message.length, 400);
});

test("prototype intent selects the same output in English and Chinese", () => {
  for (const request of ["给效果图", "做个可交互的界面", "/prototype", "UI mockup"]) assert.equal(requestsPrototype(request), true);
  assert.equal(requestsPrototype("explain the code"), false);
});

test("preview fixtures follow version, fork, edit and deletion boundaries", () => {
  const first = { threadId: "prototype-test", turnId: "one", seq: 1, prompt: "效果图" };
  const second = { ...first, turnId: "two", seq: 2, prompt: "改成深色" };
  const v1 = publishPreviewPrototype(first, [first]);
  const v2 = publishPreviewPrototype(second, [first, second]);
  assert.equal(v1.prototypeId, v2.prototypeId);
  assert.equal(v2.version, 2);
  assert.notEqual(previewPrototype(first.threadId, v1.prototypeId, 1, [first]).html,
    previewPrototype(first.threadId, v2.prototypeId, 2, [first, second]).html);
  assert.throws(() => previewPrototype("other", v1.prototypeId, 1, [first]));
  const copy = { ...first, threadId: "fork", turnId: "fork-one" };
  forkPreviewPrototypes(first.threadId, [first, second], [copy]);
  prunePreviewPrototypes(first.threadId, [first]);
  assert.equal(previewPrototypes(first.threadId, [first, second]).length, 1);
  prunePreviewPrototypes(first.threadId, []);
  assert.equal(previewPrototypes("fork", [copy]).length, 1);
  assert.equal(previewPrototypes(first.threadId, [first, second]).length, 0);
  prunePreviewPrototypes("fork", []);
});

test("dedicated frame CSP does not loosen the app script policy", () => {
  const policy = JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8"));
  for (const directive of ["default-src 'none'", "connect-src 'none'", "worker-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) {
    assert.ok(policy.csp.includes(directive));
  }
  assert.ok(!policy.csp.includes("'unsafe-eval'"));
  const config = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const app = config.app.security.csp;
  assert.ok(app.includes("frame-src ollie-prototype://localhost/frame"));
  assert.ok(!/script-src[^;]*unsafe-inline/.test(app));
  const source = readFileSync(new URL("./PrototypeFrame.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('sandbox="allow-scripts"'));
  for (const permission of ["allow-same-origin", "allow-forms", "allow-popups", "allow-top-navigation"]) {
    assert.ok(!source.includes(permission));
  }
  assert.ok(source.includes("event.source !== frame.current?.contentWindow"));
});

test("picks are bounded, structural, scoped to one viewport and never include freeform fields", async () => {
  const { pickedSelector, targetedPrompt, selectionInPrompt, implementationPrompt } = await import("./model.ts");
  const node = { tag: "button", id: "pair", index: 2, value: "secret" };
  const selector = pickedSelector([{ ...node, tag: "section", id: "" }, node]);
  assert.equal(selector, "section:nth-of-type(2) > button#pair");
  for (const bad of [null, [], Array(11).fill(node), [{ ...node, index: -1 }],
    [{ ...node, id: "bad\nmessage" }], [{ ...node, tag: "button onclick" }]]) assert.equal(pickedSelector(bad), null);
  const target = { item: summary(2), device: "phone", selector };
  for (const zh of [true,false]) {
    const prompt = targetedPrompt(zh, target, "make it bigger");
    assert.ok(!prompt.includes("secret"));
    assert.match(prompt, /"device":"phone"/);
    assert.match(prompt, /"version":2/);
    assert.equal(selectionInPrompt(prompt, [summary(1)]), null);
    assert.equal(selectionInPrompt("before" + prompt, [summary(2)]), null);
    assert.equal(selectionInPrompt(prompt, [summary(2)]).text, "make it bigger");
    assert.deepEqual(selectionInPrompt(prompt, [summary(2)]).target, target);
    assert.match(implementationPrompt(zh, target.item), /proto_fixture.*V2/);
  }
});

test("restore appends an exact copy while the original turn keeps its published snapshot", async () => {
  const { restorePreviewPrototype } = await import("./preview.ts");
  const a = { threadId: "restore", turnId: "t1", seq: 1, prompt: "原型" };
  const b = { ...a, turnId: "t2", seq: 2, prompt: "深色" };
  const turns = [a,b];
  const v1 = publishPreviewPrototype(a, [a]);
  const id = v1.prototypeId;
  const v2 = publishPreviewPrototype(b, turns);
  assert.throws(() => restorePreviewPrototype("other", id, 1, 2, turns));
  assert.throws(() => restorePreviewPrototype(a.threadId, id, 1, 2, [a,{ ...b, status: "running" }]));
  const restored = restorePreviewPrototype(a.threadId, id, 1, 2, turns);
  assert.equal(restored.version, 3);
  assert.equal(restored.restoredFrom, 1);
  assert.throws(() => restorePreviewPrototype(a.threadId, id, 1, 2, turns));
  assert.deepEqual(prototypesForTurn([v1,v2,restored], "t2"), [v2]);
  assert.equal(previewPrototype(a.threadId,id,1,turns).html, previewPrototype(a.threadId,id,3,turns).html);
  assert.deepEqual(checkedResponse("restore_prototype", restored), restored);
  prunePreviewPrototypes(a.threadId, []);
});

test("implementation prompts are detected even when appended to an existing draft", async () => {
  const { implementationPrompt, isImplementationPrompt } = await import("./model.ts");
  for (const zh of [true, false]) {
    const prompt = implementationPrompt(zh, summary(2));
    assert.equal(isImplementationPrompt(prompt), true);
    assert.equal(isImplementationPrompt("Keep existing notes\n\n" + prompt), true);
  }
  assert.equal(isImplementationPrompt("生成一个交互原型"), false);
  assert.equal(isImplementationPrompt("Create an interactive prototype"), false);
});

test("standalone export template hardens its iframe and Composer omits the rejected prototype button", () => {
  const standalone = readFileSync(new URL("./standalone.html", import.meta.url), "utf8");
  assert.ok(standalone.includes('sandbox="allow-scripts"'));
  assert.ok(standalone.includes('referrerpolicy="no-referrer"'));
  for (const feature of ["camera 'none'", "microphone 'none'", "clipboard-read 'none'", "display-capture 'none'", "usb 'none'"]) {
    assert.ok(standalone.includes(feature), `missing ${feature}`);
  }
  const composer = readFileSync(new URL("../components/Composer.tsx", import.meta.url), "utf8");
  assert.ok(!composer.includes("交互原型"));
  assert.ok(composer.includes('region ? "plan" : mode, !!project && canUseTools'));
});

test("prototype MCP tool names, CLI availability and localized labels work across agents", async () => {
  const { isPrototypeWriteTool, prototypeRefreshKey } = await import("./model.ts");
  const { prototypeAutoAvailable, prototypeDisabledReason } = await import("../ipc/ollieTools.ts");
  const { toolDisplayName } = await import("../utils/toolSummary.ts");
  const { createTranslator } = await import("../i18n/index.ts");

  assert.equal(isPrototypeWriteTool("ollie_tool_publish_prototype"), true);
  assert.equal(isPrototypeWriteTool("ollie_tool_patch_prototype"), true);
  assert.equal(isPrototypeWriteTool("mcp__ollie_prototype__ollie_tool_publish_prototype"), true);
  assert.equal(isPrototypeWriteTool("ollie_tool_read_prototype"), false);
  assert.equal(isPrototypeWriteTool("publish_prototype"), true);
  assert.equal(isPrototypeWriteTool("mcp__ollie_prototype__publish_prototype"), true);
  assert.equal(isPrototypeWriteTool("ollie_prototype:patch_prototype"), true);
  assert.equal(isPrototypeWriteTool("ollie_prototype/read_prototype"), false);

  const key = prototypeRefreshKey([{
    turnId: "t1",
    status: "running",
    toolCalls: [{ name: "ollie_tool_publish_prototype", callId: "c1", status: "completed" }],
  }]);
  assert.ok(key.includes("c1:completed"));

  const on = { prototypeUse: { enabled: true } };
  const off = { prototypeUse: { enabled: false } };
  assert.equal(prototypeAutoAvailable(on, true, "ollie", null), true);
  assert.equal(prototypeAutoAvailable(on, false, "codex", null), true);
  assert.equal(prototypeAutoAvailable(on, false, "claude", null), true);
  assert.equal(prototypeAutoAvailable(on, false, "antigravity", null), true);
  assert.equal(prototypeAutoAvailable(on, false, "dsh", null), true);
  assert.equal(prototypeAutoAvailable(on, false, "codex", { identity: "ssh", target: "h", address: "h" }), false);
  assert.equal(prototypeDisabledReason(on, false, "codex", { identity: "ssh", target: "h", address: "h" }), "olliePrototypeSshOff");
  assert.equal(prototypeAutoAvailable(off, true, "ollie", null), false);
  assert.equal(prototypeDisabledReason(off, false, "codex", null), "olliePrototypeOff");

  const tZh = createTranslator("zh-CN");
  assert.equal(toolDisplayName("ollie_tool_publish_prototype", true, tZh), "保存交互原型");
  assert.equal(toolDisplayName("ollie_tool_patch_prototype", true, tZh), "局部更新交互原型");
  assert.equal(toolDisplayName("ollie_tool_read_prototype", true, tZh), "读取原型");
  assert.equal(toolDisplayName("mcp__ollie_prototype__publish_prototype", false, tZh), "保存交互原型");
  assert.equal(toolDisplayName("ollie_prototype:patch_prototype", false, tZh), "局部更新交互原型");
  assert.equal(toolDisplayName("ollie_prototype/read_prototype", false, tZh), "读取原型");
});

test("multi-target picks, tablet viewport, semantic hints, and CLI/repair prompts round-trip safely", async () => {
  const {
    PROTOTYPE_VIEWPORTS,
    pickedTarget,
    targetedPrompt,
    selectionInPrompt,
    implementationPrompt,
    isImplementationPrompt,
    repairPrompt,
  } = await import("./model.ts");

  assert.deepEqual(PROTOTYPE_VIEWPORTS.tablet, { width: 768, height: 1024 });

  const detail = pickedTarget({
    path: [{ tag: "button", id: "pair", index: 1 }],
    role: "button",
    classes: ["btn", "btn-primary", "bad class!", "a", "b", "c"],
    label: "  <script>配对设备</script>\n{ok}  ",
    value: "secret-form-value",
  });
  assert.deepEqual(detail, {
    selector: "button#pair",
    role: "button",
    classes: ["btn", "btn-primary", "a", "b"],
    label: "script 配对设备 /script ok",
  });
  assert.equal(pickedTarget({ path: [] }), null);
  assert.equal(pickedTarget(null), null);

  const item = summary(2);
  const t1 = { item, device: "tablet", ...detail };
  const t2 = { item, device: "tablet", selector: "section:nth-of-type(2)", classes: ["card"] };
  for (const zh of [true, false]) {
    const single = targetedPrompt(zh, t1, "increase padding");
    assert.ok(!single.includes("secret-form-value"));
    const parsedSingle = selectionInPrompt(single, [item]);
    assert.deepEqual(parsedSingle.target, t1);
    assert.deepEqual(parsedSingle.targets, [t1]);
    assert.equal(parsedSingle.text, "increase padding");

    const multi = targetedPrompt(zh, [t1, t2], "align both");
    const parsedMulti = selectionInPrompt(multi, [item]);
    assert.deepEqual(parsedMulti.target, t1);
    assert.deepEqual(parsedMulti.targets, [t1, t2]);
    assert.equal(parsedMulti.text, "align both");
    assert.equal(selectionInPrompt("tampered" + multi, [item]), null);

    const cliPrompt = implementationPrompt(zh, item, { cliAgent: true });
    assert.ok(!cliPrompt.includes("read_prototype"));
    assert.match(cliPrompt, /Demo.*proto_fixture.*V2/);
    assert.equal(isImplementationPrompt(cliPrompt), true);

    const rep = repairPrompt(zh, item, "ReferenceError: boom is not defined");
    assert.match(rep, /proto_fixture/);
    assert.match(rep, /V2/);
    assert.match(rep, /ReferenceError: boom is not defined/);
  }
});

test("computeLineDiff and slugifyPrototypeTitle handle normal edits and edge cases", async () => {
  const { computeLineDiff, slugifyPrototypeTitle, prototypeDownloadName } = await import("./model.ts");

  const diff = computeLineDiff("a\nb\nc\nd", "a\nb2\nc\ne\nd");
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.equal(diff.truncated, false);
  assert.deepEqual(
    diff.lines.map(l => `${l.kind}:${l.oldLine ?? "-"}:${l.newLine ?? "-"}:${l.text}`),
    ["context:1:1:a", "del:2:-:b", "add:-:2:b2", "context:3:3:c", "add:-:4:e", "context:4:5:d"],
  );
  const identical = computeLineDiff("same\nlines", "same\nlines");
  assert.equal(identical.added, 0);
  assert.equal(identical.removed, 0);

  assert.equal(slugifyPrototypeTitle("Ollie 远程控制 · 交互概念"), "Ollie-远程控制-交互概念");
  assert.equal(slugifyPrototypeTitle("Settings Modal (Dark)!"), "Settings-Modal-Dark");
  assert.equal(slugifyPrototypeTitle("   ... / \\\\ "), "Ollie");
  assert.equal(prototypeDownloadName("My App", 3, true), "My-App-v3.png");
  assert.equal(prototypeDownloadName("", 2, false), "Ollie-v2.html");
});

test("preview backend supports rename, delete, and cross-thread copy/promote", async () => {
  const {
    renamePreviewPrototype,
    deletePreviewPrototype,
    copyPreviewPrototypeToThread,
  } = await import("./preview.ts");
  const t1 = { threadId: "proto-ops", turnId: "turn-1", seq: 1, prompt: "原型", status: "completed" };
  const t2 = { threadId: "proto-ops", turnId: "turn-2", seq: 2, prompt: "深色", status: "completed" };
  const targetTurn = { threadId: "proto-target", turnId: "target-1", seq: 1, prompt: "seed", status: "completed" };
  const v1 = publishPreviewPrototype(t1, [t1]);
  const v2 = publishPreviewPrototype(t2, [t1, t2]);

  const renamed = renamePreviewPrototype(t1.threadId, v1.prototypeId, "Remote Control Hub", [t1, t2]);
  assert.equal(renamed.title, "Remote Control Hub");
  assert.equal(renamed.version, 2);
  assert.ok(previewPrototypes(t1.threadId, [t1, t2]).every(p => p.title === "Remote Control Hub"));
  assert.throws(() => renamePreviewPrototype(t1.threadId, v1.prototypeId, "   ", [t1, t2]));

  const copied = copyPreviewPrototypeToThread(t1.threadId, v2.prototypeId, 2, [t1, t2], targetTurn.threadId, targetTurn.turnId);
  assert.equal(copied.threadId, targetTurn.threadId);
  assert.equal(copied.version, 1);
  assert.equal(copied.title, "Remote Control Hub");
  assert.equal(
    previewPrototype(targetTurn.threadId, copied.prototypeId, 1, [targetTurn]).html,
    previewPrototype(t1.threadId, v2.prototypeId, 2, [t1, t2]).html,
  );

  assert.throws(() => deletePreviewPrototype(t1.threadId, v1.prototypeId, [t1, { ...t2, status: "running" }]));
  assert.equal(deletePreviewPrototype(t1.threadId, v1.prototypeId, [t1, t2]), 2);
  assert.equal(previewPrototypes(t1.threadId, [t1, t2]).length, 0);
  assert.equal(previewPrototypes(targetTurn.threadId, [targetTurn]).length, 1);

  prunePreviewPrototypes(targetTurn.threadId, []);
});

test("canvasBridge bounds statusByThread with LRU eviction and supports forgetting deleted threads", async () => {
  const {
    publishPrototypeCanvasStatus,
    getPrototypeCanvasStatus,
    forgetPrototypeCanvasStatus,
  } = await import("./canvasBridge.ts");

  for (let i = 0; i < 140; i++) {
    publishPrototypeCanvasStatus({
      threadId: `thr_lru_${i}`,
      count: 1,
      latestVersion: 1,
      latestTitle: `Proto ${i}`,
      open: false,
    });
  }
  // Oldest entries beyond 128 cap are evicted; recent ones are retained
  assert.equal(getPrototypeCanvasStatus("thr_lru_0").count, 0);
  assert.equal(getPrototypeCanvasStatus("thr_lru_139").count, 1);

  forgetPrototypeCanvasStatus("thr_lru_139");
  assert.equal(getPrototypeCanvasStatus("thr_lru_139").count, 0);

  for (let i = 0; i < 140; i++) forgetPrototypeCanvasStatus(`thr_lru_${i}`);
});

test("desktop streaming performance and lifecycle invariants stay intact in UI modules", () => {
  const trajView = readFileSync(new URL("../panes/trajectory/TrajectoryView.tsx", import.meta.url), "utf8");
  assert.ok(trajView.includes("const TRAJECTORY_VIRTUOSO_COMPONENTS"));
  assert.ok(trajView.includes("components={TRAJECTORY_VIRTUOSO_COMPONENTS}"));
  assert.ok(!trajView.includes("Footer: footer ? () =>"));

  const swimlane = readFileSync(new URL("../panes/trajectory/TrajectorySwimlane.tsx", import.meta.url), "utf8");
  assert.ok(swimlane.includes("canvas.width !== pixelWidth || canvas.height !== pixelHeight"));
  assert.ok(swimlane.includes("ctx.setTransform(dpr, 0, 0, dpr, 0, 0)"));

  const canvas = readFileSync(new URL("./PrototypeCanvas.tsx", import.meta.url), "utf8");
  assert.ok(canvas.includes("React.memo(function PrototypeCanvas"));
  assert.ok(canvas.includes("panel.current.style.width = `${next}%`"));

  const frame = readFileSync(new URL("./PrototypeFrame.tsx", import.meta.url), "utf8");
  assert.ok(frame.includes("React.memo(function PrototypeFrame"));

  const filesPanel = readFileSync(new URL("../workbench/FilesPanel.tsx", import.meta.url), "utf8");
  assert.ok(filesPanel.includes("jumpSeq"));
  assert.ok(filesPanel.includes("lastHandledJumpSeqRef"));

  const composer = readFileSync(new URL("../components/Composer.tsx", import.meta.url), "utf8");
  assert.ok(composer.includes("const before = draft.read();"));
  assert.ok(composer.includes("if (draft.read() !== before) return;"));

  const remote = readFileSync(new URL("../panes/settings/RemoteControlSection.tsx", import.meta.url), "utf8");
  assert.ok(remote.includes("mountedRef"));
  assert.ok(remote.includes("seqRef"));
  assert.ok(remote.includes("document.hidden"));
});

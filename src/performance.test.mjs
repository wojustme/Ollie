// Run with Node 22.6+ using pnpm test:frontend. No WebView or CLI is required.
import test from "node:test";
import assert from "node:assert/strict";
import { effectiveMode, modelWarmup, patchBudget } from "./ipc/performance.ts";
import {
  extractPlainTextSnippet,
  formatTurnNavCounter,
  formatTurnTimestamp,
} from "./i18n/index.ts";
import { PAGE_SIZE, seekPage, mergeLatestPage, mergeTurnPage } from "./ipc/history.ts";
import { reviewerFor, reviewerForTurn, clearPreparing, handoffFrom, historyActions } from "./ipc/collaboration.ts";
import { previewBackend } from "./ipc/preview.ts";
import { createThreadUpdates, shouldApplyThreadUpdate } from "./ipc/threadUpdates.ts";
import { getEffortsForModel, getSpeedsForModel, resolveModelTiers } from "./utils/agents.ts";
import { updateMarkdownStream, clearMarkdownCache, renderMarkdownCached } from "./utils/markdown.ts";

const page = (end) => Array.from({ length: PAGE_SIZE }, (_, i) => ({
  seq: end + i + 1 - PAGE_SIZE, status: "completed",
}));

test("Codex and Antigravity use the selected model's live tiers, including explicit empty lists", () => {
  const catalog = {
    codex: [
      { id: "other", supportedEfforts: [], supportedSpeeds: [] },
      { id: "preferred", isDefault: true, supportedEfforts: ["high"], supportedSpeeds: ["fast"] },
    ],
    antigravity: [
      { id: "base", isDefault: true, supportedEfforts: ["low"], supportedSpeeds: [] },
      { id: "orchestrator", supportedEfforts: [], supportedSpeeds: [] },
    ],
  };
  const choices = (agent, model) => ({
    ...getEffortsForModel(agent, model, [], catalog),
    speeds: getSpeedsForModel(agent, model, [], catalog),
  });
  const cleared = { reasoningEffort: null, inferenceSpeed: null };
  assert.deepEqual(resolveModelTiers(choices("codex", ""), "high", "fast"),
    { reasoningEffort: "high", inferenceSpeed: "fast" });
  assert.deepEqual(resolveModelTiers(choices("codex", "other"), "high", "fast"), cleared);
  assert.deepEqual(resolveModelTiers(choices("antigravity", "base"), "high", "fast"), cleared);
  assert.deepEqual(resolveModelTiers(choices("antigravity", ""), "low", "fast"),
    { reasoningEffort: "low", inferenceSpeed: null });
  assert.deepEqual(resolveModelTiers(choices("antigravity", "orchestrator"), "low", "fast"), cleared);
  assert.deepEqual(resolveModelTiers(choices("codex", "preferred"), "", ""), cleared);
});

test("custom models retain their own tiers when the CLI catalog refreshes", () => {
  const overrides = { codex: { customModels: [
    { id: "added", supportedEfforts: ["low"], supportedSpeeds: [] },
  ] } };
  const catalog = { codex: [{ id: "provided", isDefault: true }] };
  assert.deepEqual(getEffortsForModel("codex", "added", [], catalog, overrides).efforts, ["low"]);
  assert.deepEqual(getSpeedsForModel("codex", "added", [], catalog, overrides), []);
});

test("search pages stay bounded while the live conversation tail remains available", () => {
  let turns = page(1000);
  const latest = turns.at(-1);
  for (let end = PAGE_SIZE; end < 1000; end += PAGE_SIZE) {
    turns = mergeTurnPage(turns, page(end), end);
    assert.ok(turns.length <= 4 * PAGE_SIZE);
    assert.equal(turns.at(-1), latest);
    const seqs = turns.map((t) => t.seq);
    assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b));
    for (const record of page(end)) assert.ok(seqs.includes(record.seq));
  }
});

test("history reads do not rewind streamed output and reverts discard future turns", () => {
  const active = { seq: 98, status: "running", assistantText: "stream" };
  const current = [active, { seq: 99, status: "completed" }];
  const saved = [...page(97), { seq: 98, status: "running", assistantText: "" }];
  const merged = mergeLatestPage(current, saved, false);
  assert.equal(merged.at(-2), active);
  assert.equal(merged.at(-1), current[1]);
  assert.deepEqual(mergeLatestPage(merged, page(55), true), page(55));
});

test("incremental Markdown handles split fences, interior blank lines and content replacement", () => {
  const code = "~~~ts\r\nlet n = 3;\n\n" + "x".repeat(300) + "\n~~~\n";
  const content = "intro\n" + code + "tail";
  for (const chunkSize of [1, 4, 17, 2048]) {
    let stream = null;
    for (let i = 0; i < content.length; i += chunkSize) {
      const partial = content.slice(0, i + chunkSize);
      stream = updateMarkdownStream(stream, partial);
      assert.equal(stream.blocks.join("") + stream.tail, partial);
    }
    assert.deepEqual(stream.blocks, ["intro\n", code]);
    assert.equal(stream.tail, "tail");
    assert.deepEqual(updateMarkdownStream(stream, "again").blocks, []);
  }
});

test("large code folds without duplicating payload or allowing raw Markdown HTML", () => {
  const source = "~~~js\n" + "const str = '<script>';\n".repeat(90) + "~~~";
  const result = renderMarkdownCached(source, "Copy", "Expand", true);
  const { html, folded } = result;
  assert.match(html, /<details><summary>Expand<\/summary>/);
  assert.ok(!html.includes("const str"));
  assert.deepEqual(folded, [source.slice(6, -4)]);
  assert.match(html, /data-folded="0"/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("data-copy-code="));
  assert.deepEqual(result, renderMarkdownCached(source, "Copy", "Expand", false));
  assert.equal(result, renderMarkdownCached(source, "Copy", "Expand", true));
  clearMarkdownCache();
  assert.notEqual(result, renderMarkdownCached(source, "Copy", "Expand", true));
  assert.deepEqual(renderMarkdownCached("no code", "Copy", "Expand", false).folded, []);
});

test("only completed Codex and Antigravity writer turns offer peer review", () => {
  assert.equal(reviewerFor("codex"), "antigravity");
  assert.equal(reviewerFor("antigravity"), "codex");
  assert.equal(reviewerFor("custom-acp"), null);
  const turn = { status: "completed", agentId: "codex" };
  assert.equal(reviewerForTurn(turn), "antigravity");
  assert.equal(reviewerForTurn({ ...turn, reviewOfSeq: 1 }), null);
  for (const status of ["cancelled", "failed", "pending", "running"]) {
    assert.equal(reviewerForTurn({ ...turn, status }), null);
  }
});

test("an isolated review does not hide handoff when its reviewer becomes the writer", () => {
  const writer = { status: "completed", agentId: "codex", seq: 1 };
  const review = { status: "completed", agentId: "antigravity", reviewOfSeq: 1, seq: 2 };
  const turns = [writer, review, { ...review, seq: 3 }];
  assert.equal(handoffFrom(turns, "antigravity"), "codex");
  assert.equal(handoffFrom(turns, "codex"), "antigravity");
  assert.equal(handoffFrom([writer, { ...review, status: "failed" }], "codex"), null);
  assert.equal(handoffFrom([...turns, { ...writer, seq: 4 }], "codex"), null);
  assert.equal(handoffFrom(undefined, "codex"), null);
});

test("forked history disables only actions that cannot recover the selected workspace", () => {
  const git = { isGitRepo: true, worktreePolicy: "isolated_worktree" };
  const copied = { seq: 1, preSnapshotRef: null, postSnapshotRef: null };
  const oldReview = { seq: 2, reviewOfSeq: 1 };
  const writer = { seq: 3, preSnapshotRef: "pre", postSnapshotRef: "post" };
  const review = { seq: 4, reviewOfSeq: 1 };
  const repeated = { seq: 5, reviewOfSeq: 1 };
  const turns = [copied, oldReview, writer, review, repeated];
  const actions = (turn) => historyActions(turn, turns, git, "/child");
  assert.deepEqual(actions(copied), { canFork: false, canRevert: false });
  assert.deepEqual(actions(oldReview), { canFork: false, canRevert: false });
  assert.deepEqual(actions(writer), { canFork: true, canRevert: true });
  assert.deepEqual(actions(review), { canFork: true, canRevert: false });
  assert.equal(actions(repeated).canFork, true);
  assert.equal(historyActions(review, [copied, review], git, "/child").canFork, true);
  assert.equal(historyActions(copied, turns, git, null).canFork, true);
  assert.deepEqual(historyActions(copied, turns, { ...git, worktreePolicy: "shared_in_place" }, null),
    { canFork: true, canRevert: false });
  assert.deepEqual(historyActions(copied, turns, { ...git, isGitRepo: false }, null),
    { canFork: true, canRevert: true });
  assert.deepEqual(historyActions(copied, turns, undefined, null),
    { canFork: true, canRevert: true });
  assert.deepEqual(historyActions(oldReview, turns, undefined, null),
    { canFork: true, canRevert: false });
});

test("preview backend supports project-less direct chats end-to-end without affecting projects", async () => {
  const initial = await previewBackend.bootstrapState();
  const sampleDirect = initial.threads.find((t) => t.projectId === null);
  assert.ok(sampleDirect, "initial preview includes a sample standalone direct chat");
  assert.equal(sampleDirect.worktreePath, null);
  assert.equal(sampleDirect.worktreeBranch, null);

  const created = await previewBackend.createThread({ projectId: null });
  assert.equal(created.projectId, null);
  assert.equal(created.worktreePath, null);
  assert.equal(created.worktreeBranch, null);
  assert.equal(created.activeAgentId, initial.settings.defaultAgentId);

  const createdUndefined = await previewBackend.createThread({ title: "Ad-hoc Question" });
  assert.equal(createdUndefined.projectId, null);
  assert.equal(createdUndefined.title, "Ad-hoc Question");
  assert.equal(createdUndefined.worktreePath, null);
  assert.equal(createdUndefined.worktreeBranch, null);

  const directDiff = await previewBackend.getThreadDiff(created.threadId);
  assert.deepEqual(directDiff.files, []);
  assert.equal(directDiff.totalAdditions, 0);
  assert.equal(directDiff.totalDeletions, 0);
  await assert.rejects(previewBackend.landWorktree(created.threadId));

  const startedTurn = await previewBackend.sendMessage({
    threadId: created.threadId,
    prompt: "Explain Rust Pin<T> in three sentences",
  });
  assert.equal(startedTurn.preSnapshotRef, null);
  assert.equal(startedTurn.postSnapshotRef, null);
  await previewBackend.cancelTurn(created.threadId);
  const titled = (await previewBackend.bootstrapState()).threads.find(
    (t) => t.threadId === created.threadId
  );
  assert.equal(titled.title, "Explain Rust Pin<T> in three sentences");
  assert.deepEqual(await previewBackend.listSnapshotSeqs(created.threadId), []);

  const forked = await previewBackend.forkThread(sampleDirect.threadId, 1);
  assert.equal(forked.projectId, null);
  assert.equal(forked.worktreePath, null);
  assert.equal(forked.worktreeBranch, null);

  const reverted = await previewBackend.revertThreadToTurn(forked.threadId, 1);
  assert.equal(reverted.projectId, null);
  assert.equal(reverted.historyEpoch, forked.historyEpoch + 1);

  const hits = await previewBackend.searchThreads("Ad-hoc Question", 10);
  assert.ok(hits.some((h) => h.threadId === createdUndefined.threadId && h.projectId === null));

  const tempProj = await previewBackend.createProject({
    name: "temp-cleanup-proj",
    repoRootPath: "/tmp/temp-cleanup-proj",
  });
  const projThread = await previewBackend.createThread({ projectId: tempProj.projectId });
  await previewBackend.deleteProject(tempProj.projectId);
  const afterDelete = await previewBackend.bootstrapState();
  assert.ok(!afterDelete.threads.some((t) => t.threadId === projThread.threadId));
  assert.ok(afterDelete.threads.some((t) => t.threadId === created.threadId));
  assert.ok(afterDelete.threads.some((t) => t.threadId === sampleDirect.threadId));

  await previewBackend.deleteThread(created.threadId);
  await previewBackend.deleteThread(createdUndefined.threadId);
  await previewBackend.deleteThread(forked.threadId);
  const finalState = await previewBackend.bootstrapState();
  assert.ok(!finalState.threads.some((t) => t.threadId === created.threadId));
  assert.ok(!finalState.threads.some((t) => t.threadId === createdUndefined.threadId));
  assert.ok(!finalState.threads.some((t) => t.threadId === forked.threadId));
});

test("a late send acknowledgement cannot release a queued peer review", () => {
  const send = { kind: "message" };
  const review = { kind: "review", turnSeq: 5, agentId: "codex" };
  const jobs = { a: review, b: send };
  assert.equal(clearPreparing(jobs, "a", send), jobs);
  assert.equal(clearPreparing(jobs, "a", { ...review }), jobs);
  assert.deepEqual(clearPreparing(jobs, "a", review), { b: send });
  assert.deepEqual(jobs, { a: review, b: send });
});

test("preview reviews preserve the writer configuration, isolate inputs and skip Git snapshots", async () => {
  const { threads } = await previewBackend.bootstrapState();
  const author = threads.find((t) => t.activeAgentId === "antigravity");
  const { threadId } = author;
  const before = await previewBackend.listSnapshotSeqs(threadId);
  const review = await previewBackend.reviewTurn(threadId, 1);
  assert.equal(review.reviewOfSeq, 1);
  assert.equal(review.agentId, "codex");
  assert.equal(review.handoffFromAgentId, "antigravity");
  assert.equal(review.executionMode, "plan");
  assert.equal(review.modelId, null);
  assert.deepEqual(review.attachments, []);
  await assert.rejects(previewBackend.steerTurn(threadId, "change a file"));
  await previewBackend.cancelTurn(threadId);
  const after = (await previewBackend.bootstrapState()).threads.find((t) => t.threadId === threadId);
  assert.equal(after.activeAgentId, author.activeAgentId);
  assert.equal(after.activeModelId, author.activeModelId);
  assert.equal(after.executionMode, author.executionMode);
  assert.equal((await previewBackend.listTurns(threadId)).at(-1).status, "cancelled");
  assert.deepEqual(await previewBackend.listSnapshotSeqs(threadId), before);
});

import { createDraftCache } from "./ipc/drafts.ts";

test("drafts restore text and picked files only in the originating thread", () => {
  const drafts = createDraftCache();
  const parent = drafts.forThread("parent");
  const file = { attachmentId: "1", name: "image.png" };
  const leave = parent.subscribe(() => {});
  parent.setPrompt("describe");
  const finish = parent.begin(parent.read(), "stage");
  leave();
  const child = drafts.forThread("fork");
  child.setPrompt("unrelated");
  const restored = drafts.forThread("parent");
  let changes = 0;
  const stop = restored.subscribe(() => changes++);
  assert.equal(restored.read().pending.kind, "stage");
  assert.equal(restored.begin(restored.read(), "send"), undefined);
  finish(true, [file]);
  assert.equal(changes, 1);
  assert.equal(restored.read().prompt, "describe");
  assert.deepEqual(restored.read().attachments, [file]);
  assert.equal(child.read().prompt, "unrelated");
  assert.deepEqual(child.read().attachments, []);
  restored.remove(file);
  assert.deepEqual(parent.read().attachments, []);
  stop();
});

test("late acknowledgements preserve new edits and failed sends keep the original draft", () => {
  const drafts = createDraftCache();
  const editor = drafts.forThread("thread");
  editor.setPrompt("message");
  const file = { attachmentId: "1", name: "data.txt" };
  editor.begin(editor.read(), "stage")(true, [file]);
  editor.begin(editor.read(), "send")(false);
  assert.equal(editor.read().prompt, "message");
  assert.deepEqual(editor.read().attachments, [file]);
  const steer = editor.begin(editor.read(), "steer");
  steer(true);
  assert.equal(editor.read().prompt, "");
  assert.deepEqual(editor.read().attachments, [file]);
  editor.setPrompt("send this");
  const send = editor.begin(editor.read(), "send");
  const restored = drafts.forThread("thread");
  restored.setPrompt("keep this");
  send(true);
  assert.equal(restored.read().prompt, "keep this");
  assert.deepEqual(restored.read().attachments, []);
  const finalSend = restored.begin(restored.read(), "send");
  finalSend(true);
  assert.equal(drafts.forThread("thread").read().prompt, "");
});

test("draft cache bounds inactive text and ignores replies after thread deletion", () => {
  const drafts = createDraftCache(2, 8);
  const editor = drafts.forThread("editing");
  const leave = editor.subscribe(() => {});
  editor.setPrompt("typing a longer message");
  const waiting = drafts.forThread("waiting");
  const latePicker = waiting.begin(waiting.read(), "stage");
  for (const id of ["one", "two", "three"]) drafts.forThread(id).setPrompt("abc");
  assert.equal(drafts.forThread("one").read().prompt, "");
  assert.equal(drafts.forThread("two").read().prompt, "abc");
  drafts.forThread("three").setPrompt("123456");
  assert.equal(drafts.forThread("two").read().prompt, "");
  assert.equal(editor.read().prompt, "typing a longer message");
  assert.equal(waiting.read().pending.kind, "stage");
  drafts.discard("waiting");
  latePicker(true, [{ attachmentId: "orphan" }]);
  assert.deepEqual(waiting.read().attachments, []);
  assert.equal(waiting.read().pending, undefined);
  leave();
});

test("slow CLI switches persist in order, coalesce queued preferences and isolate threads", async () => {
  const saved = [];
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const queue = createThreadUpdates(async (input) => {
    saved.push(input);
    if (saved.length === 1) await gate;
  }, assert.fail);
  const first = queue.enqueue({ threadId: "a", activeAgentId: "codex" });
  await Promise.resolve();
  const changes = [];
  for (let i = 0; i < 100; i++) {
    changes.push(queue.enqueue({ threadId: "a", activeAgentId: i % 2 ? "codex" : "antigravity" }));
  }
  changes.push(queue.enqueue({ threadId: "a", activeModelId: "codex-only", inferenceSpeed: "fast" }));
  changes.push(queue.enqueue({ threadId: "a", activeAgentId: "antigravity" }));
  changes.push(queue.enqueue({ threadId: "a", reasoningEffort: "low" }));
  await queue.enqueue({ threadId: "b", pinned: true });
  assert.equal(queue.pending("a"), first);
  assert.equal(queue.pending("b"), undefined);
  assert.equal(saved.length, 2);
  unblock();
  await Promise.all(changes);
  assert.equal(queue.pending("a"), undefined);
  assert.deepEqual(saved, [
    { threadId: "a", activeAgentId: "codex" },
    { threadId: "b", pinned: true },
    { threadId: "a", activeAgentId: "antigravity", activeModelId: null, reasoningEffort: "low", inferenceSpeed: null },
  ]);
  await queue.enqueue({ threadId: "a", inferenceSpeed: null });
  assert.equal(saved.length, 4);
});

test("reopening a thread retains its latest selection and failed saves stop waiting operations", async () => {
  const writes = [];
  const errors = [];
  let fail;
  const firstWrite = new Promise((_, reject) => { fail = reject; });
  const queue = createThreadUpdates(async (patch) => {
    writes.push(patch);
    if (writes.length === 1) await firstWrite;
  }, (error) => errors.push(error.message));
  const first = queue.enqueue({ threadId: "a", activeAgentId: "codex" });
  await Promise.resolve();
  const last = queue.enqueue({ threadId: "a", activeAgentId: "antigravity" });
  const waitingSend = queue.pending("a");
  const waitingFork = queue.pending("a");
  assert.equal(queue.latest("b"), undefined);
  assert.equal(queue.latest("a").activeAgentId, "antigravity");
  const snapshots = [];
  const unsubscribe = queue.subscribe(() => snapshots.push(queue.latest("a")));
  const model = queue.enqueue({ threadId: "a", activeModelId: "new-model" });
  assert.equal(snapshots.at(-1).activeAgentId, "antigravity");
  assert.equal(snapshots.at(-1).activeModelId, "new-model");
  fail(new Error("temporary error"));
  assert.deepEqual(await Promise.all([first, last, model, waitingSend, waitingFork]),
    [false, false, false, false, false]);
  assert.deepEqual(errors, ["temporary error"]);
  assert.deepEqual(writes[1], { threadId: "a", activeAgentId: "antigravity", activeModelId: "new-model" });
  assert.equal(snapshots.at(-1), undefined);
  assert.equal(queue.pending("a"), undefined);
  unsubscribe();
  assert.equal(await queue.enqueue({ threadId: "a", activeAgentId: "codex" }), true);
});

test("reselecting the saved CLI keeps a queued model, switching CLIs clears it", async () => {
  const writes = [];
  const queue = createThreadUpdates(async patch => { writes.push(patch); }, assert.fail);
  for (const activeAgentId of ["codex", "antigravity"]) {
    void queue.enqueue({ threadId: "t", activeModelId: "codex-only" });
    await queue.enqueue({ threadId: "t", activeAgentId }, "codex");
  }
  assert.equal(writes[0].activeModelId, "codex-only");
  assert.equal(writes[1].activeModelId, null);
});

test("duplicate thread replies do not invalidate history or rewind newer events", () => {
  const current = { updatedAt: "2026-01-01T00:00:01.001Z", activeAgentId: "antigravity" };
  assert.equal(shouldApplyThreadUpdate(current, { ...current }), false);
  assert.equal(shouldApplyThreadUpdate(current, { updatedAt: "2026-01-01T00:00:01.000Z", activeAgentId: "codex" }), false);
  assert.equal(shouldApplyThreadUpdate(current, { ...current, activeAgentId: "codex" }), true);
  assert.equal(shouldApplyThreadUpdate(current, { ...current, updatedAt: "2026-01-01T00:00:01.002Z" }), true);
});

import { attachmentName, stageBatch } from "./ipc/attachmentBatch.ts";

test("pasted image names reflect the clipboard format and keep valid filenames", () => {
  assert.equal(attachmentName({ name: "", type: "image/png" }), "image.png");
  assert.equal(attachmentName({ name: "截图.jpg", type: "image/png" }), "截图.jpg.png");
  assert.equal(attachmentName({ name: "test.JPG", type: "image/jpeg" }), "test.JPG");
  assert.equal(attachmentName({ name: "Note.md", type: "text/markdown" }), "Note.md");
});

test("known file and batch limits are checked before reading clipboard bytes", async () => {
  const mib = 1024 * 1024;
  const calls = [];
  const stage = async file => {
    calls.push(file);
    return { sizeBytes: file.size };
  };
  const small = {size: 1};
  assert.equal(await stageBatch([], [{ size: 8 * mib + 1 }], stage), null);
  assert.equal(await stageBatch([{ sizeBytes: 6 * mib }], [small, { size: 6 * mib }], stage), null);
  assert.equal(await stageBatch([], Array(9).fill(small), stage), null);
  assert.equal(calls.length, 0);
  assert.equal((await stageBatch([], Array(8).fill(small), stage)).length, 8);
  assert.equal((await stageBatch([], [{ size: 8 * mib }, { size: 4 * mib }], stage)).length, 2);
});

test("a failed drop preserves existing images and edits, and staging survives switching the same thread's agent", async () => {
  const cache = createDraftCache();
  const editor = cache.forThread("chat");
  const image = { name: "image.png", sizeBytes: 1024 };
  const file = { name: "文件.md", sizeBytes: 30 };
  const prompt = "    indented\n".repeat(100);
  editor.setPrompt(prompt);
  editor.begin(editor.read(), "stage")(true, [image]);
  const complete = editor.begin(editor.read(), "stage");
  const result = await stageBatch([image], ["first", "second"], async path => {
    if (path === "first") return file;
    editor.setPrompt(prompt + "more");
    return { sizeBytes: 8 * 1024 * 1024 + 1 };
  });
  assert.equal(result, null);
  complete(false);
  assert.deepEqual(editor.read().attachments, [image]);
  const finish = editor.begin(editor.read(), "stage");
  const reopened = cache.forThread("chat");
  reopened.setPrompt(prompt + "final\n");
  finish(true, [file]);
  assert.deepEqual(reopened.read().attachments, [image, file]);
  assert.equal(reopened.read().prompt, prompt + "final\n");
  assert.deepEqual(cache.forThread("other").read().attachments, []);
});

test("seeks read a compact neighbourhood while retaining the newest page and active turn", () => {
  const tail = page(5000);
  let turns = tail;
  for (const seq of [1, 12, 41, 4999, 5000, ...Array.from({ length: 40 }, (_, i) => 101 * i + 1)]) {
    const { before, limit } = seekPage(seq);
    assert.ok(limit < PAGE_SIZE);
    const batch = page(before - 1).slice(-limit).filter((t) => t.seq > 0 && t.seq <= 5000);
    turns = mergeTurnPage(turns, batch, before - 1);
    assert.ok(turns.some((turn) => turn.seq === seq));
    assert.equal(turns.at(-1), tail.at(-1));
    assert.ok(turns.length <= 4 * PAGE_SIZE);
  }
});

test("only foreground Performance warms enabled installed builtins and preloads the next diff", () => {
  const items = ["codex", "antigravity", "custom"].map((agentId) => ({ agentId, installed: true }));
  const eco = { files: 2, preload: false };
  const perf = { files: 8, preload: true };
  const mode = (performanceMode, onBattery) => effectiveMode({ settings: { performanceMode }, onBattery });
  assert.deepEqual(patchBudget(mode("balanced", true), true), eco);
  assert.deepEqual(patchBudget(mode("balanced", false), true), { files: 8, preload: false });
  assert.deepEqual(patchBudget(mode("performance", true), true), perf);
  for (const m of ["eco", "balanced", "performance"]) {
    assert.deepEqual(modelWarmup(m, false, items), []);
    assert.deepEqual(patchBudget(m, false), { files: 0, preload: false });
    if (m !== "performance") assert.deepEqual(modelWarmup(m, true, items), []);
  }
  assert.deepEqual(modelWarmup("performance", true, items), ["codex", "antigravity"]);
  assert.deepEqual(modelWarmup("performance", true, items, { codex: { enabled: false } }), ["antigravity"]);
  items[0].installed = false;
  items[1].custom = true;
  assert.deepEqual(modelWarmup("performance", true, items), []);
});

test("folded code remains independent across blocks, locales, cache eviction and later streams", () => {
  const first = "<tag>" + "你".repeat(8300);
  const second = "line\n".repeat(81) + "& end";
  const body = "~~~html\n" + first + "\n~~~\n\n~~~text\n" + second + "\n~~~";
  const saved = renderMarkdownCached(body, "复制", "展开", true);
  assert.deepEqual(saved.folded, [first, second]);
  assert.match(saved.html, /data-folded="0"/);
  assert.match(saved.html, /data-folded="1"/);
  assert.ok(!saved.html.includes(first) && !saved.html.includes("line"));
  clearMarkdownCache();
  const updated = renderMarkdownCached(body.replace(first, "x"), "Copy", "Expand", false);
  assert.deepEqual(updated.folded, [second]);
  assert.ok(updated.html.includes(">x</code>"));
  assert.equal(saved.folded.length, 2);
  assert.deepEqual(saved.folded, [first, second]);
});

test("formatTurnTimestamp formats local YYYY-MM-DD HH:mm:ss and rejects invalid input", () => {
  const sample = new Date(2026, 11, 25, 21, 0, 57);
  assert.equal(formatTurnTimestamp(sample.toISOString()), "2026-12-25 21:00:57");
  const singleDigits = new Date(2026, 0, 5, 4, 7, 9);
  assert.equal(formatTurnTimestamp(singleDigits.toISOString()), "2026-01-05 04:07:09");
  assert.equal(formatTurnTimestamp("not-a-timestamp"), "");
});

test("formatTurnNavCounter zero-pads single-digit turns in zh-CN and en-US", () => {
  assert.equal(formatTurnNavCounter(7, 7, "zh-CN"), "第 07 轮 / 7");
  assert.equal(formatTurnNavCounter(7, 7, "en-US"), "Turn 07 / 7");
  assert.equal(formatTurnNavCounter(1, 12, "zh-CN"), "第 01 轮 / 12");
  assert.equal(formatTurnNavCounter(12, 12, "en-US"), "Turn 12 / 12");
  assert.equal(formatTurnNavCounter(105, 120, "zh-CN"), "第 105 轮 / 120");
});

test("extractPlainTextSnippet strips markdown fences, headings, tables, and emphasis while preserving identifiers", () => {
  const rich = [
    "### Key Changes",
    "- **Coalesced Streaming (`src/ipc/store.ts`)**: `turn_delta` buffers in `cis_md_manager`.",
    "> Note: [docs](https://example.com) and ![chart](https://example.com/a.png)",
    "",
    "| 日期 | 天气 | 气温 |",
    "| --- | :---: | ---: |",
    "| 12月25日 | 小雨 | 25～30°C |",
    "",
    "```ts",
    "function hiddenCode() { return 42; }",
    "```",
    "",
    "Tail _emphasis_ and __strong__ text.",
  ].join("\n");

  const plain = extractPlainTextSnippet(rich);
  assert.ok(!plain.includes("###"));
  assert.ok(!plain.includes("```"));
  assert.ok(!plain.includes("hiddenCode"));
  assert.ok(!plain.includes("|"));
  assert.ok(!plain.includes("**"));
  assert.ok(plain.includes("Key Changes"));
  assert.ok(plain.includes("turn_delta"));
  assert.ok(plain.includes("cis_md_manager"));
  assert.ok(plain.includes("12月25日 小雨 25～30°C"));
  assert.ok(plain.includes("Tail emphasis and strong text."));

  // Unclosed streaming fence should still be stripped cleanly
  assert.equal(
    extractPlainTextSnippet("Checking status:\n~~~json\n{\"pending\": true"),
    "Checking status:"
  );

  // Code-only replies fall back to compact code text without fence markers
  assert.equal(
    extractPlainTextSnippet("```sql\nSELECT * FROM turns_fts;\n```"),
    "SELECT * FROM turns_fts;"
  );

  // Long snippets truncate with ellipsis within maxLength
  const truncated = extractPlainTextSnippet("a".repeat(40), 12);
  assert.equal(truncated.length, 12);
  assert.ok(truncated.endsWith("…"));
  assert.equal(extractPlainTextSnippet("   \n  "), "");
});

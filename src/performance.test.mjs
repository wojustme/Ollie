import wireFixtures from "./ipc/fixtures.json" with { type: "json" };
// Run with Node 22.6+ using pnpm test:frontend. No WebView or CLI is required.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { effectiveMode, modelWarmup, patchBudget } from "./ipc/performance.ts";
import {
  createTranslator,
  extractPlainTextSnippet,
  formatTokenMetric,
  formatTurnDuration,
  formatTurnNavCounter,
  formatTurnTimestamp,
  formatTurnUsageTooltip,
} from "./i18n/index.ts";
import { PAGE_SIZE, seekPage, mergeLatestPage, mergeTurnPage } from "./ipc/history.ts";
import { reviewerFor, reviewerForTurn, clearPreparing, handoffFrom, historyActions, shouldShowContextTag } from "./ipc/collaboration.ts";
import { previewBackend } from "./ipc/preview.ts";
import { approvalChoices, approvalShortcut, TURN_PERMISSIONS } from "./ipc/approvals.ts";
import { createThreadUpdates, shouldApplyThreadUpdate } from "./ipc/threadUpdates.ts";
import {
  compactSpeedLabel,
  configuredTurnModelId,
  executionModeOptions,
  getEffortsForModel,
  getSpeedsForModel,
  mergeTurnMetadata,
  resolveModelTiers,
  resolveTurnHeaderMeta,
  supportsQueuedSteering,
} from "./utils/agents.ts";
import { updateMarkdownStream, clearMarkdownCache, renderMarkdownCached } from "./utils/markdown.ts";
import {
  resolveEffectiveToolCallStatus,
  summarizeTurnToolCalls,
  toolDisplayName,
} from "./utils/toolSummary.ts";

const page = (end) => Array.from({ length: PAGE_SIZE }, (_, i) => ({
  seq: end + i + 1 - PAGE_SIZE, status: "completed",
}));

test("permission choices use the same project ceiling for every agent and restrict SSH", () => {
  const zh = createTranslator("zh-CN");
  const modes = executionModeOptions(zh, "accept_edits");
  assert.deepEqual(modes.map(({ value, label }) => [value, label]), [
    ["plan", "仅规划（只读）"], ["supervised", "每次确认"], ["accept_edits", "自动编辑"], ["auto", "自动执行"],
  ]);
  assert.deepEqual(modes.filter((m) => m.locked && m.disabled).map((m) => m.value), ["auto"]);
  assert.ok(executionModeOptions(zh).every((m) => !m.disabled));
  assert.deepEqual(
    executionModeOptions(zh, null, { agentId: "ollie", direct: true }).map((m) => m.value),
    ["plan", "supervised", "auto"]
  );
  for (const agentId of ["antigravity", "dsh"]) {
    const options = executionModeOptions(zh, null, { agentId });
    assert.match(options.find((opt) => opt.value === "accept_edits").description, /执行命令前需确认/);
    assert.equal(options.find((opt) => opt.value === "auto").description, zh("modeAcpAutoDesc"));
    assert.match(options.find((opt) => opt.value === "auto").description, /免审批自动放行/);
  }
  for (const agentId of ["codex", "claude"]) {
    assert.equal(executionModeOptions(zh, null, { agentId }).at(-1).description, zh("modeAutoDesc"));
  }
  const remote = executionModeOptions(createTranslator("en-US"), "plan", { remote: true });
  assert.deepEqual(remote.map((m) => [m.label, m.disabled]), [["Plan", false], ["Ask for approval", true]]);
});

test("approval cards and shortcuts only offer scopes explicitly supported by the agent", async () => {
  const one = approvalChoices({ toolName: "Bash", detail: {} });
  assert.equal(one.canAllow, true);
  assert.equal(one.canAllowTurn, true);
  assert.equal(one.canRemember, false);
  const onceOnly = approvalChoices({
    toolName: "execute",
    detail: { options: [{ kind: "allow_once", name: "Allow" }, { kind: "reject_once", name: "Reject" }] },
  });
  assert.equal(onceOnly.canAllow, true);
  assert.equal(onceOnly.canAllowTurn, true);
  assert.equal(onceOnly.canRemember, false);
  assert.equal(onceOnly.allowLabel, "Allow");
  const mixed = { status: "pending", toolName: "execute",
    detail: { options: [{ kind: "allow_once" }, { kind: "allow_always" }] } };
  assert.equal(approvalChoices(mixed).canRemember, false);
  assert.equal(approvalShortcut(mixed, { key: "A", shiftKey: true }), null);
  const detail = { options: [{ kind: "allow_always", name: "Remember this command" }] };
  const native = approvalChoices({ toolName: "execute", detail });
  assert.equal(native.canAllow, false);
  assert.equal(native.canAllowTurn, false);
  assert.equal(native.canRemember, true);
  assert.equal(native.rememberLabel, "Remember this command");
  const profile = approvalChoices({ toolName: TURN_PERMISSIONS, detail });
  assert.equal(profile.canAllowTurn, false);
  assert.equal(profile.canRemember, false);
  assert.equal(profile.profile, true);
  await assert.rejects(previewBackend.resolveApproval("appr_1", "allow_always"), /permission scope/);
});

test("full access is scoped to an eligible local conversation, separate from CLI rules", () => {
  const thread = { threadId: "chat", activeAgentId: "claude", executionMode: "supervised", archived: false };
  const approval = { threadId: "chat", agentId: "claude", toolName: "Bash", detail: {} };
  assert.equal(approvalChoices(approval).canAllowSession, false);
  assert.equal(approvalChoices(approval, thread).canAllowSession, true);
  for (const change of [{ threadId: "other" }, { activeAgentId: "codex" }, { archived: true },
      { executionMode: "plan" }, { projectId: "p" }]) {
    assert.equal(approvalChoices(approval, { ...thread, ...change }).canAllowSession, false);
  }
  for (const change of [{ toolName: TURN_PERMISSIONS }, { detail: { options: [{ kind: "allow_always" }] } }]) {
    assert.equal(approvalChoices({ ...approval, ...change }, thread).canAllowSession, false);
  }
  for (const maxExecutionMode of [null, "plan", "supervised", "accept_edits", "auto"]) {
    const project = { projectId: "p", maxExecutionMode };
    const local = { ...thread, projectId: "p" };
    assert.equal(approvalChoices(approval, local, project).canAllowSession, !maxExecutionMode || maxExecutionMode === "auto");
    assert.equal(approvalChoices(approval, local, { ...project, ssh: {} }).canAllowSession, false);
  }
});

test("conversation ID controls distinguish the full turn ID from its visible number", async () => {
  await loadStoreModule();
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { I18nContext } = await import("./i18n/index.ts");
  const { CopyThreadId, CopyTurnId } = await import("./components/ConversationIds.tsx");
  const turn = { threadId: "thr_weather", turnId: "turn_weather_abc", seq: 4 };
  for (const locale of ["zh-CN", "en-US"]) {
    const t = createTranslator(locale);
    const render = (component, props) => renderToStaticMarkup(createElement(
      I18nContext.Provider, { value: { locale, t } }, createElement(component, props)
    ));
    for (const placement of ["sidebar", "header", "arena"]) {
      const thread = render(CopyThreadId, { threadId: turn.threadId, placement });
      assert.ok(thread.includes(t("copyThreadId")) && thread.includes(turn.threadId));
      assert.equal(thread.includes('role="menuitem"'), placement === "sidebar");
    }
    const row = render(CopyTurnId, { turn });
    assert.ok(row.includes(t("copyTurnId")) && row.includes("#4") && row.includes(turn.turnId));
    assert.ok(!row.includes(turn.threadId));
    assert.equal(render(CopyThreadId, { threadId: "", placement: "header" }), "");
    assert.equal(render(CopyTurnId, { turn: { ...turn, turnId: "" } }), "");
  }
});

test("web approval cards offer the four scopes in order in both languages", async () => {
  const { handleEngineEvent } = await loadStoreModule();
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { I18nContext } = await import("./i18n/index.ts");
  const { ApprovalCard } = await import("./components/ApprovalCard.tsx");
  const threadId = "web-approval";
  const approval = { threadId, agentId: "ollie", status: "pending", riskLevel: "medium", toolName: "web_fetch",
    detail: { ollieAction: "external", category: "web", target: "https://example.org/", arguments: { url: "https://example.org/" } } };
  const buttons = locale => {
    const html = renderToStaticMarkup(createElement(I18nContext.Provider, { value: { locale, t: createTranslator(locale) } },
      createElement(ApprovalCard, { approval })));
    return [...html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map(([, content]) => content.replace(/<[^>]+>/g, ""));
  };
  const thread = { threadId, projectId: null, activeAgentId: "ollie", status: "awaiting_approval", executionMode: "supervised" };
  try {
    handleEngineEvent({ type: "thread_updated", thread });
    assert.deepEqual(buttons("zh-CN"), ["允许本次", "允许本轮", "自动执行", "拒绝"]);
    assert.deepEqual(buttons("en-US"), ["Allow once", "Allow this turn", "Full access", "Deny"]);
    handleEngineEvent({ type: "thread_updated", thread: { ...thread, executionMode: "plan" } });
    assert.deepEqual(buttons("zh-CN"), ["允许本次", "允许本轮", "拒绝"]);
  } finally {
    handleEngineEvent({ type: "thread_deleted", threadId });
  }
});

test("Ollie approvals require complete previews for every scope and explicit clicks for grants", () => {
  const thread = { threadId: "chat", activeAgentId: "ollie", executionMode: "supervised" };
  const base = { status: "pending", agentId: "ollie", riskLevel: "medium", threadId: "chat" };
  const requests = [
    { toolName: "run_command", detail: { ollieAction: "shell", command: "npm test", cwd: ".", timeoutMs: 5000 } },
    ...["create_file", "edit_file", "delete_file"].map(toolName =>
      ({ toolName, detail: { ollieAction: "edit", path: "src/one.ts", diff: "-a\n+b" } })),
  ];
  for (const { toolName, detail } of requests) {
    const request = { ...base, toolName, detail: { ...detail, workspaceRoot: "/project", options: [{ kind: "allow_always" }] } };
    const choices = approvalChoices(request, thread);
    assert.equal(choices.action.kind, detail.ollieAction);
    assert.equal(choices.canAllow, true);
    assert.equal(choices.canAllowTurn, true);
    assert.equal(choices.canAllowSession, true);
    assert.equal(choices.canRemember, false);
    for (const key of ["a", "t", "A"]) assert.equal(approvalShortcut(request, { key, shiftKey: key === "A" }), null);
    assert.equal(approvalShortcut(request, { key: "d" }), "deny");
    for (const missing of [{}, detail, { ollieAction: detail.ollieAction, workspaceRoot: "/project" }]) {
      const incomplete = approvalChoices({ ...request, detail: missing }, thread);
      assert.equal(incomplete.canAllow || incomplete.canAllowTurn || incomplete.canAllowSession || incomplete.canRemember, false);
    }
  }
});

test("Ollie external tools offer turn and session grants only for matching, complete previews", () => {
  const thread = { threadId: "chat", activeAgentId: "ollie", executionMode: "supervised" };
  for (const [toolName, category] of [
    ["ollie_tool_web_search", "web"], ["ollie_tool_web_fetch", "web"],
    ["ollie_tool_browser_tabs", "browser"], ["ollie_tool_computer_windows", "computer"],
    ["ollie_mcp_list_tools", "mcp"], ["ollie_mcp_call_tool", "mcp"],
    ["ollie_mcp_github__list_issues", "mcp"], ["ollie_tool_parallel_tasks", "parallel"],
    ["web_search", "web"], ["web_fetch", "web"],
    ["browser_tabs", "browser"], ["computer_windows", "computer"], ["mcp_list_tools", "mcp"], ["mcp_call_tool", "mcp"],
    ["parallel_tasks", "parallel"]]) {
    const args = { server: "local", tool: "inspect", arguments: { name: "demo" } };
    const detail = { ollieAction: "external", category, target: "fixture", arguments: args, options: [{ kind: "allow_always" }] };
    const request = { status: "pending", agentId: "ollie", toolName, detail, threadId: "chat" };
    const choices = approvalChoices(request, thread);
    assert.deepEqual(choices.action, { kind: "external", category, target: "fixture", args });
    assert.equal(choices.canAllow, true);
    assert.equal(choices.canAllowTurn, true);
    assert.equal(choices.canAllowSession, true);
    assert.equal(choices.canRemember, false);
    if (category === "web") {
      const plan = approvalChoices(request, { ...thread, executionMode: "plan" });
      assert.equal(plan.canAllowTurn, true);
      assert.equal(plan.canAllowSession, false);
    }
    for (const key of ["a", "t", "A"]) assert.equal(approvalShortcut(request, { key, shiftKey: key === "A" }), null);
    for (const change of [{ arguments: null }, { arguments: [] }, { category: "unknown" }, { target: "" }, { ollieAction: undefined }]) {
      const invalid = approvalChoices({ ...request, detail: { ...detail, ...change } }, thread);
      assert.equal(invalid.canAllow || invalid.canAllowTurn || invalid.canAllowSession || invalid.canRemember, false);
    }
  }
});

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

test("streamed Markdown shares completed blocks until another paragraph or fence closes", () => {
  const empty = updateMarkdownStream(null, "");
  const paragraph = "段落".repeat(150) + "\n";
  const draft = updateMarkdownStream(empty, paragraph);
  assert.equal(draft.blocks, empty.blocks);
  const first = updateMarkdownStream(draft, paragraph + "\n");
  assert.notEqual(first.blocks, draft.blocks);
  assert.deepEqual(draft.blocks, []);
  assert.deepEqual(first.blocks, [first.source]);
  assert.equal(first.tail, "");

  const code = "~~~js\r\nconst x = 1;\n\n~~~\r\n";
  const partial = updateMarkdownStream(first, first.source + code.slice(0, -1));
  assert.equal(partial.blocks, first.blocks);
  assert.equal(partial.fence, "~~~");
  const final = updateMarkdownStream(partial, partial.source + "\n" + code + "尾");
  assert.notEqual(final.blocks, partial.blocks);
  assert.deepEqual(final.blocks, [first.source, code, code]);
  assert.deepEqual(partial.blocks, [first.source]);
  assert.equal(updateMarkdownStream(final, final.source + "部").blocks, final.blocks);

  const replacement = updateMarkdownStream(final, final.source.replace("段落", "改写"));
  assert.deepEqual(replacement, updateMarkdownStream(null, replacement.source));
  assert.deepEqual(updateMarkdownStream(partial, ""), empty);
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

test("the replay tag only appears on a handoff between agents outside reviews", () => {
  const first = { seq: 1, agentId: "codex", contextMode: "replay_folded" };
  const continued = { ...first, seq: 2, handoffFromAgentId: null };
  const switched = { ...continued, agentId: "claude", handoffFromAgentId: "codex" };
  assert.equal(shouldShowContextTag(first), false);
  assert.equal(shouldShowContextTag(continued), false);
  assert.equal(shouldShowContextTag({ ...continued, handoffFromAgentId: "codex" }), false);
  assert.equal(shouldShowContextTag(switched), true);
  assert.equal(shouldShowContextTag({ ...switched, reviewOfSeq: 1 }), false);
  assert.equal(shouldShowContextTag({ ...continued, contextMode: "native_resume" }), true);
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

async function previewRollback(threadId, seq) {
  const { stamp } = await previewBackend.previewRecovery(threadId, { kind: "turn", seq });
  return previewBackend.applyRecovery(stamp);
}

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

  const reverted = await previewRollback(forked.threadId, 1);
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

import { composerDrafts, createDraftCache } from "./ipc/drafts.ts";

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

test("formatTurnDuration formats sub-second, seconds, minutes, hours, live fallback, and invalid timestamps", () => {
  const baseMs = Date.parse("2026-12-25T14:00:00.000Z");
  const start = new Date(baseMs).toISOString();
  const at = (deltaMs) => new Date(baseMs + deltaMs).toISOString();

  // Missing or invalid timestamps
  assert.equal(formatTurnDuration("", at(1000), "zh-CN"), null);
  assert.equal(formatTurnDuration("not-a-date", at(1000), "zh-CN"), null);
  assert.equal(formatTurnDuration(start, null, "zh-CN"), null);
  assert.equal(formatTurnDuration(start, undefined, "en-US"), null);
  assert.equal(formatTurnDuration(start, "bad-date", "zh-CN", baseMs + 5000), null);
  assert.equal(formatTurnDuration(start, null, "zh-CN", Number.NaN), null);

  // Sub-second & clamped negative durations
  assert.equal(formatTurnDuration(start, at(-500), "zh-CN"), "< 1 秒");
  assert.equal(formatTurnDuration(start, at(-500), "en-US"), "< 1s");
  assert.equal(formatTurnDuration(start, at(0), "zh-CN"), "< 1 秒");
  assert.equal(formatTurnDuration(start, at(99), "en-US"), "< 1s");
  assert.equal(formatTurnDuration(start, at(100), "zh-CN"), "0.1 秒");
  assert.equal(formatTurnDuration(start, at(450), "zh-CN"), "0.5 秒");
  assert.equal(formatTurnDuration(start, at(450), "en-US"), "0.5s");
  assert.equal(formatTurnDuration(start, at(960), "zh-CN"), "1 秒");
  assert.equal(formatTurnDuration(start, at(960), "en-US"), "1s");

  // 1s .. 59s
  assert.equal(formatTurnDuration(start, at(1_000), "zh-CN"), "1 秒");
  assert.equal(formatTurnDuration(start, at(1_000), "en-US"), "1s");
  assert.equal(formatTurnDuration(start, at(18_000), "zh-CN"), "18 秒");
  assert.equal(formatTurnDuration(start, at(18_000), "en-US"), "18s");
  assert.equal(formatTurnDuration(start, at(59_999), "zh-CN"), "59 秒");
  assert.equal(formatTurnDuration(start, at(59_999), "en-US"), "59s");

  // 1m .. 59m 59s (exact screenshot match: 7 分 17 秒)
  assert.equal(formatTurnDuration(start, at(60_000), "zh-CN"), "1 分");
  assert.equal(formatTurnDuration(start, at(60_000), "en-US"), "1m");
  assert.equal(formatTurnDuration(start, at(125_000), "zh-CN"), "2 分 5 秒");
  assert.equal(formatTurnDuration(start, at(125_000), "en-US"), "2m 5s");
  assert.equal(formatTurnDuration(start, at(437_000), "zh-CN"), "7 分 17 秒");
  assert.equal(formatTurnDuration(start, at(437_000), "en-US"), "7m 17s");
  assert.equal(formatTurnDuration(start, at(3_599_000), "zh-CN"), "59 分 59 秒");
  assert.equal(formatTurnDuration(start, at(3_599_000), "en-US"), "59m 59s");

  // >= 1h
  assert.equal(formatTurnDuration(start, at(3_600_000), "zh-CN"), "1 小时");
  assert.equal(formatTurnDuration(start, at(3_600_000), "en-US"), "1h");
  assert.equal(formatTurnDuration(start, at(3_660_000), "zh-CN"), "1 小时 1 分");
  assert.equal(formatTurnDuration(start, at(3_660_000), "en-US"), "1h 1m");
  assert.equal(formatTurnDuration(start, at(3_605_000), "zh-CN"), "1 小时 0 分 5 秒");
  assert.equal(formatTurnDuration(start, at(3_605_000), "en-US"), "1h 0m 5s");
  assert.equal(formatTurnDuration(start, at(7_384_000), "zh-CN"), "2 小时 3 分 4 秒");
  assert.equal(formatTurnDuration(start, at(7_384_000), "en-US"), "2h 3m 4s");

  // Live fallback via nowMs when completedAt is null
  assert.equal(formatTurnDuration(start, null, "zh-CN", baseMs + 437_000), "7 分 17 秒");
  assert.equal(formatTurnDuration(start, undefined, "en-US", baseMs + 18_000), "18s");
});

test("formatTokenMetric and bilingual turn stats formatting match exact target presentation", () => {
  // < 1000
  assert.equal(formatTokenMetric(0), "0");
  assert.equal(formatTokenMetric(-12), "0");
  assert.equal(formatTokenMetric(Number.NaN), "0");
  assert.equal(formatTokenMetric(420), "420");
  assert.equal(formatTokenMetric(999), "999");

  // 1_000 .. 999_999 (including target screenshot values & trailing-zero trimming)
  assert.equal(formatTokenMetric(1_000), "1K");
  assert.equal(formatTokenMetric(6_800), "6.8K");
  assert.equal(formatTokenMetric(31_190), "31.19K");
  assert.equal(formatTokenMetric(136_740), "136.74K");
  assert.equal(formatTokenMetric(167_930), "167.93K");
  assert.equal(formatTokenMetric(999_990), "999.99K");
  assert.equal(formatTokenMetric(999_995), "1M");

  // >= 1_000_000
  assert.equal(formatTokenMetric(1_000_000), "1M");
  assert.equal(formatTokenMetric(1_200_000), "1.2M");
  assert.equal(formatTokenMetric(1_250_000), "1.25M");
  assert.equal(formatTokenMetric(2_345_678), "2.35M");

  // Exact target i18n strings & hover tooltips
  const tZh = createTranslator("zh-CN");
  const tEn = createTranslator("en-US");
  assert.equal(tZh("turnElapsed", { duration: "7 分 17 秒" }), "耗时 7 分 17 秒");
  assert.equal(tEn("turnElapsed", { duration: "7m 17s" }), "Elapsed 7m 17s");
  assert.equal(
    tZh("turnTokenStats", {
      input: formatTokenMetric(136_740),
      output: formatTokenMetric(31_190),
      total: formatTokenMetric(136_740 + 31_190),
    }),
    "输入 136.74K · 输出 31.19K · 合计 167.93K tokens"
  );
  assert.equal(
    tEn("turnTokenStats", {
      input: formatTokenMetric(136_740),
      output: formatTokenMetric(31_190),
      total: formatTokenMetric(136_740 + 31_190),
    }),
    "In 136.74K · Out 31.19K · Total 167.93K tokens"
  );

  const fullUsage = {
    inputTokens: 136_740,
    outputTokens: 31_190,
    cacheReadTokens: 84_200,
    cacheWriteTokens: 6_400,
    totalCostUsd: 0.2845,
  };
  assert.equal(
    formatTurnUsageTooltip(fullUsage, "zh-CN"),
    "输入：136,740 · 输出：31,190 · 合计：167,930 tokens · 缓存读取：84,200 · 缓存写入：6,400 · 费用：$0.2845"
  );
  assert.equal(
    formatTurnUsageTooltip(fullUsage, "en-US"),
    "Input: 136,740 · Output: 31,190 · Total: 167,930 tokens · Cache read: 84,200 · Cache write: 6,400 · Cost: $0.2845"
  );

  const bareUsage = {
    inputTokens: 5_420,
    outputTokens: 1_680,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalCostUsd: null,
  };
  assert.equal(
    formatTurnUsageTooltip(bareUsage, "zh-CN"),
    "输入：5,420 · 输出：1,680 · 合计：7,100 tokens"
  );
  assert.equal(
    formatTurnUsageTooltip(bareUsage, "en-US"),
    "Input: 5,420 · Output: 1,680 · Total: 7,100 tokens"
  );
});

test("resolveTurnHeaderMeta displays model, reasoning effort, and speed across explicit and default turns in zh-CN and en-US", async () => {
  const tZh = createTranslator("zh-CN");
  const tEn = createTranslator("en-US");

  // 1. Explicit 3-field Codex turns (standard, fast, priority alias, whitespace trimming)
  const codexStandard = {
    agentId: "codex",
    modelId: "gpt-6.3-astra",
    reasoningEffort: "xhigh",
    inferenceSpeed: "standard",
  };
  assert.equal(
    resolveTurnHeaderMeta(codexStandard, [], {}, undefined, null, tZh).text,
    "gpt-6.3-astra · 推理 xhigh · 速度 标准"
  );
  assert.equal(
    resolveTurnHeaderMeta(codexStandard, [], {}, undefined, null, tEn).text,
    "gpt-6.3-astra · Reasoning xhigh · Speed Standard"
  );

  const codexFast = {
    agentId: "codex",
    modelId: " gpt-6.3-astra ",
    reasoningEffort: " high ",
    inferenceSpeed: "fast",
  };
  assert.equal(
    resolveTurnHeaderMeta(codexFast, [], {}, undefined, null, tZh).text,
    "gpt-6.3-astra · 推理 high · 速度 极速"
  );
  assert.equal(
    resolveTurnHeaderMeta(codexFast, [], {}, undefined, null, tEn).text,
    "gpt-6.3-astra · Reasoning high · Speed Fast"
  );
  assert.equal(compactSpeedLabel("priority", tZh), "极速");
  assert.equal(compactSpeedLabel("priority", tEn), "Fast");

  // 2. Codex turn with null/null/null (Image 1 default-settings scenario)
  const codexAllNull = {
    agentId: "codex",
    modelId: null,
    reasoningEffort: null,
    inferenceSpeed: null,
  };
  // Builtin catalog fallback (default model gpt-6.1-sol with defaultEffort "low", speeds supported)
  const builtinZh = resolveTurnHeaderMeta(codexAllNull, [], {}, undefined, null, tZh);
  const builtinEn = resolveTurnHeaderMeta(codexAllNull, [], {}, undefined, null, tEn);
  assert.deepEqual(builtinZh.parts, ["gpt-6.1-sol", "推理 low", "速度 默认"]);
  assert.equal(builtinZh.text, "gpt-6.1-sol · 推理 low · 速度 默认");
  assert.equal(builtinEn.text, "gpt-6.1-sol · Reasoning low · Speed default");

  // Live discovered catalog with explicit defaultEffort
  const liveModels = {
    codex: [
      {
        id: "gpt-6.3-astra",
        displayName: "GPT-6.3 Astra",
        contextWindow: 256_000,
        isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "xhigh",
        supportedSpeeds: ["standard", "fast"],
      },
    ],
  };
  assert.equal(
    resolveTurnHeaderMeta(codexAllNull, [], liveModels, undefined, null, tZh).text,
    "gpt-6.3-astra · 推理 xhigh · 速度 默认"
  );
  assert.equal(
    resolveTurnHeaderMeta(codexAllNull, [], liveModels, undefined, null, tEn).text,
    "gpt-6.3-astra · Reasoning xhigh · Speed default"
  );

  // Doctor catalog without per-model defaultEffort falls back to "推理 默认" / "Reasoning default"
  const doctorItems = await previewBackend.runAgentDoctor();
  assert.equal(
    resolveTurnHeaderMeta(codexAllNull, doctorItems, {}, undefined, null, tZh).text,
    "gpt-5.3-codex · 推理 默认 · 速度 默认"
  );
  assert.equal(
    resolveTurnHeaderMeta(codexAllNull, doctorItems, {}, undefined, null, tEn).text,
    "gpt-5.3-codex · Reasoning default · Speed default"
  );

  // Thread fallback applies ONLY when activeAgentId matches and turn is not a peer review
  assert.equal(
    resolveTurnHeaderMeta(
      codexAllNull,
      [],
      {},
      undefined,
      { activeAgentId: "codex", activeModelId: "gpt-6-astra" },
      tZh
    ).text,
    "gpt-6-astra · 推理 medium · 速度 默认"
  );
  assert.equal(
    resolveTurnHeaderMeta(
      codexAllNull,
      [],
      {},
      undefined,
      { activeAgentId: "claude", activeModelId: "claude-opus-4-6" },
      tZh
    ).text,
    "gpt-6.1-sol · 推理 low · 速度 默认"
  );
  assert.equal(
    resolveTurnHeaderMeta(
      { ...codexAllNull, reviewOfSeq: 1 },
      [],
      {},
      undefined,
      { activeAgentId: "codex", activeModelId: "gpt-6-astra" },
      tZh
    ).text,
    "gpt-6.1-sol · 推理 low · 速度 默认"
  );

  // 3. Claude turns (no speed tiers -> 2 clean parts)
  const claudeExplicit = {
    agentId: "claude",
    modelId: "claude-sonnet-4-6",
    reasoningEffort: "high",
    inferenceSpeed: null,
  };
  assert.equal(
    resolveTurnHeaderMeta(claudeExplicit, [], {}, undefined, null, tZh).text,
    "claude-sonnet-4-6 · 推理 high"
  );
  assert.equal(
    resolveTurnHeaderMeta(claudeExplicit, [], {}, undefined, null, tEn).text,
    "claude-sonnet-4-6 · Reasoning high"
  );
  const claudeNull = {
    agentId: "claude",
    modelId: null,
    reasoningEffort: null,
    inferenceSpeed: null,
  };
  assert.equal(
    resolveTurnHeaderMeta(claudeNull, [], {}, undefined, null, tZh).text,
    "claude-sonnet-4-6 · 推理 medium"
  );
  assert.equal(
    resolveTurnHeaderMeta(claudeNull, [], {}, undefined, null, tEn).text,
    "claude-sonnet-4-6 · Reasoning medium"
  );

  // 4. Antigravity turns (normal model + effort-less orchestrator model)
  const agExplicit = {
    agentId: "antigravity",
    modelId: "gemini-4-neon",
    reasoningEffort: "xhigh",
    inferenceSpeed: null,
  };
  assert.equal(
    resolveTurnHeaderMeta(agExplicit, [], {}, undefined, null, tZh).text,
    "gemini-4-neon · 推理 xhigh"
  );
  assert.equal(
    resolveTurnHeaderMeta(agExplicit, [], {}, undefined, null, tEn).text,
    "gemini-4-neon · Reasoning xhigh"
  );
  assert.equal(
    resolveTurnHeaderMeta(
      { agentId: "antigravity", modelId: null, reasoningEffort: null, inferenceSpeed: null },
      [],
      {},
      undefined,
      null,
      tZh
    ).text,
    "gemini-4-neon · 推理 high"
  );
  const agOrchestrator = resolveTurnHeaderMeta(
    {
      agentId: "antigravity",
      modelId: "gemini-pro-orchestrator-neon",
      reasoningEffort: null,
      inferenceSpeed: null,
    },
    [],
    {},
    undefined,
    null,
    tEn
  );
  assert.deepEqual(agOrchestrator.parts, ["gemini-pro-orchestrator-neon"]);
  assert.equal(agOrchestrator.effortLabel, null);
  assert.equal(agOrchestrator.speedLabel, null);

  // 5. Unknown custom agent with empty catalog falls back cleanly to modelDefault + default effort
  assert.equal(
    resolveTurnHeaderMeta(
      { agentId: "custom-acp", modelId: null, reasoningEffort: null, inferenceSpeed: null },
      [],
      {},
      undefined,
      null,
      tZh
    ).text,
    "默认模型 · 推理 默认"
  );
  assert.equal(
    resolveTurnHeaderMeta(
      { agentId: "custom-acp", modelId: null, reasoningEffort: null, inferenceSpeed: null },
      [],
      {},
      undefined,
      null,
      tEn
    ).text,
    "Default model · Reasoning default"
  );

  // 6. Preview data exercises both explicit 3-field Codex turns and null/null/null default turns
  const weatherTurns = await previewBackend.listTurns("thr_direct_weather");
  const explicitPreview = weatherTurns.find(
    (t) => t.agentId === "codex" && t.modelId && t.reasoningEffort && t.inferenceSpeed
  );
  const defaultPreview = weatherTurns.find(
    (t) =>
      t.agentId === "codex" &&
      t.modelId === null &&
      t.reasoningEffort === null &&
      t.inferenceSpeed === null
  );
  assert.ok(explicitPreview, "preview includes explicit 3-field Codex turn");
  assert.ok(defaultPreview, "preview includes null/null/null default Codex turn");
  assert.equal(
    resolveTurnHeaderMeta(explicitPreview, doctorItems, {}, undefined, null, tZh).text,
    "gpt-5.3-codex · 推理 xhigh · 速度 标准"
  );
  assert.equal(
    resolveTurnHeaderMeta(defaultPreview, doctorItems, {}, undefined, null, tZh).text,
    "gpt-5.3-codex · 推理 默认 · 速度 默认"
  );
});

test("mergeTurnMetadata applies incremental turn_metadata_updated patches without clobbering existing fields", () => {
  const initial = {
    agentId: "codex",
    modelId: null,
    reasoningEffort: null,
    inferenceSpeed: null,
  };

  // Empty / whitespace-only patch is a referential no-op
  assert.equal(
    mergeTurnMetadata(initial, { modelId: "  ", reasoningEffort: null, inferenceSpeed: undefined }),
    initial
  );

  // First event supplies model + effort and preserves original configured default (null)
  const step1 = mergeTurnMetadata(initial, {
    modelId: " gpt-6.3-astra ",
    reasoningEffort: "xhigh",
    inferenceSpeed: null,
  });
  assert.notEqual(step1, initial);
  assert.deepEqual(step1, {
    agentId: "codex",
    modelId: "gpt-6.3-astra",
    requestedModelId: null,
    reasoningEffort: "xhigh",
    inferenceSpeed: null,
  });
  assert.equal(configuredTurnModelId(step1), null);

  // Second event fills speed while preserving model + effort + requestedModelId
  const step2 = mergeTurnMetadata(step1, {
    modelId: null,
    reasoningEffort: "",
    inferenceSpeed: "standard",
  });
  assert.deepEqual(step2, {
    agentId: "codex",
    modelId: "gpt-6.3-astra",
    requestedModelId: null,
    reasoningEffort: "xhigh",
    inferenceSpeed: "standard",
  });

  // Redundant identical event returns same reference
  assert.equal(
    mergeTurnMetadata(step2, {
      modelId: "gpt-6.3-astra",
      reasoningEffort: "xhigh",
      inferenceSpeed: "standard",
    }),
    step2
  );

  // Alias resolution (e.g. Claude "sonnet" -> "claude-sonnet-4-6") preserves original alias
  // across subsequent metadata updates.
  const aliasInitial = {
    agentId: "claude",
    modelId: "sonnet",
    reasoningEffort: null,
    inferenceSpeed: null,
  };
  const aliasResolved = mergeTurnMetadata(aliasInitial, {
    modelId: "claude-sonnet-4-6",
  });
  assert.equal(aliasResolved.modelId, "claude-sonnet-4-6");
  assert.equal(aliasResolved.requestedModelId, "sonnet");
  assert.equal(configuredTurnModelId(aliasResolved), "sonnet");
  const aliasUpdatedAgain = mergeTurnMetadata(aliasResolved, {
    modelId: "claude-opus-4-6",
  });
  assert.equal(aliasUpdatedAgain.modelId, "claude-opus-4-6");
  assert.equal(aliasUpdatedAgain.requestedModelId, "sonnet");
  assert.equal(configuredTurnModelId(aliasUpdatedAgain), "sonnet");
});

let storeModulePromise = null;
let hooksRegistered = false;
function ensureTsHooks() {
  if (hooksRegistered || typeof registerHooks !== "function") return;
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          context.parentURL &&
          (specifier.startsWith("./") || specifier.startsWith("../"))
        ) {
          for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
            const candidate = new URL(specifier + suffix, context.parentURL);
            if (existsSync(fileURLToPath(candidate))) {
              return nextResolve(candidate.href, context);
            }
          }
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url.endsWith(".tsx")) {
        const source = readFileSync(fileURLToPath(url), "utf8");
        const { outputText } = ts.transpileModule(source, {
          fileName: fileURLToPath(url),
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        });
        return { format: "module", source: outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

function loadStoreModule() {
  if (!storeModulePromise) {
    ensureTsHooks();
    storeModulePromise = import("./ipc/store.ts");
  }
  return storeModulePromise;
}

test("bootstrap replays events after its snapshot, including deletion and gate resolution", async () => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?startup-sync");
  const originalBoot = previewBackend.bootstrapState;
  const originalSubscribe = previewBackend.subscribe;
  const stops = [];
  let emit, enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const barrier = new Promise((resolve) => { release = resolve; });
  previewBackend.subscribe = (listener) => {
    emit = listener;
    const stop = originalSubscribe(listener);
    stops.push(stop);
    return stop;
  };
  previewBackend.bootstrapState = async () => {
    const snapshot = await originalBoot();
    enter(snapshot);
    await barrier;
    return snapshot;
  };
  try {
    const init = actions.init();
    assert.equal(actions.init(), init, "concurrent initialization shares one subscription");
    const snapshot = await entered;
    const thread = { ...snapshot.threads[0], threadId: "startup-new", title: "created during bootstrap" };
    emit({ type: "thread_updated", thread });
    emit({ type: "thread_deleted", threadId: snapshot.threads[0].threadId });
    const approval = { ...wireFixtures.approval, approvalId: "startup-approval", threadId: thread.threadId, status: "pending" };
    snapshot.pendingApprovals.push(approval);
    emit({ type: "approval_resolved", approval: { ...approval, status: "allowed" } });
    assert.equal(getState().bootstrapped, false);
    release();
    await init;
    assert.equal(getState().bootstrapped, true);
    assert.ok(getState().threads.some((t) => t.threadId === thread.threadId));
    assert.ok(!getState().threads.some((t) => t.threadId === snapshot.threads[0].threadId));
    assert.ok(!getState().pendingApprovals.some((a) => a.approvalId === approval.approvalId));
    assert.equal(stops.length, 1);
  } finally {
    release();
    previewBackend.bootstrapState = originalBoot;
    previewBackend.subscribe = originalSubscribe;
    stops.forEach((stop) => stop());
  }
});

test("failed bootstrap releases its subscription and retries without replaying stale events", async () => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?startup-retry");
  const originalBoot = previewBackend.bootstrapState;
  const originalSubscribe = previewBackend.subscribe;
  const stops = [];
  let calls = 0, stopped = 0, staleListener;
  previewBackend.subscribe = (listener) => {
    staleListener ??= listener;
    const stop = originalSubscribe(listener);
    stops.push(stop);
    return () => { stopped++; stop(); };
  };
  previewBackend.bootstrapState = async () => {
    if (++calls === 1) throw new Error("simulated transient IPC failure");
    return originalBoot();
  };
  try {
    await actions.init();
    assert.equal(getState().bootstrapped, false);
    assert.match(getState().bootstrapError, /simulated/);
    assert.equal(stopped, 1);
    staleListener({ type: "thread_updated", thread: { threadId: "stale-startup" } });
    await actions.init();
    assert.equal(calls, 2);
    assert.equal(getState().bootstrapped, true);
    assert.equal(getState().bootstrapError, null);
    assert.ok(!getState().threads.some((t) => t.threadId === "stale-startup"));
    await actions.init();
    assert.equal(calls, 2, "successful initialization is idempotent");
  } finally {
    previewBackend.bootstrapState = originalBoot;
    previewBackend.subscribe = originalSubscribe;
    stops.forEach((stop) => stop());
  }
});

test("lazy draft helpers classify direct and project draft keys accurately", async () => {
  const { DRAFT_THREAD_PREFIX, draftKeyForProject, isDraftThreadId } =
    await loadStoreModule();

  assert.equal(DRAFT_THREAD_PREFIX, "__draft__:");
  assert.equal(draftKeyForProject(null), "__draft__:direct");
  assert.equal(draftKeyForProject(""), "__draft__:direct");
  assert.equal(draftKeyForProject("   "), "__draft__:direct");
  assert.equal(draftKeyForProject("proj_alpha"), "__draft__:proj_alpha");
  assert.equal(draftKeyForProject("  proj_alpha  "), "__draft__:proj_alpha");

  assert.equal(isDraftThreadId("__draft__:direct"), true);
  assert.equal(isDraftThreadId("__draft__:proj_alpha"), true);
  assert.equal(isDraftThreadId("thr_123"), false);
  assert.equal(isDraftThreadId(""), false);
  assert.equal(isDraftThreadId(null), false);
  assert.equal(isDraftThreadId(undefined), false);
});

test("unsaved results retain output and pause queues; retry invokes storage only", async () => {
  const { getState, storeActions: actions, handleEngineEvent } = await loadStoreModule();
  await actions.init();
  const thread = await actions.createThread({ agentId: "codex" }, false);
  const id = thread.threadId;
  const turn = {
    turnId: "save-only-fixture", threadId: id, seq: 1, agentId: "codex",
    modelId: null, reasoningEffort: null, inferenceSpeed: null, executionMode: "supervised",
    prompt: "fixture", attachments: [], steeringNotes: [], toolCalls: [], planItems: [],
    assistantText: "", reasoningText: "", status: "running", errorMessage: null,
    preSnapshotRef: null, postSnapshotRef: null, usage: null, footprint: null,
    contextMode: "replay_folded", startedAt: new Date().toISOString(), completedAt: null,
  };
  const savedWindow = globalThis.window;
  try {
    handleEngineEvent({ type: "thread_updated", thread: { ...thread, status: "running" } });
    handleEngineEvent({ type: "turn_started", turn });
    assert.ok(await actions.sendOrQueueMessage({ threadId: id, prompt: "follow-up", attachments: [] }));
    const failure = { error: "simulated save fault", turn: { ...turn, status: "completed", assistantText: "keep this result" } };
    handleEngineEvent({ type: "turn_save_failed", failure });
    assert.equal(getState().turnsByThread[id][0].assistantText, "keep this result");
    assert.equal(getState().messageQueues[id].paused, true);
    actions.resumeMessageQueue(id);
    assert.equal(getState().messageQueues[id].paused, true);
    const calls = [];
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async (name, args) => { calls.push([name, args]); } } };
    await actions.retryTurnSave(id);
    assert.deepEqual(calls, [["retry_turn_save", { threadId: id, turnId: turn.turnId }]]);
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
    handleEngineEvent({ type: "turn_finished", turn: failure.turn });
    handleEngineEvent({ type: "thread_updated", thread: { ...thread, status: "idle" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(getState().turnSaveFailures[id], undefined);
    assert.equal(getState().messageQueues[id].paused, true, "saving must not auto-resume a paused outbox");
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
    await actions.deleteThread(id);
  }
});

test("repeated startDraftThread calls create 0 persisted threads until first message is sent", async () => {
  const {
    draftKeyForProject,
    getState,
    handleEngineEvent,
    isDraftThreadId,
    storeActions,
  } = await loadStoreModule();

  await storeActions.init();
  await storeActions.runDoctor();

  const initialThreadCount = getState().threads.length;
  const initialBackendCount = (await previewBackend.bootstrapState()).threads.length;
  const initialFocusSeq = getState().composerFocusSeq;

  // Create a dedicated project with a maxExecutionMode ceiling to verify project-scoped drafts
  const proj = await storeActions.createProject({
    name: "draft-ceiling-proj",
    repoRootPath: "/tmp/draft-ceiling-proj",
    defaultAgentId: "codex",
    defaultModelId: "gpt-5.3-codex",
    defaultReasoningEffort: "high",
    defaultInferenceSpeed: "standard",
    defaultExecutionMode: "supervised",
    maxExecutionMode: "accept_edits",
  });
  assert.ok(proj);
  // Simulate full native ProjectRecord metadata (including effort & speed defaults)
  handleEngineEvent({
    type: "project_updated",
    project: {
      ...proj,
      defaultReasoningEffort: "high",
      defaultInferenceSpeed: "standard",
    },
  });

  try {
    // Clicking + repeatedly across direct & project scopes creates ZERO persisted threads
    for (let i = 0; i < 10; i++) {
      const draft = storeActions.startDraftThread(null);
      assert.equal(draft.draftKey, "__draft__:direct");
      assert.equal(draft.projectId, null);
    }
    for (let i = 0; i < 5; i++) {
      const draft = storeActions.startDraftThread(proj.projectId);
      assert.equal(draft.draftKey, draftKeyForProject(proj.projectId));
      assert.equal(draft.projectId, proj.projectId);
    }

    assert.equal(getState().threads.length, initialThreadCount);
    assert.equal(
      (await previewBackend.bootstrapState()).threads.length,
      initialBackendCount
    );
    assert.equal(getState().activeThreadId, null);
    assert.equal(getState().activeTab, "chat");
    assert.equal(getState().composerFocusSeq, initialFocusSeq + 15);
    assert.ok(getState().draftThread && isDraftThreadId(getState().draftThread.draftKey));

    // Draft config updates delegate through updateThread with clamping & agent-switch resets
    const projDraftKey = draftKeyForProject(proj.projectId);
    assert.equal(getState().draftThread.activeAgentId, "codex");
    assert.equal(getState().draftThread.activeModelId, "gpt-5.3-codex");
    assert.equal(getState().draftThread.reasoningEffort, "high");
    assert.equal(getState().draftThread.inferenceSpeed, "standard");

    const modeSaved = await storeActions.updateThread({
      threadId: projDraftKey,
      executionMode: "auto",
    });
    assert.equal(modeSaved, true);
    assert.equal(getState().draftThread.executionMode, "accept_edits");

    // Switching agent clears model, effort, and speed
    assert.equal(
      storeActions.updateDraftThread({ activeAgentId: "claude" }),
      true
    );
    assert.equal(getState().draftThread.activeAgentId, "claude");
    assert.equal(getState().draftThread.activeModelId, null);
    assert.equal(getState().draftThread.reasoningEffort, null);
    assert.equal(getState().draftThread.inferenceSpeed, null);

    // Update model + composer text, switch away to an existing thread, then return to same draft
    await storeActions.updateThread({
      threadId: projDraftKey,
      activeAgentId: "claude",
      activeModelId: "claude-opus-4-6",
      reasoningEffort: "high",
      inferenceSpeed: null,
    });
    composerDrafts.forThread(projDraftKey).setPrompt("unsent project draft");

    const existingThreadId = getState().threads[0].threadId;
    storeActions.selectThread(existingThreadId);
    assert.equal(getState().activeThreadId, existingThreadId);
    assert.equal(getState().draftThread, null);

    const restored = storeActions.startDraftThread(proj.projectId);
    assert.equal(restored.activeAgentId, "claude");
    assert.equal(restored.activeModelId, "claude-opus-4-6");
    assert.equal(restored.reasoningEffort, "high");
    assert.equal(restored.executionMode, "accept_edits");
    assert.equal(
      composerDrafts.forThread(projDraftKey).read().prompt,
      "unsent project draft"
    );

    // Still ZERO threads created!
    assert.equal(getState().threads.length, initialThreadCount);
    assert.equal(
      (await previewBackend.bootstrapState()).threads.length,
      initialBackendCount
    );

    // Materialize a Direct Chat draft on first sendMessage
    const directDraft = storeActions.startDraftThread(null);
    await storeActions.updateThread({
      threadId: directDraft.draftKey,
      activeAgentId: "claude",
      activeModelId: "claude-sonnet-4-6",
      reasoningEffort: "medium",
      executionMode: "plan",
    });
    composerDrafts.forThread(directDraft.draftKey).setPrompt("First lazy direct message");

    const sent = await storeActions.sendMessage({
      threadId: directDraft.draftKey,
      prompt: "First lazy direct message",
      agentId: "claude",
      modelId: "claude-sonnet-4-6",
      reasoningEffort: "medium",
      inferenceSpeed: null,
      executionMode: "plan",
    });
    assert.equal(sent, true);

    const materializedId = getState().activeThreadId;
    assert.ok(materializedId && !isDraftThreadId(materializedId));
    assert.equal(getState().draftThread, null);
    assert.equal(getState().threads.length, initialThreadCount + 1);
    assert.equal(
      (await previewBackend.bootstrapState()).threads.length,
      initialBackendCount + 1
    );
    const materialized = getState().threads.find((t) => t.threadId === materializedId);
    assert.equal(materialized.projectId, null);
    assert.equal(materialized.activeAgentId, "claude");
    assert.equal(materialized.activeModelId, "claude-sonnet-4-6");
    assert.equal(materialized.executionMode, "plan");
    assert.equal(composerDrafts.forThread(directDraft.draftKey).read().prompt, "");

    // Next Direct Chat draft starts fresh (old cached config was cleared on materialization)
    const freshDirect = storeActions.startDraftThread(null);
    assert.equal(freshDirect.executionMode, "supervised");

    await storeActions.cancelTurn(materializedId);
    await storeActions.deleteThread(materializedId);

    // Deleting the project clears its cached draft, composer draft, and active draftThread
    storeActions.startDraftThread(proj.projectId);
    assert.equal(getState().draftThread?.projectId, proj.projectId);
    await storeActions.deleteProject(proj.projectId);
    assert.equal(getState().draftThread, null);
    assert.equal(composerDrafts.forThread(projDraftKey).read().prompt, "");
  } finally {
    if (getState().projects.some((p) => p.projectId === proj.projectId)) {
      await storeActions.deleteProject(proj.projectId);
    }
  }
});

test("lazy draft send preserves prompt and attachments on createThread or sendMessage failure", async () => {
  const { getState, isDraftThreadId, storeActions } = await loadStoreModule();
  await storeActions.init();
  await storeActions.runDoctor();

  const sampleAttachment = {
    attachmentId: "att_draft_err_1",
    name: "spec.md",
    mimeType: "text/markdown",
    path: "/tmp/spec.md",
    sizeBytes: 128,
  };

  // Case 1: createThread fails -> draftThread, prompt, and attachments remain intact
  const direct = storeActions.startDraftThread(null);
  const directDraft = composerDrafts.forThread(direct.draftKey);
  directDraft.setPrompt("Must survive create failure");
  const scope = { mode: "locked_app", appName: "Safari" };
  await storeActions.setThreadComputerScope(direct.draftKey, scope);
  directDraft.begin(directDraft.read(), "stage")(true, [sampleAttachment]);

  const origCreateThread = previewBackend.createThread;
  const beforeCount = getState().threads.length;
  let receivedScope;
  previewBackend.createThread = async (_input, computerScope) => {
    receivedScope = computerScope;
    throw new Error("disk full");
  };
  try {
    const ok = await storeActions.sendMessage({
      threadId: direct.draftKey,
      prompt: "Must survive create failure",
      attachments: [sampleAttachment],
    });
    assert.equal(ok, false);
    assert.equal(getState().draftThread?.draftKey, direct.draftKey);
    assert.equal(getState().activeThreadId, null);
    assert.equal(getState().threads.length, beforeCount);
    assert.equal(directDraft.read().prompt, "Must survive create failure");
    assert.deepEqual(receivedScope, scope);
    assert.deepEqual(getState().threadComputerScopes[direct.draftKey], scope);
    assert.deepEqual(directDraft.read().attachments, [sampleAttachment]);
  } finally {
    previewBackend.createThread = origCreateThread;
  }

  // Case 2: createThread succeeds but sendMessage fails -> materialized thread selected
  // and prompt + attachments migrated to the new thread's composerDrafts
  const origSendMessage = previewBackend.sendMessage;
  previewBackend.sendMessage = async () => {
    throw new Error("agent offline");
  };
  let createdId = null;
  try {
    const ok = await storeActions.sendMessage({
      threadId: direct.draftKey,
      prompt: "Must migrate on send failure",
      attachments: [sampleAttachment],
    });
    assert.equal(ok, false);
    createdId = getState().activeThreadId;
    assert.ok(createdId && !isDraftThreadId(createdId));
    assert.equal(getState().draftThread, null);
    assert.equal(directDraft.read().prompt, "");
    assert.deepEqual(directDraft.read().attachments, []);
    const migrated = composerDrafts.forThread(createdId).read();
    assert.deepEqual(await previewBackend.getThreadComputerScope(createdId), scope);
    assert.equal(migrated.prompt, "Must migrate on send failure");
    assert.deepEqual(migrated.attachments, [sampleAttachment]);
  } finally {
    previewBackend.sendMessage = origSendMessage;
    if (createdId) {
      await storeActions.deleteThread(createdId);
    }
  }
});

test("resuming a queue cannot restore a different agent, model or higher permissions", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex", executionMode: "auto" });
  const queue = () => getState().messageQueues[threadId];
  const thread = () => getState().threads.find((th) => th.threadId === threadId);
  try {
    const attachment = await previewBackend.stageAttachment("notes.md");
    await actions.sendOrQueueMessage({ threadId, prompt: "start" });
    await actions.sendOrQueueMessage({
      threadId, prompt: "review me", agentId: "codex", modelId: null, executionMode: "auto",
      attachments: [attachment], autoReview: true,
    });
    await actions.sendOrQueueMessage({ threadId, prompt: "later" });
    await actions.cancelTurn(threadId);
    const [head, second] = queue().items;
    const send = t.mock.method(previewBackend, "sendMessage");
    // Each of the three changes must block dispatch on its own.
    for (const patch of [
      { executionMode: "plan" },
      { executionMode: "auto", activeModelId: "new-model" },
      { activeModelId: null, activeAgentId: "claude" },
      { executionMode: "plan", activeModelId: "chosen-model" },
    ]) {
      await actions.updateThread({ threadId, ...patch });
      actions.resumeMessageQueue(threadId);
      await t.waitFor(() => assert.equal(queue()?.paused, true));
      assert.equal(send.mock.callCount(), 0);
      assert.deepEqual(queue().items, [head, second]);
    }
    actions.applyCurrentQueueSettings(threadId, second.id);
    assert.equal(queue().items[1], second);
    actions.applyCurrentQueueSettings(threadId, head.id);
    assert.equal(queue().paused, true);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(queue().items[1], second);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
    const [sent] = send.mock.calls[0].arguments;
    assert.equal(sent.agentId, "claude");
    assert.equal(sent.modelId, "chosen-model");
    assert.equal(sent.executionMode, "plan");
    assert.equal(sent.autoReview, false);
    assert.deepEqual(sent.attachments, [attachment]);
    assert.equal(thread().executionMode, "plan");
    assert.equal(thread().activeAgentId, "claude");
    assert.equal(queue().items[0], second);
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("queue dispatch rechecks settings after an in-flight write and keeps stricter permissions", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex", executionMode: "auto" });
  const queue = () => getState().messageQueues[threadId];
  const gate = Promise.withResolvers();
  try {
    await actions.sendOrQueueMessage({ threadId, prompt: "start" });
    await actions.sendOrQueueMessage({ threadId, prompt: "next", executionMode: "auto" });
    await actions.cancelTurn(threadId);
    const update = previewBackend.updateThread;
    t.mock.method(previewBackend, "updateThread", async (input) => {
      await gate.promise;
      return update(input);
    });
    const send = t.mock.method(previewBackend, "sendMessage");
    const write = actions.updateThread({ threadId, executionMode: "plan" });
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.ok(getState().preparingThreads[threadId]));
    gate.resolve();
    await write;
    await t.waitFor(() => assert.equal(queue()?.paused, true));
    assert.equal(send.mock.callCount(), 0);
    actions.applyCurrentQueueSettings(threadId, queue().items[0].id);
    await actions.updateThread({ threadId, executionMode: "auto" });
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
    assert.equal(send.mock.calls[0].arguments[0].executionMode, "plan");
    assert.equal(getState().threads.find(th => th.threadId === threadId).executionMode, "auto");
  } finally {
    gate.resolve();
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("mixed queues respect project limits and cannot steer into a more permissive turn", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { projectId } = await actions.createProject({ name: "Queue policy", repoRootPath: "/tmp/queue-policy" });
  const { threadId } = await actions.createThread({ projectId, agentId: "codex", executionMode: "auto" });
  const queue = () => getState().messageQueues[threadId];
  try {
    await actions.sendOrQueueMessage({ threadId, prompt: "start" });
    await actions.sendOrQueueMessage({ threadId, prompt: "high" });
    await actions.sendOrQueueMessage({ threadId, prompt: "low", executionMode: "plan" });
    const [high, low] = queue().items;
    assert.equal(await actions.steerQueuedMessage(threadId, low.id), false);
    await actions.cancelTurn(threadId);
    const send = t.mock.method(previewBackend, "sendMessage");
    await actions.updateProject({ projectId, maxExecutionMode: "plan" });
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(queue()?.paused, true));
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(queue().items, [high, low]);
    actions.removeQueuedMessage(threadId, high.id);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
    assert.equal(send.mock.calls[0].arguments[0].prompt, "low");
    assert.equal(send.mock.calls[0].arguments[0].executionMode, "plan");
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteProject(projectId);
  }
});

test("stopping during a pending settings write prevents direct and queued launches", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex" });
  const gate = Promise.withResolvers();
  try {
    const update = previewBackend.updateThread;
    const send = t.mock.method(previewBackend, "sendMessage");
    const cancel = t.mock.method(previewBackend, "cancelTurn");
    t.mock.method(previewBackend, "updateThread", async (input) => {
      await gate.promise;
      return update(input);
    });
    const write = actions.updateThread({ threadId, reasoningEffort: "high" });
    const direct = actions.sendOrQueueMessage({ threadId, prompt: "first" });
    await actions.sendOrQueueMessage({ threadId, prompt: "second" });
    await actions.cancelTurn(threadId);
    gate.resolve();
    await write;
    assert.equal(await direct, false);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(getState().messageQueues[threadId].paused, true);

    const hold = Promise.withResolvers();
    t.mock.method(previewBackend, "updateThread", async (input) => {
      await hold.promise;
      return update(input);
    });
    const writing = actions.updateThread({ threadId, pinned: true });
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.ok(getState().preparingThreads[threadId]));
    await actions.cancelTurn(threadId);
    hold.resolve();
    await writing;
    await t.waitFor(() => assert.equal(getState().messageQueues[threadId]?.paused, true));
    assert.equal(send.mock.callCount(), 0);
    assert.equal(cancel.mock.callCount(), 0);
    assert.equal(getState().messageQueues[threadId].items[0].input.prompt, "second");
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
    assert.equal(getState().turnsByThread[threadId].at(-1).prompt, "second");
    await actions.cancelTurn(threadId);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(getState().turnsByThread[threadId].at(-1).status, "cancelled");
  } finally {
    gate.resolve();
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("first launch failure with a new text draft creates a paused queue for the complete original", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { draftKey } = actions.startDraftThread(null);
  const file = await previewBackend.stageAttachment("first.md");
  const gate = Promise.withResolvers();
  const send = t.mock.method(previewBackend, "sendMessage", () => gate.promise);
  const pending = actions.sendOrQueueMessage({ threadId: draftKey, prompt: "A", attachments: [file] });
  await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
  const threadId = getState().activeThreadId;
  try {
    const draft = composerDrafts.forThread(threadId);
    draft.setPrompt("B");
    t.mock.method(previewBackend, "mutateMessageQueue", async () => {
      throw new Error("storage temporarily unavailable");
    }, { times: 1 });
    gate.reject(new Error("offline"));
    assert.equal(await pending, false);
    assert.equal(draft.read().prompt, "B");
    assert.deepEqual(draft.read().attachments, []);
    const queue = getState().messageQueues[threadId];
    assert.equal(queue.paused, true);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.items[0].input.prompt, "A");
    assert.deepEqual(queue.items[0].input.attachments, [file]);
    assert.equal(queue.items[0].unsaved, true);
    actions.resumeMessageQueue(threadId);
    assert.equal(await actions.flushMessageQueue(threadId), true);
    assert.equal(getState().messageQueues[threadId].paused, true);
    assert.equal((await previewBackend.listPendingMessages(threadId))[0].input.prompt, "A");
    assert.equal(send.mock.callCount(), 1);
  } finally {
    await actions.deleteThread(threadId);
  }
});

test("a failed first launch keeps the original message and attachments separate from new drafts", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { draftKey } = actions.startDraftThread(null);
  const source = composerDrafts.forThread(draftKey);
  const original = await previewBackend.stageAttachment("first.md");
  const newer = await previewBackend.stageAttachment("second.md");
  source.setPrompt("first");
  source.begin(source.read(), "stage")(true, [original]);
  const finish = source.begin(source.read(), "send");
  const gate = Promise.withResolvers();
  const send = t.mock.method(previewBackend, "sendMessage", async () => {
    await gate.promise;
    throw new Error("offline");
  });
  const pending = actions.sendOrQueueMessage({
    threadId: draftKey, prompt: "first", attachments: [original], agentId: "codex", executionMode: "plan",
  });
  await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
  const threadId = getState().activeThreadId;
  try {
    const target = composerDrafts.forThread(threadId);
    target.setPrompt("second");
    target.begin(target.read(), "stage")(true, [newer]);
    await actions.sendOrQueueMessage({ threadId, prompt: "follow up" });
    // The draft key may already be reused before the old send fails.
    actions.startDraftThread(null);
    source.setPrompt("another conversation");
    gate.resolve();
    const accepted = await pending;
    finish(accepted);
    assert.equal(accepted, false);
    assert.equal(source.read().prompt, "another conversation");
    assert.equal(target.read().prompt, "second");
    assert.deepEqual(target.read().attachments, [newer]);
    const queue = getState().messageQueues[threadId];
    assert.equal(queue.paused, true);
    assert.deepEqual(queue.items.map((item) => item.input.prompt), ["first", "follow up"]);
    assert.deepEqual(queue.items[0].input.attachments, [original]);
    assert.equal(queue.items[0].input.executionMode, "plan");
    assert.equal(queue.items[0].input.threadId, threadId);
  } finally {
    gate.resolve();
    composerDrafts.discard(draftKey);
    await actions.deleteThread(threadId);
  }
});

test("a failed thread creation keeps edits separate and retries only the original submission", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { draftKey } = actions.startDraftThread(null);
  const source = composerDrafts.forThread(draftKey);
  const first = await previewBackend.stageAttachment("first.md");
  const later = await previewBackend.stageAttachment("later.md");
  source.setPrompt("A");
  source.begin(source.read(), "stage")(true, [first]);
  const finish = source.begin(source.read(), "send");
  const gate = Promise.withResolvers();
  t.mock.method(previewBackend, "createThread", () => gate.promise, { times: 1 });
  const send = t.mock.method(previewBackend, "sendMessage");
  const pending = actions.sendOrQueueMessage({ threadId: draftKey, prompt: "A", attachments: [first] });
  source.setPrompt("B");
  gate.reject(new Error("cannot create"));
  finish(await pending);
  assert.equal(getState().messageQueues[draftKey].paused, true);
  const [original] = await previewBackend.listPendingMessages(draftKey);
  assert.equal(original.input.prompt, "A");
  assert.deepEqual(original.input.attachments, [first]);
  assert.equal(source.read().prompt, "B");
  assert.deepEqual(source.read().attachments, []);
  source.begin(source.read(), "stage")(true, [later]);
  actions.resumeMessageQueue(draftKey);
  await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
  const threadId = getState().activeThreadId;
  try {
    const [input] = send.mock.calls[0].arguments;
    assert.equal(input.prompt, "A");
    assert.deepEqual(input.attachments, [first]);
    const draft = composerDrafts.forThread(threadId).read();
    assert.equal(draft.prompt, "B");
    assert.deepEqual(draft.attachments, [later]);
    assert.equal(getState().messageQueues[draftKey], undefined);
    assert.deepEqual(await previewBackend.listPendingMessages(draftKey), []);
    assert.ok(await previewBackend.queueReceipt(threadId, original.requestId));
    assert.equal(source.read().prompt, "");
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("stopping first creation preserves edits made before the thread ID was assigned", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { draftKey } = actions.startDraftThread(null);
  const source = composerDrafts.forThread(draftKey);
  const file = await previewBackend.stageAttachment("first.md");
  source.begin(source.read(), "stage")(true, [file]);
  const finish = source.begin(source.read(), "send");
  const gate = Promise.withResolvers();
  const create = previewBackend.createThread;
  t.mock.method(previewBackend, "createThread", async (...args) => {
    await gate.promise;
    return create(...args);
  });
  const send = t.mock.method(previewBackend, "sendMessage");
  const pending = actions.sendOrQueueMessage({ threadId: draftKey, prompt: "", attachments: [file] });
  source.setPrompt("new input");
  await actions.cancelTurn(draftKey);
  gate.resolve();
  const accepted = await pending;
  finish(accepted);
  const threadId = getState().activeThreadId;
  try {
    assert.equal(accepted, false);
    assert.equal(send.mock.callCount(), 0);
    const draft = composerDrafts.forThread(threadId).read();
    assert.equal(draft.prompt, "new input");
    assert.deepEqual(draft.attachments, []);
    assert.equal(getState().messageQueues[threadId].paused, true);
    assert.deepEqual(getState().messageQueues[threadId].items[0].input.attachments, [file]);
  } finally {
    await actions.deleteThread(threadId);
  }
});

test("archiving and restoring a running preview conversation keeps its live status", async () => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex" });
  try {
    await actions.sendOrQueueMessage({ threadId, prompt: "keep running" });
    for (const archived of [true, false]) {
      await actions.updateThread({ threadId, archived });
      const thread = getState().threads.find((th) => th.threadId === threadId);
      assert.equal(thread.archived, archived);
      assert.equal(thread.status, "running");
    }
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("queued sends wait for approval and auto-review, then run in order in the original chat", async (t) => {
  const { getState, storeActions } = await loadStoreModule();
  const { sshBinding } = await import("./ipc/ssh.ts");
  await storeActions.init();
  // Supervised preview turns wait at an approval, so each writer can be released separately.
  const ssh = sshBinding(await previewBackend.connectSsh({ target: { host: "gpu-lab", user: "queue" } }));
  const { projectId } = await storeActions.createProject({ ssh, name: "queue", repoRootPath: "/home/lin/code/atlas-api" });
  const { threadId } = await storeActions.createThread({ projectId, agentId: "codex", executionMode: "supervised" });
  const turns = () => getState().turnsByThread[threadId];
  const queue = () => getState().messageQueues[threadId];
  const approve = () => storeActions.resolveApproval(
    getState().pendingApprovals.find((a) => a.threadId === threadId).approvalId, "allow"
  );
  try {
    const attachments = [await previewBackend.stageAttachment("notes.md")];
    assert.equal(await storeActions.sendOrQueueMessage({ threadId, prompt: "first", autoReview: true }), true);
    await storeActions.sendOrQueueMessage({ threadId, prompt: "second", attachments });
    await storeActions.sendOrQueueMessage({ threadId, prompt: "remove me" });
    await storeActions.sendOrQueueMessage({ threadId, prompt: "third" });
    storeActions.removeQueuedMessage(threadId, queue().items[1].id);
    assert.equal(await storeActions.steerTurn(threadId, "focus on tests"), true);
    assert.deepEqual(turns()[0].steeringNotes, ["focus on tests"]);
    assert.deepEqual(queue().items.map(({ input }) => input.prompt), ["second", "third"]);
    assert.equal(turns().length, 1);

    const other = await storeActions.createThread({ projectId });
    await approve();
    assert.equal(getState().preparingThreads[threadId]?.kind, "review");
    assert.equal(queue().items.length, 2);
    await t.waitFor(() => assert.equal(turns().at(-1).prompt, "second"), { timeout: 3000 });
    assert.equal(turns()[1].reviewOfSeq, 1);
    assert.equal(turns()[1].status, "completed");
    assert.deepEqual(turns()[2].attachments, attachments);
    await approve();
    await t.waitFor(() => assert.equal(queue(), undefined));
    assert.deepEqual(turns().filter((turn) => turn.reviewOfSeq == null).map((turn) => turn.prompt),
      ["first", "second", "third"]);
    assert.equal(getState().activeThreadId, other.threadId);
    assert.deepEqual(getState().turnsByThread[other.threadId], []);
  } finally {
    await storeActions.cancelTurn(threadId);
    await storeActions.deleteProject(projectId);
    await previewBackend.disconnectSsh(ssh);
  }
});

test("queued steering consumes only accepted text and edits preserve the paused queue", async (t) => {
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const { threadId } = await storeActions.createThread({ projectId: null, agentId: "codex" });
  const queue = () => getState().messageQueues[threadId];
  try {
    const withFile = {
      threadId, prompt: "read this", attachments: [await previewBackend.stageAttachment("notes.md")],
      executionMode: "plan", autoReview: true, modelId: "gpt-5.3-codex",
    };
    await storeActions.sendOrQueueMessage({ threadId, prompt: "start" });
    await storeActions.sendOrQueueMessage(withFile);
    await storeActions.sendOrQueueMessage({ threadId, prompt: "steer now" });
    await storeActions.sendOrQueueMessage({ threadId, prompt: "later" });
    const [file, note, later] = queue().items;
    assert.equal(await storeActions.steerQueuedMessage(threadId, file.id), false);
    assert.equal(await storeActions.steerQueuedMessage(threadId, note.id), true);
    assert.deepEqual(getState().turnsByThread[threadId][0].steeringNotes, ["steer now"]);
    t.mock.method(previewBackend, "steerTurn", async () => { throw new Error("steering rejected"); });
    assert.equal(await storeActions.steerQueuedMessage(threadId, later.id), false);
    assert.deepEqual(queue().items.map((item) => item.id), [file.id, later.id]);

    await storeActions.cancelTurn(threadId);
    storeActions.beginQueuedEdit(threadId, later.id).setPrompt("discard me");
    storeActions.finishQueuedEdit(threadId, later.id, false);
    assert.equal(queue().items[1].input.prompt, "later");
    storeActions.beginQueuedEdit(threadId, file.id).setPrompt("updated");
    assert.equal(queue().items[0].input.prompt, "read this");
    storeActions.finishQueuedEdit(threadId, file.id, true);
    assert.equal(queue().paused, true);
    assert.deepEqual(queue().items.map((item) => item.id), [file.id, later.id]);
    assert.deepEqual(queue().items[0].input, { ...withFile, prompt: "updated" });
  } finally {
    await storeActions.cancelTurn(threadId);
    await storeActions.deleteThread(threadId);
  }
});

test("queued steering still works after live turn_metadata_updated resolves default or alias models across agents", async (t) => {
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();

  // 1. Default-model Codex/ACP turns resolve modelId via turn_metadata_updated (null -> concrete ID)
  for (const agentId of ["codex", "antigravity", "dsh"]) {
    const { threadId } = await storeActions.createThread({ projectId: null, agentId });
    try {
      await storeActions.sendOrQueueMessage({ threadId, prompt: "start default" });
      await t.waitFor(() => {
        const turn = getState().turnsByThread[threadId]?.at(-1);
        assert.ok(turn && turn.status === "running" && turn.modelId !== null);
      });
      const runningTurn = getState().turnsByThread[threadId].at(-1);
      assert.equal(configuredTurnModelId(runningTurn), null);
      await storeActions.sendOrQueueMessage({ threadId, prompt: "steer after metadata" });
      const queued = getState().messageQueues[threadId].items[0];
      assert.equal(queued.settings.modelId, null);
      assert.equal(await storeActions.steerQueuedMessage(threadId, queued.id), true);
      assert.deepEqual(getState().turnsByThread[threadId].at(-1).steeringNotes, ["steer after metadata"]);
    } finally {
      await storeActions.cancelTurn(threadId);
      await storeActions.deleteThread(threadId);
    }
  }

  // 2. Explicit model turn cannot be steered by a message queued after switching to default (null)
  {
    const { threadId } = await storeActions.createThread({
      projectId: null,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
    });
    try {
      await storeActions.sendOrQueueMessage({ threadId, prompt: "start explicit" });
      await storeActions.updateThread({ threadId, activeModelId: null });
      await storeActions.sendOrQueueMessage({ threadId, prompt: "default after explicit" });
      const queued = getState().messageQueues[threadId].items[0];
      assert.equal(queued.settings.modelId, null);
      assert.equal(await storeActions.steerQueuedMessage(threadId, queued.id), false);
    } finally {
      await storeActions.cancelTurn(threadId);
      await storeActions.deleteThread(threadId);
    }
  }

  // 3. Transport & protocol capability matrix for queued steering
  const customAgents = [
    { agentId: "custom-acp", protocol: "acp" },
    { agentId: "custom-stdio", protocol: "generic-stdio" },
  ];
  assert.equal(supportsQueuedSteering("codex", customAgents, false), true);
  assert.equal(supportsQueuedSteering("claude", customAgents, false), true);
  assert.equal(supportsQueuedSteering("claude", customAgents, true), false);
  assert.equal(supportsQueuedSteering("antigravity", customAgents, true), true);
  assert.equal(supportsQueuedSteering("dsh", customAgents, true), true);
  assert.equal(supportsQueuedSteering("custom-acp", customAgents, false), true);
  assert.equal(supportsQueuedSteering("custom-stdio", customAgents, false), false);
});

test("queued edits isolate staged files from the composer and allow attachment-only replacements", async () => {
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const { threadId } = await storeActions.createThread({ projectId: null, agentId: "codex" });
  const head = () => getState().messageQueues[threadId].items[0];
  try {
    const composer = composerDrafts.forThread(threadId);
    composer.setPrompt("unsent draft");
    composer.begin(composer.read(), "stage")(true, [await previewBackend.stageAttachment("draft.md")]);
    const original = composer.read();
    const input = { threadId, prompt: "old", attachments: [await previewBackend.stageAttachment("old.md")] };
    await storeActions.sendOrQueueMessage({ threadId, prompt: "running" });
    await storeActions.sendOrQueueMessage(input);
    await storeActions.cancelTurn(threadId);
    const { id } = head();
    const cancelled = storeActions.beginQueuedEdit(threadId, id);
    assert.equal(storeActions.beginQueuedEdit(threadId, id), undefined);
    cancelled.remove(cancelled.read().attachments[0]);
    const late = cancelled.begin(cancelled.read(), "stage");
    storeActions.finishQueuedEdit(threadId, id, false);

    const edit = storeActions.beginQueuedEdit(threadId, id);
    late(true, [await previewBackend.stageAttachment("cancelled.png")]);
    assert.deepEqual(edit.read().attachments, input.attachments);
    assert.equal(edit.read().prompt, "old");
    edit.remove(edit.read().attachments[0]);
    edit.setPrompt("");
    storeActions.finishQueuedEdit(threadId, id, true);
    assert.equal(head().editDraft, edit);
    assert.deepEqual(head().input, input);

    const attachments = [
      await previewBackend.stageAttachment("image.png"),
      await previewBackend.stageAttachment("notes.md"),
    ];
    edit.begin(edit.read(), "stage")(true, attachments);
    storeActions.finishQueuedEdit(threadId, id, true);
    assert.deepEqual(head().input, { threadId, prompt: "", attachments });
    assert.equal(head().editDraft, undefined);
    assert.equal(composer.read(), original);
  } finally {
    await storeActions.cancelTurn(threadId);
    await storeActions.deleteThread(threadId);
  }
});

test("turn completion cannot dispatch an edit in progress or an unacknowledged steering note", async (t) => {
  const { getState, storeActions } = await loadStoreModule();
  const { sshBinding } = await import("./ipc/ssh.ts");
  await storeActions.init();
  const ssh = sshBinding(await previewBackend.connectSsh({ target: { host: "gpu-lab", user: "queue-edit" } }));
  const { projectId } = await storeActions.createProject({ ssh, name: "queue-edit", repoRootPath: "/home/lin/code/atlas-api" });
  const { threadId } = await storeActions.createThread({ projectId, agentId: "codex", executionMode: "supervised" });
  const prompts = () => getState().turnsByThread[threadId].map((turn) => turn.prompt);
  const approve = () => storeActions.resolveApproval(
    getState().pendingApprovals.find((a) => a.threadId === threadId).approvalId, "allow"
  );
  try {
    for (const prompt of ["first", "old", "steer", "last"]) {
      await storeActions.sendOrQueueMessage({ threadId, prompt });
    }
    const [edit, note] = getState().messageQueues[threadId].items;
    const draft = storeActions.beginQueuedEdit(threadId, edit.id);
    draft.setPrompt("revised");
    const staged = draft.begin(draft.read(), "stage");
    storeActions.finishQueuedEdit(threadId, edit.id, true);
    await approve();
    assert.deepEqual(prompts(), ["first"]);
    const image = await previewBackend.stageAttachment("screenshot.png");
    staged(true, [image]);
    storeActions.finishQueuedEdit(threadId, edit.id, true);
    await t.waitFor(() => assert.deepEqual(prompts(), ["first", "revised"]));
    assert.deepEqual(getState().turnsByThread[threadId][1].attachments, [image]);

    const ack = Promise.withResolvers();
    const steer = previewBackend.steerTurn;
    t.mock.method(previewBackend, "steerTurn", async (...args) => {
      await steer(...args);
      await ack.promise;
    });
    const pending = storeActions.steerQueuedMessage(threadId, note.id);
    await approve();
    assert.deepEqual(prompts(), ["first", "revised"]);
    ack.resolve();
    assert.equal(await pending, true);
    await t.waitFor(() => assert.deepEqual(prompts(), ["first", "revised", "last"]));
    assert.deepEqual(getState().turnsByThread[threadId][1].steeringNotes, ["steer"]);
  } finally {
    await storeActions.cancelTurn(threadId);
    await storeActions.deleteProject(projectId);
    await previewBackend.disconnectSsh(ssh);
  }
});

test("queue reordering defers dispatch until drop and preserves paused messages in both directions", async (t) => {
  const { getState, storeActions } = await loadStoreModule();
  const { sshBinding } = await import("./ipc/ssh.ts");
  await storeActions.init();
  const ssh = sshBinding(await previewBackend.connectSsh({ target: { host: "gpu-lab", user: "queue-drag" } }));
  const { projectId } = await storeActions.createProject({ ssh, name: "queue-drag", repoRootPath: "/home/lin/code/atlas-api" });
  const { threadId } = await storeActions.createThread({ projectId, agentId: "codex", executionMode: "supervised" });
  const queue = () => getState().messageQueues[threadId];
  const prompts = () => getState().turnsByThread[threadId].map((turn) => turn.prompt);
  const move = (id, targetId) => {
    assert.equal(storeActions.beginQueueReorder(threadId, id), true);
    storeActions.finishQueueReorder(threadId, id, targetId);
  };
  try {
    const attachments = [await previewBackend.stageAttachment("notes.md")];
    await storeActions.sendOrQueueMessage({ threadId, prompt: "running" });
    await storeActions.sendOrQueueMessage({ threadId, prompt: "old", attachments });
    for (const prompt of ["middle", "last", "next"]) {
      await storeActions.sendOrQueueMessage({ threadId, prompt });
    }
    const [file, middle, last, next] = queue().items;
    assert.equal(storeActions.beginQueueReorder(threadId, next.id), true);
    const approval = getState().pendingApprovals.find((a) => a.threadId === threadId);
    await storeActions.resolveApproval(approval.approvalId, "allow");
    assert.deepEqual(prompts(), ["running"]);
    storeActions.finishQueueReorder(threadId, next.id, file.id);
    await t.waitFor(() => assert.deepEqual(prompts(), ["running", "next"]));

    await storeActions.cancelTurn(threadId);
    storeActions.beginQueuedEdit(threadId, file.id).setPrompt("edited");
    move(file.id, last.id);
    storeActions.finishQueuedEdit(threadId, file.id, true);
    assert.deepEqual(queue().items.map((item) => item.id), [middle.id, last.id, file.id]);
    assert.deepEqual(queue().items[2].input, { threadId, prompt: "edited", attachments });
    move(file.id, middle.id);
    move(last.id); // Cancel without a drop target.
    assert.deepEqual(queue().items.map((item) => item.id), [file.id, middle.id, last.id]);
    assert.equal(queue().paused, true);
    assert.deepEqual(prompts(), ["running", "next"]);
  } finally {
    await storeActions.cancelTurn(threadId);
    await storeActions.deleteProject(projectId);
    await previewBackend.disconnectSsh(ssh);
  }
});

test("stop and send failure pause the queue without losing messages, deletion clears it", async (t) => {
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const { threadId } = await storeActions.createThread({ projectId: null, agentId: "codex" });
  const queue = () => getState().messageQueues[threadId];
  try {
    for (const prompt of ["running", "next", "last"]) {
      assert.equal(await storeActions.sendOrQueueMessage({ threadId, prompt }), true);
    }
    await storeActions.cancelTurn(threadId);
    assert.equal(queue().paused, true);
    assert.equal(getState().turnsByThread[threadId].length, 1);

    const send = t.mock.method(previewBackend, "sendMessage", async () => {
      throw new Error("agent offline");
    }, { times: 1 });
    storeActions.resumeMessageQueue(threadId);
    await t.waitFor(() => {
      assert.equal(send.mock.callCount(), 1);
      assert.equal(queue().paused, true);
    });
    assert.deepEqual(queue().items.map(({ input }) => input.prompt), ["next", "last"]);
    storeActions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(queue().items.length, 1));
    assert.equal(getState().turnsByThread[threadId].at(-1).prompt, "next");
    assert.equal(queue().items[0].input.prompt, "last");
    await storeActions.cancelTurn(threadId);
  } finally {
    await storeActions.deleteThread(threadId);
  }
  assert.equal(queue(), undefined);
});

test("MCP editors retain their server on failed rename and later toggles preserve a successful rename", async () => {
  const { getState, storeActions, dismissToast } = await loadStoreModule();
  await storeActions.init();
  const settings = getState().settings;
  const update = previewBackend.updateSettings;
  const server = { id: "docs", name: "Docs", command: "docs", args: [], env: {}, enabled: true, transport: "stdio" };
  const renamed = { ...server, id: "project_docs" };
  try {
    previewBackend.updateSettings = async (next) => next;
    await storeActions.updateSettings({ mcpServers: [server] });
    const original = getState().settings.mcpServers;
    previewBackend.updateSettings = async () => { throw new Error("Unable to write settings"); };
    const failed = storeActions.updateSettings({ mcpServers: [renamed] });
    assert.equal(getState().settings.mcpServers, original);
    assert.equal(await failed, false);
    assert.equal(getState().settings.mcpServers, original);
    const toast = getState().toasts.at(-1);
    assert.match(toast.message, /Unable to write settings/);
    dismissToast(toast.id);

    previewBackend.updateSettings = async (next) => next;
    const browserUse = { ...settings.browserUse, enabled: !settings.browserUse?.enabled };
    const rename = storeActions.updateSettings({ mcpServers: [renamed] });
    const toggle = storeActions.updateSettings({ browserUse });
    assert.deepEqual(await Promise.all([rename, toggle]), [true, true]);
    assert.deepEqual(getState().settings.mcpServers, [renamed]);
    assert.deepEqual(getState().settings.browserUse, browserUse);
  } finally {
    previewBackend.updateSettings = update;
    await storeActions.updateSettings(settings);
  }
});

test("Chrome preview cancels pending connections and keeps tab selection out of settings", async () => {
  const { settings } = await previewBackend.bootstrapState();
  const managed = await previewBackend.probeBrowserDoctor();
  const pending = previewBackend.connectCurrentChrome();
  assert.equal((await previewBackend.currentChromeStatus()).state, "connecting");
  await previewBackend.disconnectCurrentChrome();
  const connected = await previewBackend.connectCurrentChrome();
  await pending;
  assert.equal(connected.state, "connected");
  assert.equal(connected.source, "remote_debugging");
  assert.equal(connected.extensionVersion, null);
  const second = connected.tabs.find((tab) => tab.targetId !== connected.selectedTargetId);
  await previewBackend.selectChromeTab(second.targetId);
  await assert.rejects(previewBackend.selectChromeTab("closed-tab"));
  assert.equal((await previewBackend.currentChromeStatus()).selectedTargetId, second.targetId);
  const disconnected = await previewBackend.disconnectCurrentChrome();
  assert.equal(disconnected.state, "disconnected");
  assert.deepEqual(disconnected.tabs, []);
  assert.equal(disconnected.selectedTargetId, null);
  assert.equal(disconnected.source, null);
  assert.equal(disconnected.extensionVersion, null);
  assert.equal(disconnected.nativeHostInstalled, true);
  assert.ok(disconnected.extensionDir);
  assert.deepEqual((await previewBackend.bootstrapState()).settings, settings);
  assert.deepEqual(await previewBackend.probeBrowserDoctor(), managed);
});

test("Chrome Extension preview supports auto new tab mode, dir prep, reconnect, events, and custom ID validation", async () => {
  const { parseCustomExtensionIds, formatCustomExtensionIds } = await import("./ipc/browser.ts");
  const { DEFAULT_BROWSER_USE_SETTINGS, getState, storeActions } = await loadStoreModule();
  await storeActions.init();

  assert.equal(DEFAULT_BROWSER_USE_SETTINGS.extensionEnabled, true);
  assert.equal(DEFAULT_BROWSER_USE_SETTINGS.extensionGroupTabs, true);
  assert.deepEqual(DEFAULT_BROWSER_USE_SETTINGS.customExtensionIds, []);

  const events = [];
  const unsubscribe = previewBackend.subscribe((ev) => {
    if (ev.type === "chrome_status_changed") events.push(ev.status);
  });

  try {
    const extDir = await previewBackend.prepareChromeExtensionDir();
    assert.equal(extDir, "~/.ollie/browser/chrome-extension");

    const extConnected = await previewBackend.reconnectChromeExtension();
    assert.equal(extConnected.state, "connected");
    assert.equal(extConnected.source, "extension");
    assert.ok(extConnected.extensionVersion);
    assert.equal(extConnected.selectedTargetId, null);
    assert.equal(extConnected.nativeHostInstalled, true);
    assert.equal(extConnected.extensionDir, extDir);
    assert.match(extConnected.builtinExtensionId, /^[a-p]{32}$/);
    assert.equal(getState().chromeStatus?.source, "extension");

    // Pin a specific tab, then switch back to auto new tab mode via null or ""
    const firstTab = extConnected.tabs[0];
    const pinned = await previewBackend.selectChromeTab(firstTab.targetId);
    assert.equal(pinned.selectedTargetId, firstTab.targetId);
    const autoViaNull = await previewBackend.selectChromeTab(null);
    assert.equal(autoViaNull.selectedTargetId, null);
    await previewBackend.selectChromeTab(firstTab.targetId);
    const autoViaEmpty = await previewBackend.selectChromeTab("");
    assert.equal(autoViaEmpty.selectedTargetId, null);

    // Disabling extensionEnabled disconnects an active extension session and blocks reconnect
    const origSettings = (await previewBackend.bootstrapState()).settings;
    try {
      await previewBackend.updateSettings({
        ...origSettings,
        browserUse: { ...origSettings.browserUse, extensionEnabled: false },
      });
      assert.equal((await previewBackend.currentChromeStatus()).state, "disconnected");
      await assert.rejects(previewBackend.reconnectChromeExtension(), /disabled/i);
    } finally {
      await previewBackend.updateSettings(origSettings);
    }

    assert.ok(events.length >= 4);
    assert.equal(events.at(-1).state, "disconnected");
  } finally {
    unsubscribe();
    await previewBackend.disconnectCurrentChrome();
  }

  // Custom Extension ID parsing & validation (32-char a-p, comma/newline separated, deduplicated)
  const validA = "abcdefghijklmnopabcdefghijklmnop";
  const validB = "ponmlkjihgfedcbaponmlkjihgfedcba";
  assert.deepEqual(parseCustomExtensionIds(""), { ids: [], invalidId: null });
  assert.deepEqual(parseCustomExtensionIds(` ${validA.toUpperCase()} , ${validB}\n${validA} `), {
    ids: [validA, validB],
    invalidId: null,
  });
  assert.equal(formatCustomExtensionIds([validA, validB]), `${validA}\n${validB}`);
  assert.deepEqual(parseCustomExtensionIds("shortid"), { ids: [], invalidId: "shortid" });
  assert.deepEqual(parseCustomExtensionIds("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), {
    ids: [],
    invalidId: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
  });
});

test("previewBackend.checkChromeExtension reports accurate 5-item diagnostics when disconnected and connected", async () => {
  const expectedIds = [
    "extension_files",
    "native_host",
    "browser_install",
    "bridge_server",
    "live_connection",
  ];
  const origSettings = (await previewBackend.bootstrapState()).settings;

  try {
    await previewBackend.disconnectCurrentChrome();

    // Disconnected state
    const disconnected = await previewBackend.checkChromeExtension();
    assert.deepEqual(
      disconnected.items.map((item) => item.id),
      expectedIds
    );
    assert.equal(disconnected.ready, false);
    assert.equal(disconnected.liveConnected, false);
    assert.equal(disconnected.installedInBrowser, false);
    assert.equal(disconnected.overallStatus, "warn");
    assert.equal(disconnected.pingMs, null);
    assert.equal(disconnected.openTabCount, null);
    assert.equal(disconnected.extensionVersion, null);
    assert.deepEqual(disconnected.installations, []);
    assert.match(disconnected.builtinExtensionId, /^[a-p]{32}$/);
    assert.ok(disconnected.extensionDir);
    assert.ok(disconnected.expectedVersion);
    assert.ok(!Number.isNaN(Date.parse(disconnected.checkedAt)));
    assert.equal(
      disconnected.items.find((i) => i.id === "browser_install")?.code,
      "not_installed"
    );
    assert.equal(
      disconnected.items.find((i) => i.id === "bridge_server")?.code,
      "listening"
    );
    assert.equal(
      disconnected.items.find((i) => i.id === "live_connection")?.code,
      "disconnected"
    );

    // Extension-connected state
    const status = await previewBackend.reconnectChromeExtension();
    const connected = await previewBackend.checkChromeExtension();
    assert.deepEqual(
      connected.items.map((item) => item.id),
      expectedIds
    );
    assert.equal(connected.ready, true);
    assert.equal(connected.overallStatus, "ok");
    assert.equal(connected.liveConnected, true);
    assert.equal(connected.installedInBrowser, true);
    assert.equal(typeof connected.pingMs, "number");
    assert.ok(connected.pingMs >= 0);
    assert.equal(connected.openTabCount, status.tabs.length);
    assert.equal(connected.extensionVersion, status.extensionVersion);
    assert.equal(connected.installations.length, 1);
    assert.equal(connected.installations[0].browserName, "Google Chrome");
    assert.equal(connected.installations[0].profileName, "Default");
    assert.equal(connected.installations[0].enabled, true);
    assert.equal(connected.installations[0].allowedOriginMatched, true);
    assert.ok(connected.items.every((item) => item.status === "ok"));
    assert.equal(
      connected.items.find((i) => i.id === "browser_install")?.code,
      "installed_enabled"
    );
    assert.equal(
      connected.items.find((i) => i.id === "live_connection")?.code,
      "connected"
    );

    // Disabled in settings state
    await previewBackend.updateSettings({
      ...origSettings,
      browserUse: { ...origSettings.browserUse, extensionEnabled: false },
    });
    const disabled = await previewBackend.checkChromeExtension();
    assert.equal(disabled.ready, false);
    assert.equal(disabled.liveConnected, false);
    assert.equal(
      disabled.items.find((i) => i.id === "bridge_server")?.code,
      "disabled_in_settings"
    );
  } finally {
    await previewBackend.updateSettings(origSettings);
    await previewBackend.disconnectCurrentChrome();
  }
});

test("SSH challenges bind only explicit first-use trust and installation to their target", async () => {
  const { confirmSshProbe, parseSshTarget, remoteChild, remoteParent } = await import("./ipc/ssh.ts");
  assert.deepEqual(parseSshTarget(" dev ", "", ""), { host: "dev", user: null, port: null });
  assert.deepEqual(parseSshTarget("host", "me", "2222"), { host: "host", user: "me", port: 2222 });
  for (const bad of ["-F", "ssh host", "host/example", "user@host"]) {
    assert.equal(parseSshTarget(bad, "", ""), null);
  }
  for (const bad of ["0", "65536", "22.1", "1e3"]) assert.equal(parseSshTarget("host", "", bad), null);
  assert.equal(remoteParent("/home"), "/");
  assert.equal(remoteChild("/", "code base"), "/code base");
  const target = { host: "dev" };
  const binding = { target, address: "u@dev:22", identity: "test" };
  const probe = { ...binding, state: "untrusted", fingerprint: "SHA256:sample" };
  assert.deepEqual(confirmSshProbe(probe), { target, fingerprint: probe.fingerprint, expectedIdentity: binding.identity });
  assert.equal(confirmSshProbe({ ...probe, fingerprint: null }), null);
  assert.equal(confirmSshProbe(probe, binding), null);
  assert.equal(confirmSshProbe({ ...probe, state: "install_required" }, { ...binding, identity: "other" }), null);
  assert.deepEqual(confirmSshProbe({ ...probe, state: "install_required" }, binding),
    { target, expectedIdentity: "test", install: true });
});

test("SSH proxy defaults off and a custom HTTP proxy requires a valid loopback port", async () => {
  const { parseSshProxy, sshProxyDraft } = await import("./ipc/ssh.ts");
  assert.equal(parseSshProxy(sshProxyDraft()), null);
  assert.equal(parseSshProxy(sshProxyDraft(null)), null);
  assert.deepEqual(parseSshProxy(sshProxyDraft({})), { port: null });
  assert.deepEqual(parseSshProxy(sshProxyDraft({ port: null })), { port: null });
  for (const port of [1, 7890, 65535]) {
    assert.deepEqual(parseSshProxy(sshProxyDraft({ port })), { port });
  }
  const custom = { enabled: true, custom: true, port: "" };
  for (const port of ["", "0", "-1", "65536", "7890.5", "1e3", "http://localhost:7890", "127.0.0.1:7890"]) {
    assert.equal(parseSshProxy({ ...custom, port }), undefined);
  }
  assert.equal(parseSshProxy({ ...custom, enabled: false }), null);
  assert.deepEqual(parseSshProxy({ ...custom, custom: false }), { port: null });
});

test("SSH projects on one host save, preserve and clear their own Codex proxy setting", async () => {
  const { sshBinding } = await import("./ipc/ssh.ts");
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const ssh = sshBinding(await previewBackend.connectSsh({ target: { host: "gpu-lab" } }));
  const old = await storeActions.createProject({
    ssh, name: "atlas-api", repoRootPath: "/home/lin/code/atlas-api",
  });
  const custom = await storeActions.createProject({
    ssh: { ...ssh, proxy: { port: 7890 } }, name: "web-console", repoRootPath: "/home/lin/code/web-console",
  });
  assert.ok(old && custom);
  const binding = (id) => getState().projects.find((p) => p.projectId === id).ssh;
  try {
    assert.equal(binding(old.projectId).proxy, undefined);
    assert.deepEqual(binding(custom.projectId).proxy, { port: 7890 });
    const projectId = old.projectId;
    await storeActions.updateProject({ projectId, sshProxy: { port: null } });
    await storeActions.updateProject({ projectId, name: "renamed" });
    assert.deepEqual(binding(projectId), { ...ssh, proxy: { port: null } });
    await storeActions.updateProject({ projectId, sshProxy: { port: 8888 } });
    assert.deepEqual(binding(projectId).proxy, { port: 8888 });
    await assert.rejects(previewBackend.updateProject({ projectId, sshProxy: { port: 0 } }));
    await previewBackend.disconnectSsh(ssh);
    await storeActions.updateProject({ projectId, sshProxy: null });
    assert.equal(binding(projectId).proxy, null);
    assert.deepEqual(binding(custom.projectId).proxy, { port: 7890 });
    const saved = (await previewBackend.bootstrapState()).projects.find((p) => p.projectId === projectId);
    assert.equal(saved.ssh.proxy, null);
  } finally {
    await storeActions.deleteProject(old.projectId);
    await storeActions.deleteProject(custom.projectId);
  }
});

test("remote Codex preview isolates SSH identity, approvals, snapshots and offline drafts", async () => {
  const { confirmSshProbe, sshBinding } = await import("./ipc/ssh.ts");
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const first = await previewBackend.connectSsh({ target: { host: "qa-ssh" } });
  assert.equal(first.state, "untrusted");
  assert.equal(await previewBackend.sshStatus(first), false);
  const setup = await previewBackend.connectSsh(confirmSshProbe(first));
  assert.equal(setup.state, "install_required");
  const connected = await previewBackend.connectSsh(confirmSshProbe(setup));
  assert.equal(connected.state, "ready");
  const ssh = sshBinding(connected);
  const repoRootPath = "/home/lin/code/atlas-api";
  const project = await storeActions.createProject({
    ssh, name: "atlas-api", repoRootPath, defaultAgentId: "codex", maxExecutionMode: "supervised",
  });
  assert.ok(project);
  const doctor = previewBackend.runAgentDoctor;
  try {
    const local = await doctor();
    previewBackend.runAgentDoctor = async () => local.filter((d) => d.agentId !== "codex");
    await storeActions.runDoctor();
    const draft = storeActions.startDraftThread(project.projectId);
    assert.equal(draft.activeAgentId, "codex");
    await storeActions.runDoctor();
    assert.equal(getState().draftThread.activeAgentId, "codex");
    await previewBackend.disconnectSsh(ssh);
    assert.equal(await storeActions.sendMessage({ threadId: draft.draftKey, prompt: "offline" }), false);
    assert.equal(getState().threads.some((th) => th.projectId === project.projectId), false);
    await previewBackend.connectSsh({ target: ssh.target, expectedIdentity: ssh.identity });
    assert.equal(await storeActions.sendMessage({ threadId: draft.draftKey, prompt: "add a test" }), true);
    const thread = getState().threads.find((th) => th.projectId === project.projectId);
    assert.match(thread.worktreePath, /^\/home\/lin\//);
    const req = getState().pendingApprovals.find((a) => a.threadId === thread.threadId);
    assert.equal(req.detail.cwd, thread.worktreePath);
    await assert.rejects(previewBackend.disconnectSsh(ssh));
    await assert.rejects(previewBackend.resolveApproval(req.approvalId, "allow_always"));
    await assert.rejects(previewBackend.resolveApproval(req.approvalId, "allow_turn"));
    await assert.rejects(previewBackend.resolveApproval(req.approvalId, "allow_session"));
    assert.equal((await previewBackend.getThreadDiff(thread.threadId)).files.length, 0);
    await storeActions.resolveApproval(req.approvalId, "allow");
    assert.deepEqual(await previewBackend.listSnapshotSeqs(thread.threadId), [1]);
    assert.equal((await previewBackend.getThreadDiff(thread.threadId, 1)).files[0].path, "tests/health.test.ts");
    await storeActions.sendMessage({ threadId: thread.threadId, prompt: "repeat" });
    await storeActions.cancelTurn(thread.threadId);
    assert.equal(getState().pendingApprovals.some((a) => a.threadId === thread.threadId), false);
    await previewBackend.disconnectSsh(ssh);
    assert.equal(getState().connectedSsh.has(ssh.identity), false);
    await assert.rejects(previewBackend.getThreadDiff(thread.threadId));
    await assert.rejects(previewBackend.connectSsh({ target: { host: "staging" } }));
  } finally {
    previewBackend.runAgentDoctor = doctor;
    await storeActions.runDoctor();
    await storeActions.deleteProject(project.projectId);
  }
});

test("SSH agent choices follow the verified host, never the desktop doctor or another host", async () => {
  const { sshBinding, supportsSshSteering } = await import("./ipc/ssh.ts");
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const probe = await previewBackend.connectSsh({ target: { host: "gpu-lab" } });
  const ssh = sshBinding(probe);
  const agents = await previewBackend.sshAgents(ssh);
  assert.deepEqual(agents.map((a) => a.agentId), ["codex", "claude", "antigravity", "dsh"]);
  assert.deepEqual(agents.map((a) => supportsSshSteering(a.agentId)), [true, false, true, true]);
  assert.equal(agents.every((a) => a.installed && !a.binaryPath && !a.custom), true);
  assert.equal(Object.hasOwn(ssh, "agents"), false);
  const project = await storeActions.createProject({
    ssh, name: "atlas", repoRootPath: "/home/lin/code/atlas-api", defaultAgentId: "dsh",
  });
  try {
    const { projectId } = project;
    assert.equal(storeActions.startDraftThread(projectId).activeAgentId, "dsh");
    await storeActions.runDoctor();
    assert.equal(getState().draftThread.activeAgentId, "dsh");
    await storeActions.updateProject({ projectId, defaultAgentId: "claude" });
    assert.equal(getState().draftThread.activeAgentId, "claude");
    storeActions.updateDraftThread({ activeAgentId: "antigravity" });
    await storeActions.updateProject({ projectId, defaultAgentId: "dsh" });
    assert.equal(getState().draftThread.activeAgentId, "antigravity");
    storeActions.setSshConnected("other", true, agents.slice(0, 1));
    assert.deepEqual(getState().sshAgents.get(ssh.identity), agents);
    await previewBackend.disconnectSsh(ssh);
    assert.deepEqual(await previewBackend.sshAgents(ssh), []);
    assert.equal(getState().sshAgents.has(ssh.identity), false);
    assert.equal(getState().sshAgents.get("other").length, 1);
  } finally {
    storeActions.setSshConnected("other", false);
    await storeActions.deleteProject(project.projectId);
  }
});

test("remote Arena conversations isolate approvals, attachments, steering, review and history operations", async () => {
  const { sshBinding } = await import("./ipc/ssh.ts");
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const ssh = sshBinding(await previewBackend.connectSsh({ target: { host: "gpu-lab" } }));
  const project = await storeActions.createProject({
    ssh, name: "compare", repoRootPath: "/home/lin/code/web-console",
  });
  const projectId = project.projectId;
  const [a, b] = await Promise.all(["antigravity", "claude"].map((agentId) =>
    storeActions.createThread({ projectId, agentId, executionMode: "supervised" }, false)
  ));
  const left = a.threadId, right = b.threadId;
  try {
    storeActions.setArenaThreads(left, right);
    storeActions.selectThread(left, { tab: "arena" });
    assert.equal(getState().activeTab, "arena");
    for (const options of [{ executionMode: "auto" }, { executionMode: "accept_edits" }, { agentId: "custom" }]) {
      await assert.rejects(previewBackend.sendMessage({ threadId: left, prompt: "invalid", ...options }));
    }
    const attachments = [await previewBackend.stageAttachment("screenshot.png")];
    assert.deepEqual(await Promise.all([
      storeActions.sendMessage({ threadId: left, prompt: "check", autoReview: true, attachments }),
      storeActions.sendMessage({ threadId: right, prompt: "check" }),
    ]), [true, true]);
    const gate = (id) => getState().pendingApprovals.find((a) => a.threadId === id);
    assert.notEqual(gate(left).detail.cwd, gate(right).detail.cwd);
    assert.equal(await storeActions.steerTurn(left, "include logs"), true);
    assert.deepEqual(getState().turnsByThread[left].at(-1).steeringNotes, ["include logs"]);
    assert.deepEqual(getState().turnsByThread[right].at(-1).steeringNotes, []);
    await assert.rejects(previewBackend.steerTurn(right, "unsupported"));
    await storeActions.resolveApproval(gate(left).approvalId, "allow");
    await storeActions.resolveApproval(gate(right).approvalId, "deny");
    const source = (await previewBackend.listTurns(left))[0];
    assert.deepEqual(source.attachments, attachments);
    assert.deepEqual(source.steeringNotes, ["include logs"]);
    assert.deepEqual(getState().preparingThreads[left], { kind: "review", turnSeq: 1, agentId: "codex" });
    await storeActions.cancelTurn(left);
    const review = await previewBackend.reviewTurn(left, 1);
    assert.equal(review.agentId, "codex");
    assert.equal(review.reviewOfSeq, 1);
    assert.deepEqual(review.attachments, []);
    await assert.rejects(previewBackend.steerTurn(left, "unsupported"));
    await storeActions.cancelTurn(left);
    const fork = await previewBackend.forkThread(left, 1);
    assert.match(fork.worktreePath, /^\/home\/lin\//);
    assert.notEqual(fork.worktreePath, getState().threads.find((th) => th.threadId === left).worktreePath);
    assert.equal(fork.nativeSessionId, null);
    assert.deepEqual(await previewBackend.listSnapshotSeqs(fork.threadId), [1]);
    const rollback = await storeActions.previewRecovery(left, { kind: "turn", seq: 1 });
    assert.equal(rollback.latestSeq, 2);
    await storeActions.applyRecovery(rollback.stamp);
    assert.equal((await previewBackend.listTurns(left)).length, 1);
    assert.equal((await previewBackend.getThreadDiff(left)).files.length, 1);
    assert.equal((await previewBackend.getThreadDiff(right)).files.length, 0);
    await previewBackend.disconnectSsh(ssh);
    await assert.rejects(previewBackend.forkThread(left, 1), /disconnected/);
    await assert.rejects(previewRollback(left, 1), /disconnected/);
    await assert.rejects(previewBackend.landWorktree(left, "main"), /disconnected/);
    await assert.rejects(previewBackend.reviewTurn(left, 1), /disconnected/);
  } finally {
    await storeActions.deleteProject(projectId);
  }
});

test("thread usage and cost remain stable across pages and cache eviction", async (t) => {
  const { getState, handleEngineEvent, storeActions } = await loadStoreModule();
  const { computeContextUsageStats, getThreadUsageSignature } = await import("./components/ContextUsageRing.tsx");
  await storeActions.init();
  const threadId = "thr_full_usage";
  const thread = {
    threadId, projectId: null, status: "idle", historyEpoch: 1, updatedAt: "2026-12-26T10:00:00.000Z",
    activeAgentId: "codex", activeModelId: "writer", nativeSessionId: "writer-session",
    nativeSessionAgentId: "codex", totalInputTokens: 8000, totalOutputTokens: 8000,
  };
  const usage = {
    finishedTurns: 80, pricedTurns: 80, totalCostUsd: 20,
    context: { modelId: "writer", inputTokens: 100, cacheReadTokens: 80 },
  };
  const models = [{ id: "other", contextWindow: 200 }, { id: "writer", contextWindow: 1000 }];
  t.mock.method(previewBackend, "listTurnsPage", async (id, before, limit) => {
    assert.equal(id, threadId);
    assert.equal(limit, 40);
    return page((before ?? 81) - 1).map((t) => ({
      ...wireFixtures.turn, ...t, turnId: "turn" + t.seq, threadId,
      usage: { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0.25 },
    }));
  });
  handleEngineEvent({ type: "thread_updated", thread });
  const verify = (loaded) => {
    assert.equal(getState().turnsByThread[threadId]?.length ?? 0, loaded);
    const saved = getState().threads.find((th) => th.threadId === threadId);
    assert.equal(getThreadUsageSignature(saved), getThreadUsageSignature(thread));
    const stats = computeContextUsageStats(saved, usage, models, "writer");
    assert.equal(stats.totalTokens, 16_000);
    assert.equal(stats.totalCostText, "$20.0000");
    assert.equal(stats.partialCost, null);
    assert.equal(stats.cacheHitPct, 80);
    assert.equal(stats.pct, 10);
  };
  try {
    await storeActions.loadTurns(threadId);
    verify(40);
    await storeActions.loadTurnAt(threadId, 10);
    verify(80);
    storeActions.releaseInactiveHistory();
    verify(0);
  } finally {
    handleEngineEvent({ type: "thread_deleted", threadId });
  }
});

test("context estimates use the bound model and disclose partial price coverage", async () => {
  ensureTsHooks();
  const { computeContextUsageStats, getThreadUsageSignature } = await import("./components/ContextUsageRing.tsx");
  const thread = { threadId: "usage", activeAgentId: "codex", historyEpoch: 1,
    nativeSessionId: "current", totalInputTokens: 170_000, totalOutputTokens: 30_000 };
  const usage = { finishedTurns: 3, pricedTurns: 1, totalCostUsd: 0.125,
    context: { modelId: "writer", inputTokens: 100_000, cacheReadTokens: 80_000 } };
  const stats = (limit, model = "writer", data = usage) =>
    computeContextUsageStats(thread, data, [{ id: "writer", contextWindow: limit }], model);
  assert.equal(stats(200_000).tone, "normal");
  assert.equal(stats(150_000).tone, "warn");
  assert.equal(stats(110_000).tone, "danger");
  assert.equal(stats(null).tone, "neutral");
  assert.equal(stats(200_000, "other").pct, null);
  assert.equal(stats(200_000, null).pct, 50);
  assert.equal(stats(200_000, null, { ...usage, context: null }).pct, null);
  assert.equal(stats(200_000, null, { ...usage, context: null }).totalTokens, 200_000);
  const cached = stats(200_000, null, { ...usage, context: { ...usage.context, cacheReadTokens: 180_000 } });
  assert.equal(cached.effectivePromptTokens, 180_000);
  assert.equal(cached.pct, 90);
  assert.equal(cached.cacheHitPct, 100);
  assert.equal(cached.totalCostText, "$0.1250");
  assert.deepEqual(cached.partialCost, { priced: 1, total: 3 });
  const free = stats(null, null, { ...usage, totalCostUsd: 0 });
  assert.equal(free.partialCost.priced, 1);
  assert.equal(free.totalCostText, "$0.0000");
  assert.equal(stats(null, null, { ...usage, totalCostUsd: null, pricedTurns: 0 }).totalCostText, null);
  for (const patch of [{ activeAgentId: "claude" }, { activeModelId: "changed" }, { historyEpoch: 2 },
    { threadId: "fork" }, { nativeSessionId: "other" }]) {
    assert.notEqual(getThreadUsageSignature(thread), getThreadUsageSignature({ ...thread, ...patch }));
  }
});

test("Ollie identifies project tools and distinguishes a path mention from the current read permission", async () => {
  const { isBuiltinContextFull } = await import("./ipc/builtin.ts");
  const { extractFileRefFromSummary } = await import("./utils/filePaths.ts");
  assert.deepEqual(extractFileRefFromSummary("src/App.tsx:9-EOF"), { path: "src/App.tsx", line: 9 });
  assert.equal(extractFileRefFromSummary("../src/App.tsx:9-EOF"), null);
  assert.equal(isBuiltinContextFull("[ollie_context_full] shorten this"), true);
  assert.equal(isBuiltinContextFull("invalid input: [ollie_context_full] shorten this"), true);
  assert.equal(isBuiltinContextFull("unknown provider"), false);
  for (const locale of ["en-US", "zh-CN"]) {
    const t = createTranslator(locale);
    assert.match(t("ollieReadScope", { provider: "Example" }), /Git.*Example/);
    assert.notEqual(t("ollieMentionPath"), t("ollieMentionRead"));
    assert.notEqual(t("ollieRead"), t("ollieReadLegacy"));
    for (const name of ["search_text", "list_files", "read_file", "git_diff", "git_status"]) {
      assert.notEqual(toolDisplayName(name, true, t), name);
      assert.equal(toolDisplayName(name, false, t), name);
    }
    assert.equal(toolDisplayName("other", true, t), "other");
  }
});

test("Ollie context shows the latest request and history counts only for the selected connection", async () => {
  ensureTsHooks();
  const { computeContextUsageStats } = await import("./components/ContextUsageRing.tsx");
  const modelId = JSON.stringify(["deepseek", "v2", "deepseek-flash"]);
  const stale = JSON.stringify(["deepseek", "v1", "deepseek-flash"]);
  const thread = { activeAgentId: "ollie", activeModelId: modelId, totalInputTokens: 91_000, totalOutputTokens: 9_000 };
  const models = [{ id: modelId, contextWindow: 20_000 }];
  const builtin = { estimated: false, historyTurns: 4, compactedTurns: 7, omittedTurns: 2 };
  const usage = { finishedTurns: 14, pricedTurns: 0, totalCostUsd: null,
    context: { modelId, inputTokens: 6_000, cacheReadTokens: 3_000, builtin } };
  const stats = computeContextUsageStats(thread, usage, models, modelId);
  assert.equal(stats.totalTokens, 100_000);
  assert.equal(stats.pct, 30);
  assert.equal(stats.cacheHitPct, 50);
  assert.deepEqual(stats.builtin, builtin);
  for (const available of [[], null, [{ id: stale, contextWindow: 20_000 }]]) {
    assert.equal(computeContextUsageStats(thread, usage, available, modelId).builtin, null);
  }
  assert.equal(computeContextUsageStats(thread, usage, models, stale).pct, null);
  const estimate = { ...usage, context: { ...usage.context, cacheReadTokens: 0, builtin: { ...builtin, estimated: true } } };
  const unknownCost = computeContextUsageStats({ ...thread, totalInputTokens: 0, totalOutputTokens: 0 }, estimate, models, modelId);
  assert.equal(unknownCost.builtin.estimated, true);
  assert.equal(unknownCost.cacheHitPct, null);
  assert.equal(unknownCost.totalTokens, null);
  assert.equal(computeContextUsageStats(thread, estimate, models, modelId).totalTokens, 100_000);
  assert.equal(unknownCost.totalCostText, null);
  assert.equal(unknownCost.pct, 30);
});

test("preview usage counts peer reviews separately from the writer and trims fork and revert totals", async (t) => {
  ensureTsHooks();
  const { threadUsage } = await import("./ipc/commands.ts");
  const { threadId } = await previewBackend.createThread({ projectId: null, agentId: "codex", modelId: "writer" });
  const finished = async (n) => t.waitFor(async () => {
    assert.equal((await threadUsage(threadId)).finishedTurns, n);
  }, { timeout: 6000 });
  let child;
  try {
    await previewBackend.sendMessage({ threadId, prompt: "write" });
    await finished(1);
    const first = await threadUsage(threadId);
    assert.equal(first.context.modelId, "writer");
    await previewBackend.reviewTurn(threadId, 1);
    await finished(2);
    const reviewed = await threadUsage(threadId);
    assert.equal(reviewed.totalCostUsd, first.totalCostUsd * 2);
    assert.deepEqual(reviewed.context, first.context);
    await previewBackend.updateThread({ threadId, activeModelId: "different" });
    assert.equal((await threadUsage(threadId)).context, null);
    await previewBackend.updateThread({ threadId, activeAgentId: "antigravity", activeModelId: "writer" });
    assert.equal((await threadUsage(threadId)).context, null);
    await previewBackend.updateThread({ threadId, activeAgentId: "codex" });
    child = await previewBackend.forkThread(threadId, 1);
    assert.equal(child.totalInputTokens, first.context.inputTokens);
    assert.equal((await threadUsage(child.threadId)).totalCostUsd, first.totalCostUsd);
    assert.equal((await threadUsage(child.threadId)).context, null);
    const reverted = await previewRollback(threadId, 1);
    assert.equal(reverted.totalInputTokens, child.totalInputTokens);
    assert.equal(reverted.totalOutputTokens, child.totalOutputTokens);
    assert.equal((await threadUsage(threadId)).context, null);
    const empty = await previewRollback(threadId, 0);
    assert.equal(empty.totalInputTokens + empty.totalOutputTokens, 0);
    assert.equal((await threadUsage(threadId)).totalCostUsd, null);
  } finally {
    if (child) await previewBackend.deleteThread(child.threadId);
    await previewBackend.deleteThread(threadId);
  }
});

test("Composer and ContextUsageRing store selectors remain Object.is-stable during streaming turn_delta bursts", async () => {
  const { getState, handleEngineEvent, subscribe } = await loadStoreModule();
  const { getThreadUsageSignature } = await import("./components/ContextUsageRing.tsx");

  const threadId = "thr_selector_stability_test";
  const thread = {
    threadId, status: "running", historyEpoch: 1, activeAgentId: "codex", projectId: null,
    totalInputTokens: 0, totalOutputTokens: 0, updatedAt: "2026-12-26T10:00:00.000Z",
  };
  handleEngineEvent({ type: "thread_updated", thread });
  const baseTurn = {
    turnId: "turn_sel_1",
    threadId,
    seq: 1,
    agentId: "codex",
    modelId: "gpt-6.1-sol",
    reasoningEffort: "medium",
    inferenceSpeed: null,
    executionMode: "supervised",
    prompt: "stream test",
    attachments: [],
    steeringNotes: [],
    assistantText: "",
    reasoningText: "",
    toolCalls: [],
    planItems: [],
    status: "running",
    errorMessage: null,
    preSnapshotRef: null,
    postSnapshotRef: null,
    footprint: null,
    usage: null,
    contextMode: "native_resume",
    reviewOfSeq: null,
    handoffFromAgentId: null,
    startedAt: "2026-12-26T10:00:00.000Z",
    completedAt: null,
  };

  handleEngineEvent({ type: "turn_started", turn: baseTurn });

  const readSelectors = (s) => {
    const turns = s.turnsByThread[threadId];
    const last = turns?.at(-1);
    return {
      turnsRef: turns,
      lastTurnSeq: last?.seq ?? null,
      lastTurnAgentId: last?.agentId ?? null,
      lastTurnReviewOfSeq: last?.reviewOfSeq ?? null,
      previousAgent: handoffFrom(turns, "codex"),
      usageSig: getThreadUsageSignature(s.threads.find((th) => th.threadId === threadId)),
    };
  };

  let prev = readSelectors(getState());
  let turnsRefChanges = 0;
  let selectorChanges = 0;

  const unsubscribe = subscribe(() => {
    const next = readSelectors(getState());
    if (!Object.is(next.turnsRef, prev.turnsRef)) turnsRefChanges++;
    if (
      !Object.is(next.lastTurnSeq, prev.lastTurnSeq) ||
      !Object.is(next.lastTurnAgentId, prev.lastTurnAgentId) ||
      !Object.is(next.lastTurnReviewOfSeq, prev.lastTurnReviewOfSeq) ||
      !Object.is(next.previousAgent, prev.previousAgent) ||
      !Object.is(next.usageSig, prev.usageSig)
    ) {
      selectorChanges++;
    }
    prev = next;
  });

  try {
    for (let i = 0; i < 40; i++) {
      handleEngineEvent({
        type: "turn_delta",
        threadId,
        turnId: baseTurn.turnId,
        textDelta: `token-${i} `,
        reasoningDelta: i % 2 === 0 ? `r-${i} ` : null,
      });
    }
    assert.equal(turnsRefChanges, 40);
    assert.equal(selectorChanges, 0);

    // Finalizing the turn with usage triggers the usage selector exactly once
    handleEngineEvent({
      type: "turn_finished",
      turn: {
        ...getState().turnsByThread[threadId][0],
        status: "completed",
        completedAt: "2026-12-26T10:00:05.000Z",
        usage: {
          inputTokens: 12_000,
          outputTokens: 3_000,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 0,
          totalCostUsd: 0.04,
        },
      },
    });
    assert.equal(selectorChanges, 0);
    handleEngineEvent({ type: "thread_updated", thread: {
      ...thread, status: "idle", totalInputTokens: 12_000, totalOutputTokens: 3_000,
      updatedAt: "2026-12-26T10:00:05.000Z",
    } });
    assert.equal(selectorChanges, 1);
    assert.ok(prev.usageSig.length > 0);
  } finally {
    unsubscribe();
    handleEngineEvent({ type: "thread_deleted", threadId });
  }
});

test("streaming turn_delta wakes only target thread turn subscribers, not global UI or sibling threads", async () => {
  const {
    getState,
    handleEngineEvent,
    subscribe,
    subscribeThreadTurns,
    subscribeUi,
  } = await import("./ipc/store.ts");

  const threadA = `th_stream_iso_a_${Date.now()}`;
  const threadB = `th_stream_iso_b_${Date.now()}`;
  const makeTurn = (threadId, turnId) => ({
    turnId,
    threadId,
    seq: 1,
    agentId: "codex",
    modelId: "o3",
    reasoningEffort: null,
    inferenceSpeed: null,
    executionMode: "supervised",
    prompt: "hello",
    attachments: [],
    steeringNotes: [],
    assistantText: "",
    reasoningText: "",
    toolCalls: [],
    planItems: [],
    status: "running",
    errorMessage: null,
    preSnapshotRef: null,
    postSnapshotRef: null,
    footprint: null,
    usage: null,
    contextMode: "native_resume",
    reviewOfSeq: null,
    handoffFromAgentId: null,
    startedAt: "2026-12-29T10:00:00.000Z",
    completedAt: null,
  });

  const turnA = makeTurn(threadA, `turn_iso_a_${Date.now()}`);
  const turnB = makeTurn(threadB, `turn_iso_b_${Date.now()}`);
  handleEngineEvent({ type: "turn_started", turn: turnA });
  handleEngineEvent({ type: "turn_started", turn: turnB });

  let allCount = 0;
  let uiCount = 0;
  let threadACount = 0;
  let threadBCount = 0;

  const offAll = subscribe(() => { allCount++; });
  const offUi = subscribeUi(() => { uiCount++; });
  const offA = subscribeThreadTurns(threadA, () => { threadACount++; });
  const offB = subscribeThreadTurns(threadB, () => { threadBCount++; });

  try {
    for (let i = 0; i < 20; i++) {
      handleEngineEvent({
        type: "turn_delta",
        threadId: threadB,
        turnId: turnB.turnId,
        textDelta: `chunk-${i} `,
      });
    }
    assert.equal(threadBCount, 20, "target thread turn listener should receive every streaming delta");
    assert.equal(allCount, 20, "legacy subscribe() stays notified");
    assert.equal(uiCount, 0, "global UI listeners must NOT wake during streaming text deltas");
    assert.equal(threadACount, 0, "sibling thread listener must NOT wake for thread B deltas");
    assert.match(getState().turnsByThread[threadB][0].assistantText, /chunk-19/);

    handleEngineEvent({
      type: "turn_finished",
      turn: {
        ...getState().turnsByThread[threadB][0],
        status: "completed",
        completedAt: "2026-12-29T10:00:05.000Z",
      },
    });
    assert.equal(uiCount, 1);
    assert.equal(threadBCount, 21);
    assert.equal(threadACount, 1);
  } finally {
    offAll();
    offUi();
    offA();
    offB();
    handleEngineEvent({ type: "thread_deleted", threadId: threadA });
    handleEngineEvent({ type: "thread_deleted", threadId: threadB });
  }
});

test("Computer-Use pure helpers parse blocked apps, shortcuts, byte sizes, and screenshot paths accurately", async () => {
  const {
    extractScreenshotPath,
    extractScreenshotPathFromToolOutput,
    formatByteSize,
    formatComputerShortcut,
    formatCustomBlockedApps,
    isScreenshotToolName,
    normalizeComputerUseSettings,
    parseCustomBlockedApps,
    parseShortcutDisplayKeys,
  } = await import("./ipc/computer.ts");

  assert.deepEqual(
    parseCustomBlockedApps("Slack, 1Password\nslack\n  KeePassXC , "),
    ["Slack", "1Password", "KeePassXC"]
  );
  assert.equal(formatCustomBlockedApps(["Slack", "Notes"]), "Slack\nNotes");

  assert.equal(
    formatComputerShortcut("CommandOrControl+Shift+Escape", true),
    "⌘⇧⎋"
  );
  assert.equal(
    formatComputerShortcut("CommandOrControl+Shift+Escape", false),
    "Ctrl+Shift+Esc"
  );
  assert.equal(formatComputerShortcut("Alt+Shift+Escape", false), "Alt+Shift+Esc");
  assert.deepEqual(parseShortcutDisplayKeys("Alt+Shift+Escape", true), {
    keys: ["⌥", "⇧", "⎋"],
    joinWithPlus: false,
  });

  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1536), "1.5 KB");
  assert.equal(formatByteSize(1_572_864), "1.5 MB");

  const macDefaults = normalizeComputerUseSettings(undefined, "macos");
  assert.equal(normalizeComputerUseSettings({ driver: "native" }).driver, "native");
  assert.deepEqual(macDefaults, {
    driver: "auto",
    enabled: false,
    maxScreenshotDimension: 1280,
    allowTerminalApps: false,
    customBlockedApps: [],
    emergencyStopShortcut: "CommandOrControl+Shift+Escape",
    restorePreviousFocus: false,
  });
  const winDefaults = normalizeComputerUseSettings({ maxScreenshotDimension: -10 }, "windows");
  assert.equal(winDefaults.maxScreenshotDimension, 1280);
  assert.equal(winDefaults.emergencyStopShortcut, "Alt+Shift+Escape");

  assert.equal(isScreenshotToolName("ollie_tool_computer_screenshot"), true);
  assert.equal(isScreenshotToolName("ollie_tool_computer_click"), true);
  assert.equal(isScreenshotToolName("ollie_tool_browser_screenshot"), true);
  assert.equal(isScreenshotToolName("mcp__ollie_computer__ollie_tool_computer_batch"), true);
  assert.equal(isScreenshotToolName("computer_screenshot"), true);
  assert.equal(isScreenshotToolName("ollie_computer__computer_click"), true);
  assert.equal(isScreenshotToolName("computer_batch"), true);
  assert.equal(isScreenshotToolName("ollie_computer__computer_batch"), true);
  assert.equal(isScreenshotToolName("mcp__ollie_computer__computer_batch"), true);
  assert.equal(isScreenshotToolName("mcp__ollie_browser__browser_screenshot"), true);
  assert.equal(isScreenshotToolName("read_file"), false);

  assert.equal(
    extractScreenshotPathFromToolOutput(
      "computer_batch",
      "Completed 3/3 actions -> /Users/alice/.ollie/computer/screenshots/batch_01.jpg"
    ),
    "/Users/alice/.ollie/computer/screenshots/batch_01.jpg"
  );
  assert.equal(
    extractScreenshotPathFromToolOutput(
      "ollie_computer__computer_batch",
      '{"ok":true,"steps_completed":2,"screenshot_path":"/Users/alice/.ollie/computer/screenshots/batch_02.png"}'
    ),
    "/Users/alice/.ollie/computer/screenshots/batch_02.png"
  );
  assert.equal(
    extractScreenshotPathFromToolOutput(
      "computer_batch",
      '{"ok":true,"steps_completed":2,"capture_after":"none"}'
    ),
    null
  );

  // Computer-Use v1.5 i18n badge & subtitle checks
  const tEn = createTranslator("en-US");
  const tZh = createTranslator("zh-CN");
  assert.equal(tEn("computerUseBuiltinBadge"), "ollie_computer · 14 tools");
  assert.equal(tZh("computerUseBuiltinBadge"), "ollie_computer · 14 个工具");
  assert.match(tEn("computerUseSubtitle"), /AXTree \/ UIAutomation/);
  assert.match(tEn("computerUseSubtitle"), /batching/i);
  assert.match(tEn("computerUseSubtitle"), /screenshots/i);
  assert.match(tZh("computerUseSubtitle"), /AXTree \/ UIAutomation/);
  assert.match(tZh("computerUseSubtitle"), /批处理/);
  assert.match(tZh("computerUseSubtitle"), /截图/);

  // Click-ripple payload & URL query parsing
  ensureTsHooks();
  const {
    normalizeClickRipplePayload,
    parseInitialClickRippleFromSearch,
  } = await import("./components/ComputerRippleWindow.tsx");

  assert.deepEqual(normalizeClickRipplePayload({ seq: 1 }), {
    button: "left",
    clicks: 1,
    seq: 1,
  });
  assert.deepEqual(
    normalizeClickRipplePayload({ seq: 7, button: "right", clicks: 2 }),
    { button: "right", clicks: 2, seq: 7 }
  );
  assert.deepEqual(
    normalizeClickRipplePayload({ seq: 9, button: "middle", clicks: 5 }),
    { button: "middle", clicks: 3, seq: 9 }
  );
  assert.equal(normalizeClickRipplePayload({ seq: -1 }), null);
  assert.equal(normalizeClickRipplePayload(null), null);

  assert.deepEqual(
    parseInitialClickRippleFromSearch("?hud=click-ripple&seq=4&button=right&clicks=2"),
    { button: "right", clicks: 2, seq: 4 }
  );
  assert.deepEqual(
    parseInitialClickRippleFromSearch("?hud=click-ripple&seq=0"),
    { button: "left", clicks: 1, seq: 0 }
  );
  assert.equal(parseInitialClickRippleFromSearch("?hud=click-ripple"), null);
  assert.equal(parseInitialClickRippleFromSearch("?hud=click-ripple&seq=abc"), null);

  assert.equal(
    extractScreenshotPath(
      "computer_screenshot",
      "Captured 1280x800 (ratio 16/10) -> /Users/alice/.ollie/computer/screenshots/shot_01.jpg"
    ),
    "/Users/alice/.ollie/computer/screenshots/shot_01.jpg"
  );
  assert.equal(
    extractScreenshotPath(
      "ollie_computer__computer_click",
      '{"ok":true,"path":"/Users/Alice Smith/.ollie/computer/screenshots/click 2.jpeg"}'
    ),
    "/Users/Alice Smith/.ollie/computer/screenshots/click 2.jpeg"
  );
  assert.equal(
    extractScreenshotPath(
      "browser_screenshot",
      "Saved screenshot to C:\\Users\\alice\\.ollie\\browser\\screenshots\\page.png"
    ),
    "C:\\Users\\alice\\.ollie\\browser\\screenshots\\page.png"
  );
  assert.equal(
    extractScreenshotPath(
      "computer_screenshot",
      "Saved: screenshots/relative_capture.png"
    ),
    "screenshots/relative_capture.png"
  );
  assert.equal(
    extractScreenshotPath(
      "read_file",
      "/Users/alice/.ollie/computer/screenshots/shot_01.jpg"
    ),
    null
  );
  assert.equal(
    extractScreenshotPath(
      "computer_screenshot",
      "/Users/alice/.ollie/computer/not_screenshots/shot_01.jpg"
    ),
    null
  );
});

test("draft desktop restrictions survive reload without reusing native window handles", async () => {
  const { loadDraftComputerScope, saveDraftComputerScope } = await import("./ipc/computer.ts");
  const before = globalThis.window;
  const values = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  };
  try {
    const key = "__draft__:scope";
    const app = { mode: "locked_app", appName: "Safari" };
    saveDraftComputerScope(key, app);
    assert.deepEqual(loadDraftComputerScope(key), app);
    saveDraftComputerScope(key, { mode: "locked_window", windowId: 10, pid: 44, appName: "Safari", title: "Private" });
    assert.deepEqual(loadDraftComputerScope(key), { mode: "paused" });
    assert.ok(![...values.values()].join("").includes("Private"));
    saveDraftComputerScope(key, { mode: "paused" });
    assert.deepEqual(loadDraftComputerScope(key), { mode: "paused" });
    values.set([...values.keys()][0], "{");
    assert.deepEqual(loadDraftComputerScope(key), { mode: "paused" });
    saveDraftComputerScope(key, { mode: "full_desktop" });
    assert.equal(loadDraftComputerScope(key), undefined);
  } finally {
    if (before === undefined) delete globalThis.window;
    else globalThis.window = before;
  }
});

test("Computer-Use store & preview backend handle Doctor, permissions, windows denylist, scope locking, draft transfer, and emergency stop", async () => {
  const {
    DEFAULT_COMPUTER_USE_SETTINGS,
    getState,
    handleEngineEvent,
    storeActions,
  } = await loadStoreModule();
  const { previewBackend } = await import("./ipc/preview.ts");

  assert.equal(DEFAULT_COMPUTER_USE_SETTINGS.enabled, false);
  assert.equal(DEFAULT_COMPUTER_USE_SETTINGS.maxScreenshotDimension, 1280);
  assert.equal(DEFAULT_COMPUTER_USE_SETTINGS.allowTerminalApps, false);
  assert.deepEqual(DEFAULT_COMPUTER_USE_SETTINGS.customBlockedApps, []);

  await storeActions.init();
  const origSettings = structuredClone(getState().settings);

  try {
    // 1. Computer Doctor probe & permission request
    const doc = await storeActions.probeComputerDoctor();
    assert.ok(doc && doc.supported);
    assert.equal(doc.displays.length, 2);
    assert.equal(doc.accessibilityGranted, false);

    const grantedDoc = await storeActions.requestComputerPermission("accessibility");
    assert.equal(grantedDoc?.accessibilityGranted, true);
    assert.equal(getState().computerDoctor?.accessibilityGranted, true);

    const screenDoc = await storeActions.requestComputerPermission("screen_recording");
    assert.equal(screenDoc?.needsRestartAfterGrant, true);

    // 2. Window listing respects allowTerminalApps & customBlockedApps
    const windowsBlocked = await previewBackend.listDesktopWindows();
    const termBlocked = windowsBlocked.find((w) => w.appName === "iTerm2");
    assert.equal(termBlocked?.blockedReason, "denylist");
    assert.equal(
      windowsBlocked.find((w) => w.appName === "Ollie")?.blockedReason,
      "ollie_self"
    );

    await storeActions.updateSettings({
      computerUse: {
        ...DEFAULT_COMPUTER_USE_SETTINGS,
        enabled: true,
        allowTerminalApps: true,
        customBlockedApps: ["Notes"],
        emergencyStopShortcut: "Alt+Shift+Escape",
      },
    });
    const windowsAllowed = await previewBackend.listDesktopWindows();
    assert.equal(
      windowsAllowed.find((w) => w.appName === "iTerm2")?.blockedReason,
      null
    );
    assert.equal(
      windowsAllowed.find((w) => w.appName === "Notes")?.blockedReason,
      "denylist"
    );

    // 3. Thread computer scope switching & live events
    const threadId = getState().threads[0].threadId;
    const lockedScope = {
      mode: "locked_window",
      windowId: 1042,
      pid: 1234,
      appName: "Figma",
      title: "Ollie Design System — Figma",
    };
    await storeActions.setThreadComputerScope(threadId, lockedScope);
    assert.deepEqual(getState().threadComputerScopes[threadId], lockedScope);
    assert.deepEqual(await previewBackend.getThreadComputerScope(threadId), lockedScope);

    await storeActions.setThreadComputerScope(threadId, { mode: "paused" });
    assert.deepEqual(getState().threadComputerScopes[threadId], { mode: "paused" });

    // An invalidation can reach the UI after the write but before its reply.
    // The stale lock must not replace the newer pause, even on a successful IPC.
    const originalSave = previewBackend.setThreadComputerScope;
    try {
      previewBackend.setThreadComputerScope = async (id, scope) => {
        handleEngineEvent({ type: "thread_computer_scope_changed", threadId: id, scope });
        handleEngineEvent({ type: "thread_computer_scope_changed", threadId: id, scope: { mode: "paused" } });
        return scope;
      };
      assert.deepEqual(await storeActions.setThreadComputerScope(threadId, lockedScope), { mode: "paused" });
      assert.deepEqual(getState().threadComputerScopes[threadId], { mode: "paused" });

      // A read started before a save must not count as a newer scope event.
      previewBackend.setThreadComputerScope = async (id, scope) => {
        await storeActions.fetchThreadComputerScope(id);
        return scope;
      };
      assert.deepEqual(await storeActions.setThreadComputerScope(threadId, lockedScope), lockedScope);
      assert.deepEqual(getState().threadComputerScopes[threadId], lockedScope);
    } finally {
      previewBackend.setThreadComputerScope = originalSave;
      await storeActions.setThreadComputerScope(threadId, { mode: "paused" });
    }

    // 4. Draft thread scope carries over to newly materialized thread
    const draft = storeActions.startDraftThread(null);
    await storeActions.setThreadComputerScope(draft.draftKey, {
      mode: "locked_app",
      appName: "Figma",
    });
    assert.deepEqual(getState().threadComputerScopes[draft.draftKey], {
      mode: "locked_app",
      appName: "Figma",
    });
    const sent = await storeActions.sendMessage({
      threadId: draft.draftKey,
      prompt: "Inspect Figma frame",
      agentId: "codex",
    });
    assert.equal(sent, true);
    const createdThreadId = getState().activeThreadId;
    assert.ok(createdThreadId && !createdThreadId.startsWith("__draft__:"));
    assert.equal(getState().threadComputerScopes[draft.draftKey], undefined);
    assert.deepEqual(getState().threadComputerScopes[createdThreadId], {
      mode: "locked_app",
      appName: "Figma",
    });
    assert.deepEqual(await previewBackend.getThreadComputerScope(createdThreadId), {
      mode: "locked_app",
      appName: "Figma",
    });

    // 5. Control status event & emergency stop
    handleEngineEvent({
      type: "computer_control_changed",
      status: {
        active: true,
        threadId,
        targetApp: "Figma",
        targetWindowTitle: "Ollie Design System — Figma",
        queuedCount: 1,
        emergencyStopShortcut: "Alt+Shift+Escape",
      },
    });
    assert.equal(getState().computerControlStatus?.active, true);
    assert.equal(getState().computerControlStatus?.targetApp, "Figma");

    await storeActions.emergencyStopComputer();
    assert.equal(getState().computerControlStatus?.active, false);

    // 6. Clear cached screenshots
    const cleared = await storeActions.clearComputerScreenshots();
    assert.ok(cleared && cleared.deletedCount >= 0);
    const afterClear = await storeActions.probeComputerDoctor();
    assert.equal(afterClear?.screenshotCount, 0);
    assert.equal(afterClear?.screenshotBytes, 0);

    // Cleanup created thread
    await storeActions.cancelTurn(createdThreadId);
    await storeActions.deleteThread(createdThreadId);
    assert.equal(getState().threadComputerScopes[createdThreadId], undefined);
  } finally {
    await storeActions.updateSettings(origSettings);
  }
});

test("re-edit draft lifecycle and in-place turn truncation discard subsequent context", async () => {
  // 1. Draft cache re-edit state machine
  const drafts = createDraftCache();
  const threadDraft = drafts.forThread("thread_reedit_unit");
  const attOriginal = {
    attachmentId: "att_orig",
    name: "orig.txt",
    mimeType: "text/plain",
    path: "/tmp/orig.txt",
    sizeBytes: 12,
  };
  const attTurn2 = {
    attachmentId: "att_t2",
    name: "t2.png",
    mimeType: "image/png",
    path: "/tmp/t2.png",
    sizeBytes: 120,
  };

  threadDraft.setPrompt("unsent draft");
  const stageOrig = threadDraft.begin(threadDraft.read(), "stage");
  stageOrig?.(true, [attOriginal]);
  assert.equal(threadDraft.read().prompt, "unsent draft");
  assert.equal(threadDraft.read().attachments.length, 1);

  // Enter re-edit on turn #2
  threadDraft.beginReEdit(2, "turn 2 prompt", [attTurn2]);
  assert.equal(threadDraft.read().reEdit?.turnSeq, 2);
  assert.equal(threadDraft.read().prompt, "turn 2 prompt");
  assert.deepEqual(threadDraft.read().attachments, [attTurn2]);

  // Editing text and re-triggering beginReEdit on the same turn keeps edits intact
  threadDraft.setPrompt("turn 2 edited");
  threadDraft.beginReEdit(2, "turn 2 prompt", [attTurn2]);
  assert.equal(threadDraft.read().prompt, "turn 2 edited");

  // Switching to re-edit turn #1 preserves the original pre-reedit draft for cancel
  threadDraft.beginReEdit(1, "turn 1 prompt", []);
  assert.equal(threadDraft.read().reEdit?.turnSeq, 1);
  assert.equal(threadDraft.read().prompt, "turn 1 prompt");
  assert.deepEqual(threadDraft.read().attachments, []);

  // Cancel restores original unsent draft & attachments
  threadDraft.cancelReEdit();
  assert.equal(threadDraft.read().reEdit, undefined);
  assert.equal(threadDraft.read().prompt, "unsent draft");
  assert.deepEqual(threadDraft.read().attachments, [attOriginal]);

  // Failed send keeps re-edit target intact; accepted send clears prompt, attachments, and reEdit
  threadDraft.beginReEdit(2, "turn 2 retry", [attTurn2]);
  const failSend = threadDraft.begin(threadDraft.read(), "send");
  failSend?.(false);
  assert.equal(threadDraft.read().reEdit?.turnSeq, 2);
  assert.equal(threadDraft.read().prompt, "turn 2 retry");
  assert.deepEqual(threadDraft.read().attachments, [attTurn2]);

  const okSend = threadDraft.begin(threadDraft.read(), "send");
  okSend?.(true);
  assert.equal(threadDraft.read().reEdit, undefined);
  assert.equal(threadDraft.read().prompt, "");
  assert.deepEqual(threadDraft.read().attachments, []);

  // 2. End-to-end store + previewBackend in-place re-edit truncation
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const thread = await storeActions.createThread({ projectId: null, agentId: "codex" });
  assert.ok(thread);
  const tid = thread.threadId;

  const waitTurnDone = async (expectedSeq) => {
    for (let i = 0; i < 200; i++) {
      const turns = getState().turnsByThread[tid] ?? [];
      const found = turns.find((t) => t.seq === expectedSeq);
      if (found && found.status !== "running" && found.status !== "pending") return found;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for turn #${expectedSeq}`);
  };

  try {
    assert.equal(await storeActions.sendMessage({ threadId: tid, prompt: "first prompt" }), true);
    await waitTurnDone(1);
    assert.equal(await storeActions.sendMessage({ threadId: tid, prompt: "second prompt" }), true);
    await waitTurnDone(2);
    assert.equal(await storeActions.sendMessage({ threadId: tid, prompt: "third prompt" }), true);
    await waitTurnDone(3);
    assert.equal((getState().turnsByThread[tid] ?? []).length, 3);
    const epochBefore = getState().threads.find((t) => t.threadId === tid)?.historyEpoch ?? 0;

    // Re-edit Turn #2: replaces Turn #2 in place and drops Turn #3
    assert.equal(
      await storeActions.sendMessage({
        threadId: tid,
        prompt: "second prompt edited",
        editFromSeq: 2,
      }),
      true
    );
    const edited2 = await waitTurnDone(2);
    assert.equal(edited2.seq, 2);
    assert.equal(edited2.prompt, "second prompt edited");
    assert.equal(edited2.contextMode, "replay_folded");
    const turnsAfter2 = getState().turnsByThread[tid] ?? [];
    assert.deepEqual(
      turnsAfter2.map((t) => [t.seq, t.prompt]),
      [
        [1, "first prompt"],
        [2, "second prompt edited"],
      ]
    );
    const threadAfter2 = getState().threads.find((t) => t.threadId === tid);
    assert.equal(threadAfter2?.historyEpoch, epochBefore + 1);

    // Re-edit Turn #1: drops all turns and replaces Turn #1 in place
    assert.equal(
      await storeActions.sendMessage({
        threadId: tid,
        prompt: "fresh start",
        editFromSeq: 1,
      }),
      true
    );
    const edited1 = await waitTurnDone(1);
    assert.equal(edited1.seq, 1);
    assert.equal(edited1.contextMode, "replay_folded");
    const turnsAfter1 = getState().turnsByThread[tid] ?? [];
    assert.deepEqual(
      turnsAfter1.map((t) => [t.seq, t.prompt]),
      [[1, "fresh start"]]
    );
    assert.equal(
      getState().threads.find((t) => t.threadId === tid)?.title,
      "fresh start"
    );
  } finally {
    await storeActions.cancelTurn(tid);
    await storeActions.deleteThread(tid);
  }
});

test("approval denials are counted separately from tool failures in every turn state", () => {
  const denied = { callId: "denied", status: "denied" };
  const failed = { callId: "failed", status: "failed" };
  for (const status of ["running", "completed", "failed", "cancelled"]) {
    const live = status === "running";
    const only = summarizeTurnToolCalls([denied], status, live);
    assert.deepEqual(only.failedTools, []);
    assert.deepEqual(only.deniedTools, [denied]);
    assert.equal(only.recoveredErrors, false);

    const calls = [denied, failed, { callId: "denied-again", status: "denied" }];
    const mixed = summarizeTurnToolCalls(calls, status, live);
    assert.deepEqual(mixed.failedTools, [failed]);
    assert.deepEqual(mixed.deniedTools, [denied, calls[2]]);
    assert.equal(mixed.recoveredErrors, status === "completed");
    if (status === "failed") assert.equal(mixed.activePreviewTool, failed);
  }
  assert.equal(createTranslator("zh-CN")("toolDeniedCount", { count: 2 }), "2 项已拒绝");
  assert.equal(createTranslator("en-US")("toolDeniedCount", { count: 2 }), "2 denied");
});

test("summarizeTurnToolCalls hides stale running tools and softens recovered errors on completed turns", () => {
  const tEn = createTranslator("en-US");
  const tZh = createTranslator("zh-CN");
  assert.equal(tEn("toolRecoveredErrorsCount", { count: 2 }), "2 recovered");
  assert.equal(tZh("toolRecoveredErrorsCount", { count: 2 }), "2 项中途失败");

  const calls = [
    {
      callId: "c1",
      name: "execute",
      kind: "shell",
      inputSummary: "MCP Tool computer_type",
      outputPreview: "Blocked target 'Ollie'",
      status: "failed",
      startedAt: "2026-12-27T07:25:15Z",
      completedAt: "2026-12-27T07:25:15Z",
    },
    {
      callId: "c2",
      name: "read",
      kind: "read",
      inputSummary: "File computer_batch.json",
      outputPreview: "",
      status: "running",
      startedAt: "2026-12-27T07:25:24Z",
      completedAt: null,
    },
    {
      callId: "c3",
      name: "execute",
      kind: "shell",
      inputSummary: "MCP Tool computer_batch",
      outputPreview: "ok",
      status: "completed",
      startedAt: "2026-12-27T07:25:55Z",
      completedAt: "2026-12-27T07:25:55Z",
    },
  ];

  // Completed turn: stale `running` call is reconciled, recovered errors use softer warning mode,
  // and collapsed preview shows the final completed tool rather than the stale running call.
  const completedSummary = summarizeTurnToolCalls(calls, "completed", false);
  assert.equal(completedSummary.runningTools.length, 0);
  assert.equal(completedSummary.deniedTools.length, 0);
  assert.equal(completedSummary.failedTools.length, 1);
  assert.equal(completedSummary.recoveredErrors, true);
  assert.equal(completedSummary.activePreviewTool?.callId, "c3");
  assert.equal(resolveEffectiveToolCallStatus("running", "completed", false), "completed");
  assert.equal(resolveEffectiveToolCallStatus("running", "cancelled", false), "cancelled");
  assert.equal(resolveEffectiveToolCallStatus("running", "failed", false), "failed");

  // Running turn: active running call is still counted and prioritized in the preview.
  const liveSummary = summarizeTurnToolCalls(calls, "running", true);
  assert.equal(liveSummary.runningTools.length, 1);
  assert.equal(liveSummary.failedTools.length, 1);
  assert.equal(liveSummary.recoveredErrors, false);
  assert.equal(liveSummary.activePreviewTool?.callId, "c2");
  assert.equal(resolveEffectiveToolCallStatus("running", "running", true), "running");

  // Failed turn: keeps danger semantics (recoveredErrors = false) and hides stale running count.
  const failedSummary = summarizeTurnToolCalls(calls, "failed", false);
  assert.equal(failedSummary.runningTools.length, 0);
  assert.equal(failedSummary.failedTools.length, 1);
  assert.equal(failedSummary.recoveredErrors, false);
  assert.equal(failedSummary.activePreviewTool?.callId, "c1");
});

test("project deletion preview includes archived conversations and rejects a stale confirmation", async () => {
  const project = await previewBackend.createProject({ name: "Delete preview", repoRootPath: "/tmp/review-deletion" });
  const projectId = project.projectId;
  const first = await previewBackend.createThread({ projectId });
  await previewBackend.updateThread({ threadId: first.threadId, archived: true });
  const preview = await previewBackend.previewDeletion({ projectId });
  assert.deepEqual(preview.map((entry) => entry.threadId), [first.threadId]);
  const next = await previewBackend.createThread({ projectId });
  await assert.rejects(previewBackend.deleteProject(projectId, [first.threadId]), /changed/);
  assert.equal((await previewBackend.previewDeletion({ projectId })).length, 2);
  await previewBackend.deleteProject(projectId, [first.threadId, next.threadId]);
});

test("workbench adds text only to the active local draft and never sends a turn", async () => {
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const project = getState().projects.find((p) => !p.ssh);
  assert.ok(project);
  const initial = getState().threads.length;
  const { draftKey } = storeActions.startDraftThread(project.projectId);
  const draft = composerDrafts.forThread(draftKey);
  const original = draft.read().prompt;
  try {
    draft.setPrompt("inspect");
    storeActions.openWorkbench("checks");
    assert.equal(getState().activeTab, "workbench");
    assert.equal(getState().workbenchTool, "checks");
    storeActions.insertFromWorkbench(draftKey, "line 1");
    assert.equal(getState().activeTab, "chat");
    assert.equal(draft.read().prompt, "inspect\nline 1");
    storeActions.startDraftThread(null);
    storeActions.openWorkbench("terminal");
    assert.equal(getState().activeTab, "chat");
    storeActions.insertFromWorkbench(draftKey, "stale");
    assert.equal(draft.read().prompt, "inspect\nline 1");
    assert.equal(getState().threads.length, initial);
  } finally {
    draft.setPrompt(original);
  }
});

test("recovery previews keep pending messages paused and reject a changed queue", async () => {
  const { getState, storeActions } = await loadStoreModule();
  await storeActions.init();
  const { threadId } = await storeActions.createThread({ projectId: null, agentId: "codex" });
  let archive;
  try {
    for (const prompt of ["rollback sample", "pending one", "pending two"]) {
      assert.equal(await storeActions.sendOrQueueMessage({ threadId, prompt }), true);
    }
    const target = { kind: "turn", seq: 0 };
    await assert.rejects(storeActions.previewRecovery(threadId, target), /finish/);
    await storeActions.cancelTurn(threadId);
    const queue = () => getState().messageQueues[threadId];
    const stale = await storeActions.previewRecovery(threadId, target);
    assert.equal(stale.stamp.trees, null);
    assert.equal(stale.latestSeq, 1);
    assert.deepEqual(stale.pendingRequestIds, queue().items.map((item) => item.requestId));
    assert.equal(queue().paused, true);
    storeActions.removeQueuedMessage(threadId, queue().items[1].id);
    await assert.rejects(storeActions.applyRecovery(stale.stamp), /expired/);
    assert.equal((await previewBackend.listTurns(threadId)).length, 1);
    const fresh = await storeActions.previewRecovery(threadId, target);
    await storeActions.applyRecovery(fresh.stamp);
    assert.equal(getState().turnsByThread[threadId].length, 0);
    assert.equal(queue().paused, true);
    assert.deepEqual(queue().items.map((item) => item.input.prompt), ["pending one"]);
    archive = getState().threads.find((th) => th.archived && th.title.startsWith("rollback sample (Before rollback"));
    assert.ok(archive);
    assert.equal((await previewBackend.listTurns(archive.threadId))[0].prompt, "rollback sample");
    await assert.rejects(storeActions.applyRecovery(fresh.stamp), /expired/);
  } finally {
    if (archive) await storeActions.deleteThread(archive.threadId);
    await storeActions.deleteThread(threadId);
  }
});

test("recovery lists repository rescues and restoring one keeps chat turns", async () => {
  const project = await previewBackend.createProject({ name: "rescue", repoRootPath: "/tmp/ollie-rescue" });
  const { threadId } = await previewBackend.createThread({ projectId: project.projectId });
  try {
    const first = await previewBackend.previewRecovery(threadId, { kind: "turn", seq: 0 });
    assert.ok(first.changes.length > 0);
    assert.deepEqual(await previewBackend.listRescues(threadId), []);
    await previewBackend.applyRecovery(first.stamp);
    const [saved] = await previewBackend.listRescues(threadId);
    assert.ok(saved.destination.includes(threadId));
    const target = { kind: "rescue", commit: saved.commit };
    const current = await previewBackend.listTurns(threadId);
    const plan = await previewBackend.previewRecovery(threadId, target);
    await previewBackend.applyRecovery(plan.stamp);
    assert.deepEqual(await previewBackend.listTurns(threadId), current);
    assert.equal((await previewBackend.listRescues(threadId)).length, 2);
    await assert.rejects(previewBackend.previewRecovery(threadId, { kind: "rescue", commit: "HEAD" }), /Unknown/);
  } finally {
    await previewBackend.deleteProject(project.projectId);
  }
});

test("durable queue restores paused with edited order, attachments and history checks", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex" });
  try {
    const files = [await previewBackend.stageAttachment("persist.md")];
    await actions.sendOrQueueMessage({ threadId, prompt: "start" });
    await actions.sendOrQueueMessage({ threadId, prompt: "last" });
    await actions.sendOrQueueMessage({ threadId, prompt: "first", attachments: files, executionMode: "plan" });
    await actions.sendOrQueueMessage({ threadId, prompt: "remove" });
    await actions.cancelTurn(threadId);
    const [a, b, c] = getState().messageQueues[threadId].items;
    actions.beginQueueReorder(threadId, b.id);
    actions.finishQueueReorder(threadId, b.id, a.id);
    actions.beginQueuedEdit(threadId, b.id).setPrompt("updated");
    actions.finishQueuedEdit(threadId, b.id, true);
    actions.removeQueuedMessage(threadId, c.id);
    assert.equal(await actions.flushMessageQueue(threadId), true);
    const boot = await previewBackend.bootstrapState();
    boot.threads.find((th) => th.threadId === threadId).historyEpoch++;
    t.mock.method(previewBackend, "bootstrapState", async () => boot);
    t.mock.method(previewBackend, "subscribe", () => () => {});
    const send = t.mock.method(previewBackend, "sendMessage");
    const reloaded = await import("./ipc/store.ts?reopen-queue");
    await reloaded.storeActions.init();
    const queue = () => reloaded.getState().messageQueues[threadId];
    assert.equal(queue().paused, true);
    assert.equal(queue().restored, true);
    assert.deepEqual(queue().items.map((item) => item.requestId), [b.requestId, a.requestId]);
    assert.deepEqual(queue().items[0].input.attachments, files);
    assert.equal(queue().items[0].input.prompt, "updated");
    reloaded.storeActions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(queue().paused, true));
    assert.equal(send.mock.callCount(), 0);
    reloaded.storeActions.applyCurrentQueueSettings(threadId, queue().items[0].id);
    await reloaded.storeActions.flushMessageQueue(threadId);
    const [updated] = await previewBackend.listPendingMessages(threadId);
    assert.equal(updated.historyEpoch, b.historyEpoch + 1);
    assert.equal(updated.input.executionMode, "plan");
    assert.equal(send.mock.callCount(), 0);
    reloaded.storeActions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
    assert.equal(await previewBackend.queueReceipt(threadId, b.requestId), (await send.mock.calls[0].result).turnId);
    assert.equal((await previewBackend.listPendingMessages(threadId)).length, 1);
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("a rejected durable enqueue keeps the draft and cannot dispatch before the write succeeds", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex" });
  try {
    await actions.sendOrQueueMessage({ threadId, prompt: "start" });
    const draft = composerDrafts.forThread(threadId);
    draft.setPrompt("keep this");
    const finish = draft.begin(draft.read(), "send");
    const write = Promise.withResolvers();
    t.mock.method(previewBackend, "mutateMessageQueue", () => write.promise);
    const send = t.mock.method(previewBackend, "sendMessage");
    const pending = actions.sendOrQueueMessage({ threadId, prompt: draft.read().prompt });
    await actions.cancelTurn(threadId);
    actions.resumeMessageQueue(threadId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(send.mock.callCount(), 0);
    write.reject(new Error("disk full"));
    const accepted = await pending;
    finish(accepted);
    assert.equal(accepted, false);
    assert.equal(draft.read().prompt, "keep this");
    assert.equal(getState().messageQueues[threadId], undefined);
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(await previewBackend.listPendingMessages(threadId), []);
  } finally {
    await actions.deleteThread(threadId);
  }
});

test("a lost native acknowledgement uses the receipt and never restores a delivered head", async (t) => {
  const { getState, storeActions: actions } = await loadStoreModule();
  await actions.init();
  const { threadId } = await actions.createThread({ projectId: null, agentId: "codex" });
  try {
    for (const prompt of ["start", "delivered", "later"]) {
      await actions.sendOrQueueMessage({ threadId, prompt });
    }
    await actions.cancelTurn(threadId);
    const [head, other] = getState().messageQueues[threadId].items;
    const original = previewBackend.sendMessage;
    const send = t.mock.method(previewBackend, "sendMessage", async (input) => {
      const turn = await original(input);
      previewBackend.acknowledgeMessage(threadId, head.requestId, turn.turnId);
      throw new Error("reply lost");
    });
    const receipt = t.mock.method(previewBackend, "queueReceipt");
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(receipt.mock.callCount(), 1));
    const queue = getState().messageQueues[threadId];
    assert.equal(queue.paused, true);
    assert.deepEqual(queue.items.map((item) => item.requestId), [other.requestId]);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(getState().turnsByThread[threadId].map((turn) => turn.prompt), ["start", "delivered"]);
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
  }
});

test("desktop readiness counts enabled CLIs and the usable Ollie default once", async () => {
  const { getAgentReadiness } = await import("./utils/agentReadiness.ts");
  const { modelKey } = await import("./ipc/llm.ts");
  const doctor = ["codex", "claude", "antigravity", "dsh"].map(agentId => ({ agentId, installed: true }));
  const model = { id: "demo", enabled: true };
  const provider = { id: "chatgpt", connected: true, version: "1", models: [model] };
  const primary = modelKey(provider, model);
  const account = { id: "mock", signedIn: true, sharing: true };
  const config = { providers: [provider], primary, chatgpt: { activeId: "mock", accounts: [account] } };
  assert.deepEqual(getAgentReadiness(doctor, {}, [], config), { ready: 5, total: 5 });
  assert.deepEqual(getAgentReadiness(doctor, {}, [], { ...config, primary: "" }), { ready: 4, total: 5 });
  const settings = { agentOverrides: { ollie: { enabled: false }, codex: { enabled: false } } };
  assert.deepEqual(getAgentReadiness(doctor, settings, [], config), { ready: 3, total: 5 });
  const legacy = [{ agentId: "ollie", enabled: true }];
  assert.deepEqual(getAgentReadiness(doctor, {}, legacy, config), { ready: 4, total: 5 });
  account.sharing = false;
  assert.deepEqual(getAgentReadiness(doctor, {}, [], config), { ready: 4, total: 5 });
  doctor.push({ agentId: "ollie", installed: true });
  assert.deepEqual(getAgentReadiness(doctor, {}, legacy, config), { ready: 5, total: 5 });
});

test("Ollie identifies the exact enabled connection and preserves a legacy custom CLI", async () => {
  const { builtinDefault, builtinModelName, builtinModels, findBuiltinModel, isBuiltinAgent } = await import("./ipc/builtin.ts");
  const { getSelectableAgents, resolveDefaultSelectableAgent } = await import("./utils/agents.ts");
  const { modelKey } = await import("./ipc/llm.ts");
  const model = { id: 'gateway/a"b', name: "Shared", context: 32000, enabled: true, tools: true };
  const first = { id: "deepseek", name: "DeepSeek", protocol: "openai-completions", version: "v1", connected: true, models: [model] };
  const second = { ...first, name: "ChatGPT", id: "chatgpt", protocol: "openai-responses" };
  const chatgpt = { activeId: "account", accounts: [{ id: "account", signedIn: true, sharing: true }] };
  const a = modelKey(first, model);
  const b = modelKey(second, model);
  const config = { providers: [first, second], primary: b, chatgpt };
  assert.equal(builtinDefault(config), b);
  assert.equal(builtinDefault(config, { defaultAgentId: "ollie", defaultModelId: a }), a);
  assert.equal(builtinDefault(config, { defaultAgentId: "codex", defaultModelId: "cli-model" }), b);
  assert.deepEqual(builtinModels(config).map((m) => [m.id, m.isDefault]), [[a, false], [b, true]]);
  assert.equal(builtinModelName(config, a), "DeepSeek · Shared");
  assert.equal(builtinModelName({ providers: [second] }, a), `Ollie · ${model.id}`);
  assert.equal(findBuiltinModel(config, b).provider.id, "chatgpt");
  for (const key of [null, "missing", JSON.stringify(["deepseek", "v2", model.id]), " " + a]) {
    assert.equal(findBuiltinModel(config, key), undefined);
  }
  for (const patch of [{ version: "v2" }, { connected: false }, { models: [{ ...model, enabled: false }] }]) {
    const changed = { ...config, providers: [{ ...first, ...patch }, second] };
    assert.equal(findBuiltinModel(changed, a), undefined);
    assert.equal(builtinModelName(changed, a), `DeepSeek · ${model.id}`);
    assert.deepEqual(builtinModels(changed).some((item) => item.id === a), false);
  }
  const params = { customAgents: [], doctorItems: [], settings: {} };
  assert.deepEqual(getSelectableAgents(params), []); // CLI-only lists like SSH and Arena
  assert.equal(resolveDefaultSelectableAgent(["codex"], [], {}, [], true), "ollie");
  assert.equal(getSelectableAgents({ ...params, includeBuiltin: true })[0].name, "Ollie Agent");
  const disabled = { agentOverrides: { ollie: { enabled: false } } };
  const local = { ...params, settings: disabled, includeBuiltin: true };
  assert.deepEqual(getSelectableAgents(local), []);
  assert.equal(resolveDefaultSelectableAgent(["ollie"], [], disabled, [], true), null);
  assert.equal(getSelectableAgents({ ...local, currentAgentId: "ollie" })[0].unavailableReason, "disabled");
  const legacy = [{ agentId: "ollie", displayName: "Existing CLI", enabled: true }];
  assert.equal(isBuiltinAgent("ollie", legacy), false);
  const agents = getSelectableAgents({ ...local, customAgents: legacy,
    doctorItems: [{ agentId: "ollie", installed: true }] });
  assert.deepEqual(agents.map((item) => item.name), ["Existing CLI"]);
});

test("desktop defaults apply to blank direct chats without rerouting unsent work, projects or existing chats", async (t) => {
  ensureTsHooks();
  const { getState, handleEngineEvent, storeActions: actions } = await import("./ipc/store.ts?desktop-defaults");
  const { getAgentOverride } = await import("./utils/agents.ts");
  const { modelKey } = await import("./ipc/llm.ts");
  await actions.init();
  await actions.runDoctor();
  const { settings, threads } = getState();
  const models = ["first", "second"].map(id => ({ id, enabled: true, efforts: ["low", "high"] }));
  const provider = { id: "deepseek", protocol: "anthropic-messages", version: "1", connected: true, models };
  const [first, second] = models.map(model => modelKey(provider, model));
  actions.setLlmConfig({ providers: [provider], primary: first, reasoningEffort: "high" });
  const cli = { enabled: true, binaryPath: null, customModels: [], defaultModelId: "gpt-5.3-codex", defaultReasoningEffort: "low" };
  const project = await actions.createProject({
    name: "Pinned agent", repoRootPath: "/tmp/pinned-agent", defaultAgentId: "ollie", defaultModelId: first,
  });
  const create = t.mock.method(previewBackend, "createThread");
  const { draftKey } = actions.startDraftThread();
  const editor = composerDrafts.forThread(draftKey);
  const selection = (draft) => [draft.activeAgentId, draft.activeModelId, draft.reasoningEffort];
  try {
    await actions.updateSettings({ defaultAgentId: "codex", agentOverrides: { codex: cli } });
    assert.deepEqual(getAgentOverride("codex", getState().settings.agentOverrides), cli);
    assert.deepEqual(selection(actions.startDraftThread()), ["codex", cli.defaultModelId, "low"]);
    actions.openSettings("agents");
    assert.equal(await actions.updateSettings({ defaultAgentId: "ollie" }), true);
    assert.equal((await previewBackend.bootstrapState()).settings.defaultAgentId, "ollie");
    handleEngineEvent({ type: "project_updated", project: {
      ...project, projectId: "offline", defaultAgentId: "missing-cli", defaultModelId: "pinned",
    } });
    const pinned = ["missing-cli", "pinned", null];
    assert.deepEqual(selection(actions.startDraftThread("offline")), pinned);
    await actions.runDoctor();
    assert.deepEqual(selection(getState().draftThread), pinned);
    assert.deepEqual(selection(actions.startDraftThread()), ["ollie", first, "high"]);
    assert.equal(getState().activeTab, "chat");
    actions.setLlmConfig({ providers: [provider], primary: second, reasoningEffort: "low" });
    assert.deepEqual(selection(actions.startDraftThread()), ["ollie", second, "low"]);
    editor.setPrompt("unsent");
    await actions.updateSettings({ defaultAgentId: "codex" });
    assert.deepEqual(selection(actions.startDraftThread()), ["ollie", second, "low"]);
    assert.equal(editor.read().prompt, "unsent");
    await actions.updateSettings({ agentOverrides: { codex: cli, ollie: { enabled: false, customModels: [] } } });
    assert.equal(await actions.sendMessage({ threadId: draftKey, prompt: "unsent" }), false);
    assert.equal(editor.read().prompt, "unsent");
    assert.deepEqual(selection(actions.startDraftThread(project.projectId)), ["ollie", first, null]);
    editor.setPrompt("");
    assert.deepEqual(selection(actions.startDraftThread()), ["codex", cli.defaultModelId, "low"]);
    const updated = { ...cli, defaultModelId: "o3", defaultReasoningEffort: "high" };
    await actions.updateSettings({ agentOverrides: { codex: updated } });
    assert.deepEqual(selection(actions.startDraftThread()), ["codex", "o3", "high"]);
    assert.deepEqual(getState().threads, threads);
    assert.equal(create.mock.callCount(), 0);
  } finally {
    composerDrafts.discard(draftKey);
    await actions.deleteProject(project.projectId);
    await previewBackend.updateSettings(settings);
  }
});

test("direct thread creation respects CLI defaults, explicit model choices and Arena's native defaults", async (t) => {
  ensureTsHooks();
  const { storeActions: actions } = await import("./ipc/store.ts?desktop-cli-defaults");
  const create = t.mock.method(previewBackend, "createThread");
  await actions.init();
  await actions.runDoctor();
  const saved = (await previewBackend.bootstrapState()).settings;
  const cli = { enabled: true, customModels: [], defaultModelId: "o3", defaultReasoningEffort: "high" };
  const created = [];
  try {
    await actions.updateSettings({ defaultAgentId: "codex", agentOverrides: { codex: cli } });
    for (const [input, modelId, effort] of [
      [{}, "o3", "high"],
      [{ reasoningEffort: "low" }, "o3", "low"],
      [{ modelId: "another" }, "another", undefined],
      [{ agentId: "codex", modelId: null }, null, undefined],
    ]) {
      const thread = await actions.createThread(input, false);
      created.push(thread.threadId);
      const sent = create.mock.calls.at(-1).arguments[0];
      assert.deepEqual([sent.agentId, sent.modelId, sent.reasoningEffort], ["codex", modelId, effort]);
    }
  } finally {
    for (const id of created) await actions.deleteThread(id);
    await previewBackend.updateSettings(saved);
  }
});

test("Ollie warns when partial replies cross providers and scopes read access to the workspace", async () => {
  ensureTsHooks();
  const { sharesHistoryWithNewProvider } = await import("./ipc/builtin.ts");
  const { queueContext, queueContextChanged } = await import("./ipc/store.ts");
  const provider = { id: "one", version: "v1" };
  const turn = {
    agentId: "ollie", modelId: JSON.stringify(["one", "v1", "model"]), seq: 2,
    prompt: "request", assistantText: "partial", steeringNotes: [],
  };
  const other = { id: "two", version: "v1" };
  for (const status of ["completed", "cancelled", "failed"]) {
    const visible = { ...turn, status };
    assert.equal(sharesHistoryWithNewProvider([visible], other), true);
    assert.equal(sharesHistoryWithNewProvider([visible], { ...provider, version: "v2" }), true);
    assert.equal(sharesHistoryWithNewProvider([visible], provider), false);
    assert.equal(sharesHistoryWithNewProvider([visible], other, 2), false);
    assert.equal(sharesHistoryWithNewProvider([{ ...visible, assistantText: " " }], other), false);
  }
  const thread = { historyEpoch: 0, projectId: "local", worktreePath: "/tmp/root", worktreeBranch: "feature" };
  const project = { repoRootPath: "/tmp/root", defaultBranch: "main", worktreePolicy: "shared_in_place" };
  const context = queueContext(thread, project);
  assert.equal(queueContextChanged(context, { ...thread, worktreeBranch: "other" }, project), true);
  assert.equal(queueContextChanged(context, thread, { ...project, defaultBranch: "other" }), true);
  assert.equal(queueContextChanged(context, thread, { ...project, worktreePolicy: "isolated_worktree" }), true);
});

test("Ollie project chats follow the session mode without upgrading queued messages", async () => {
  ensureTsHooks();
  const { composerProjectGrant } = await import("./ipc/builtin.ts");
  const off = { allowProjectRead: false };
  const read = { allowProjectRead: true, projectReadVersion: 2 };
  const execute = { allowProjectRead: true, projectReadVersion: 3 };
  for (const mode of ["plan", "supervised", "accept_edits", "auto"]) {
    const expected = mode === "plan" ? read : execute;
    assert.deepEqual(composerProjectGrant(mode, true), expected);
    assert.deepEqual(composerProjectGrant(mode, true, execute), expected);
    assert.deepEqual(composerProjectGrant(mode, false), off);
    assert.deepEqual(composerProjectGrant(mode, false, execute), off);
    assert.deepEqual(composerProjectGrant(mode, true, off), off);
    assert.deepEqual(composerProjectGrant(mode, true, {}), off);
    for (const projectReadVersion of [undefined, 1, 2]) {
      const saved = { allowProjectRead: true, projectReadVersion };
      assert.deepEqual(composerProjectGrant(mode, true, saved), saved);
    }
  }
});

test("Composer and Arena use a single permission control and consolidated plus menu", () => {
  const composer = readFileSync(new URL("./components/Composer.tsx", import.meta.url), "utf8");
  const arena = readFileSync(new URL("./panes/ArenaPane.tsx", import.meta.url), "utf8");
  assert.ok(composer.includes("<ComposerPlusMenu"));
  assert.ok(!composer.includes("<OllieToolPicker"));
  assert.ok(!composer.includes("<OllieSkillPicker"));
  assert.ok(!composer.includes("ollie-project-access"));
  assert.ok(composer.includes("composer-toolbar-divider"));
  assert.ok(composer.includes("composer-plan-footer"));
  const controlsIdx = composer.indexOf('className="composer-controls"');
  const actionsIdx = composer.indexOf('className="composer-actions"');
  const plusIdx = composer.indexOf("<ComposerPlusMenu");
  const attachIdx = composer.indexOf("composer-attach-btn");
  const configIdx = composer.indexOf("<ConversationConfig");
  const permIdx = composer.indexOf("compose-permissions");
  const ringIdx = composer.indexOf("<ContextUsageRing");
  const editorIdx = composer.indexOf("<RichMarkdownInput\n");
  const toolsSelectionIdx = composer.indexOf("<OllieToolSelection");
  assert.ok(controlsIdx > 0 && actionsIdx > controlsIdx);
  assert.ok(plusIdx > controlsIdx && attachIdx > plusIdx && configIdx > attachIdx, "attachment button sits between '+' and agent selector");
  assert.ok(permIdx > actionsIdx && permIdx < ringIdx, "permission selector belongs in composer-actions before ContextUsageRing");
  assert.ok(toolsSelectionIdx > 0 && toolsSelectionIdx < editorIdx, "selected tool chips render above editor");
  assert.ok(!arena.includes("ollieProjectAccess"));
  assert.ok(arena.includes("composerProjectGrant("));
});

test("Ollie execution grants require the same mode and versioned model", async () => {
  ensureTsHooks();
  const { queueNeedsReview } = await import("./ipc/store.ts?ollie-grants");
  const { executionGrantMatches } = await import("./ipc/builtin.ts");
  const saved = { agentId: "ollie", modelId: "version-one", executionMode: "supervised" };
  const input = { ...saved, allowProjectRead: true, projectReadVersion: 3 };
  assert.equal(executionGrantMatches(input, saved.modelId, saved.executionMode), true);
  for (const change of [{ agentId: "codex" }, { modelId: "version-two" }, { executionMode: undefined },
    { executionMode: "plan" }, { executionMode: "auto" }, { allowProjectRead: false }]) {
    assert.equal(executionGrantMatches({ ...input, ...change }, saved.modelId, saved.executionMode), false);
  }
  assert.equal(executionGrantMatches({ ...input, executionMode: "plan" }, saved.modelId, "plan"), false);
  assert.equal(queueNeedsReview(saved, saved, 3), false);
  for (const executionMode of ["plan", "accept_edits", "auto"]) {
    assert.equal(queueNeedsReview(saved, { ...saved, executionMode }, 3), true);
  }
});

test("Ollie external tool grants pin the mode and model, check availability, and stay separate from project access", async () => {
  ensureTsHooks();
  const { queueNeedsReview } = await import("./ipc/store.ts?external-grants");
  const { executionGrantMatches } = await import("./ipc/builtin.ts");
  const { browserAutoAvailable, computerAutoAvailable, enabledMcpServices, toolsAvailable, toolStateIssue, webAutoAvailable } = await import("./ipc/ollieTools.ts");
  const saved = { agentId: "ollie", modelId: "version-one", executionMode: "supervised" };
  const external = { ...saved, toolGrants: ["web", "browser", "computer", "mcp"] };
  const settings = { browserUse: { enabled: true }, computerUse: { enabled: true },
    mcpServers: ["OLLIE_COMPUTER", "ollie_browser", "local", "LOCAL", "bad.id", "x".repeat(129)]
      .map(id => ({ id, name: id, enabled: true, command: "demo" })) };
  assert.equal(webAutoAvailable(true), true);
  assert.equal(webAutoAvailable(false), false);
  assert.equal(browserAutoAvailable(settings, "supervised"), true);
  assert.equal(browserAutoAvailable(settings, "supervised", { state: "disconnected" }), true);
  assert.equal(browserAutoAvailable(settings, "supervised", { state: "connected", source: "extension" }), true);
  assert.equal(browserAutoAvailable(settings, "supervised", { state: "connected", source: "remote_debugging", selectedTargetId: "tab" }), true);
  assert.equal(browserAutoAvailable(settings, "supervised", { state: "connected", source: "remote_debugging" }), false);
  assert.equal(browserAutoAvailable(settings, "supervised", { state: "lost" }), false);
  assert.equal(browserAutoAvailable(settings, "supervised", { state: "connecting" }), false);
  assert.equal(browserAutoAvailable(settings, "plan", { state: "disconnected" }), false);
  assert.equal(browserAutoAvailable({ ...settings, browserUse: { enabled: false } }, "supervised", { state: "disconnected" }), false);
  assert.equal(computerAutoAvailable(settings, "supervised"), true);
  assert.equal(computerAutoAvailable(settings, "supervised", { mode: "full_desktop" }), true);
  assert.equal(computerAutoAvailable(settings, "auto", { mode: "locked_app", appName: "Feishu" }), true);
  assert.equal(computerAutoAvailable(settings, "supervised", { mode: "paused" }), false);
  assert.equal(computerAutoAvailable(settings, "plan", { mode: "full_desktop" }), false);
  assert.equal(computerAutoAvailable({ ...settings, computerUse: { enabled: false } }, "supervised", { mode: "full_desktop" }), false);
  assert.deepEqual(enabledMcpServices(settings), [{ id: "local", name: "local" }]);
  assert.equal(toolStateIssue(["computer"], null, { mode: "paused" }), "ollieComputerPaused");
  assert.equal(toolStateIssue(["web"], { state: "lost" }, { mode: "paused" }), null);
  assert.equal(toolStateIssue(["browser"], { state: "disconnected" }), null);
  assert.equal(toolStateIssue(["browser"], { state: "lost" }), "chromeLostHint");
  assert.equal(toolStateIssue(["browser"], { state: "connecting" }), "chromeConnecting");
  assert.equal(toolStateIssue(["browser"], { state: "connected", source: "extension" }), null);
  assert.equal(toolStateIssue(["browser"], { state: "connected", source: "remote_debugging" }), "ollieChromeTab");
  assert.equal(toolStateIssue(["browser"], { state: "connected", source: "remote_debugging", selectedTargetId: "tab" }), null);
  assert.equal(executionGrantMatches(external, saved.modelId, saved.executionMode), true);
  assert.equal(executionGrantMatches(external, "other", saved.executionMode), false);
  assert.equal(executionGrantMatches(external, saved.modelId, "auto"), false);
  assert.equal(executionGrantMatches({ ...external, agentId: undefined }, saved.modelId, saved.executionMode), false);
  assert.equal(queueNeedsReview(saved, { ...saved, executionMode: "auto" }, 2, ["web"]), true);
  assert.equal(toolsAvailable(external, settings, true), true);
  assert.equal(toolsAvailable(external, settings, false), false);
  for (const changed of [{ mcpServers: [] }, { computerUse: { enabled: false } }, { browserUse: { enabled: false } }]) {
    assert.equal(toolsAvailable(external, { ...settings, ...changed }, true), false);
  }
  for (const toolGrants of [["web", "web"], ["unknown"], "web"]) {
    assert.equal(toolsAvailable({ ...external, toolGrants }, settings, true), false);
  }
  for (const group of external.toolGrants) {
    const plan = { ...external, executionMode: "plan", toolGrants: [group] };
    assert.equal(toolsAvailable(plan, settings, true), group === "web");
    assert.equal(executionGrantMatches(plan, saved.modelId, "plan"), group === "web");
  }
});

test("Ollie direct tool preview distinguishes turn and session approvals and clears tools on queue edits", async (t) => {
  ensureTsHooks();
  const { saveOllieContextItem, listOllieContext, deleteOllieContextItem } = await import("./ipc/ollieContext.ts");
  const { getState, storeActions: actions, handleEngineEvent } = await import("./ipc/store.ts?external-preview");
  const { getLlmConfig, testLlmConnection, saveLlmProvider, disconnectLlmProvider } = await import("./ipc/llm.ts");
  t.mock.method(previewBackend, "runAgentDoctor", async () => []);
  await actions.init();
  const provider = (await getLlmConfig()).providers.find(p => p.id === "deepseek");
  const savedSettings = getState().settings;
  const create = t.mock.method(previewBackend, "createThread");
  let threadId;
  await saveOllieContextItem({ id: null, projectId: null, skillName: "queue-skill", content: "private skill body" });
  const skill = (await listOllieContext(null, false)).find(item => item.skillName === "queue-skill");
  const ollieSkill = { id: skill.id, name: skill.skillName };
  try {
    const ticket = await testLlmConnection(provider, "preview-test", provider.models[0].id);
    const config = await saveLlmProvider(provider, "preview-test", ticket);
    actions.setLlmConfig(config);
    const draft = actions.startDraftThread(null);
    await actions.updateThread({ threadId: draft.draftKey, activeAgentId: "ollie", activeModelId: config.primary, executionMode: "supervised" });
    const input = { threadId: draft.draftKey, prompt: "sample", agentId: "ollie", modelId: config.primary,
      toolGrants: ["web"], executionMode: "supervised" };
    assert.equal(await actions.sendOrQueueMessage({ ...input, agentId: undefined }), false);
    assert.equal(await actions.sendOrQueueMessage({ ...input, toolGrants: ["mcp"] }), false);
    handleEngineEvent({ type: "settings_updated", settings: { ...savedSettings,
      computerUse: { ...savedSettings.computerUse, enabled: true }, browserUse: { ...savedSettings.browserUse, enabled: true } } });
    handleEngineEvent({ type: "chrome_status_changed", status: { state: "lost" } });
    handleEngineEvent({ type: "thread_computer_scope_changed", threadId: draft.draftKey, scope: { mode: "paused" } });
    assert.equal(await actions.sendOrQueueMessage({ ...input, toolGrants: ["browser"] }), false);
    assert.equal(await actions.sendOrQueueMessage({ ...input, toolGrants: ["computer"] }), false);
    assert.equal(create.mock.callCount(), 0);
    handleEngineEvent({ type: "settings_updated", settings: savedSettings });
    handleEngineEvent({ type: "chrome_status_changed", status: { state: "disconnected" } });
    handleEngineEvent({ type: "thread_computer_scope_changed", threadId: draft.draftKey, scope: { mode: "full_desktop" } });
    assert.equal(await actions.sendOrQueueMessage({ ...input, attachments: [await previewBackend.stageAttachment("data.xlsx")] }), true);
    threadId = getState().activeThreadId;
    const gate = () => getState().pendingApprovals.find(a => a.threadId === threadId);
    assert.equal(gate().toolName, "ollie_tool_web_search");
    assert.equal(approvalChoices(gate()).action.args.query, "sample");
    await assert.rejects(previewBackend.resolveApproval(gate().approvalId, "allow_always"), /permission scope/);
    assert.equal(await actions.sendOrQueueMessage({ ...input, threadId, ollieSkill }), true);
    const item = getState().messageQueues[threadId].items[0];
    assert.deepEqual(item.input.toolGrants, ["web"]);
    assert.deepEqual(item.input.ollieSkill, ollieSkill);
    assert.equal(JSON.stringify(item.input).includes("private skill body"), false);
    assert.ok(!item.input.allowProjectRead);
    actions.beginQueuedEdit(threadId, item.id).setPrompt("changed");
    actions.finishQueuedEdit(threadId, item.id, true);
    await actions.flushMessageQueue(threadId);
    assert.equal((await previewBackend.listPendingMessages(threadId))[0].input.toolGrants, undefined);
    assert.equal((await previewBackend.listPendingMessages(threadId))[0].input.ollieSkill, undefined);
    actions.removeQueuedMessage(threadId, item.id);
    await actions.flushMessageQueue(threadId);
    await actions.resolveApproval(gate().approvalId, "deny");
    assert.equal(await actions.sendOrQueueMessage({ ...input, threadId, prompt: "read https://example.org/" }), true);
    assert.equal(gate().toolName, "ollie_tool_web_fetch");
    assert.equal(approvalChoices(gate()).action.target, "https://example.org/");
    const mode = () => getState().threads.find(t => t.threadId === threadId).executionMode;
    await actions.resolveApproval(gate().approvalId, "allow_turn");
    assert.equal(getState().turnsByThread[threadId].at(-1).toolCalls[0].status, "completed");
    assert.equal(mode(), "supervised");
    assert.equal(await actions.sendOrQueueMessage({ ...input, threadId }), true);
    assert.equal(gate().toolName, "ollie_tool_web_search");
    await actions.resolveApproval(gate().approvalId, "allow_session");
    assert.equal(getState().turnsByThread[threadId].at(-1).toolCalls[0].status, "completed");
    assert.equal(mode(), "auto");
    assert.equal(await actions.sendOrQueueMessage({ ...input, threadId, executionMode: mode() }), true);
    assert.equal(gate(), undefined);
    // Automatic web_search takes priority over computer_use for public web lookups even when computer_use is enabled.
    await actions.cancelTurn(threadId);
    await actions.updateThread({ threadId, executionMode: "supervised" });
    await previewBackend.updateSettings({ ...savedSettings, computerUse: { ...savedSettings.computerUse, enabled: true } });
    handleEngineEvent({ type: "settings_updated", settings: { ...savedSettings, computerUse: { ...savedSettings.computerUse, enabled: true } } });
    await previewBackend.setThreadComputerScope(threadId, { mode: "full_desktop" });
    handleEngineEvent({ type: "thread_computer_scope_changed", threadId, scope: { mode: "full_desktop" } });
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "未来新加坡天气怎么样？" }), true);
    assert.equal(gate().toolName, "ollie_tool_web_search");
    await actions.resolveApproval(gate().approvalId, "deny");
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "打开飞书" }), true);
    assert.equal(gate().toolName, "ollie_tool_computer_windows");
    await actions.resolveApproval(gate().approvalId, "deny");
    await previewBackend.setThreadComputerScope(threadId, { mode: "paused" });
    handleEngineEvent({ type: "thread_computer_scope_changed", threadId, scope: { mode: "paused" } });
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "打开飞书" }), true);
    assert.equal(gate(), undefined);
  } finally {
    await previewBackend.updateSettings(savedSettings);
    handleEngineEvent({ type: "settings_updated", settings: savedSettings });
    await deleteOllieContextItem(skill.id);
    if (threadId) {
      await actions.cancelTurn(threadId);
      await actions.deleteThread(threadId);
    }
    await disconnectLlmProvider(provider.id);
  }
});

test("Ollie runtime controls stay pinned through approval, paused plan revisions and a later turn", async (t) => {
  ensureTsHooks();
  const { getState, storeActions: actions, handleEngineEvent } = await import("./ipc/store.ts?ollie-controls");
  const { steeringInput } = await import("./ipc/ollieSteering.ts");
  const api = await import("./ipc/llm.ts");
  t.mock.method(previewBackend, "runAgentDoctor", async () => []);
  await actions.init();
  const preset = (await api.getLlmConfig()).providers.find(p => p.id === "deepseek");
  const ticket = await api.testLlmConnection(preset, "preview-only", preset.models[0].id);
  const config = await api.saveLlmProvider(preset, "preview-only", ticket);
  actions.setLlmConfig(config);
  const { threadId } = await actions.createThread({ agentId: "ollie", modelId: config.primary });
  const last = () => getState().turnsByThread[threadId].at(-1);
  const pause = (turnId, paused) => actions.setOlliePaused(threadId, turnId, paused);
  const steer = (turnId, note) => actions.steerTurn(threadId, note, undefined, turnId);
  const input = { threadId, agentId: "ollie", modelId: config.primary, prompt: "分步搜索", executionMode: "supervised",
    toolGrants: ["web"] };
  try {
    assert.equal(await actions.sendMessage(input), true);
    const first = last().turnId;
    assert.deepEqual(last().planItems.map(s => s.status), ["in_progress", "pending", "pending"]);
    assert.equal(await steer(first, "wait for approval"), false);
    assert.equal(await pause(first, true), true);
    assert.equal(last().olliePaused, true);
    assert.equal(await previewBackend.getOlliePaused(threadId, first), true);
    const gate = getState().pendingApprovals.find(a => a.turnId === first);
    await actions.resolveApproval(gate.approvalId, "allow");
    assert.equal(last().status, "running");
    assert.equal(last().toolCalls[0].status, "running");
    assert.equal(await steer(first, "中".repeat(1366)), false);
    assert.equal(await steer(first, "  "), false);
    assert.equal(await steer(first, "  limit output  "), true);
    const revision = steeringInput("one\n\n two", true, true);
    assert.equal(revision.issue, null);
    assert.equal(await steer(first, revision.note), true);
    assert.deepEqual(last().planItems.map(s => s.title), ["one", "two"]);
    assert.deepEqual(last().steeringNotes, ["limit output", revision.note]);
    assert.equal(await pause(first, false), true);
    assert.equal(last().status, "completed");
    assert.equal(last().toolCalls[0].status, "failed");
    assert.match(last().toolCalls[0].outputPreview, /Skipped/);
    assert.equal(last().olliePaused, undefined);
    assert.deepEqual(last().steeringNotes, ["limit output", revision.note]);
    assert.equal(await actions.sendMessage({ threadId, prompt: "continue" }), true);
    const second = last().turnId;
    const hydrate = actions.loadOlliePause(threadId, second);
    await previewBackend.setOlliePaused(threadId, second, true);
    await hydrate;
    assert.equal(last().olliePaused, true);
    assert.equal(await pause(first, false), false);
    assert.equal(await steer(first, "wrong turn"), false);
    await assert.rejects(previewBackend.setOlliePaused(threadId, first, false), /no longer/);
    handleEngineEvent({ type: "ollie_pause_changed", threadId, turnId: first, paused: false });
    assert.equal(last().olliePaused, true);
    assert.deepEqual(last().steeringNotes, []);
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "queue" }), true);
    const head = getState().messageQueues[threadId].items[0];
    assert.equal(await actions.steerQueuedMessage(threadId, head.id), false);
    await actions.cancelTurn(threadId);
    assert.equal(last().status, "cancelled");
    assert.equal(last().olliePaused, undefined);
    assert.equal(getState().messageQueues[threadId].paused, true);
    assert.equal(await pause(second, false), false);
    handleEngineEvent({ type: "ollie_pause_changed", threadId, turnId: second, paused: true });
    assert.equal(last().olliePaused, undefined);
    actions.removeQueuedMessage(threadId, head.id);
    await actions.flushMessageQueue(threadId);
    assert.equal(await actions.sendMessage(input), true);
    const third = last().turnId;
    const waiting = getState().pendingApprovals.find(a => a.turnId === third);
    assert.equal(await pause(third, true), true);
    await actions.cancelTurn(threadId);
    assert.equal(last().status, "cancelled");
    assert.equal(await previewBackend.getOlliePaused(threadId, third), false);
    await assert.rejects(previewBackend.resolveApproval(waiting.approvalId, "allow"), /not found/);
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
    await api.disconnectLlmProvider(preset.id);
  }
});

test("Ollie steering checks UTF-8 size including the plan instruction, line count and Unicode titles", async () => {
  const { steeringInput } = await import("./ipc/ollieSteering.ts");
  assert.equal(steeringInput("  ", false, true).issue, "empty");
  assert.equal(steeringInput("🧪".repeat(1024), false, false).issue, null);
  assert.equal(steeringInput("🧪".repeat(1024) + "a", false, false).issue, "size");
  assert.equal(steeringInput("🧪".repeat(160), true, true).issue, null);
  assert.equal(steeringInput("x".repeat(161), true, false).issue, "steps");
  assert.equal(steeringInput("a\tb", true, false).issue, "steps");
  assert.equal(steeringInput("step\n".repeat(13), true, false).issue, "steps");
  assert.equal(steeringInput(("字".repeat(113) + "\n").repeat(12), true, true).issue, "size");
});

test("Ollie simulated execution checks approvals, retains chat on undo and only drafts continuation", async (t) => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?ollie-execute");
  const { getLlmConfig, testLlmConnection, saveLlmProvider, disconnectLlmProvider } = await import("./ipc/llm.ts");
  t.mock.method(previewBackend, "runAgentDoctor", async () => []);
  const send = t.mock.method(previewBackend, "sendMessage");
  await actions.init();
  const provider = (await getLlmConfig()).providers.find(p => p.id === "deepseek");
  let projectId, threadId;
  try {
    const ticket = await testLlmConnection(provider, "preview-test", provider.models[0].id);
    const config = await saveLlmProvider(provider, "preview-test", ticket);
    actions.setLlmConfig(config);
    const project = await actions.createProject({
      name: "Execute", repoRootPath: "/tmp/ollie-simulated", defaultAgentId: "ollie", defaultModelId: config.primary,
    });
    projectId = project.projectId;
    const draft = actions.startDraftThread(projectId);
    const input = { threadId: draft.draftKey, prompt: "test", agentId: "ollie", modelId: config.primary,
      allowProjectRead: true, projectReadVersion: 3 };
    assert.equal(await actions.sendOrQueueMessage(input), false);
    assert.equal(await actions.sendOrQueueMessage({ ...input, executionMode: "auto" }), false);
    assert.equal(send.mock.callCount(), 0);
    const supervised = { ...input, executionMode: "supervised" };
    assert.equal(await actions.sendOrQueueMessage(supervised), true);
    threadId = getState().activeThreadId;
    const gate = () => getState().pendingApprovals.find(a => a.threadId === threadId);
    assert.equal(approvalChoices(gate()).action.kind, "edit");
    await assert.rejects(previewBackend.resolveApproval(gate().approvalId, "allow_always"), /permission scope/);
    assert.equal(await actions.sendOrQueueMessage({ ...supervised, threadId }), true);
    const head = getState().messageQueues[threadId].items[0];
    actions.beginQueuedEdit(threadId, head.id).setPrompt("edited");
    actions.finishQueuedEdit(threadId, head.id, true);
    await actions.flushMessageQueue(threadId);
    const [edited] = await previewBackend.listPendingMessages(threadId);
    assert.equal(edited.input.allowProjectRead, false);
    assert.equal(edited.input.projectReadVersion, undefined);
    actions.removeQueuedMessage(threadId, head.id);
    await actions.flushMessageQueue(threadId);
    await actions.resolveApproval(gate().approvalId, "allow");
    const latest = () => getState().turnsByThread[threadId].at(-1);
    assert.equal(latest().toolCalls[0].status, "completed");
    const undo = await actions.previewRecovery(threadId, { kind: "before_turn", seq: 1 });
    assert.equal(undo.removedTurns, 0);
    assert.deepEqual(undo.changes.map(file => file.path), ["tests/health.test.ts"]);
    await actions.applyRecovery(undo.stamp);
    assert.equal(latest().seq, 1);
    await actions.updateThread({ threadId, executionMode: "accept_edits" });
    assert.equal(await actions.sendOrQueueMessage({ ...input, threadId, executionMode: "accept_edits" }), true);
    assert.equal(approvalChoices(gate()).action.kind, "shell");
    await actions.resolveApproval(gate().approvalId, "deny");
    assert.equal(latest().toolCalls[0].status, "denied");
    await assert.rejects(actions.previewRecovery(threadId, { kind: "before_turn", seq: 1 }), /latest/);
    latest().footprint.builtinContext = { builtin: { canContinue: true } };
    const editor = composerDrafts.forThread(threadId);
    editor.setPrompt("do not overwrite");
    actions.prepareContinuation(latest());
    assert.equal(editor.read().prompt, "do not overwrite");
    editor.setPrompt("");
    actions.prepareContinuation(latest());
    assert.equal(editor.read().prompt, createTranslator(getState().settings.locale)("ollieContinuePrompt"));
    const interrupted = { ...latest(), status: "failed", steeringNotes: ["keep this instruction"],
      attachments: [{ name: "input.log", attachmentId: "fixture" }] };
    const existing = editor.read();
    actions.prepareInterruptedTurn(interrupted);
    assert.equal(editor.read(), existing);
    editor.setPrompt("");
    actions.prepareInterruptedTurn({ ...interrupted, modelId: "different-connection" });
    assert.equal(editor.read().prompt, "");
    actions.prepareInterruptedTurn(interrupted);
    assert.match(editor.read().prompt, /keep this instruction/);
    assert.deepEqual(editor.read().attachments, interrupted.attachments);
    assert.equal(editor.read().toolGrants, undefined);
    assert.equal(send.mock.callCount(), 2);
  } finally {
    if (threadId) {
      await actions.cancelTurn(threadId);
      composerDrafts.discard(threadId);
    }
    if (projectId) await actions.deleteProject(projectId, true, threadId ? [threadId] : []);
    await disconnectLlmProvider(provider.id);
  }
});

test("Ollie works without CLIs, pins first send and queue, and requires new read consent on rerouting", async (t) => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?builtin-agent");
  const { getLlmConfig, testLlmConnection, saveLlmProvider, setLlmDefaults,
    disconnectLlmProvider, modelKey } = await import("./ipc/llm.ts");
  const { chatgptSignIn, chatgptSignOut } = await import("./ipc/chatgpt.ts");
  t.mock.method(previewBackend, "runAgentDoctor", async () => []);
  const send = t.mock.method(previewBackend, "sendMessage");
  const create = t.mock.method(previewBackend, "createThread");
  const probe = t.mock.method(previewBackend, "refreshAgentModels");
  await actions.init();
  await actions.runDoctor();
  const draft = actions.startDraftThread(null);
  assert.equal(draft.activeAgentId, "ollie");
  assert.equal(draft.activeModelId, null);
  const editor = composerDrafts.forThread(draft.draftKey);
  editor.setPrompt("Keep my prompt");
  assert.equal(await actions.sendMessage({ threadId: draft.draftKey, prompt: "not configured" }), false);
  assert.equal(create.mock.callCount(), 0);
  actions.openSettings("llm");
  const first = (await getLlmConfig()).providers.find(p => p.id === "deepseek");
  let direct, projectId, threadId, accountId;
  try {
    const ticket = await testLlmConnection(first, "preview-test", first.models[0].id);
    const config = await saveLlmProvider(first, "preview-test", ticket);
    actions.setLlmConfig(config);
    const a = config.primary;
    const plan = await chatgptSignIn();
    accountId = plan.config.chatgpt.activeId;
    actions.setLlmConfig(plan.config);
    const second = plan.config.providers.find(p => p.id === "chatgpt");
    const b = modelKey(second, second.models[0]);
    actions.setActiveTab("chat");
    assert.equal(editor.read().prompt, "Keep my prompt");
    assert.equal(getState().draftThread.activeModelId, a);
    await actions.refreshAgentModels("ollie", true);
    assert.equal(probe.mock.callCount(), 0);
    const ask = { threadId: draft.draftKey, prompt: editor.read().prompt };
    for (const extra of [{ autoReview: true }, { attachments: [{ name: "x" }] }, { allowProjectRead: true }]) {
      assert.equal(await actions.sendMessage({ ...ask, ...extra }), false);
    }
    assert.equal(create.mock.callCount(), 0);
    assert.equal(await actions.sendOrQueueMessage(ask), true);
    direct = getState().activeThreadId;
    assert.equal(create.mock.calls.at(-1).arguments[0].modelId, a);
    assert.equal(send.mock.calls.at(-1).arguments[0].modelId, a);
    assert.equal(await actions.steerTurn(direct, "focus on tests"), true);
    await actions.cancelTurn(direct);
    assert.equal(await actions.sendMessage({ threadId: direct, prompt: "again" }), true);
    await actions.cancelTurn(direct);
    assert.equal(send.mock.calls.at(-1).arguments[0].modelId, a);

    actions.setLlmConfig(await setLlmDefaults(b));
    const project = await actions.createProject({
      name: "Pinned", repoRootPath: "/tmp/ollie-test-project", defaultAgentId: "ollie", defaultModelId: a,
    });
    projectId = project.projectId;
    const local = actions.startDraftThread(projectId);
    assert.equal(local.activeModelId, a);
    assert.equal(await actions.sendOrQueueMessage({ threadId: local.draftKey, prompt: "first", allowProjectRead: true }), true);
    threadId = getState().activeThreadId;
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "later", allowProjectRead: true }), true);
    const [saved] = await previewBackend.listPendingMessages(threadId);
    assert.equal(saved.input.allowProjectRead, true);
    assert.equal(saved.input.projectReadVersion, undefined);
    assert.equal(saved.input.modelId, a);
    // Text edits preserve a pre-upgrade grant. Only an explicit recheck adds
    // search and Git, and the grant cannot follow a new provider.
    const headId = getState().messageQueues[threadId].items[0].id;
    actions.beginQueuedEdit(threadId, headId).setPrompt("later, edited");
    actions.finishQueuedEdit(threadId, headId, true, { allowProjectRead: true });
    await actions.flushMessageQueue(threadId);
    assert.equal((await previewBackend.listPendingMessages(threadId))[0].input.projectReadVersion, undefined);
    actions.beginQueuedEdit(threadId, headId);
    actions.finishQueuedEdit(threadId, headId, true, { allowProjectRead: true, projectReadVersion: 2 });
    await actions.flushMessageQueue(threadId);
    assert.equal((await previewBackend.listPendingMessages(threadId))[0].input.projectReadVersion, 2);
    const before = send.mock.callCount();
    actions.setLlmConfig(await disconnectLlmProvider(first.id));
    assert.equal(getState().messageQueues[threadId].paused, true);
    await actions.cancelTurn(threadId);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(getState().messageQueues[threadId]?.paused, true));
    assert.equal(send.mock.callCount(), before);
    assert.equal(await actions.sendMessage({ threadId: direct, prompt: "stale" }), false);
    assert.equal(send.mock.callCount(), before);
    await actions.updateThread({ threadId, activeAgentId: "ollie", activeModelId: b });
    actions.applyCurrentQueueSettings(threadId, getState().messageQueues[threadId].items[0].id);
    await actions.flushMessageQueue(threadId);
    const [moved] = await previewBackend.listPendingMessages(threadId);
    assert.equal(moved.input.modelId, b);
    assert.equal(moved.input.allowProjectRead, false);
    assert.equal(moved.input.projectReadVersion, undefined);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(send.mock.callCount(), before + 1));
    assert.equal(send.mock.calls.at(-1).arguments[0].modelId, b);
  } finally {
    for (const id of [direct, threadId].filter(Boolean)) await actions.cancelTurn(id);
    if (direct) await actions.deleteThread(direct);
    if (projectId) await actions.deleteProject(projectId, true, threadId ? [threadId] : []);
    await disconnectLlmProvider(first.id);
    if (accountId) await chatgptSignOut(accountId);
    composerDrafts.discard(draft.draftKey);
  }
});

test("Ollie preflight rejection preserves re-edits, the original history and the durable queue until manual retry", async (t) => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?ollie-preflight");
  const api = await import("./ipc/llm.ts");
  await actions.init();
  const preset = (await api.getLlmConfig()).providers.find(p => p.id === "deepseek");
  const ticket = await api.testLlmConnection(preset, "preview-only", preset.models[0].id);
  const config = await api.saveLlmProvider(preset, "preview-only", ticket);
  actions.setLlmConfig(config);
  const { threadId } = await actions.createThread({ agentId: "ollie", modelId: config.primary });
  const draft = composerDrafts.forThread(threadId);
  const queue = () => getState().messageQueues[threadId];
  const turns = () => getState().turnsByThread[threadId];
  const epoch = () => getState().threads.find(th => th.threadId === threadId).historyEpoch;
  try {
    for (const prompt of ["original", "keep this reply"]) {
      assert.equal(await actions.sendMessage({ threadId, prompt }), true);
      await t.waitFor(() => assert.equal(turns().at(-1).status, "completed"));
    }
    const usage = await previewBackend.threadUsage(threadId);
    assert.equal(usage.context.modelId, config.primary);
    assert.deepEqual(usage.context.builtin, { estimated: true, historyTurns: 1, compactedTurns: 0, omittedTurns: 0, compactedSteps: 0, canContinue: false });
    const original = structuredClone(turns());
    const before = epoch();
    const image = { attachmentId: "one", name: "one.png", mimeType: "image/png", sizeBytes: 42, path: "/tmp/one.png" };
    draft.setPrompt("saved draft");
    draft.beginReEdit(1, "edited question", [image]);
    const reject = () => { throw new Error("invalid input: [ollie_context_full] too long"); };
    const tMessage = createTranslator(getState().settings.locale);
    const failEdit = t.mock.method(previewBackend, "sendMessage", reject, { times: 1 });
    const { prompt, attachments, reEdit } = draft.read();
    const finish = draft.begin(draft.read(), "send");
    const accepted = await actions.sendOrQueueMessage({ threadId, prompt, attachments, editFromSeq: reEdit.turnSeq });
    finish(accepted);
    assert.equal(accepted, false);
    assert.equal(failEdit.mock.callCount(), 1);
    assert.equal(getState().toasts.at(-1).message, tMessage("sendFailed", { reason: tMessage("ollieContextFull") }));
    assert.deepEqual(turns(), original);
    assert.equal(epoch(), before);
    assert.deepEqual(draft.read().attachments, [image]);
    assert.equal(draft.read().prompt, "edited question");
    assert.equal(draft.read().reEdit.turnSeq, 1);
    draft.cancelReEdit();
    assert.equal(draft.read().prompt, "saved draft");

    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "start" }), true);
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "queued", attachments }), true);
    assert.equal(await actions.sendOrQueueMessage({ threadId, prompt: "next" }), true);
    await actions.flushMessageQueue(threadId);
    const pending = await previewBackend.listPendingMessages(threadId);
    const failQueue = t.mock.method(previewBackend, "sendMessage", reject, { times: 1 });
    await t.waitFor(() => assert.equal(queue()?.paused, true));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failQueue.mock.callCount(), 1);
    assert.equal(getState().toasts.at(-1).message, tMessage("sendFailed", { reason: tMessage("ollieQueueContextFull") }));
    assert.equal(turns().length, 3);
    assert.equal(getState().preparingThreads[threadId], undefined);
    assert.deepEqual(queue().items.map(item => item.requestId), pending.map(item => item.requestId));
    assert.deepEqual(await previewBackend.listPendingMessages(threadId), pending);
    assert.equal(await previewBackend.queueReceipt(threadId, pending[0].requestId), null);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(turns().at(-1).prompt, "queued"));
    assert.equal(queue().items[0].input.prompt, "next");
    assert.ok(await previewBackend.queueReceipt(threadId, pending[0].requestId));
  } finally {
    await actions.cancelTurn(threadId);
    await actions.deleteThread(threadId);
    await api.disconnectLlmProvider(preset.id);
  }
});

test("rapid agent changes restore Ollie defaults instead of carrying over the previous selection", async () => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?switch-agent");
  const { modelKey } = await import("./ipc/llm.ts");
  await actions.init();
  const models = ["primary", "other"].map(id => ({ id, name: id, enabled: true, efforts: ["low", "high"] }));
  const provider = { id: "deepseek", protocol: "anthropic-messages", name: "DeepSeek", version: "1", connected: true, models };
  const primary = modelKey(provider, models[0]);
  const other = modelKey(provider, models[1]);
  actions.setLlmConfig({ providers: [provider], primary, reasoningEffort: "high" });
  const { threadId } = await actions.createThread({ agentId: "ollie", modelId: other, reasoningEffort: "low" });
  try {
    const cli = actions.updateThread({
      threadId, activeAgentId: "codex", activeModelId: "custom", reasoningEffort: "medium", inferenceSpeed: "fast",
    });
    const back = actions.updateThread({
      threadId, activeAgentId: "ollie", activeModelId: null, reasoningEffort: null, inferenceSpeed: null,
    });
    assert.deepEqual(await Promise.all([cli, back]), [true, true]);
    const saved = getState().threads.find(thread => thread.threadId === threadId);
    assert.equal(saved.activeAgentId, "ollie");
    assert.equal(saved.activeModelId, primary);
    assert.equal(saved.reasoningEffort, "high");
    assert.equal(saved.inferenceSpeed, null);
  } finally {
    await actions.deleteThread(threadId);
  }
});

test("Ollie applies effort only to the selected model and distinguishes omitted history from images being sent", async () => {
  const { builtinDefaultEffort, builtinInputIssue, builtinModels, sharesHistoryWithNewProvider } = await import("./ipc/builtin.ts");
  const { modelKey } = await import("./ipc/llm.ts");
  const model = { id: "vision", name: "Vision", enabled: true, vision: true, efforts: ["low", "high"] };
  const provider = { id: "deepseek", protocol: "anthropic-messages", name: "DeepSeek", version: "1", connected: true, models: [model] };
  const primary = modelKey(provider, model);
  const config = { primary, providers: [provider], reasoningEffort: "high" };
  const project = { defaultAgentId: "ollie", defaultModelId: primary, defaultReasoningEffort: "low" };
  const file = { mimeType: "image/png", sizeBytes: 1024 };
  assert.deepEqual(builtinModels(config)[0].supportedEfforts, ["low", "high"]);
  assert.equal(builtinDefaultEffort(config), "high");
  assert.equal(builtinDefaultEffort(config, project), "low");
  assert.equal(builtinDefaultEffort(config, { ...project, defaultReasoningEffort: "medium" }), null);
  assert.equal(builtinInputIssue({ provider, model }, [file], "high"), null);
  assert.equal(builtinInputIssue({ provider, model }, [file], "medium"), "ollieEffortUnavailable");
  assert.equal(builtinInputIssue({ provider, model }, [{ ...file, sizeBytes: 7_500_001 }]), "ollieImageSize");
  for (const mimeType of ["image/svg+xml", "application/pdf", "audio/wav", "text/plain"]) {
    assert.equal(builtinInputIssue({ provider, model }, [{ ...file, mimeType }]), "ollieImageTypes");
  }
  assert.equal(builtinInputIssue({ provider, model: { ...model, vision: false } }, [file]), "ollieNoAttachments");
  const turns = [{ agentId: "ollie", modelId: primary, seq: 1, status: "completed", prompt: "", attachments: [file], assistantText: "Image reply." }];
  assert.equal(sharesHistoryWithNewProvider(turns, provider), false);
  assert.equal(sharesHistoryWithNewProvider(turns, { ...provider, version: "2" }), true);
});

test("Ollie accepts documents without vision and restricts images separately in mixed batches", async () => {
  const { builtinInputIssue } = await import("./ipc/builtin.ts");
  const { attachmentIssue } = await import("./ipc/attachmentBatch.ts");
  const textModel = { provider: { protocol: "anthropic-messages" }, model: { vision: false } };
  const vision = { ...textModel, model: { vision: true } };
  const files = await Promise.all(["notes.PDF", "report.docx", "data.xlsx", "old.xls", "error.log", "one.csv",
    "info.md", "code.tsx", "config.json", "text.txt"].map(name => previewBackend.stageAttachment(name)));
  for (const file of files) assert.equal(attachmentIssue(file.name, "documents"), null);
  assert.equal(builtinInputIssue(textModel, files), null);
  assert.equal(builtinInputIssue(vision, [{ ...files[1], sizeBytes: 8_000_000 }]), null);
  assert.equal(builtinInputIssue(textModel, [{ ...files[2], mimeType: "application/octet-stream" }]), null);
  const image = await previewBackend.stageAttachment("photo.jpeg");
  assert.equal(builtinInputIssue(vision, [...files, image]), null);
  assert.equal(builtinInputIssue(textModel, [image, ...files]), "ollieNoAttachments");
  assert.equal(builtinInputIssue(textModel, [{ ...files[0], name: "untrusted.txt" }]), "ollieImageTypes");
  for (const name of ["unknown", "script.svg", "binary.zip", "legacy.doc", "macro.xlsm"]) {
    assert.equal(attachmentIssue(name, "documentsAndImages"), "ollieImageTypes");
  }
});

test("Ollie pins image and effort on first send and freezes queued capabilities across edits", async (t) => {
  ensureTsHooks();
  const { getState, storeActions: actions } = await import("./ipc/store.ts?ollie-vision");
  const api = await import("./ipc/llm.ts");
  const preset = (await api.getLlmConfig()).providers.find(p => p.id === "deepseek");
  const ticket = await api.testLlmConnection(preset, "preview-only", preset.models[0].id);
  const connected = await api.saveLlmProvider(preset, "preview-only", ticket);
  const provider = connected.providers.find(p => p.id === preset.id);
  const modelId = api.modelKey(provider, provider.models[0]);
  await api.setLlmDefaults(modelId, "high");
  const send = t.mock.method(previewBackend, "sendMessage");
  const attachment = await previewBackend.stageAttachment("/sample/demo.webp");
  let threadId;
  try {
    await actions.init();
    const draft = actions.startDraftThread(null);
    await actions.updateThread({ threadId: draft.draftKey, activeAgentId: "ollie", activeModelId: null });
    assert.equal(getState().draftThread.reasoningEffort, "high");
    assert.equal(await actions.sendOrQueueMessage({
      threadId: draft.draftKey, prompt: "", attachments: [attachment],
    }), true);
    threadId = getState().activeThreadId;
    const sent = send.mock.calls.at(-1).arguments[0];
    assert.equal(sent.reasoningEffort, "high");
    assert.equal(sent.modelId, modelId);
    assert.equal(sent.attachments[0].attachmentId, attachment.attachmentId);
    assert.equal(await actions.sendOrQueueMessage({
      threadId, prompt: "second", reasoningEffort: "low", attachments: [attachment],
    }), true);
    await actions.flushMessageQueue(threadId);
    const [entry] = await previewBackend.listPendingMessages(threadId);
    assert.equal(entry.input.reasoningEffort, "low");
    assert.equal(entry.input.attachments[0].attachmentId, attachment.attachmentId);
    actions.setLlmConfig(await api.setLlmDefaults(modelId, null));
    assert.equal(getState().messageQueues[threadId].paused, false);
    actions.setLlmConfig(await api.saveLlmProvider({
      ...provider, models: [{ ...provider.models[0], efforts: ["high"] }],
    }));
    assert.equal(getState().messageQueues[threadId].paused, true);
    assert.equal(getState().messageQueues[threadId].items[0].input.reasoningEffort, "low");
    await actions.cancelTurn(threadId);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(getState().messageQueues[threadId]?.paused, true));
    assert.equal(send.mock.callCount(), 1);
    actions.applyCurrentQueueSettings(threadId, getState().messageQueues[threadId].items[0].id);
    await actions.flushMessageQueue(threadId);
    const [revised] = await previewBackend.listPendingMessages(threadId);
    assert.equal(revised.input.reasoningEffort, "high");
    actions.setLlmConfig(await api.saveLlmProvider(provider));
    await actions.updateThread({ threadId, activeAgentId: "ollie", activeModelId: modelId, reasoningEffort: null });
    assert.equal(getState().threads.find(th => th.threadId === threadId).reasoningEffort, null);
  } finally {
    if (threadId) {
      await actions.cancelTurn(threadId);
      await actions.deleteThread(threadId);
    }
    await api.saveLlmProvider(provider);
    await api.disconnectLlmProvider(preset.id);
  }
});

test("ChatGPT plan limits pause other queues on the same account and queued messages stay pinned", async (t) => {
  ensureTsHooks();
  const { getState, storeActions: actions, handleEngineEvent } = await import("./ipc/store.ts?chatgpt-queues");
  const { chatgptSignIn, chatgptSignOut } = await import("./ipc/chatgpt.ts");
  const { findBuiltinModel, builtinModels, isChatgptModel, limitedChatgptVersion } = await import("./ipc/builtin.ts");
  const send = t.mock.method(previewBackend, "sendMessage");
  await actions.init();
  const { config } = await chatgptSignIn();
  const original = config.chatgpt.activeId;
  let other, threadId;
  try {
    actions.setLlmConfig(config);
    const key = config.primary;
    assert.equal(isChatgptModel(key), true);
    const invalid = { ...config, chatgpt: { ...config.chatgpt, activeId: null } };
    assert.equal(findBuiltinModel(invalid, key), undefined);
    assert.ok(builtinModels(invalid).every(model => !isChatgptModel(model.id)));
    const draft = actions.startDraftThread(null);
    await actions.updateThread({ threadId: draft.draftKey, activeAgentId: "ollie", activeModelId: null });
    assert.equal(getState().draftThread.activeModelId, key);
    assert.ok(await actions.sendOrQueueMessage({ threadId: draft.draftKey, prompt: "plan" }));
    threadId = getState().activeThreadId;
    assert.ok(await actions.sendOrQueueMessage({ threadId, prompt: "later" }));
    const turn = { ...getState().turnsByThread[threadId].at(-1), turnId: "quota", threadId: "another-chat",
      reviewOfSeq: 1, status: "failed", errorMessage: "subscription_sharing_usage_limit_exceeded" };
    assert.equal(limitedChatgptVersion(turn, [{agentId:"ollie"}]), null);
    for (const patch of [{errorMessage: "HTTP 429 rate_limit_exceeded"},
      {modelId: JSON.stringify(["chatgpt", "another-session", "gpt"])}, {agentId:"codex"}]) {
      handleEngineEvent({ type: "turn_finished", turn: { ...turn, ...patch } });
      assert.equal(getState().messageQueues[threadId].paused, false);
    }
    handleEngineEvent({ type: "turn_finished", turn });
    assert.equal(getState().messageQueues[threadId].paused, true);
    await actions.cancelTurn(threadId);
    const second = await chatgptSignIn();
    other = second.config.chatgpt.activeId;
    actions.setLlmConfig(second.config);
    assert.equal(getState().messageQueues[threadId].items[0].settings.modelId, key);
    actions.resumeMessageQueue(threadId);
    await t.waitFor(() => assert.equal(getState().messageQueues[threadId]?.paused, true));
    assert.equal(send.mock.callCount(), 1);
  } finally {
    if (threadId) {
      await actions.cancelTurn(threadId);
      await actions.deleteThread(threadId);
    }
    if (other) await chatgptSignOut(other);
    await chatgptSignOut(original);
  }
});

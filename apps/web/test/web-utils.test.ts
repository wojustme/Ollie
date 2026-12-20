import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_POLICY,
  type ProjectRecord,
  type ThreadRecord,
  type TurnRecord,
} from "@ollie/contracts";
import {
  extractTurnPreviewExcerpt,
  resolveActiveTurnIndex,
} from "../src/components/conversation/turnNavigationUtils.ts";
import {
  computeApprovalCountdown,
  formatApprovalDocumentTitle,
  formatRiskDetailPreview,
} from "../src/workbench/approvalUtils.ts";
import {
  buildDiffLineQuote,
  buildSplitDiffRows,
  formatDiffStatusShort,
  parseUnifiedPatch,
  tokenizeCodeLine,
} from "../src/workbench/diffUtils.ts";
import {
  LOCALE_STORAGE_KEY,
  normalizeLocale,
  resolveInitialLocale,
  writeStoredLocale,
} from "../src/i18n/localeStorage.ts";
import {
  EN_MESSAGES,
  ZH_CN_MESSAGES,
  formatLocalizedDuration,
  formatLocalizedTurnStatus,
  translateMessage,
} from "../src/i18n/messages.ts";
import {
  formatEffortLabel,
  getLocalizedModeOptions,
  isThreadEmpty,
  resolveEffectiveAgentConfig,
  resolveNewChatAction,
} from "../src/workbench/helpers.ts";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  readStoredSidebarWidth,
  resolveMaxSidebarWidth,
  SIDEBAR_WIDTH_STORAGE_KEY,
  writeStoredSidebarWidth,
} from "../src/workbench/sidebarResize.ts";
import type { DoctorAgentEntry } from "../src/workbench/types.ts";
import {
  buildResumeInTuiCommand,
  parseStartupLocationParams,
  resolveStartupAuthAndThread,
  SESSION_TOKEN_STORAGE_KEY,
} from "../src/workbench/urlAuth.ts";

test("urlAuth parses #token and #thread, persists token in sessionStorage, and scrubs token from URL", () => {
  const parsed = parseStartupLocationParams({
    pathname: "/",
    search: "",
    hash: "#token=secret_123&thread=th_abc",
  });
  assert.equal(parsed.tokenFromUrl, "secret_123");
  assert.equal(parsed.threadId, "th_abc");
  assert.equal(parsed.hadTokenInUrl, true);
  assert.equal(parsed.scrubbedUrl, "/#thread=th_abc");

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
  };

  const first = resolveStartupAuthAndThread(
    { pathname: "/", search: "", hash: "#token=tok_xyz&thread=th_7" },
    storage,
  );
  assert.equal(first.token, "tok_xyz");
  assert.equal(first.deepLinkThreadId, "th_7");
  assert.equal(first.shouldReplaceUrl, true);
  assert.equal(mem.get(SESSION_TOKEN_STORAGE_KEY), "tok_xyz");

  // Reloading scrubbed URL recovers token from sessionStorage
  const reload = resolveStartupAuthAndThread(
    { pathname: "/", search: "", hash: "#thread=th_7" },
    storage,
  );
  assert.equal(reload.token, "tok_xyz");
  assert.equal(reload.shouldReplaceUrl, false);
  assert.equal(buildResumeInTuiCommand("th_7"), "ollie --thread th_7");
});

test("diffUtils parses unified patches, aligns split rows, highlights tokens, and quotes diff lines", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "@@ -1,3 +1,3 @@",
    " const x = 1;",
    "-const msg = 'old';",
    "+const msg = 'new';",
    " export { x, msg };",
  ].join("\n");

  const parsed = parseUnifiedPatch(patch);
  assert.equal(parsed.filter((l) => l.type === "add").length, 1);
  assert.equal(parsed.filter((l) => l.type === "del").length, 1);
  assert.equal(parsed.find((l) => l.type === "add")?.newLine, 2);

  const split = buildSplitDiffRows(parsed);
  const changedPair = split.find(
    (r) => r.kind === "pair" && r.left.type === "del" && r.right.type === "add",
  );
  assert.ok(changedPair && changedPair.kind === "pair");
  assert.equal(changedPair.left.content, "const msg = 'old';");
  assert.equal(changedPair.right.content, "const msg = 'new';");

  const tokens = tokenizeCodeLine("export const count = 42; // ok");
  assert.ok(tokens.some((t) => t.kind === "keyword" && t.text === "export"));
  assert.ok(tokens.some((t) => t.kind === "number" && t.text === "42"));
  assert.ok(tokens.some((t) => t.kind === "comment"));

  assert.match(buildDiffLineQuote("src/a.ts", 2, "const msg = 'new';"), /Regarding `src\/a\.ts:2`:/);
  assert.equal(formatDiffStatusShort("modified"), "M");
});

test("approvalUtils computes countdown, urgent threshold, risk detail preview, and browser title", () => {
  const createdAt = "2026-12-20T01:00:00Z";
  const expiresAt = "2026-12-20T01:05:00Z";
  const mid = computeApprovalCountdown(expiresAt, createdAt, Date.parse("2026-12-20T01:02:30Z"));
  assert.ok(mid);
  assert.equal(mid.expired, false);
  assert.equal(mid.urgent, false);
  assert.equal(Math.round(mid.percent), 50);

  const urgent = computeApprovalCountdown(expiresAt, createdAt, Date.parse("2026-12-20T01:04:45Z"));
  assert.equal(urgent?.urgent, true);

  const preview = formatRiskDetailPreview({ command: "pnpm test", cwd: "/repo" });
  assert.equal(preview.commandPreview, "pnpm test");
  assert.match(preview.jsonText ?? "", /"cwd": "\/repo"/);

  assert.equal(formatApprovalDocumentTitle(2), "(2) Approval Required · Ollie");
  assert.equal(formatApprovalDocumentTitle(0), "Ollie");
});

test("resolveNewChatAction avoids creating extra empty threads and manages draft scopes cleanly", () => {
  const baseThread: ThreadRecord = {
    threadId: "th_scratch_empty",
    projectId: null,
    worktreeId: null,
    title: "Scratch #1",
    sourceSurface: "web",
    activeTurnId: null,
    runningTurnId: null,
    preferredAgent: "codex",
    preferredModel: "default",
    historyEpoch: 1,
    nativeSessionRef: null,
    nativeSessionKey: null,
    version: 1,
    createdBy: "usr_local",
    createdAt: "2026-12-20T01:00:00Z",
    updatedAt: "2026-12-20T01:00:00Z",
  };

  const discardedTurn: TurnRecord = {
    turnId: "t_discarded",
    threadId: baseThread.threadId,
    parentTurnId: null,
    seq: 1,
    state: "discarded",
    agentId: "codex",
    accountId: null,
    modelId: "default",
    executionMode: "platform_replay",
    promptText: "Rolled back",
    steering: [],
    ambientMessages: [],
    answerText: "",
    preGitRef: null,
    postGitRef: null,
    usage: null,
    failureReason: null,
    createdBy: "usr_local",
    createdAt: "2026-12-20T01:01:00Z",
    startedAt: null,
    completedAt: null,
  };

  const completedTurn: TurnRecord = {
    ...discardedTurn,
    turnId: "t_done",
    state: "completed",
    promptText: "Hello",
    answerText: "Hi!",
  };

  // Empty thread detection ignores discarded turns
  assert.equal(isThreadEmpty(baseThread, []), true);
  assert.equal(isThreadEmpty(baseThread, [discardedTurn]), true);
  assert.equal(isThreadEmpty(baseThread, [completedTurn]), false);
  assert.equal(isThreadEmpty({ ...baseThread, activeTurnId: "t_done" }, []), false);
  assert.equal(isThreadEmpty({ ...baseThread, runningTurnId: "t_run" }, []), false);

  // Clicking New Chat on an already-empty Scratch thread reuses it instead of adding another
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: baseThread,
      activeThreadTurns: [],
      targetProjectId: null,
      currentDraftProjectId: null,
    }),
    { kind: "keep_empty_thread" },
  );

  // Clicking New Chat on a non-empty Scratch thread enters local draft mode without RPC creation
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: { ...baseThread, activeTurnId: "t_done" },
      activeThreadTurns: [completedTurn],
      targetProjectId: null,
      currentDraftProjectId: null,
    }),
    { kind: "enter_draft", projectId: null, resetDraftConfig: false },
  );

  // Repeatedly clicking New Chat while already in Scratch draft preserves draft settings
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: null,
      activeThreadTurns: [],
      targetProjectId: null,
      currentDraftProjectId: null,
    }),
    { kind: "enter_draft", projectId: null, resetDraftConfig: false },
  );

  // Switching from an empty Scratch thread to a Project enters Project draft and resets overrides
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: baseThread,
      activeThreadTurns: [],
      targetProjectId: "prj_alpha",
      currentDraftProjectId: null,
    }),
    { kind: "enter_draft", projectId: "prj_alpha", resetDraftConfig: true },
  );

  // Clicking + on the same Project while already on an empty thread of that Project reuses it
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: { ...baseThread, projectId: "prj_alpha" },
      activeThreadTurns: [],
      targetProjectId: "prj_alpha",
      currentDraftProjectId: null,
    }),
    { kind: "keep_empty_thread" },
  );

  // Child threads are never reused as top-level empty chats
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: { ...baseThread, parentThreadId: "th_parent" },
      activeThreadTurns: [],
      targetProjectId: null,
      currentDraftProjectId: null,
    }),
    { kind: "enter_draft", projectId: null, resetDraftConfig: false },
  );

  // Switching from Project draft back to Scratch draft resets Project-specific overrides
  assert.deepEqual(
    resolveNewChatAction({
      activeThread: null,
      activeThreadTurns: [],
      targetProjectId: null,
      currentDraftProjectId: "prj_alpha",
    }),
    { kind: "enter_draft", projectId: null, resetDraftConfig: true },
  );
});

test("resolveEffectiveAgentConfig applies project defaults during project draft mode", () => {
  const doctorAgents: DoctorAgentEntry[] = [
    {
      agentId: "codex",
      displayName: "Codex",
      installed: true,
      binaryPath: "/usr/local/bin/codex",
      version: "1.0.0",
      models: [{ id: "gpt-5", displayName: "GPT-5", isDefault: true }],
    },
    {
      agentId: "claude",
      displayName: "Claude Code",
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      version: "1.0.0",
      models: [
        { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", isDefault: true },
        { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
      ],
    },
  ];
  const project: ProjectRecord = {
    projectId: "prj_alpha",
    slug: "alpha",
    name: "Alpha",
    repoRootPath: "/tmp/alpha",
    worktreePolicy: "isolated_worktree",
    defaultAgent: "claude",
    defaultModel: "claude-opus-4-6",
    approvalPolicy: "on_request",
    defaultExecutionMode: "accept_edits",
    maxExecutionMode: "accept_edits",
    systemPrompt: "",
    compaction: { ...DEFAULT_COMPACTION_POLICY },
    autoClaimPatterns: [],
    version: 1,
    createdAt: "2026-12-20T01:00:00Z",
    updatedAt: "2026-12-20T01:00:00Z",
  };

  const projectDraft = resolveEffectiveAgentConfig({
    activeThread: null,
    activeProject: project,
    displayedDoctorAgents: doctorAgents,
    draftAgentId: null,
    draftModelId: null,
    draftEffort: null,
    draftMode: null,
  });
  assert.equal(projectDraft.agentId, "claude");
  assert.equal(projectDraft.modelId, "claude-opus-4-6");
  assert.equal(projectDraft.mode, "accept_edits");

  // User overrides in project draft still take precedence and respect project mode ceiling
  const overriddenDraft = resolveEffectiveAgentConfig({
    activeThread: null,
    activeProject: project,
    displayedDoctorAgents: doctorAgents,
    draftAgentId: "codex",
    draftModelId: null,
    draftEffort: null,
    draftMode: "auto",
  });
  assert.equal(overriddenDraft.agentId, "codex");
  assert.equal(overriddenDraft.modelId, "gpt-5");
  assert.equal(overriddenDraft.mode, "accept_edits");
});

test("sidebarResize clamps widths to min/max and viewport bounds and persists in storage", () => {
  assert.equal(clampSidebarWidth(100, 1440), MIN_SIDEBAR_WIDTH);
  assert.equal(clampSidebarWidth(900, 1440), MAX_SIDEBAR_WIDTH);
  assert.equal(clampSidebarWidth(340.6, 1440), 341);
  assert.equal(clampSidebarWidth(Number.NaN, 1440), DEFAULT_SIDEBAR_WIDTH);

  // Narrow viewport caps sidebar width to preserve main pane room
  assert.equal(resolveMaxSidebarWidth(760), 340);
  assert.equal(clampSidebarWidth(480, 760), 340);
  // Very narrow viewport still respects MIN_SIDEBAR_WIDTH floor
  assert.equal(resolveMaxSidebarWidth(500), MIN_SIDEBAR_WIDTH);

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  assert.equal(readStoredSidebarWidth(storage, 1440), DEFAULT_SIDEBAR_WIDTH);
  const saved = writeStoredSidebarWidth(storage, 384, 1440);
  assert.equal(saved, 384);
  assert.equal(mem.get(SIDEBAR_WIDTH_STORAGE_KEY), "384");
  assert.equal(readStoredSidebarWidth(storage, 1440), 384);
  // Restoring on a narrower window clamps safely
  assert.equal(readStoredSidebarWidth(storage, 760), 340);

  // Corrupt stored value gracefully falls back to default
  mem.set(SIDEBAR_WIDTH_STORAGE_KEY, "not-a-number");
  assert.equal(readStoredSidebarWidth(storage, 1440), DEFAULT_SIDEBAR_WIDTH);
});

test("turnNavigationUtils strips markdown for preview excerpts and resolves active turn index", () => {
  const md = [
    "## **Meta** 股价分析",
    "> 参考 [Stock Analysis](https://example.com) 与 ![走势图](https://img/a.png)",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");
  const excerpt = extractTurnPreviewExcerpt(md, 120);
  assert.equal(excerpt, "Meta 股价分析 参考 Stock Analysis 与 [图片 走势图] const x = 1;");
  assert.equal(extractTurnPreviewExcerpt("![](https://img/b.png)", 40), "[图片]");
  assert.equal(extractTurnPreviewExcerpt("   ", 40), "");

  // Reading line picks the last turn whose top <= readingLine
  assert.equal(resolveActiveTurnIndex([], 120, false), -1);
  assert.equal(resolveActiveTurnIndex([-400, -50, 90, 520], 120, false), 2);
  // If all turns are below readingLine, falls back to first turn
  assert.equal(resolveActiveTurnIndex([200, 600], 120, false), 0);
  // When scrolled to bottom, always highlights the last turn
  assert.equal(resolveActiveTurnIndex([-400, -50, 90, 520], 120, true), 3);
});

test("i18n resolves and persists locale, keeps EN/ZH dictionaries in parity, and formats localized labels", () => {
  assert.equal(normalizeLocale("zh-CN"), "zh-CN");
  assert.equal(normalizeLocale("zh-Hans"), "zh-CN");
  assert.equal(normalizeLocale("zh_TW"), "zh-CN");
  assert.equal(normalizeLocale("en-US"), "en");
  assert.equal(normalizeLocale("ja-JP"), null);
  assert.equal(normalizeLocale(null), null);

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  // Falls back to navigator language when storage is empty
  assert.equal(resolveInitialLocale(storage, "zh-CN"), "zh-CN");
  assert.equal(resolveInitialLocale(storage, "en-US"), "en");
  assert.equal(resolveInitialLocale(storage, "ja-JP"), "en");
  assert.equal(resolveInitialLocale(storage, undefined), "en");

  // Stored locale takes precedence over navigator language
  writeStoredLocale(storage, "zh-CN");
  assert.equal(mem.get(LOCALE_STORAGE_KEY), "zh-CN");
  assert.equal(resolveInitialLocale(storage, "en-US"), "zh-CN");
  writeStoredLocale(storage, "en");
  assert.equal(resolveInitialLocale(storage, "zh-CN"), "en");

  // Every key in EN_MESSAGES must exist in ZH_CN_MESSAGES with a non-empty string
  const enKeys = Object.keys(EN_MESSAGES).sort();
  const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of enKeys as Array<keyof typeof EN_MESSAGES>) {
    assert.ok(EN_MESSAGES[key].trim().length > 0, `empty en message for ${key}`);
    assert.ok(ZH_CN_MESSAGES[key].trim().length > 0, `empty zh-CN message for ${key}`);
  }

  // Template parameter interpolation
  assert.equal(translateMessage("en", "sidebar.agentsReady", { ready: 4, total: 5 }), "4/5 ready");
  assert.equal(translateMessage("zh-CN", "sidebar.agentsReady", { ready: 4, total: 5 }), "4/5 就绪");

  // Localized duration, turn status, effort, and execution mode helpers
  assert.equal(formatLocalizedDuration(1800, "en"), "1.8s");
  assert.equal(formatLocalizedDuration(1800, "zh-CN"), "1.8 秒");
  assert.equal(formatLocalizedDuration(72_000, "en"), "1m 12s");
  assert.equal(formatLocalizedDuration(72_000, "zh-CN"), "1 分 12 秒");

  assert.equal(formatLocalizedTurnStatus("completed", "en"), "Completed");
  assert.equal(formatLocalizedTurnStatus("completed", "zh-CN"), "已完成");
  assert.equal(formatEffortLabel("xhigh", "en"), "XHigh");
  assert.equal(formatEffortLabel("xhigh", "zh-CN"), "极高");

  const zhModes = getLocalizedModeOptions("zh-CN");
  assert.equal(zhModes.find((m) => m.id === "supervised")?.displayName, "受控审批");
  assert.equal(zhModes.find((m) => m.id === "auto")?.displayName, "全自动");
});

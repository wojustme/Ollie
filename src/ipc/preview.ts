import { IpcCommandError, ipcError } from "./errors.ts";
import { toJsonValue } from "./wire.ts";
import type { RecoveryPreview, RecoveryStamp, RecoveryTarget, Rescue } from "./recovery.ts";
import manifest from "../../package.json" with { type: "json" };
import { approvalChoices } from "./approvals.ts";
import { browserAutoAvailable, computerAutoAvailable, enabledMcpServices, toolStateIssue, toolsAvailable, webAutoAvailable } from "./ollieTools.ts";
import { documentMime } from "./attachmentBatch.ts";
import { previewRevision, STEER_BYTES } from "./ollieSteering.ts";
import { builtinDefault, builtinDefaultEffort, builtinInputIssue, executionGrantMatches, findBuiltinModel,
  isBuiltinAgent, PROJECT_EXECUTION_VERSION } from "./builtin.ts";
import { clampExecutionMode } from "../utils/agents.ts";
import { getLlmConfig } from "./llmPreview.ts";
import { isImplementationPrompt, requestsPrototype } from "../prototypes/model.ts";
import {
  copyPreviewPrototypeToThread,
  deletePreviewPrototype,
  forkPreviewPrototypes,
  previewPrototype,
  previewPrototypes,
  prunePreviewPrototypes,
  publishPreviewPrototype,
  renamePreviewPrototype,
  restorePreviewPrototype,
} from "../prototypes/preview.ts";
import { handoffFrom, reviewerFor, reviewerForTurn } from "./collaboration.ts";
import { supportsSshSteering, validPort } from "./ssh.ts";
import type {
  AgentDoctorItem,
  AppSettings,
  ApprovalDecision,
  ApprovalRequest,
  AttachmentRef,
  BootstrapState,
  BrowserDoctorStatus,
  ByosAccount,
  ChromeExtensionCheckItem,
  ChromeExtensionCheckLevel,
  ChromeExtensionCheckReport,
  ChromeExtensionInstallRecord,
  ClearComputerScreenshotsResult,
  ComputerControlStatus,
  ComputerDoctorStatus,
  ComputerPermissionKind,
  ConnectSshInput,
  CreateAccountInput,
  CreateProjectInput,
  CreateThreadInput,
  CurrentChromeStatus,
  CustomAgentConfig,
  DeletionEntry,
  DesktopWindowInfo,
  EmergencyStopComputerResult,
  EngineEvent,
  KeepAwakeMode,
  LandWorktreeResult,
  ProjectRecord,
  QuestionRequest,
  RefreshAgentModelsResponse,
  RemoteDirs,
  SearchFilters,
  SearchHit,
  SendMessageInput,
  QueueEntry,
  QueueMutation,
  SshBinding,
  SshProbe,
  ThreadComputerScope,
  ThreadRecord,
  ThreadUsage,
  TurnRecord,
  UpdateProjectInput,
  UpdateThreadInput,
  WorktreeDiffResponse,
} from "./types.ts";

type EventListener = (event: EngineEvent) => void;

const listeners = new Set<EventListener>();
interface PreviewStream {
  cancelled: boolean;
  turnId: string;
  autoReview?: boolean;
  paused: boolean;
  resume?: () => void;
}
const activeStreams = new Map<string, PreviewStream>();

function activeOllieStream(threadId: string, turnId?: string) {
  const stream = activeStreams.get(threadId);
  const turn = db.turnsByThread[threadId]?.at(-1);
  if (!stream || !turn || turn.status !== "running" || stream.turnId !== turnId ||
      turn.turnId !== turnId || !isBuiltinAgent(turn.agentId, db.customAgents)) {
    throw new IpcCommandError("invalid_input", "This Ollie turn is no longer running.");
  }
  return stream;
}

function previewPlan(turn: TurnRecord, steps: string[]) {
  const completed = new Set(turn.planItems.filter(item => item.status === "completed").map(item => item.title));
  const next = steps.findIndex(title => !completed.has(title));
  turn.planItems = steps.map((title, i) => ({
    id: "step-" + i, title, status: completed.has(title) ? "completed" : i === next ? "in_progress" : "pending",
  }));
  emit({ type: "plan_updated", threadId: turn.threadId, turnId: turn.turnId, planItems: clone(turn.planItems) });
}
const queuedReviews = new Map<string, number>();
const previewHealthPatch = '@@ -0,0 +1,4 @@\n+test("GET /health", async () => {\n+  const res = await app.request("/health");\n+  expect(res.status).toBe(200);\n+});';

// Exercise the same tool approval card without contacting any website,
// browser, application, MCP server or model provider.
function previewTool(
  input: SendMessageInput,
  mode: TurnRecord["executionMode"],
  scope: ThreadComputerScope | undefined,
  modelTools: boolean,
) {
  const autoWeb = webAutoAvailable(modelTools) &&
    (/\b(search|weather|news|latest|forecast|price|http|https)\b|搜索|查一下|天气|新闻|最新|股价|汇率|官网|网页/i.test(input.prompt) ||
      /https?:\/\/[^\s，。]+/i.test(input.prompt));
  const autoBrowser = modelTools && browserAutoAvailable(db.settings, mode, previewChrome) &&
    /\b(browser|chrome|tab|tabs|webpage|click link|fill form)\b|浏览器|标签页|打开页面|点一下网页/i.test(input.prompt);
  const autoComputer = modelTools && computerAutoAvailable(db.settings, mode, scope) &&
    /\b(desktop|window|app|screen|screenshot|click|open)\b|桌面|窗口|应用|屏幕|截图|截屏|点击|打开/i.test(input.prompt);
  // Mirror backend priority: explicit grants > ollie_tool_web_search/ollie_tool_web_fetch > ollie_tool_browser_* > ollie_tool_computer_*.
  const group = input.toolGrants?.[0] ?? (autoWeb ? "web" : autoBrowser ? "browser" : autoComputer ? "computer" : undefined);
  if (!group) return null;
  const url = input.prompt.match(/https?:\/\/[^\s，。]+/i)?.[0];
  const server = enabledMcpServices(db.settings)[0]?.id;
  const [toolName, target, args] = {
    web: url ? ["ollie_tool_web_fetch", url, { url }] :
      ["ollie_tool_web_search", "DuckDuckGo", { query: input.prompt.trim() || "Ollie" }],
    browser: ["ollie_tool_browser_tabs", "Chrome · Preview", {}],
    computer: ["ollie_tool_computer_windows", "Desktop · Preview", {}],
    mcp: ["ollie_mcp_list_tools", "MCP · " + server, { server }],
    parallel: ["ollie_tool_parallel_tasks", "Ollie · Preview × 2", {tasks: ["Identify constraints", "Check edge cases"]}],
  }[group] as [string, string, Record<string, unknown>];
  return { toolName, target, detail: { ollieAction: "external", category: group, target, arguments: args } };
}

function emit(event: EngineEvent) {
  for (const fn of listeners) {
    fn(event);
  }
}

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

const sampleDiffPatchMain = `@@ -14,11 +14,19 @@ export function createEngine(opts: EngineOptions) {
   const registry = new Map<string, AgentAdapter>();
-  let activeTurn: string | null = null;
+  const activeTurns = new Map<string, RunningTurn>();
+  const deltaQueue = new DeltaCoalescer(16);

   function dispatch(event: EngineEvent) {
-    opts.onEvent(event);
+    if (event.type === "turn_delta") {
+      deltaQueue.enqueue(event);
+      return;
+    }
+    deltaQueue.flushNow(event.type === "turn_finished" ? event.turn.turnId : undefined);
+    opts.onEvent(event);
   }

   return {
     registry,
-    activeTurn,
+    activeTurns,
     dispatch,
   };
 }`;

const sampleDiffPatchSnapshot = `@@ -1,6 +1,22 @@
+use git2::{Repository, Oid};
+use anyhow::Result;
+
+pub fn create_hidden_snapshot(repo: &Repository, label: &str) -> Result<Oid> {
+    let mut index = repo.index()?;
+    index.add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None)?;
+    let tree_id = index.write_tree()?;
+    let tree = repo.find_tree(tree_id)?;
+    let sig = repo.signature()?;
+    let parent = repo.head()?.peel_to_commit()?;
+    let oid = repo.commit(
+        Some(&format!("refs/ollie/snapshots/{label}")),
+        &sig,
+        &sig,
+        &format!("ollie snapshot: {label}"),
+        &tree,
+        &[&parent],
+    )?;
+    Ok(oid)
+}`;

const sampleDiffPatchRemoved = `@@ -1,9 +0,0 @@
-// Legacy HTTP loopback bridge removed in native Tauri v2 architecture.
-export async function pollLoopbackEvents(port: number) {
-  const res = await fetch(\`http://127.0.0.1:\${port}/events\`);
-  return res.json();
-}`;

interface PreviewDb {
  settings: AppSettings;
  keepAwakeActive: boolean;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  turnsByThread: Record<string, TurnRecord[]>;
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
  accounts: ByosAccount[];
  customAgents: CustomAgentConfig[];
  doctorItems: AgentDoctorItem[];
  browserStatus: BrowserDoctorStatus;
  computerDoctor: ComputerDoctorStatus;
  computerControlStatus: ComputerControlStatus;
  threadComputerScopes: Record<string, ThreadComputerScope>;
}

function createInitialDb(): PreviewDb {
  const baseNow = Date.now();
  const isoAt = (offsetMs = 0) => new Date(baseNow + offsetMs).toISOString();

  const proj1: ProjectRecord = { ssh: null, defaultReasoningEffort: null, defaultInferenceSpeed: null,
    projectId: "proj_ollie",
    name: "ollie-desktop",
    repoRootPath: "/Users/dev/workspace/ollie-desktop",
    isGitRepo: true,
    defaultBranch: "main",
    defaultAgentId: "codex",
    defaultModelId: "gpt-5.3-codex",
    defaultExecutionMode: "supervised",
    maxExecutionMode: "accept_edits",
    worktreePolicy: "isolated_worktree",
    systemPrompt: "Prefer clean Rust and strict TypeScript with zero warnings.",
    createdAt: isoAt(-86400_000 * 5),
    updatedAt: isoAt(-180_000),
  };

  const proj2: ProjectRecord = { ssh: null, defaultReasoningEffort: null, defaultInferenceSpeed: null,
    projectId: "proj_atlas",
    name: "atlas-query-engine",
    repoRootPath: "/Users/dev/workspace/atlas-query-engine",
    isGitRepo: true,
    defaultBranch: "main",
    defaultAgentId: "claude",
    defaultModelId: "claude-sonnet-4-5",
    defaultExecutionMode: "accept_edits",
    maxExecutionMode: null,
    worktreePolicy: "isolated_worktree",
    systemPrompt: null,
    createdAt: nowIso(-86400_000 * 12),
    updatedAt: nowIso(-3600_000 * 3),
  };

  const tDirect: ThreadRecord = { inferenceSpeed: null,
    threadId: "thr_direct_arch",
    projectId: null,
    title: "Compare CRDT vs OT for offline-first collaborative notes",
    status: "idle",
    activeAgentId: "claude",
    activeModelId: "claude-sonnet-4-5",
    reasoningEffort: "medium",
    executionMode: "supervised",
    nativeSessionId: "sess_claude_direct_10a",
    nativeSessionAgentId: "claude",
    historyEpoch: 1,
    pinned: false,
    archived: false,
    worktreePath: null,
    worktreeBranch: null,
    totalInputTokens: 5420,
    totalOutputTokens: 1680,
    createdAt: nowIso(-5400_000),
    updatedAt: nowIso(-420_000),
  };

  const tDirectWeather: ThreadRecord = {
    threadId: "thr_direct_weather",
    projectId: null,
    title: "新加坡未来6天天气预报",
    status: "idle",
    activeAgentId: "codex",
    activeModelId: null,
    reasoningEffort: null,
    inferenceSpeed: null,
    executionMode: "supervised",
    nativeSessionId: "sess_codex_weather_4d9",
    nativeSessionAgentId: "codex",
    historyEpoch: 1,
    pinned: false,
    archived: false,
    worktreePath: null,
    worktreeBranch: null,
    totalInputTokens: 8990,
    totalOutputTokens: 1630,
    createdAt: nowIso(-280_000),
    updatedAt: nowIso(-235_000),
  };

  const tDirectLive: ThreadRecord = {
    threadId: "thr_direct_live",
    projectId: null,
    title: "新加坡最近6天天气怎么样?",
    status: "running",
    activeAgentId: "codex",
    activeModelId: "gpt-5.3-codex",
    reasoningEffort: "xhigh",
    inferenceSpeed: "fast",
    executionMode: "supervised",
    nativeSessionId: "sess_codex_live_8c2",
    nativeSessionAgentId: "codex",
    historyEpoch: 1,
    pinned: false,
    archived: false,
    worktreePath: null,
    worktreeBranch: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    createdAt: nowIso(-45_000),
    updatedAt: nowIso(-5_000),
  };

  const t1: ThreadRecord = {
    threadId: "thr_perf",
    projectId: proj1.projectId,
    title: "60fps rAF delta coalescing & hidden-ref snapshots",
    status: "awaiting_approval",
    activeAgentId: "codex",
    activeModelId: "gpt-5.3-codex",
    reasoningEffort: "high",
    inferenceSpeed: "fast",
    executionMode: "supervised",
    nativeSessionId: "sess_codex_91a8",
    nativeSessionAgentId: "codex",
    historyEpoch: 1,
    pinned: true,
    archived: false,
    worktreePath: "/Users/dev/.ollie/worktrees/thr_perf",
    worktreeBranch: "ollie/thr-perf-raf",
    totalInputTokens: 189420,
    totalOutputTokens: 42200,
    createdAt: isoAt(-7200_000),
    updatedAt: isoAt(-120_000),
  };

  const t2: ThreadRecord = { inferenceSpeed: null,
    threadId: "thr_claude_review",
    projectId: proj1.projectId,
    title: "Audit Fail-Closed approval gate state transitions",
    status: "idle",
    activeAgentId: "claude",
    activeModelId: "claude-sonnet-4-5",
    reasoningEffort: "medium",
    executionMode: "plan",
    nativeSessionId: "sess_claude_44c2",
    nativeSessionAgentId: "claude",
    historyEpoch: 1,
    pinned: false,
    archived: false,
    worktreePath: "/Users/dev/.ollie/worktrees/thr_claude_review",
    worktreeBranch: "ollie/thr-approval-audit",
    totalInputTokens: 16200,
    totalOutputTokens: 4310,
    createdAt: nowIso(-14400_000),
    updatedAt: nowIso(-900_000),
  };

  const t3: ThreadRecord = { inferenceSpeed: null,
    threadId: "thr_ag_sql",
    projectId: proj2.projectId,
    title: "Optimize SQLite FTS5 trigram tokenizer for CJK search",
    status: "idle",
    activeAgentId: "antigravity",
    activeModelId: "gemini-2.5-pro",
    reasoningEffort: "high",
    executionMode: "accept_edits",
    nativeSessionId: "sess_ag_781f",
    nativeSessionAgentId: "antigravity",
    historyEpoch: 2,
    pinned: false,
    archived: false,
    worktreePath: "/Users/dev/.ollie/worktrees/thr_ag_sql",
    worktreeBranch: "ollie/fts5-cjk",
    totalInputTokens: 11850,
    totalOutputTokens: 3180,
    createdAt: nowIso(-86400_000),
    updatedAt: nowIso(-3600_000 * 2),
  };

  const t4: ThreadRecord = { inferenceSpeed: null,
    threadId: "thr_ag_bench",
    projectId: proj2.projectId,
    title: "Benchmark parallel worktree creation on macOS APFS",
    status: "idle",
    activeAgentId: "antigravity",
    activeModelId: "gemini-2.5-pro",
    reasoningEffort: "medium",
    executionMode: "auto",
    nativeSessionId: "sess_ag_501d",
    nativeSessionAgentId: "antigravity",
    historyEpoch: 1,
    pinned: false,
    archived: false,
    worktreePath: "/Users/dev/.ollie/worktrees/thr_ag_bench",
    worktreeBranch: "ollie/apfs-clone",
    totalInputTokens: 9400,
    totalOutputTokens: 2540,
    createdAt: nowIso(-86400_000 * 2),
    updatedAt: nowIso(-3600_000 * 5),
  };

  const turnsDirect: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null, inferenceSpeed: null,
      turnId: "turn_direct_1",
      threadId: tDirect.threadId,
      seq: 1,
      agentId: "claude",
      modelId: "claude-sonnet-4-5",
      reasoningEffort: "medium",
      executionMode: "supervised",
      prompt:
        "Give me a concise engineering trade-off table comparing CRDTs (Yjs / Automerge) vs Operational Transformation for an offline-first desktop note editor.",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Weighing peer-to-peer convergence, offline merge durability, memory footprint, and server coordination complexity.",
      toolCalls: [],
      planItems: [],
      assistantText:
        "### CRDT vs OT for Offline-First Desktop Notes\n\n" +
        "| Dimension | CRDT (Yjs / Automerge) | Operational Transformation (OT) |\n" +
        "| --- | --- | --- |\n" +
        "| **Offline edits** | First-class — arbitrary offline duration merges deterministically | Fragile after long offline divergence without central rebasing |\n" +
        "| **Server role** | Optional relay / blob persistence | Authoritative ordering coordinator |\n" +
        "| **Rich text & intent** | Strong with Peritext / Y.XmlFragment | Mature fine-grained intent transforms |\n" +
        "| **Payload overhead** | Tombstones / Lamport IDs (compacted in v2 codecs) | Compact op logs |\n\n" +
        "For an offline-first desktop client, **Yjs or Loro** is typically the cleaner default because sync works over any dumb storage or WebSocket relay without complex transform matrices.",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 5420,
        outputTokens: 1680,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0094,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-5380_000),
      completedAt: isoAt(-5362_000),
    },
  ];

  const turnsDirectWeather: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_direct_weather_1",
      threadId: tDirectWeather.threadId,
      seq: 1,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
      reasoningEffort: "xhigh",
      inferenceSpeed: "standard",
      executionMode: "supervised",
      prompt: "新加坡最近6天天气怎么样?",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "我先按“今天起的 6 天”查新加坡天气，重点看每天的气温、降雨和雷暴时段，再汇总成简明表格方便快速查看。",
      toolCalls: [
        {
          callId: "tc_weather_1",
          name: "ollie_tool_web_search",
          kind: "web",
          inputSummary: "Singapore 6-day weather forecast NEA Dec 25-30",
          outputPreview: "Fetched 6-day synoptic outlook from NEA Meteorological Service Singapore.",
          status: "completed",
          startedAt: nowIso(-268_000),
          completedAt: nowIso(-262_000),
        },
        {
          callId: "tc_weather_2",
          name: "fetch_forecast",
          kind: "web",
          inputSummary: "daily min/max temperature & rain probability (Singapore)",
          outputPreview: "Daily temperatures 23–33°C with humid afternoons and frequent showers.",
          status: "completed",
          startedAt: nowIso(-261_000),
          completedAt: nowIso(-254_000),
        },
        {
          callId: "tc_weather_3",
          name: "fetch_radar",
          kind: "web",
          inputSummary: "afternoon thunderstorm & northeast monsoon shower windows",
          outputPreview: "Afternoon thundery showers concentrated Dec 26, 28, and 29.",
          status: "completed",
          startedAt: nowIso(-253_000),
          completedAt: nowIso(-246_000),
        },
        {
          callId: "tc_weather_4",
          name: "verify_alerts",
          kind: "web",
          inputSummary: "NEA heavy rain & gusty wind advisories Singapore",
          outputPreview: "Dec 30 shows elevated 92% rain probability with breezy intervals.",
          status: "completed",
          startedAt: nowIso(-245_000),
          completedAt: nowIso(-238_000),
        },
      ],
      planItems: [],
      assistantText:
        "新加坡未来6天（**12月25日—12月30日**）整体比较闷热潮湿，几乎每天都有雨，气温在 **23～33°C** 之间。\n\n" +
        "| 日期 | 天气 | 气温 |\n" +
        "| --- | --- | --- |\n" +
        "| 12月25日 周五 | 🌧️ 今晚小到中雨 | 25～30°C |\n" +
        "| 12月26日 周六 | ⛈️ 上午多云，午后雷阵雨 | 24～33°C |\n" +
        "| 12月27日 周日 | 🌧️ 有风，间歇性阵雨 | 23～31°C |\n" +
        "| 12月28日 周一 | ⛈️ 午后雷阵雨 | 24～33°C |\n" +
        "| 12月29日 周二 | ⛈️ 午后雷阵雨 | 24～33°C |\n" +
        "| 12月30日 周三 | 🌧️ 有雨，降雨概率92% | 24～29°C |",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 6840,
        outputTokens: 1290,
        cacheReadTokens: 2400,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0124,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-270_000),
      completedAt: isoAt(-235_000),
    },
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_direct_weather_2",
      threadId: tDirectWeather.threadId,
      seq: 2,
      agentId: "codex",
      modelId: null,
      reasoningEffort: null,
      inferenceSpeed: null,
      executionMode: "supervised",
      prompt: "按这个天气预报，给一条出行穿衣和带伞建议（使用 CLI 默认参数）。",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "结合 23～33°C 高湿闷热与午后雷阵雨时段，给出轻量透气的日常出行建议。",
      toolCalls: [],
      planItems: [],
      assistantText:
        "- **着装**：优先选择轻薄透气的棉麻或速干短袖，室内空调较冷时可备一件薄外套。\n" +
        "- **雨具**：每天都可能遇到午后雷阵雨，建议随身携带**晴雨两用折叠伞**并穿防滑透气的鞋。\n" +
        "- **行程**：户外活动尽量安排在上午，12月26日、28日、29日午后及30日全天注意避雨。",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 2150,
        outputTokens: 340,
        cacheReadTokens: 1200,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0032,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-210_000),
      completedAt: isoAt(-198_000),
    },
  ];

  const turnsDirectLive: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_direct_live_1",
      threadId: tDirectLive.threadId,
      seq: 1,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
      reasoningEffort: "xhigh",
      inferenceSpeed: "fast",
      executionMode: "supervised",
      prompt: "新加坡最近6天天气怎么样?",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "我先按“今天起的 6 天”查新加坡天气，重点看每天的气温、降雨和雷暴时段。",
      toolCalls: [
        {
          callId: "tc_live_1",
          name: "ollie_tool_web_search",
          kind: "web",
          inputSummary: "Singapore 6-day weather forecast temperature rain thunderstorm",
          outputPreview: "Fetched 6-day forecast overview from NEA / Open-Meteo.",
          status: "completed",
          startedAt: nowIso(-35_000),
          completedAt: nowIso(-29_000),
        },
        {
          callId: "tc_live_2",
          name: "fetch_forecast",
          kind: "web",
          inputSummary: "hourly precipitation & thunderstorm window (Singapore)",
          outputPreview: "Parsed afternoon thundery showers and daily high/low ranges.",
          status: "completed",
          startedAt: nowIso(-28_000),
          completedAt: nowIso(-21_000),
        },
      ],
      planItems: [],
      assistantText: "",
      status: "running",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: null,
      contextMode: "native_resume",
      startedAt: isoAt(-40_000),
      completedAt: null,
    },
  ];

  const turnsT1: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_1",
      threadId: t1.threadId,
      seq: 1,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
      reasoningEffort: "high",
      inferenceSpeed: "fast",
      executionMode: "supervised",
      prompt:
        "Design a requestAnimationFrame delta coalescer for `turn_delta` events and wire hidden-ref Git snapshots before/after each turn.",
      attachments: [
        {
          attachmentId: "att_1",
          name: "ipc-contract.md",
          mimeType: "text/markdown",
          path: "/Users/dev/workspace/ollie-desktop/docs/ipc-contract.md",
          sizeBytes: 2480,
        },
      ],
      steeringNotes: ["Ensure turn_finished flushes any buffered delta first."],
      reasoningText:
        "1. High-throughput LLM streams can emit 150-300 `turn_delta` events/sec.\n2. Updating React state per IPC frame wastes main-thread layout time.\n3. Accumulate deltas in a Map keyed by `turnId`, schedule a single `requestAnimationFrame` flush, and bypass/drop stale deltas immediately on `turn_finished`.",
      toolCalls: [
        {
          callId: "tc_1",
          name: "read_file",
          kind: "read",
          inputSummary: "src/ipc/types.ts (lines 1-404)",
          outputPreview: "export type EngineEvent = | { type: 'turn_delta'; ... }",
          status: "completed",
          startedAt: nowIso(-600_000),
          completedAt: nowIso(-598_000),
        },
        {
          callId: "tc_2",
          name: "edit_file",
          kind: "edit",
          inputSummary: "crates/ollie-git/src/snapshot.rs (+22/-0)",
          outputPreview: "Created hidden ref helper `refs/ollie/snapshots/<label>`.",
          status: "completed",
          startedAt: nowIso(-590_000),
          completedAt: nowIso(-584_000),
        },
      ],
      planItems: [
        { id: "p1", title: "Inspect EngineEvent payload contract", status: "completed" },
        { id: "p2", title: "Implement rAF coalescer in external store", status: "completed" },
        { id: "p3", title: "Verify zero dropped characters on turn_finished", status: "completed" },
      ],
      assistantText:
        "I implemented the **rAF delta coalescing layer** and wired hidden-ref snapshots cleanly:\n\n" +
        "### Key Changes\n" +
        "- **Coalesced Streaming (`src/ipc/store.ts`)**: `turn_delta` chunks buffer in a lightweight `Map<turnId, DeltaBuffer>` and commit once per animation frame (~16.6ms).\n" +
        "- **Ordering Guarantee**: When `turn_finished` arrives, any queued delta for that `turnId` is cleared before committing the canonical `TurnRecord`.\n" +
        "- **Hidden Ref Snapshots (`crates/ollie-git/src/snapshot.rs`)**: Snapshots write to `refs/ollie/snapshots/*` without polluting user branches.\n\n" +
        "```ts\nfunction scheduleDeltaFlush() {\n  if (rafHandle !== null) return;\n  rafHandle = requestAnimationFrame(() => {\n    rafHandle = null;\n    flushPendingDeltas();\n  });\n}\n```\n\n" +
        "Next, I can run the workspace test suite and benchmark frame times if you approve the shell command below.",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t1-pre-8a2f",
      postSnapshotRef: "refs/ollie/snapshots/t1-post-4c91",
      footprint: {
        filesRead: ["src/ipc/types.ts", "docs/ipc-contract.md"],
        filesModified: ["src/ipc/store.ts", "crates/ollie-git/src/snapshot.rs"],
        commandsRun: ["cargo check --workspace"],
        summary: "Added rAF delta coalescing and hidden-ref Git snapshots",
      },
      usage: {
        inputTokens: 15200,
        outputTokens: 3810,
        cacheReadTokens: 6400,
        cacheWriteTokens: 1200,
        totalCostUsd: 0.0412,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-1_200_000),
      completedAt: isoAt(-1_075_000),
    },
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_2",
      threadId: t1.threadId,
      seq: 2,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
      reasoningEffort: "high",
      inferenceSpeed: "standard",
      executionMode: "supervised",
      prompt:
        "对比 rAF 合并与 16ms setTimeout 节流在高吞吐流式输出下的帧耗时和首字延迟，给出推荐阈值。",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Comparing frame-aligned requestAnimationFrame batching against fixed timer throttling on 60Hz and 120Hz ProMotion displays.",
      toolCalls: [
        {
          callId: "tc_2_1",
          name: "read_file",
          kind: "read",
          inputSummary: "src/ipc/performance.ts",
          outputPreview: "export function effectiveMode(...) { ... }",
          status: "completed",
          startedAt: nowIso(-520_000),
          completedAt: nowIso(-518_000),
        },
      ],
      planItems: [],
      assistantText:
        "结论先说：**主线程优先用 `requestAnimationFrame` 合并**，只有在后台标签页（`document.hidden === true`）被 WebKit 暂停帧回调时才触发 64 KiB 上限保护刷新。\n\n" +
        "| 策略 | 60Hz 帧抖动 | 120Hz ProMotion | 后台内存上限 |\n" +
        "| --- | --- | --- | --- |\n" +
        "| **rAF Coalescing** | 极低（严格对齐 VSync） | 自动适配 8.3ms | 需配合 hidden 阈值 |\n" +
        "| **16ms setTimeout** | 偶尔掉帧（跨帧提交） | 锁定 60fps | 自动排空 |\n\n" +
        "当前 `enqueueTurnDelta` 已经兼顾了这两种场景，既保证前台丝滑跟手，也避免后台积压。",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t2-pre-4c91",
      postSnapshotRef: "refs/ollie/snapshots/t2-post-7b20",
      footprint: null,
      usage: {
        inputTokens: 9840,
        outputTokens: 2150,
        cacheReadTokens: 5200,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0195,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-950_000),
      completedAt: isoAt(-932_000),
    },
    { inferenceSpeed: null,
      turnId: "turn_3",
      threadId: t1.threadId,
      seq: 3,
      agentId: "antigravity",
      modelId: "gemini-2.5-pro",
      reasoningEffort: "medium",
      executionMode: "plan",
      prompt: "",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Auditing delta queue flush ordering during rapid thread switch and hidden-tab fallback.",
      toolCalls: [],
      planItems: [],
      assistantText:
        "### Read-Only Peer Review (#2)\n\n" +
        "- **Ordering looks solid**: `pendingDeltas.delete(turnId)` on `turn_finished` prevents stale chunks from overwriting canonical SQLite records.\n" +
        "- **Minor edge case**: When `document.hidden` flushes immediately, verify `deltaRafId` is reset to `null` inside `flushPendingDeltas` so subsequent visible frames re-arm cleanly (already handled on line 242).",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 6420,
        outputTokens: 1410,
        cacheReadTokens: 1800,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0114,
      },
      contextMode: "replay_folded",
      reviewOfSeq: 2,
      handoffFromAgentId: "codex",
      startedAt: isoAt(-880_000),
      completedAt: isoAt(-855_000),
    },
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_4",
      threadId: t1.threadId,
      seq: 4,
      agentId: "codex",
      modelId: null,
      reasoningEffort: null,
      inferenceSpeed: null,
      executionMode: "supervised",
      prompt:
        "顺便帮我把整个历史消息列表改成 IndexedDB 离线镜像缓存，同时支持跨设备同步。",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Evaluating whether adding an IndexedDB mirror duplicates the native SQLite store unnecessarily.",
      toolCalls: [],
      planItems: [],
      assistantText:
        "正在梳理 SQLite 与前端窗口缓存的边界——由于 Ollie 桌面端本地持久化已由原生 SQLite 负责，前端引入 IndexedDB 会增加双写一致性负担……",
      status: "cancelled",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t4-pre-7b20",
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 4120,
        outputTokens: 320,
        cacheReadTokens: 2800,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0042,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-810_000),
      completedAt: isoAt(-795_000),
    },
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_5",
      threadId: t1.threadId,
      seq: 5,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
      reasoningEffort: "high",
      inferenceSpeed: "standard",
      executionMode: "supervised",
      prompt:
        "跑一下远端 staging 压测脚本，确认 5,000 轮历史记录下的虚拟滚动和分页回溯内存占用。",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Attempting to invoke remote benchmark probe endpoint before falling back to local synthetic dataset.",
      toolCalls: [
        {
          callId: "tc_5_1",
          name: "run_shell",
          kind: "shell",
          inputSummary: "pnpm run bench:staging --turns 5000",
          outputPreview: "Error: ECONNREFUSED 127.0.0.1:4179 (staging bench daemon offline)",
          status: "failed",
          startedAt: nowIso(-340_000),
          completedAt: nowIso(-332_000),
        },
      ],
      planItems: [],
      assistantText: "",
      status: "failed",
      errorMessage:
        "Staging benchmark daemon unavailable (ECONNREFUSED 127.0.0.1:4179). Run the local synthetic benchmark instead.",
      preSnapshotRef: "refs/ollie/snapshots/t5-pre-7b20",
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 3890,
        outputTokens: 210,
        cacheReadTokens: 2400,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0036,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-750_000),
      completedAt: isoAt(-738_000),
    },
    { reviewOfSeq: null, handoffFromAgentId: null,
      turnId: "turn_6",
      threadId: t1.threadId,
      seq: 6,
      agentId: "codex",
      modelId: "gpt-5.3-codex",
      reasoningEffort: "high",
      inferenceSpeed: "standard",
      executionMode: "supervised",
      prompt:
        "改用本地 5,000 轮合成数据集验证 seekPage 分页窗口和长对话内存上限，并给出优化后的指标结论。",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Verified PAGE_SIZE=40 sliding window caps cached turns at 4*PAGE_SIZE while pinning the latest page.",
      toolCalls: [
        {
          callId: "tc_6_1",
          name: "run_shell",
          kind: "shell",
          inputSummary: "pnpm run test:frontend",
          outputPreview: "pass 22, fail 0 — seekPage & mergeTurnPage bounded at <= 160 turns",
          status: "completed",
          startedAt: nowIso(-260_000),
          completedAt: nowIso(-250_000),
        },
      ],
      planItems: [
        { id: "p6_1", title: "Run local 5,000-turn seekPage pagination test", status: "completed" },
        { id: "p6_2", title: "Confirm bounded cache & zero layout thrash", status: "completed" },
      ],
      assistantText:
        "本地合成压测全部通过，关键结论如下：\n\n" +
        "1. **分页缓存有界**：任意跳转第 1 轮至第 5,000 轮，内存中常驻轮次严格控制在 `<= 160` 条（4 × PAGE_SIZE），同时始终保留最新一页。\n" +
        "2. **跳转无闪烁**：显式跳转先预取目标页再驱动 `Virtuoso.scrollToIndex`，普通滚动则保留 60ms 防抖避免快速划过时发出冗余 SQLite 查询。\n" +
        "3. **帧率稳定**：连续切换 40 个跨页锚点平均主线程耗时 **4.2 ms**，满足 60fps 目标。",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t6-pre-7b20",
      postSnapshotRef: "refs/ollie/snapshots/t6-post-3f18",
      footprint: {
        filesRead: ["src/ipc/history.ts", "src/performance.test.mjs"],
        filesModified: ["src/components/TurnList.tsx"],
        commandsRun: ["pnpm run test:frontend"],
        summary: "Verified 5,000-turn bounded history paging and virtualized navigation",
      },
      usage: {
        inputTokens: 136740,
        outputTokens: 31190,
        cacheReadTokens: 84200,
        cacheWriteTokens: 6400,
        totalCostUsd: 0.2845,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-640_000),
      completedAt: isoAt(-203_000),
    },
    { reviewOfSeq: null, inferenceSpeed: null,
      turnId: "turn_7",
      threadId: t1.threadId,
      seq: 7,
      agentId: "claude",
      modelId: "claude-sonnet-4-5",
      reasoningEffort: "medium",
      executionMode: "supervised",
      prompt:
        "Switch to Claude to double-check edge cases in snapshot revert and run the full integration check.",
      attachments: [],
      steeringNotes: [],
      reasoningText:
        "Switching from Codex to Claude on the same thread triggers Replay Folded context handoff so prior tool footprints remain concise and deterministic.",
      toolCalls: [
        {
          callId: "tc_3",
          name: "grep_search",
          kind: "search",
          inputSummary: "revert_thread_to_turn across crates/",
          outputPreview: "crates/ollie-git/src/worktree.rs:142: pub fn revert_to_ref(...)",
          status: "completed",
          startedAt: nowIso(-150_000),
          completedAt: nowIso(-148_000),
        },
        {
          callId: "tc_4",
          name: "run_shell",
          kind: "shell",
          inputSummary: "cargo test --workspace && pnpm run build",
          outputPreview: "Awaiting user approval (Fail-Closed Supervised Mode)…",
          status: "running",
          startedAt: nowIso(-130_000),
          completedAt: null,
        },
      ],
      planItems: [
        { id: "p4", title: "Audit revert_to_ref clean-tree handling", status: "completed" },
        { id: "p5", title: "Execute cargo test & production Vite build", status: "in_progress" },
      ],
      assistantText:
        "I reviewed `revert_to_ref` via **Replay Folded** context handoff. Untracked file cleanup looks safe when scoped to the isolated worktree.\n\n" +
        "Before running the verification build and test suite, please confirm the pending approval gate below.",
      status: "running",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t7-pre-3f18",
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 13210,
        outputTokens: 3110,
        cacheReadTokens: 4100,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0318,
      },
      contextMode: "replay_folded",
      handoffFromAgentId: "codex",
      startedAt: isoAt(-160_000),
      completedAt: null,
    },
  ];

  const turnsT2: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null, inferenceSpeed: null,
      turnId: "turn_201",
      threadId: t2.threadId,
      seq: 1,
      agentId: "claude",
      modelId: "claude-sonnet-4-5",
      reasoningEffort: "medium",
      executionMode: "plan",
      prompt: "Summarize the Fail-Closed approval guarantees for Supervised and Accept Edits modes.",
      attachments: [],
      steeringNotes: [],
      reasoningText: "Reviewing execution policy matrix across all 4 tiers.",
      toolCalls: [
        {
          callId: "tc_201",
          name: "read_file",
          kind: "read",
          inputSummary: "crates/ollie-core/src/policy.rs",
          outputPreview: "pub enum AgentExecutionMode { Plan, Supervised, AcceptEdits, Auto }",
          status: "completed",
          startedAt: nowIso(-1000_000),
          completedAt: nowIso(-995_000),
        },
      ],
      planItems: [],
      assistantText:
        "### Fail-Closed Execution Matrix\n\n" +
        "| Mode | File Reads | File Edits | Shell / Network |\n" +
        "| --- | --- | --- | --- |\n" +
        "| **Plan** | Allowed | Blocked | Blocked |\n" +
        "| **Supervised** | Allowed | Approval required | Approval required |\n" +
        "| **Accept Edits** | Allowed | Auto-allowed in worktree | Approval required |\n" +
        "| **Full access** | Allowed | Workspace | Workspace commands can run automatically. Escalations require approval. |\n\n" +
        "If the approval channel drops or times out, the runtime **always defaults to Deny**.",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t201-pre",
      postSnapshotRef: "refs/ollie/snapshots/t201-post",
      footprint: null,
      usage: {
        inputTokens: 16200,
        outputTokens: 4310,
        cacheReadTokens: 8900,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0285,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-1_025_000),
      completedAt: isoAt(-900_000),
    },
  ];

  const turnsT3: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null, inferenceSpeed: null,
      turnId: "turn_301",
      threadId: t3.threadId,
      seq: 1,
      agentId: "antigravity",
      modelId: "gemini-2.5-pro",
      reasoningEffort: "high",
      executionMode: "accept_edits",
      prompt: "Configure SQLite FTS5 with the trigram tokenizer so Chinese & English queries both match substrings instantly.",
      attachments: [],
      steeringNotes: [],
      reasoningText: "SQLite 3.34+ ships built-in trigram tokenizer; paired with porter fallback for short terms.",
      toolCalls: [],
      planItems: [],
      assistantText:
        "Enabled `tokenize = 'trigram'` on `turns_fts` and added a `LIKE` fallback for 1-2 character CJK queries.\n\n" +
        "```sql\nCREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(\n  thread_id UNINDEXED,\n  turn_id UNINDEXED,\n  content,\n  tokenize = 'trigram'\n);\n```",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: "refs/ollie/snapshots/t301-pre",
      postSnapshotRef: "refs/ollie/snapshots/t301-post",
      footprint: null,
      usage: {
        inputTokens: 11850,
        outputTokens: 3180,
        cacheReadTokens: 2100,
        cacheWriteTokens: 0,
        totalCostUsd: 0.014,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-7_400_000),
      completedAt: isoAt(-7_200_000),
    },
  ];

  const turnsT4: TurnRecord[] = [
    { reviewOfSeq: null, handoffFromAgentId: null, inferenceSpeed: null,
      turnId: "turn_401",
      threadId: t4.threadId,
      seq: 1,
      agentId: "antigravity",
      modelId: "gemini-2.5-pro",
      reasoningEffort: "medium",
      executionMode: "auto",
      prompt: "Compare `git worktree add` latency vs APFS copy-on-write clonefile on macOS.",
      attachments: [],
      steeringNotes: [],
      reasoningText: "",
      toolCalls: [],
      planItems: [],
      assistantText:
        "`git worktree add --detach` completes in **~38ms** on a 2,400-file repository on Apple Silicon APFS while sharing the object store cleanly.",
      status: "completed",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: {
        inputTokens: 9400,
        outputTokens: 2540,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0112,
      },
      contextMode: "native_resume",
      startedAt: isoAt(-18_100_000),
      completedAt: isoAt(-18_000_000),
    },
  ];

  const pendingApprovals: ApprovalRequest[] = [
    {
      approvalId: "appr_1",
      shortCode: "A-742",
      threadId: t1.threadId,
      turnId: "turn_7",
      agentId: "claude",
      toolName: "run_shell",
      riskLevel: "high",
      targetSummary: "cargo test --workspace && pnpm run build",
      detail: {
        cwd: "/Users/dev/.ollie/worktrees/thr_perf",
        command: "cargo test --workspace && pnpm run build",
        networkAccess: false,
        timeoutSec: 180,
      },
      status: "pending",
      createdAt: nowIso(-125_000),
      decidedAt: null,
    },
  ];

  const pendingQuestions: QuestionRequest[] = [
    {
      questionId: "ques_1",
      threadId: t1.threadId,
      turnId: "turn_7",
      agentId: "claude",
      prompt: "When landing the isolated worktree back to `main`, which merge strategy should Ollie default to?",
      options: [
        {
          id: "squash",
          label: "Squash merge (single clean commit)",
          description: "Keeps main history concise with a generated commit summary.",
        },
        {
          id: "ff_only",
          label: "Fast-forward / Rebase onto main",
          description: "Preserves individual turn commits without merge bubbles.",
        },
        {
          id: "merge_commit",
          label: "Standard --no-ff merge commit",
          description: "Records the exact branch boundary for auditing.",
        },
      ],
      allowMultiple: false,
      allowFreeText: true,
      status: "pending",
      answer: null,
      createdAt: nowIso(-120_000),
      answeredAt: null,
    },
  ];

  const accounts: ByosAccount[] = [
    {
      accountId: "acc_codex_primary",
      agentId: "codex",
      label: "Work Pro (Primary)",
      homeDir: "/Users/dev/.ollie/homes/acc_codex_primary",
      priority: 100,
      enabled: true,
      cooldownUntil: null,
      lastError: null,
      lastUsedAt: nowIso(-180_000),
      createdAt: nowIso(-86400_000 * 10),
    },
    {
      accountId: "acc_claude_backup",
      agentId: "claude",
      label: "Claude Max Pool #1",
      homeDir: "/Users/dev/.ollie/homes/acc_claude_backup",
      priority: 90,
      enabled: true,
      cooldownUntil: nowIso(900_000),
      lastError: "429 rate_limit_error: retry-after 15m",
      lastUsedAt: nowIso(-600_000),
      createdAt: nowIso(-86400_000 * 7),
    },
    {
      accountId: "acc_dsh_team",
      agentId: "dsh",
      label: "ByteDance DSH Internal",
      homeDir: "/Users/dev/.ollie/homes/acc_dsh_team",
      priority: 80,
      enabled: true,
      cooldownUntil: null,
      lastError: null,
      lastUsedAt: nowIso(-86400_000),
      createdAt: nowIso(-86400_000 * 4),
    },
  ];

  const customAgents: CustomAgentConfig[] = [
    {
      agentId: "kimi-acp",
      displayName: "Kimi CLI (ACP)",
      command: ["kimi", "--acp"],
      protocol: "acp",
      envAllowlist: ["KIMI_API_KEY", "HTTPS_PROXY"],
      enabled: true,
      createdAt: nowIso(-86400_000 * 3),
    },
  ];

  const doctorItems: AgentDoctorItem[] = [
    { modelsLive: false,
      agentId: "codex",
      displayName: "Codex",
      protocol: "codex-app-server",
      custom: false,
      installed: true,
      binaryPath: "/opt/homebrew/bin/codex",
      version: "0.42.0",
      models: [
        {
          id: "gpt-5.3-codex",
          displayName: "GPT-5.3 Codex",
          contextWindow: 256000,
          isDefault: true,
          supportedSpeeds: ["standard", "fast"],
        },
        { isDefault: false,
          id: "gpt-5.2-codex",
          displayName: "GPT-5.2 Codex",
          contextWindow: 200000,
          supportedSpeeds: ["standard", "fast"],
        },
        { isDefault: false,
          id: "o3",
          displayName: "o3",
          contextWindow: 200000,
          supportedSpeeds: ["standard", "fast"],
        },
      ],
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      supportedSpeeds: ["standard", "fast"],
      error: null,
    },
    { modelsLive: false, supportedSpeeds: [],
      agentId: "claude",
      displayName: "Claude",
      protocol: "claude-stream-json",
      custom: false,
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      version: "2.1.14",
      models: [
        { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", contextWindow: 200000, isDefault: true },
        { isDefault: false,  id: "claude-opus-4-1", displayName: "Claude Opus 4.1", contextWindow: 200000 },
        { isDefault: false,  id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5", contextWindow: 200000 },
      ],
      supportedEfforts: ["low", "medium", "high"],
      error: null,
    },
    { modelsLive: false, supportedSpeeds: [],
      agentId: "antigravity",
      displayName: "Antigravity",
      protocol: "acp",
      custom: false,
      installed: true,
      binaryPath: "/opt/homebrew/bin/agy",
      version: "1.9.0",
      models: [
        { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", contextWindow: 1000000, isDefault: true },
        { isDefault: false,  id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", contextWindow: 1000000 },
      ],
      supportedEfforts: ["low", "medium", "high"],
      error: null,
    },
    { modelsLive: false, supportedSpeeds: [],
      agentId: "dsh",
      displayName: "DSH",
      protocol: "dsh-headless",
      custom: false,
      installed: false,
      binaryPath: null,
      version: null,
      models: [
        { id: "doubao-seed-code", displayName: "Doubao Seed Code", contextWindow: 256000, isDefault: true },
      ],
      supportedEfforts: ["medium", "high"],
      error: "Binary `dsh` not found in PATH",
    },
    { modelsLive: false, supportedSpeeds: [],
      agentId: "kimi-acp",
      displayName: "Kimi CLI (ACP)",
      protocol: "acp",
      custom: true,
      installed: true,
      binaryPath: "/Users/dev/.local/bin/kimi",
      version: "0.9.3",
      models: [{ id: "kimi-k2", displayName: "Kimi K2", contextWindow: 128000, isDefault: true }],
      supportedEfforts: ["medium", "high"],
      error: null,
    },
  ];

  return {
    settings: { agentOverrides: {},
      locale: "zh-CN",
      theme: "light",
      sendShortcut: "enter",
      keepAwakeMode: "auto",
      performanceMode: "balanced",
      preferredIde: "cursor",
      defaultAgentId: "codex",
      sidebarWidth: 276,
      minimizeToTray: true,
      browserUse: {
        enabled: true,
        headless: false,
        binaryPath: null,
        cdpEndpoint: null,
        viewportWidth: 1280,
        viewportHeight: 800,
        extensionEnabled: true,
        extensionGroupTabs: true,
        customExtensionIds: [],
      },
      computerUse: { restorePreviousFocus: false,
        driver: "auto",
        enabled: false,
        maxScreenshotDimension: 1280,
        allowTerminalApps: false,
        customBlockedApps: [],
        emergencyStopShortcut: "CommandOrControl+Shift+Escape",
      },
      prototypeUse: { enabled: true },
      mcpServers: [],
    },
    keepAwakeActive: true,
    projects: [proj1, proj2],
    threads: [t1, tDirect, tDirectWeather, tDirectLive, t2, t3, t4],
    turnsByThread: {
      [t1.threadId]: turnsT1,
      [tDirect.threadId]: turnsDirect,
      [tDirectWeather.threadId]: turnsDirectWeather,
      [tDirectLive.threadId]: turnsDirectLive,
      [t2.threadId]: turnsT2,
      [t3.threadId]: turnsT3,
      [t4.threadId]: turnsT4,
    },
    pendingApprovals,
    pendingQuestions,
    accounts,
    customAgents,
    doctorItems,
    browserStatus: {
      installed: true,
      browserName: "Google Chrome",
      binaryPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      version: "136.0.7103.93",
      managedRunning: true,
      managedHeadless: false,
      activeEndpoint: "ws://127.0.0.1:9222/devtools/browser/preview-session",
      profileDir: "~/.ollie/browser/profile",
      error: null,
    },
    computerDoctor: {
      cuaAvailable: true,
      supported: true,
      platform: "macos",
      screenRecordingGranted: true,
      accessibilityGranted: false,
      needsRestartAfterGrant: false,
      displays: [
        {
          displayId: 1,
          name: "Built-in Retina Display",
          x: 0,
          y: 0,
          width: 1728,
          height: 1117,
          scaleFactor: 2,
          isPrimary: true,
        },
        {
          displayId: 2,
          name: "Studio Display",
          x: 1728,
          y: 0,
          width: 2560,
          height: 1440,
          scaleFactor: 2,
          isPrimary: false,
        },
      ],
      screenshotCount: 6,
      screenshotBytes: 1_482_340,
      screenshotsDir: "~/.ollie/computer/screenshots",
      emergencyStopShortcut: "CommandOrControl+Shift+Escape",
      shortcutRegistered: true,
      error: null,
    },
    computerControlStatus: {
      active:
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("hud") === "computer",
      threadId:
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("hud") === "computer"
          ? t1.threadId
          : null,
      targetApp:
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("hud") === "computer"
          ? "Figma"
          : null,
      targetWindowTitle:
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("hud") === "computer"
          ? "Ollie Design System — Figma"
          : null,
      queuedCount: 0,
      emergencyStopShortcut: "CommandOrControl+Shift+Escape",
    },
    threadComputerScopes: {},
  };
}

const db = createInitialDb();
const sshConnections = new Set<string>();
const previewRemoteAgents = db.doctorItems.filter((a) => !a.custom).map((a) => ({
  ...clone(a), installed: true, error: null, binaryPath: null,
  displayName: a.agentId === "dsh" ? "DeepSeek Harness" : a.displayName,
}));

function requireSshOnline(thread: ThreadRecord | undefined) {
  const ssh = previewSsh(thread);
  if (ssh && !sshConnections.has(ssh.identity)) throw new IpcCommandError("invalid_input", "SSH disconnected");
  return ssh;
}

function queuePeerReview(threadId: string, turnSeq: number, author: string) {
  const agentId = reviewerFor(author);
  if (!agentId) return;
  queuedReviews.set(threadId, turnSeq);
  emit({ type: "review_queued", threadId, turnSeq, agentId });
  setTimeout(() => {
    if (queuedReviews.get(threadId) !== turnSeq) return;
    queuedReviews.delete(threadId);
    void previewBackend.reviewTurn(threadId, turnSeq).catch((err) => {
      emit({ type: "review_skipped", threadId, turnSeq, reason: String(err), code: ipcError(err).code });
    });
  }, 450);
}

const sshTrusted = new Set<string>();
const sshInstalled = new Set<string>();
const demoFingerprint = "SHA256:W6NdBQ8X2EZYhG95Loq9szNp3aUVp4ifnVwpByRCe9c";

function previewSsh(thread: ThreadRecord | undefined) {
  return db.projects.find((p) => p.projectId === thread?.projectId)?.ssh;
}
const PREVIEW_EXTENSION_DIR = "~/.ollie/browser/chrome-extension";
const PREVIEW_BUILTIN_EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const PREVIEW_CHROME_TABS: CurrentChromeStatus["tabs"] = [
  { targetId: "docs", title: "Chrome DevTools", url: "https://developer.chrome.com/docs/devtools/" },
  { targetId: "local", title: "Ollie", url: "http://localhost:1420/" },
  { targetId: "github", title: "Pull requests · Ollie", url: "https://github.com/ollie/desktop/pulls" },
];

function makePreviewChromeStatus(
  patch: Partial<CurrentChromeStatus> = {}
): CurrentChromeStatus {
  return {
    state: "disconnected",
    tabs: [],
    selectedTargetId: null,
    source: null,
    extensionVersion: null,
    nativeHostInstalled: true,
    extensionDir: PREVIEW_EXTENSION_DIR,
    builtinExtensionId: PREVIEW_BUILTIN_EXTENSION_ID,
    ...patch,
  };
}

let previewChrome: CurrentChromeStatus = makePreviewChromeStatus();

function clone<T>(val: T): T {
  return structuredClone(val);
}

function updateTokenTotals(thread: ThreadRecord, turns: TurnRecord[]) {
  thread.totalInputTokens = turns.reduce((sum, t) => sum + (t.usage?.inputTokens ?? 0), 0);
  thread.totalOutputTokens = turns.reduce((sum, t) => sum + (t.usage?.outputTokens ?? 0), 0);
}

// Keep the selection that produced each session even when its model was
// resolved automatically by the CLI and differs from activeModelId.
const boundModels = new Map(db.threads.map((thread) => [thread.threadId, thread.activeModelId]));

const recoveryPoints = new Map<string, Rescue[]>();
const pendingMessages = new Map<string, QueueEntry[]>();
const receipts = new Map<string, Map<string, string>>();
export const previewBackend = {
  async listPrototypes(threadId: string) {
    if (!db.threads.some(t => t.threadId === threadId)) throw new IpcCommandError("not_found", "Thread not found");
    return previewPrototypes(threadId, db.turnsByThread[threadId] ?? []);
  },

  async restorePrototype(threadId: string, prototypeId: string, version: number, baseVersion: number) {
    return restorePreviewPrototype(threadId, prototypeId, version, baseVersion, db.turnsByThread[threadId] ?? []);
  },

  async getPrototype(threadId: string, prototypeId: string, version: number) {
    try { return previewPrototype(threadId, prototypeId, version, db.turnsByThread[threadId] ?? []); }
    catch { throw new IpcCommandError("not_found", "Prototype version not found in this conversation."); }
  },

  async renamePrototype(threadId: string, prototypeId: string, title: string) {
    if (!db.threads.some(t => t.threadId === threadId)) throw new IpcCommandError("not_found", "Thread not found");
    try { return renamePreviewPrototype(threadId, prototypeId, title, db.turnsByThread[threadId] ?? []); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new IpcCommandError(msg.includes("not found") ? "not_found" : "invalid_input", msg);
    }
  },

  async deletePrototype(threadId: string, prototypeId: string) {
    if (!db.threads.some(t => t.threadId === threadId)) throw new IpcCommandError("not_found", "Thread not found");
    try { return deletePreviewPrototype(threadId, prototypeId, db.turnsByThread[threadId] ?? []); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new IpcCommandError(msg.includes("not found") ? "not_found" : "invalid_input", msg);
    }
  },

  async promotePrototypeToProject(
    threadId: string,
    prototypeId: string,
    version: number,
    projectId: string,
    threadTitle?: string | null,
  ) {
    const sourceThread = db.threads.find(t => t.threadId === threadId);
    if (!sourceThread) throw new IpcCommandError("not_found", "Source thread not found");
    const project = db.projects.find(p => p.projectId === projectId);
    if (!project) throw new IpcCommandError("not_found", "Project not found");
    const sourceTurns = db.turnsByThread[threadId] ?? [];
    let sourceRev;
    try { sourceRev = previewPrototype(threadId, prototypeId, version, sourceTurns); }
    catch { throw new IpcCommandError("not_found", "Prototype version not found in this conversation."); }

    const inheritOllie = isBuiltinAgent(sourceThread.activeAgentId, db.customAgents);
    const activeAgentId = inheritOllie ? sourceThread.activeAgentId : project.defaultAgentId;
    const activeModelId = inheritOllie ? sourceThread.activeModelId : project.defaultModelId;
    const reasoningEffort = inheritOllie ? sourceThread.reasoningEffort : project.defaultReasoningEffort;
    const inferenceSpeed = inheritOllie ? sourceThread.inferenceSpeed : project.defaultInferenceSpeed;
    const modes = ["plan", "supervised", "accept_edits", "auto"] as const;
    const baseMode = project.defaultExecutionMode ?? "supervised";
    const executionMode = project.maxExecutionMode && modes.indexOf(baseMode) > modes.indexOf(project.maxExecutionMode)
      ? project.maxExecutionMode : baseMode;

    const newThreadId = uid("thr");
    const seedTurnId = uid("turn");
    const now = nowIso();
    const title = threadTitle?.trim() || sourceRev.summary.title;
    const thread: ThreadRecord = {
      threadId: newThreadId,
      projectId: project.projectId,
      title,
      status: "idle",
      activeAgentId,
      activeModelId,
      reasoningEffort,
      inferenceSpeed,
      executionMode,
      nativeSessionId: null,
      nativeSessionAgentId: null,
      historyEpoch: 1,
      pinned: false,
      archived: false,
      worktreePath: !project.ssh
        ? project.worktreePolicy === "isolated_worktree"
          ? `/Users/dev/.ollie/worktrees/${newThreadId}`
          : project.repoRootPath
        : null,
      worktreeBranch: !project.ssh
        ? project.worktreePolicy === "isolated_worktree"
          ? `ollie/${newThreadId.slice(-6)}`
          : project.defaultBranch
        : null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      createdAt: now,
      updatedAt: now,
    };
    const seedTurn: TurnRecord = {
      reviewOfSeq: null,
      handoffFromAgentId: null,
      turnId: seedTurnId,
      threadId: newThreadId,
      seq: 1,
      agentId: activeAgentId,
      modelId: activeModelId,
      reasoningEffort,
      inferenceSpeed,
      executionMode,
      prompt: `Imported prototype "${sourceRev.summary.title}" (V${version})`,
      attachments: [],
      steeringNotes: [],
      assistantText: `Imported prototype **${sourceRev.summary.title}** as V1 for implementation in **${project.name}**.`,
      reasoningText: "",
      toolCalls: [],
      planItems: [],
      status: "completed",
      errorMessage: null,
      preSnapshotRef: null,
      postSnapshotRef: null,
      footprint: null,
      usage: null,
      contextMode: "native_resume",
      startedAt: now,
      completedAt: now,
    };
    const prototype = copyPreviewPrototypeToThread(threadId, prototypeId, version, sourceTurns, newThreadId, seedTurnId);
    db.threads.unshift(thread);
    db.turnsByThread[newThreadId] = [seedTurn];
    emit({ type: "thread_updated", thread: clone(thread) });
    return { thread: clone(thread), prototype };
  },
  async listPendingMessages(threadId?: string): Promise<QueueEntry[]> {
    return clone(threadId ? pendingMessages.get(threadId) ?? [] : [...pendingMessages.values()].flat());
  },

  async mutateMessageQueue(threadId: string, change: QueueMutation): Promise<void> {
    const items = pendingMessages.get(threadId) ?? [];
    if ("entry" in change && isBuiltinAgent(change.entry.input.agentId, db.customAgents) && !change.entry.input.modelId) {
      throw new IpcCommandError("invalid_input", "Choose a specific model before queuing.");
    }
    switch (change.kind) {
      case "add":
        if (change.front) items.unshift(clone(change.entry));
        else items.push(clone(change.entry));
        break;
      case "replace": {
        const index = items.findIndex((item) => item.requestId === change.entry.requestId);
        if (index < 0) throw new IpcCommandError("invalid_input", "Missing pending message");
        items[index] = clone(change.entry);
        break;
      }
      case "order":
        items.sort((a, b) => change.requestIds.indexOf(a.requestId) - change.requestIds.indexOf(b.requestId));
        break;
      case "remove":
        pendingMessages.set(threadId, items.filter((item) => item.requestId !== change.requestId));
        return;
    }
    pendingMessages.set(threadId, items);
  },

  async setMessageQueuePaused(_threadId: string, _paused: boolean): Promise<void> {},

  acknowledgeMessage(threadId: string, requestId: string, turnId: string) {
    const delivered = receipts.get(threadId) ?? new Map<string, string>();
    receipts.set(threadId, delivered.set(requestId, turnId));
    pendingMessages.set(threadId, pendingMessages.get(threadId)?.filter((item) => item.requestId !== requestId) ?? []);
  },

  async queueReceipt(threadId: string, requestId: string) {
    return receipts.get(threadId)?.get(requestId) ?? null;
  },
  subscribe(listener: EventListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  async bootstrapState(): Promise<BootstrapState> {
    return clone({
      platform: "macos",
      arch: "aarch64",
      appVersion: `${manifest.version}-preview`,
      settings: db.settings,
      projects: db.projects,
      threads: db.threads,
      pendingApprovals: db.pendingApprovals,
      pendingQuestions: db.pendingQuestions,
      accounts: db.accounts,
      customAgents: db.customAgents,
      keepAwakeActive: db.keepAwakeActive,
      onBattery: false,
      unsavedTurns: [],
      availableIdes: [
        { id: "cursor", name: "Cursor", installed: true },
        { id: "vscode", name: "VS Code", installed: true },
        { id: "zed", name: "Zed", installed: true },
        { id: "windsurf", name: "Windsurf", installed: false },
      ],
    });
  },

  async updateSettings(settings: AppSettings): Promise<AppSettings> {
    const next = clone(settings);
    next.mcpServers = (next.mcpServers ?? []).map((srv) => {
      const entries = Object.entries(srv.env ?? {});
      if (entries.length > 0 || srv.envReplace) {
        return {
          ...srv,
          env: {},
          envKeys: entries.map(([key]) => key).sort(),
          envSecretId: entries.length > 0 ? (srv.envSecretId ?? `preview_${srv.id}`) : null,
          envReplace: false,
        };
      }
      return { ...srv, env: {}, envReplace: false };
    });
    db.settings = next;
    if (
      settings.browserUse?.enabled === false ||
      (settings.browserUse?.extensionEnabled === false &&
        previewChrome.source === "extension")
    ) {
      await previewBackend.disconnectCurrentChrome();
    }
    if (settings.computerUse?.emergencyStopShortcut) {
      const nextShortcut = settings.computerUse.emergencyStopShortcut.trim();
      if (nextShortcut) {
        db.computerDoctor.emergencyStopShortcut = nextShortcut;
        db.computerControlStatus.emergencyStopShortcut = nextShortcut;
      }
    }
    if (settings.computerUse?.enabled === false && db.computerControlStatus.active) {
      db.computerControlStatus = {
        ...db.computerControlStatus,
        active: false,
        threadId: null,
        targetApp: null,
        targetWindowTitle: null,
        queuedCount: 0,
      };
      emit({
        type: "computer_control_changed",
        status: clone(db.computerControlStatus),
      });
    }
    emit({ type: "settings_updated", settings: clone(db.settings) });
    return clone(db.settings);
  },

  async setKeepAwakeMode(
    mode: KeepAwakeMode
  ): Promise<{ active: boolean; mode: KeepAwakeMode }> {
    db.settings.keepAwakeMode = mode;
    db.keepAwakeActive =
      mode === "on" ||
      (mode === "auto" && db.threads.some((t) => t.status === "running"));
    emit({
      type: "keep_awake_changed",
      active: db.keepAwakeActive,
      mode,
    });
    return { active: db.keepAwakeActive, mode };
  },

  async listSshHosts() {
    return ["dev-box", "gpu-lab", "staging"];
  },

  async connectSsh({ target, expectedIdentity, install, fingerprint }: ConnectSshInput): Promise<SshProbe> {
    const host = target.host;
    const address = (target.user || "lin") + "@" + host + ":" + (target.port || 22);
    const identity = "preview:" + address;
    if (host === "staging" || (expectedIdentity && expectedIdentity !== identity)) {
      throw new IpcCommandError("invalid_input", "SSH host key changed. Verify the remote host before reconnecting.");
    }
    const binding = { target, identity, address, agents: [], home: null, fingerprint: null };
    if (host !== "gpu-lab" && !sshTrusted.has(identity)) {
      if (fingerprint !== demoFingerprint || expectedIdentity !== identity) {
        return { ...binding, state: "untrusted", fingerprint: demoFingerprint, message: "ED25519" };
      }
      sshTrusted.add(identity);
    }
    if (host !== "gpu-lab" && !sshInstalled.has(identity)) {
      const autoSync = !install && expectedIdentity === identity && !fingerprint;
      if (!install && !autoSync) {
        return {
          ...binding,
          state: "install_required",
          message: "~/.ollie/remote/",
          agentSync: {
            reason: "missing",
            remoteVersion: null,
            desktopVersion: "1.7.0",
            autoUpdated: false,
          },
        };
      }
      sshInstalled.add(identity);
      sshConnections.add(identity);
      const agents = clone(previewRemoteAgents);
      emit({ type: "ssh_status_changed", identity, connected: true, agents });
      return {
        ...binding,
        state: "ready",
        message: "",
        home: "/home/lin",
        agents,
        ollieAgentVersion: "1.7.0",
        agentSync: {
          reason: "missing",
          remoteVersion: null,
          desktopVersion: "1.7.0",
          autoUpdated: autoSync,
        },
      };
    }
    sshConnections.add(identity);
    const agents = clone(previewRemoteAgents);
    emit({ type: "ssh_status_changed", identity, connected: true, agents });
    return {
      ...binding,
      state: "ready",
      message: "",
      home: "/home/lin",
      agents,
      ollieAgentVersion: "1.7.0",
      agentSync: {
        reason: "up_to_date",
        remoteVersion: "1.7.0",
        desktopVersion: "1.7.0",
        autoUpdated: false,
      },
    };
  },

  async sshAgents(ssh: SshBinding): Promise<AgentDoctorItem[]> {
    return sshConnections.has(ssh.identity) ? clone(previewRemoteAgents) : [];
  },

  async sshStatus(ssh: SshBinding): Promise<boolean> {
    return sshConnections.has(ssh.identity);
  },

  async listRemoteDirs(ssh: SshBinding, path: string): Promise<RemoteDirs> {
    if (!sshConnections.has(ssh.identity)) throw new IpcCommandError("invalid_input", "SSH disconnected");
    const dir = path || "/home/lin";
    const children: Record<string, string[]> = {
      "/": ["home"], "/home": ["lin"], "/home/lin": ["code", "notes"],
      "/home/lin/code": ["atlas-api", "web-console"],
    };
    return {
      path: dir, truncated: false,
      entries: (children[dir] ?? []).map((name) => ({ name, isGit: dir === "/home/lin/code" })),
    };
  },

  async disconnectSsh({ identity }: SshBinding) {
    if (db.threads.some((th) => previewSsh(th)?.identity === identity && (activeStreams.has(th.threadId) || queuedReviews.has(th.threadId)))) {
      throw new IpcCommandError("invalid_input", "Stop running tasks first");
    }
    sshConnections.delete(identity);
    emit({ type: "ssh_status_changed", identity, connected: false, agents: [] });
  },

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    if (input.ssh?.proxy?.port != null && !validPort(input.ssh.proxy.port)) {
      throw new IpcCommandError("invalid_input", "Invalid local HTTP proxy port");
    }
    if (input.ssh && (!sshConnections.has(input.ssh.identity) ||
        !["/home/lin/code/atlas-api", "/home/lin/code/web-console"].includes(input.repoRootPath))) {
      throw new IpcCommandError("invalid_input", "Select a connected Git repository in /home/lin/code");
    }
    const project: ProjectRecord = { defaultReasoningEffort: null, defaultInferenceSpeed: null,
      ssh: input.ssh ? clone(input.ssh) : null,
      projectId: uid("proj"),
      name: input.name,
      repoRootPath: input.repoRootPath,
      isGitRepo: true,
      defaultBranch: "main",
      defaultAgentId: input.defaultAgentId ?? (input.ssh ? "codex" : db.settings.defaultAgentId),
      defaultModelId: input.defaultModelId ?? null,
      defaultExecutionMode: input.defaultExecutionMode ?? "supervised",
      maxExecutionMode: input.ssh ? "supervised" : input.maxExecutionMode ?? null,
      worktreePolicy: input.worktreePolicy ?? "isolated_worktree",
      systemPrompt: input.systemPrompt ?? null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    db.projects.unshift(project);
    emit({ type: "project_updated", project: clone(project) });
    return clone(project);
  },

  async updateProject(input: UpdateProjectInput): Promise<ProjectRecord> {
    const found = db.projects.find((p) => p.projectId === input.projectId);
    if (!found) throw new IpcCommandError("not_found", "Project not found");
    if (input.sshMcpServers !== undefined) {
      if (!found.ssh) throw new IpcCommandError("invalid_input", "Remote MCP requires an SSH project");
      found.ssh = { ...found.ssh, mcpServers: clone(input.sshMcpServers) };
    }
    if (input.sshProxy !== undefined) {
      if (!found.ssh) throw new IpcCommandError("invalid_input", "Codex forwarding requires an SSH project");
      if (input.sshProxy?.port != null && !validPort(input.sshProxy.port)) {
        throw new IpcCommandError("invalid_input", "Invalid local HTTP proxy port");
      }
      found.ssh = { ...found.ssh, proxy: clone(input.sshProxy) };
    }
    if (input.name !== undefined) found.name = input.name;
    if (input.defaultAgentId !== undefined) found.defaultAgentId = input.defaultAgentId;
    if (input.defaultModelId !== undefined) found.defaultModelId = input.defaultModelId;
    if (input.defaultExecutionMode !== undefined) {
      found.defaultExecutionMode = input.defaultExecutionMode;
    }
    if (input.maxExecutionMode !== undefined) {
      found.maxExecutionMode = input.maxExecutionMode;
    }
    if (input.worktreePolicy !== undefined) found.worktreePolicy = input.worktreePolicy;
    if (input.systemPrompt !== undefined) found.systemPrompt = input.systemPrompt;
    found.updatedAt = nowIso();
    emit({ type: "project_updated", project: clone(found) });
    return clone(found);
  },

  async previewDeletion(target: { projectId: string } | { threadId: string }): Promise<DeletionEntry[]> {
    return db.threads
      .filter((th) => "projectId" in target ? th.projectId === target.projectId : th.threadId === target.threadId)
      .map((th) => ({
        threadId: th.threadId, title: th.title, path: th.worktreePath, branch: th.worktreeBranch,
        recoveryPath: null,
        state: !th.projectId ? "chat_empty" : db.projects.find((p) => p.projectId === th.projectId)?.ssh
          ? "remote" : th.worktreePath ? "clean" : "shared",
      }));
  },

  async deleteProject(projectId: string, expectedThreadIds?: string[]): Promise<void> {
    if (expectedThreadIds) {
      const actual = db.threads.filter((th) => th.projectId === projectId);
      if (actual.length !== expectedThreadIds.length || actual.some((th) => !expectedThreadIds.includes(th.threadId))) {
        throw new IpcCommandError("invalid_input", "Project conversations changed. Review the deletion again.");
      }
    }
    db.projects = db.projects.filter((p) => p.projectId !== projectId);
    pendingMessages.delete("__draft__:" + projectId);
    const removedThreads = db.threads
      .filter((t) => t.projectId !== null && t.projectId === projectId)
      .map((t) => t.threadId);
    db.threads = db.threads.filter(
      (t) => t.projectId === null || t.projectId !== projectId
    );
    for (const tid of removedThreads) {
      boundModels.delete(tid);
      pendingMessages.delete(tid);
      receipts.delete(tid);
      delete db.turnsByThread[tid];
      delete db.threadComputerScopes[tid];
      emit({ type: "thread_deleted", threadId: tid });
    }
    emit({ type: "project_deleted", projectId });
  },

  async createThread(input: CreateThreadInput, computerScope?: ThreadComputerScope, requestId?: string): Promise<ThreadRecord> {
    const normalizedProjectId = input.projectId?.trim() || null;
    const proj = normalizedProjectId
      ? db.projects.find((p) => p.projectId === normalizedProjectId)
      : undefined;
    const activeAgentId = input.agentId ?? proj?.defaultAgentId ?? db.settings.defaultAgentId;
    const builtin = isBuiltinAgent(activeAgentId, db.customAgents);
    const desktop = !builtin && !proj && !input.agentId && !input.modelId
      ? db.settings.agentOverrides?.[activeAgentId] : undefined;
    const defaultModel = builtin ? builtinDefault(getLlmConfig(), proj)
      : proj?.defaultAgentId === activeAgentId ? proj.defaultModelId : desktop?.defaultModelId ?? null;
    const threadId = uid("thr");
    const defaultTitle = normalizedProjectId
      ? "New Thread"
      : db.settings.locale === "zh-CN"
        ? "新对话"
        : "New Chat";
    const thread: ThreadRecord = {
      threadId,
      projectId: normalizedProjectId,
      title: input.title?.trim() || defaultTitle,
      status: "idle",
      activeAgentId,
      activeModelId: input.modelId ?? defaultModel,
      reasoningEffort: builtin
        ? input.reasoningEffort ?? (input.modelId ? null : builtinDefaultEffort(getLlmConfig(), proj))
        : input.reasoningEffort ?? (proj?.defaultAgentId === activeAgentId
          ? proj.defaultReasoningEffort : desktop?.defaultReasoningEffort) ?? null,
      inferenceSpeed: builtin ? null : input.inferenceSpeed ?? null,
      executionMode: input.executionMode ?? proj?.defaultExecutionMode ?? "supervised",
      nativeSessionId: null,
      nativeSessionAgentId: null,
      historyEpoch: 1,
      pinned: false,
      archived: false,
      worktreePath: proj && !proj.ssh
        ? proj.worktreePolicy === "isolated_worktree"
          ? `/Users/dev/.ollie/worktrees/${threadId}`
          : proj.repoRootPath
        : null,
      worktreeBranch: proj && !proj.ssh
        ? proj.worktreePolicy === "isolated_worktree"
          ? `ollie/${threadId.slice(-6)}`
          : proj.defaultBranch
        : null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    if (requestId) {
      const key = "__draft__:" + (normalizedProjectId ?? "direct");
      const pending = pendingMessages.get(key)?.[0];
      if (!pending || pending.requestId !== requestId) throw new IpcCommandError("invalid_input", "Missing first submission");
      if (builtin) {
        if (!pending.input.modelId || (input.modelId && input.modelId !== pending.input.modelId)) {
          throw new IpcCommandError("invalid_input", "The queued model does not match this chat.");
        }
        thread.activeModelId = pending.input.modelId;
      }
      pendingMessages.delete(key);
      pendingMessages.set(threadId, [{
        ...pending, input: { ...pending.input, threadId }, historyEpoch: thread.historyEpoch,
        worktreePath: thread.worktreePath, worktreeBranch: thread.worktreeBranch,
      }]);
    }
    if (computerScope) db.threadComputerScopes[threadId] = clone(computerScope);
    db.threads.unshift(thread);
    db.turnsByThread[threadId] = [];
    emit({ type: "thread_updated", thread: clone(thread) });
    return clone(thread);
  },

  async updateThread(input: UpdateThreadInput): Promise<ThreadRecord> {
    const thread = db.threads.find((t) => t.threadId === input.threadId);
    if (!thread) throw new IpcCommandError("not_found", "Thread not found");
    const builtin = isBuiltinAgent(input.activeAgentId ?? thread.activeAgentId, db.customAgents);
    if (input.title !== undefined) thread.title = input.title;
    if (builtin) {
      const project = db.projects.find(p => p.projectId === thread.projectId);
      const existing = thread.activeAgentId === "ollie" && thread.activeModelId;
      thread.activeModelId = input.activeModelId ?? (existing || builtinDefault(getLlmConfig(), project));
      thread.reasoningEffort = input.reasoningEffort !== undefined ? input.reasoningEffort :
        existing === thread.activeModelId ? thread.reasoningEffort :
          input.activeModelId ? null : builtinDefaultEffort(getLlmConfig(), project);
      thread.inferenceSpeed = null;
    } else {
      if (input.activeModelId !== undefined) thread.activeModelId = input.activeModelId;
      else if (input.activeAgentId && input.activeAgentId !== thread.activeAgentId) thread.activeModelId = null;
      if (input.reasoningEffort !== undefined) thread.reasoningEffort = input.reasoningEffort;
      if (input.inferenceSpeed !== undefined) thread.inferenceSpeed = input.inferenceSpeed;
    }
    if (input.activeAgentId !== undefined) thread.activeAgentId = input.activeAgentId;
    if (input.executionMode !== undefined) thread.executionMode = input.executionMode;
    if (input.pinned !== undefined) thread.pinned = input.pinned;
    if (input.archived !== undefined) {
      thread.archived = input.archived;
      if (thread.status === "archived") thread.status = "idle";
    }
    thread.updatedAt = nowIso();
    emit({ type: "thread_updated", thread: clone(thread) });
    return clone(thread);
  },

  async deleteThread(threadId: string): Promise<void> {
    prunePreviewPrototypes(threadId, []);
    const stream = activeStreams.get(threadId);
    if (stream) {
      stream.cancelled = true;
      activeStreams.delete(threadId);
    }
    queuedReviews.delete(threadId);
    boundModels.delete(threadId);
    pendingMessages.delete(threadId);
    receipts.delete(threadId);
    db.threads = db.threads.filter((t) => t.threadId !== threadId);
    delete db.threadComputerScopes[threadId];
    delete db.turnsByThread[threadId];
    db.pendingApprovals = db.pendingApprovals.filter((a) => a.threadId !== threadId);
    db.pendingQuestions = db.pendingQuestions.filter((q) => q.threadId !== threadId);
    emit({ type: "thread_deleted", threadId });
  },

  async moveThread(
    threadId: string,
    targetProjectId: string | null,
    _keepWorkspaces = true
  ): Promise<ThreadRecord> {
    const thread = db.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new IpcCommandError("not_found", "Thread not found");
    if (
      activeStreams.has(threadId) ||
      queuedReviews.has(threadId) ||
      ["running", "awaiting_approval", "awaiting_question"].includes(thread.status)
    ) {
      throw new IpcCommandError(
        "invalid_input",
        "Wait for this conversation to finish before moving."
      );
    }
    const normalizedTarget = targetProjectId?.trim() || null;
    const targetProject = normalizedTarget
      ? db.projects.find((p) => p.projectId === normalizedTarget)
      : undefined;
    if (normalizedTarget && !targetProject) {
      throw new IpcCommandError("not_found", "Target project not found");
    }
    if (thread.projectId === normalizedTarget && !thread.archived) {
      return clone(thread);
    }

    thread.projectId = normalizedTarget;
    thread.archived = false;
    if (thread.status === "archived") thread.status = "idle";
    thread.historyEpoch += 1;
    thread.nativeSessionId = null;
    thread.nativeSessionAgentId = null;
    thread.worktreePath = null;
    thread.worktreeBranch = null;
    boundModels.delete(threadId);

    if (targetProject) {
      const effectiveCeiling = targetProject.ssh
        ? clampExecutionMode(
            targetProject.maxExecutionMode ?? "supervised",
            "supervised"
          )
        : targetProject.maxExecutionMode;
      thread.executionMode = clampExecutionMode(
        thread.executionMode,
        effectiveCeiling
      );
      if (targetProject.ssh) {
        const isCustom = db.customAgents.some(
          (a) => a.agentId === thread.activeAgentId
        );
        const remoteUnavailable =
          thread.activeAgentId !== "ollie" &&
          sshConnections.has(targetProject.ssh.identity) &&
          !previewRemoteAgents.some(
            (a) => a.agentId === thread.activeAgentId && a.installed
          );
        if (isCustom || remoteUnavailable) {
          thread.activeAgentId = targetProject.defaultAgentId;
          thread.activeModelId = targetProject.defaultModelId;
          thread.reasoningEffort = targetProject.defaultReasoningEffort;
          thread.inferenceSpeed = targetProject.defaultInferenceSpeed;
        }
      }
    }

    for (const turn of db.turnsByThread[threadId] ?? []) {
      turn.preSnapshotRef = null;
      turn.postSnapshotRef = null;
    }

    thread.updatedAt = nowIso();
    emit({ type: "thread_updated", thread: clone(thread) });
    return clone(thread);
  },

  async forkThread(threadId: string, throughSeq?: number | null, archive = false): Promise<ThreadRecord> {
    const src = db.threads.find((t) => t.threadId === threadId);
    if (!src) throw new IpcCommandError("not_found", "Thread not found");
    const ssh = requireSshOnline(src);
    const newId = uid("thr");
    const srcTurns = db.turnsByThread[threadId] ?? [];
    const copiedTurns: TurnRecord[] = srcTurns
      .filter((t) => (throughSeq != null ? t.seq <= throughSeq : true))
      .map((t) => ({
        ...clone(t), turnId: uid("turn"), threadId: newId,
        preSnapshotRef: null, postSnapshotRef: null,
      }));
    const latest = copiedTurns.at(-1);
    if (ssh && !archive) {
      const writer = [...copiedTurns].reverse().find((turn) => turn.reviewOfSeq == null);
      if (writer) {
        writer.preSnapshotRef = "refs/ollie/snapshots/" + newId + "/pre";
        writer.postSnapshotRef = "refs/ollie/snapshots/" + newId + "/post";
      }
    }
    const native = !archive && !ssh && latest && latest.seq === srcTurns.length &&
      reviewerForTurn(latest) && src.nativeSessionId &&
      src.nativeSessionAgentId === latest.agentId && src.activeAgentId === latest.agentId;
    const base = `${src.title} (${archive ? "Before rollback" : "Fork"} #${latest?.seq ?? 0})`;
    const titles = new Set(db.threads.filter((t) => t.projectId === src.projectId).map((t) => t.title));
    let title = base;
    for (let copy = 2; titles.has(title); copy++) title = `${base} · ${copy}`;
    const hasProject = !archive && src.projectId !== null;
    const forked: ThreadRecord = {
      ...clone(src),
      threadId: newId,
      executionMode: src.executionMode === "auto" ? "supervised" : src.executionMode,
      title,
      status: "idle",
      pinned: false,
      archived: archive,
      historyEpoch: src.historyEpoch + 1,
      nativeSessionId: native ? uid("sess") : null,
      nativeSessionAgentId: native ? src.activeAgentId : null,
      worktreeBranch: hasProject ? `ollie/fork-${newId.slice(-5)}` : null,
      worktreePath: ssh && !archive ? `/home/lin/.ollie/worktrees/${newId}` : hasProject ? `/Users/dev/.ollie/worktrees/${newId}` : null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    updateTokenTotals(forked, copiedTurns);
    if (native) boundModels.set(newId, boundModels.get(threadId) ?? null);
    const sourceScope = db.threadComputerScopes[threadId];
    if (sourceScope) {
      db.threadComputerScopes[newId] =
        sourceScope.mode === "locked_window" ? { mode: "paused" } : clone(sourceScope);
    }
    db.threads.unshift(forked);
    db.turnsByThread[newId] = copiedTurns;
    forkPreviewPrototypes(threadId, srcTurns, copiedTurns);
    emit({ type: "thread_updated", thread: clone(forked) });
    return clone(forked);
  },

  async listTurns(threadId: string): Promise<TurnRecord[]> {
    return clone(db.turnsByThread[threadId] ?? []);
  },

  async threadUsage(threadId: string): Promise<ThreadUsage> {
    const thread = db.threads.find((th) => th.threadId === threadId);
    if (!thread) throw new IpcCommandError("not_found", "Thread not found");
    let finishedTurns = 0;
    let pricedTurns = 0;
    let totalCostUsd = 0;
    let writer: TurnRecord | undefined;
    for (const turn of db.turnsByThread[threadId] ?? []) {
      if (turn.status === "running" || turn.status === "pending") continue;
      finishedTurns++;
      if (turn.reviewOfSeq == null) writer = turn;
      const cost = turn.usage?.totalCostUsd;
      if (cost != null && Number.isFinite(cost)) {
        pricedTurns++;
        totalCostUsd += cost;
      }
    }
    const native = thread.nativeSessionId && thread.nativeSessionAgentId === thread.activeAgentId;
    const builtin = isBuiltinAgent(thread.activeAgentId, db.customAgents);
    const context = (builtin || native) &&
      writer?.agentId === thread.activeAgentId && writer.status === "completed" &&
      (thread.activeModelId ? thread.activeModelId === writer.modelId : boundModels.get(threadId) === null) &&
      writer.usage && (writer.usage.inputTokens > 0 || writer.usage.cacheReadTokens > 0)
      ? {
        modelId: writer.modelId, inputTokens: writer.usage.inputTokens, cacheReadTokens: writer.usage.cacheReadTokens,
        // Preview sends no network requests and simulates an unabridged exchange.
        ...(builtin && { builtin: {
          estimated: true, historyTurns: finishedTurns - 1, compactedTurns: 0, omittedTurns: 0, compactedSteps: 0, canContinue: false,
        } }),
      }
      : null;
    return { finishedTurns, pricedTurns, totalCostUsd: pricedTurns ? totalCostUsd : null, context };
  },

  async listTurnsPage(
    threadId: string,
    beforeSeq: number | null,
    limit: number
  ): Promise<TurnRecord[]> {
    const turns = db.turnsByThread[threadId] ?? [];
    const end = beforeSeq == null ? turns.length : Math.min(turns.length, beforeSeq - 1);
    return clone(turns.slice(Math.max(0, end - limit), end));
  },

  async getThreadTrajectoryPage(threadId: string, beforeSeq: number | null, limit = 40, query = "", onlyErrors = false): Promise<import("./types").ThreadTrajectoryPage> {
    const all = await previewBackend.getThreadTrajectory(threadId);
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const eligible = all.turns.filter((turn) => {
      if (beforeSeq !== null && turn.seq >= beforeSeq) return false;
      if (onlyErrors && turn.status !== "failed" && !turn.toolCalls.some((call) => call.status === "failed" || call.status === "denied")) return false;
      const text = (JSON.stringify(turn) + " user 用户 assistant 助手 model 模型 tool 工具 context 上下文 system 系统").toLowerCase();
      return terms.every((term) => text.includes(term));
    });
    return {
      ...all,
      turns: eligible.slice(-Math.max(1, Math.min(100, limit))),
      hasMore: eligible.length > Math.max(1, Math.min(100, limit)),
      historyEpoch: db.threads.find((thread) => thread.threadId === threadId)?.historyEpoch ?? 0,
    };
  },

  async getThreadTrajectory(threadId: string): Promise<import("./types").ThreadTrajectoryResponse> {
    const turns = db.turnsByThread[threadId] ?? [];
    const thread = db.threads.find((t) => t.threadId === threadId);
    const project = thread?.projectId
      ? db.projects.find((p) => p.projectId === thread.projectId)
      : undefined;
    let activeDurationMs = 0;
    let callCount = 0;
    let subCallCount = 0;
    let modelSteps = 0;
    let errorCount = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;

    const trajTurns: import("./types").TrajectoryTurn[] = turns.map((turn, idx) => {
      const prev = idx > 0 ? turns[idx - 1] : null;
      const steps: import("./types").TrajectoryStep[] = [];
      if (turn.seq === 1 && project?.systemPrompt?.trim()) {
        steps.push({
          kind: "system",
          id: `${turn.turnId}:sys:init`,
          event: "initial_prompt",
          summary: "初始系统提示词",
          detail: project.systemPrompt,
          timestamp: turn.startedAt,
        });
      }
      if (prev && prev.executionMode !== turn.executionMode) {
        steps.push({
          kind: "context",
          id: `${turn.turnId}:ctx:policy`,
          event: "policy_changed",
          summary: `The user changed the execution mode from "${prev.executionMode}" to "${turn.executionMode}".`,
          timestamp: turn.startedAt,
        });
      }
      if (prev && (prev.agentId !== turn.agentId || (prev.modelId ?? "") !== (turn.modelId ?? ""))) {
        steps.push({
          kind: "context",
          id: `${turn.turnId}:ctx:model`,
          event: "model_changed",
          summary: `[model changed: previous turns used ${prev.agentId}/${prev.modelId ?? "default"}; this turn continues with ${turn.agentId}/${turn.modelId ?? "default"}]`,
          timestamp: turn.startedAt,
        });
      }
      if (turn.prompt || turn.attachments.length > 0) {
        steps.push({ kind: "user", id: `${turn.turnId}:usr`, timestamp: turn.startedAt });
      }
      for (let i = 0; i < turn.steeringNotes.length; i++) {
        steps.push({
          kind: "context",
          id: `${turn.turnId}:ctx:steer:${i}`,
          event: "steering",
          summary: `[steering] ${turn.steeringNotes[i]}`,
          detail: turn.steeringNotes[i],
          timestamp: turn.startedAt,
        });
      }
      if (turn.reasoningText.trim()) {
        steps.push({
          kind: "assistant",
          id: `${turn.turnId}:ast:r`,
          phase: "reasoning",
          text: turn.reasoningText,
          startedAt: turn.startedAt,
          completedAt: turn.completedAt,
        });
        modelSteps += 1;
      }
      for (const call of turn.toolCalls) {
        steps.push({ kind: "tool", callId: call.callId });
        if (call.parentCallId) subCallCount += 1;
        else callCount += 1;
        if (call.status === "failed" || call.status === "denied") errorCount += 1;
      }
      if (turn.assistantText.trim()) {
        steps.push({
          kind: "assistant",
          id: `${turn.turnId}:ast:t`,
          phase: "text",
          text: turn.assistantText,
          startedAt: turn.startedAt,
          completedAt: turn.completedAt,
        });
        modelSteps += 1;
      }
      if (turn.status === "failed") errorCount += 1;
      if (turn.completedAt) {
        const diff = Date.parse(turn.completedAt) - Date.parse(turn.startedAt);
        if (Number.isFinite(diff) && diff > 0) activeDurationMs += diff;
      }
      if (turn.usage) {
        totalInputTokens += turn.usage.inputTokens;
        totalOutputTokens += turn.usage.outputTokens;
        totalCacheReadTokens += turn.usage.cacheReadTokens;
      }
      return {
        turnId: turn.turnId,
        seq: turn.seq,
        agentId: turn.agentId,
        modelId: turn.modelId,
        reasoningEffort: turn.reasoningEffort,
        executionMode: turn.executionMode,
        status: turn.status,
        errorMessage: turn.errorMessage,
        prompt: turn.prompt,
        attachments: clone(turn.attachments),
        steeringNotes: clone(turn.steeringNotes),
        toolCalls: clone(turn.toolCalls),
        usage: clone(turn.usage),
        contextMode: turn.contextMode,
        reviewOfSeq: turn.reviewOfSeq,
        handoffFromAgentId: turn.handoffFromAgentId,
        hasSnapshot: !!(turn.preSnapshotRef && turn.postSnapshotRef),
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        steps,
      };
    });

    return {
      threadId,
      summary: {
        activeDurationMs,
        turnCount: trajTurns.length,
        callCount,
        subCallCount,
        modelSteps,
        errorCount,
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
      },
      turns: trajTurns,
    };
  },

  async listSnapshotSeqs(threadId: string): Promise<number[]> {
    return (db.turnsByThread[threadId] ?? [])
      .filter((turn) => turn.preSnapshotRef && turn.postSnapshotRef)
      .map((turn) => turn.seq);
  },

  async reviewTurn(threadId: string, turnSeq: number): Promise<TurnRecord> {
    const source = db.turnsByThread[threadId]?.find((turn) => turn.seq === turnSeq);
    const reviewer = source && reviewerForTurn(source);
    if (!source || !reviewer) throw new IpcCommandError("invalid_input", "Turn cannot be reviewed");
    return previewBackend.sendMessage({
      threadId,
      agentId: reviewer,
      prompt: `Review #${turnSeq}`,
      executionMode: "plan",
    }, source);
  },

  async sendMessage(input: SendMessageInput, source?: TurnRecord, queued = false): Promise<TurnRecord> {
    const thread = db.threads.find((t) => t.threadId === input.threadId);
    if (!thread) throw new IpcCommandError("not_found", "Thread not found");
    if (activeStreams.has(thread.threadId) || queuedReviews.has(thread.threadId)) {
      throw new IpcCommandError("invalid_input", "Thread is busy");
    }
    let existing = db.turnsByThread[thread.threadId] ?? [];
    let editTarget: TurnRecord | undefined;
    if (input.editFromSeq != null) {
      if (input.editFromSeq < 1) {
        throw new IpcCommandError("invalid_input", "Invalid turn sequence to re-edit");
      }
      editTarget = existing.find((t) => t.seq === input.editFromSeq);
      if (!editTarget) {
        throw new IpcCommandError("invalid_input", `turn #${input.editFromSeq} not found`);
      }
      if (editTarget.reviewOfSeq != null) {
        throw new IpcCommandError("invalid_input", "Cannot re-edit a peer review turn");
      }
    }
    const agentId = input.agentId ?? thread.activeAgentId;
    const builtin = isBuiltinAgent(agentId, db.customAgents);
    const project = db.projects.find(p => p.projectId === thread.projectId);
    const execute = builtin && input.projectReadVersion === PROJECT_EXECUTION_VERSION;
    let builtinModelTools = false;
    if (!builtin && (input.toolGrants?.length || input.ollieSkill)) throw new IpcCommandError("invalid_input", "Expected an Ollie message.");
    if (builtin) {
      if (input.ollieSkill) {
        const { listOllieContext } = await import("./ollieContext.ts");
        const items = await listOllieContext(thread.projectId, false);
        if (!items.some(item => item.id === input.ollieSkill?.id && item.skillName === input.ollieSkill?.name)) {
          throw new IpcCommandError("invalid_input", "技能已删除或变更，请重新选择。 / Skill changed or was deleted. Select it again.");
        }
      }
      const config = getLlmConfig();
      const selected = thread.activeAgentId === agentId ? thread.activeModelId : null;
      const modelId = input.modelId ?? selected ?? builtinDefault(config, project);
      const target = findBuiltinModel(config, modelId);
      if (!target) throw new IpcCommandError("invalid_input", "Select an available model before sending.");
      builtinModelTools = target.model.tools;
      const reasoningEffort = input.reasoningEffort !== undefined ? input.reasoningEffort :
        selected === modelId ? thread.reasoningEffort : !input.modelId ? builtinDefaultEffort(config, project) : null;
      if (input.inferenceSpeed || input.autoReview ||
          !executionGrantMatches(input, selected, clampExecutionMode(thread.executionMode, project?.maxExecutionMode)) ||
          !toolsAvailable(input, db.settings, target.model.tools, project?.ssh) ||
          toolStateIssue(input.toolGrants, previewChrome, db.threadComputerScopes[thread.threadId]) ||
          builtinInputIssue(target, input.attachments, reasoningEffort) ||
          (input.allowProjectRead && (!project || !target.model.tools))) {
        throw new IpcCommandError("invalid_input", "Unsupported Ollie operation.");
      }
      input = { ...input, modelId, reasoningEffort, inferenceSpeed: null };
    }
    const remote = requireSshOnline(thread);
    if (remote) {
      if (!builtin && (!previewRemoteAgents.some((a) => a.agentId === agentId) ||
          !["plan", "supervised"].includes(input.executionMode ?? thread.executionMode))) {
        throw new IpcCommandError("invalid_input", "Remote projects require a remote agent in Plan or Supervised mode");
      }
      if (input.autoReview && !reviewerFor(agentId)) throw new IpcCommandError("invalid_input", "No peer reviewer");
      thread.worktreePath = "/home/lin/.ollie/worktrees/" + thread.threadId;
      thread.worktreeBranch = "ollie/" + thread.threadId;
    }
    if (editTarget) {
      existing = existing.filter((t) => t.seq < editTarget!.seq);
      db.turnsByThread[thread.threadId] = existing;
      prunePreviewPrototypes(thread.threadId, existing);
      thread.historyEpoch += 1;
      thread.nativeSessionId = null;
      thread.nativeSessionAgentId = null;
      updateTokenTotals(thread, existing);
    }
    const nextSeq = editTarget ? editTarget.seq : existing.length + 1;
    const contextMode = !source && !builtin && thread.nativeSessionId && thread.nativeSessionAgentId === agentId
      ? "native_resume" : "replay_folded";

    const isDirect = thread.projectId === null;
    if (
      nextSeq === 1 &&
      (thread.title === "New Thread" ||
        thread.title === "New Chat" ||
        thread.title === "新对话" ||
        (editTarget && thread.title === editTarget.prompt.slice(0, 48)))
    ) {
      thread.title = input.prompt.slice(0, 48) || input.attachments?.[0]?.name || thread.title;
    }
    if (!source) {
      if (agentId !== thread.activeAgentId) thread.activeModelId = null;
      thread.activeAgentId = agentId;
      if (input.modelId !== undefined) thread.activeModelId = input.modelId;
      if (input.reasoningEffort !== undefined) thread.reasoningEffort = input.reasoningEffort;
      if (input.inferenceSpeed !== undefined) thread.inferenceSpeed = input.inferenceSpeed;
      if (input.executionMode !== undefined && !(queued && thread.executionMode === "auto")) {
        thread.executionMode = input.executionMode;
      }
    }
    thread.status = "running";
    thread.updatedAt = nowIso();

    const selectedModel = thread.activeModelId;
    const turn: TurnRecord = {
      turnId: uid("turn"),
      threadId: thread.threadId,
      seq: nextSeq,
      agentId,
      reviewOfSeq: source?.seq ?? null,
      handoffFromAgentId: source?.agentId ?? handoffFrom(existing, agentId),
      modelId: source ? null : thread.activeModelId,
      reasoningEffort: source ? null : thread.reasoningEffort,
      inferenceSpeed: source ? null : thread.inferenceSpeed,
      executionMode: input.executionMode ?? thread.executionMode,
      prompt: input.prompt,
      attachments: input.attachments ?? [],
      steeringNotes: [],
      assistantText: "",
      reasoningText: "",
      toolCalls: [],
      planItems: [],
      status: "running",
      errorMessage: null,
      preSnapshotRef:
        source || isDirect || (builtin && !(execute && project?.isGitRepo))
          ? null
          : `refs/ollie/snapshots/t${nextSeq}-pre-${Math.random().toString(16).slice(2, 6)}`,
      postSnapshotRef: null,
      footprint: null,
      usage: null,
      contextMode,
      startedAt: nowIso(),
      completedAt: null,
    };

    existing.push(turn);
    db.turnsByThread[thread.threadId] = existing;
    emit({ type: "thread_updated", thread: clone(thread) });
    emit({ type: "turn_started", turn: clone(turn) });

    // Simulate realistic streaming with reasoning + tool call + plan + markdown tokens
    const streamToken: PreviewStream = { cancelled: false, turnId: turn.turnId, autoReview: input.autoReview, paused: false };
    activeStreams.set(thread.threadId, streamToken);

    if (builtin && /\b(plan|todo|checklist)\b|计划|待办|分步/i.test(input.prompt)) {
      previewPlan(turn, db.settings.locale === "zh-CN"
        ? ["整理需求", "逐项分析", "汇总结果"] : ["Identify goals", "Review each item", "Summarize results"]);
    }
    const prototypeRequest = builtin && builtinModelTools && !isImplementationPrompt(input.prompt) && (requestsPrototype(input.prompt) ||
      (previewPrototypes(thread.threadId, existing).length > 0 && /修改|调整|改成|update|change|modify/i.test(input.prompt)));
    const external = builtin && !prototypeRequest
      ? previewTool(input, turn.executionMode, db.threadComputerScopes[thread.threadId], builtinModelTools)
      : null;
    // Project tools are available throughout the session. Simulate a write
    // request only for action prompts, so a simple question stays read-only.
    const actionPrompt = /\b(edit|write|create|delete|fix|implement|run|test|change|modify|update)\b|编辑|修改|新建|创建|删除|修复|实现|运行|执行|测试|更新/i.test(input.prompt);
    const simulatedGate = !prototypeRequest && (!!external || (execute && actionPrompt)) && turn.executionMode !== "auto";
    if (simulatedGate || (remote && !builtin && turn.executionMode === "supervised")) {
      const command = !external && simulatedGate && turn.executionMode === "accept_edits";
      const workspaceRoot = thread.worktreePath ?? project?.repoRootPath;
      const path = "tests/health.test.ts";
      const approval: ApprovalRequest = {
        approvalId: uid("appr"), shortCode: simulatedGate ? "PREVIEW" : "SSH", threadId: thread.threadId, turnId: turn.turnId,
        toolName: external?.toolName ?? (command ? "run_command" : simulatedGate ? "create_file" : "apply_patch"),
        agentId, riskLevel: command || (external && external.detail.category !== "web") ? "high" : "medium", status: "pending",
        targetSummary: external?.target ?? (command ? "npm test" : "tests/health.test.ts · GET /health → 200"),
        detail: toJsonValue(external ? external.detail : command ? { ollieAction: "shell", workspaceRoot, cwd: ".", command: "npm test", timeoutMs: 30000 }
          : simulatedGate ? { ollieAction: "edit", workspaceRoot, path, diff: previewHealthPatch }
          : { cwd: thread.worktreePath, path }),
        createdAt: nowIso(), decidedAt: null,
      };
      if (simulatedGate) {
        const toolCall: TurnRecord["toolCalls"][number] = {
          callId: uid("call"), name: approval.toolName, status: "running",
          kind: external ? external.detail.category === "web" ? "web" : "mcp" : command ? "shell" : "edit",
          inputSummary: approval.targetSummary, outputPreview: "", startedAt: nowIso(), completedAt: null,
        };
        turn.toolCalls.push(toolCall);
        emit({ type: "tool_call_updated", threadId: thread.threadId, turnId: turn.turnId, toolCall: clone(toolCall) });
      }
      thread.status = "awaiting_approval";
      db.pendingApprovals.push(approval);
      emit({ type: "thread_updated", thread: clone(thread) });
      emit({ type: "approval_requested", approval: clone(approval) });
      return clone(turn);
    }

    const reasoningChunks = builtin ? [] : source
      ? [
          "Reviewing the provided response and patch without tools or workspace access.",
        ]
      : isDirect
        ? [
            "Preparing direct chat response in isolated scratch session…\n",
            `Selected ${agentId} (${turn.modelId ?? "default"}) in ${turn.executionMode} mode.`,
          ]
        : [
            "Inspecting worktree state and repository symbols…\n",
            `Selected ${agentId} (${turn.modelId ?? "default"}) in ${turn.executionMode} mode.\n`,
            "Planning minimal, well-typed edits with snapshot protection.",
          ];

    const responseText = prototypeRequest
      ? db.settings.locale === "zh-CN"
        ? "已生成交互原型。可以体验配对确认、管理权限，以及手机端的会话和审批场景。全部为本地模拟，未联系模型服务或真实设备。"
        : "Created an interactive prototype. Try pairing, permissions, and the phone conversation/approval scenes. This is a local fixture; no model service or real device was contacted."
      : builtin
      ? db.settings.locale === "zh-CN"
        ? "这是 Ollie Agent 的浏览器预览。消息已绑定所选模型。此回复为模拟生成，未联系服务商，也未读取项目。"
        : "This is the Ollie Agent browser preview. Your message is bound to the selected model. This reply is simulated. No provider was contacted and no project files were read."
      : source
      ? `**Preview review of #${source.seq}**\n\nCheck error propagation and add a cancellation regression test. No files were modified.`
      : isDirect
        ? `Direct chat reply for **"${input.prompt.slice(0, 80)}"** using \`${agentId}\`.\n\n` +
          "### Notes\n" +
          "- Running in standalone **Direct Chat** mode (no bound Git project).\n" +
          "- Full conversation history, branching (Fork), Revert, and agent handoff remain available.\n"
        : `Completed analysis for **"${input.prompt.slice(0, 80)}"** using \`${agentId}\`.\n\n` +
          "### Summary of Proposed Changes\n" +
          "1. Verified worktree isolation and created pre-turn hidden snapshot.\n" +
          "2. Scanned affected modules with zero breaking IPC changes.\n" +
          "3. Ready to apply or verify in the Diff tab.\n\n" +
          "```ts\nexport const previewStreaming = {\n" +
          `  agent: "${agentId}",\n` +
          `  mode: "${turn.executionMode}",\n` +
          `  contextMode: "${contextMode}",\n` +
          "  fpsTarget: 60,\n" +
          "};\n```\n";

    void (async () => {
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const waitWhilePaused = () => new Promise<void>(resume => { streamToken.resume = resume; });
      let metadataEmitted = false;
      for (const rc of reasoningChunks) {
        if (streamToken.cancelled) return;
        turn.reasoningText += rc;
        emit({
          type: "turn_delta",
          threadId: thread.threadId,
          turnId: turn.turnId,
          textDelta: null,
          reasoningDelta: rc,
        });
        await sleep(110);
        if (!remote && !metadataEmitted && !streamToken.cancelled) {
          metadataEmitted = true;
          const doc = db.doctorItems.find((d) => d.agentId === agentId);
          const needsModel = !turn.modelId;
          const needsEffort = !turn.reasoningEffort && Boolean(doc?.supportedEfforts.length);
          const needsSpeed = !turn.inferenceSpeed && Boolean(doc?.supportedSpeeds?.length);
          if (needsModel || needsEffort || needsSpeed) {
            const resolvedModel =
              turn.modelId ??
              doc?.models.find((m) => m.isDefault)?.id ??
              doc?.models[0]?.id ??
              null;
            const resolvedEffort =
              turn.reasoningEffort ??
              doc?.supportedEfforts[1] ??
              doc?.supportedEfforts[0] ??
              null;
            const resolvedSpeed =
              turn.inferenceSpeed ??
              (doc?.supportedSpeeds?.length ? "standard" : null);
            if (
              resolvedModel !== null &&
              resolvedModel !== (turn.modelId ?? null) &&
              turn.requestedModelId === undefined
            ) {
              turn.requestedModelId = turn.modelId ?? null;
            }
            turn.modelId = resolvedModel;
            turn.reasoningEffort = resolvedEffort;
            turn.inferenceSpeed = resolvedSpeed;
            emit({
              type: "turn_metadata_updated",
              threadId: thread.threadId,
              turnId: turn.turnId,
              modelId: resolvedModel,
              reasoningEffort: resolvedEffort,
              inferenceSpeed: resolvedSpeed,
            });
          }
        }
      }

      if (streamToken.cancelled) return;
      if (!prototypeRequest && (external || (!source && !isDirect && (!builtin || input.allowProjectRead)))) {
        const toolCall: TurnRecord["toolCalls"][number] = {
          callId: uid("tc"),
          name: external?.toolName ?? (builtin ? "read_file" : "search_workspace"),
          kind: external ? external.detail.category === "web" ? "web" : "mcp" : builtin ? "read" : "search",
          inputSummary: external?.target ?? (builtin ? "README.md · 1–8" : `rg --files "${input.prompt.slice(0, 28)}"`),
          outputPreview: external ? "Preview · allowed" : builtin ? "Preview only. No project files were read." : "Found 4 relevant files in src/ and crates/.",
          status: "running",
          startedAt: nowIso(),
          completedAt: null,
        };
        turn.toolCalls.push(toolCall);
        emit({
          type: "tool_call_updated",
          threadId: thread.threadId,
          turnId: turn.turnId,
          toolCall: clone(toolCall),
        });
        if (!builtin) emit({
          type: "plan_updated",
          threadId: thread.threadId,
          turnId: turn.turnId,
          planItems: [
            { id: "s1", title: "Analyze prompt & workspace context", status: "completed" },
            { id: "s2", title: "Draft verified implementation response", status: "in_progress" },
          ],
        });
        await sleep(220);

        while (streamToken.paused && !streamToken.cancelled) await waitWhilePaused();
        if (streamToken.cancelled) return;
        toolCall.status = "completed";
        toolCall.completedAt = nowIso();
        emit({
          type: "tool_call_updated",
          threadId: thread.threadId,
          turnId: turn.turnId,
          toolCall: clone(toolCall),
        });
      }

      while (builtin && turn.planItems.some(item => item.status !== "completed")) {
        await sleep(1800);
        while (streamToken.paused && !streamToken.cancelled) await waitWhilePaused();
        if (streamToken.cancelled) return;
        const current = turn.planItems.find(item => item.status === "in_progress");
        if (current) current.status = "completed";
        previewPlan(turn, turn.planItems.map(item => item.title));
      }
      for (let i = 0; i < responseText.length; i += 10) {
        while (streamToken.paused && !streamToken.cancelled) await waitWhilePaused();
        if (streamToken.cancelled) return;
        const slice = responseText.slice(i, i + 10);
        turn.assistantText += slice;
        emit({
          type: "turn_delta",
          threadId: thread.threadId,
          turnId: turn.turnId,
          reasoningDelta: null,
          textDelta: slice,
        });
        await sleep(24);
      }

      while (streamToken.paused && !streamToken.cancelled) await waitWhilePaused();
      if (streamToken.cancelled) return;
      if (prototypeRequest) {
        const saved = publishPreviewPrototype(turn, existing);
        const toolCall: TurnRecord["toolCalls"][number] = {
          callId: uid("tc"), name: "publish_prototype", kind: "other", inputSummary: saved.title,
          outputPreview: `Saved interactive prototype v${saved.version} · mock data`,
          status: "completed", startedAt: nowIso(), completedAt: nowIso(),
        };
        turn.toolCalls.push(toolCall);
        emit({ type: "tool_call_updated", threadId: turn.threadId, turnId: turn.turnId, toolCall: clone(toolCall) });
      }
      if (!builtin) turn.planItems = source || isDirect ? [] : [
        { id: "s1", title: "Analyze prompt & workspace context", status: "completed" },
        { id: "s2", title: "Draft verified implementation response", status: "completed" },
      ];
      turn.status = "completed";
      delete turn.requestedModelId;
      turn.completedAt = nowIso();
      turn.postSnapshotRef =
        !turn.preSnapshotRef
          ? null
          : `refs/ollie/snapshots/t${nextSeq}-post-${Math.random().toString(16).slice(2, 6)}`;
      turn.usage = {
        inputTokens: 1840,
        outputTokens: 420,
        cacheReadTokens: 600,
        cacheWriteTokens: 0,
        totalCostUsd: 0.0046,
      };
      thread.status = "idle";
      if (builtin) {
        thread.nativeSessionAgentId = thread.nativeSessionId = null;
        boundModels.delete(thread.threadId);
      } else if (!source) {
        thread.nativeSessionAgentId = agentId;
        thread.nativeSessionId = contextMode === "native_resume" ? thread.nativeSessionId : uid("sess");
        boundModels.set(thread.threadId, selectedModel);
      }
      thread.totalInputTokens += turn.usage.inputTokens;
      thread.totalOutputTokens += turn.usage.outputTokens;
      thread.updatedAt = nowIso();

      activeStreams.delete(thread.threadId);
      if (input.autoReview && !source) queuePeerReview(thread.threadId, nextSeq, agentId);
      emit({ type: "turn_finished", turn: clone(turn) });
      emit({ type: "thread_updated", thread: clone(thread) });
    })();

    return clone(turn);
  },

  async getOlliePaused(threadId: string, turnId: string): Promise<boolean> {
    const stream = activeStreams.get(threadId);
    return stream?.turnId === turnId && stream.paused;
  },

  async setOlliePaused(threadId: string, turnId: string, paused: boolean): Promise<void> {
    const stream = activeOllieStream(threadId, turnId);
    stream.paused = paused;
    emit({ type: "ollie_pause_changed", threadId, turnId, paused });
    if (!paused) {
      const resume = stream.resume;
      stream.resume = undefined;
      resume?.();
    }
  },

  async steerTurn(threadId: string, note: string, turnId?: string): Promise<void> {
    const turns = db.turnsByThread[threadId] ?? [];
    const active = turns[turns.length - 1];
    if (active?.reviewOfSeq != null) throw new IpcCommandError("invalid_input", "Review is read-only");
    if (requireSshOnline(db.threads.find((t) => t.threadId === threadId)) &&
        (!active || !supportsSshSteering(active.agentId))) throw new IpcCommandError("invalid_input", "Agent cannot be steered");
    if (!active || active.status !== "running" || !note.trim()) throw new IpcCommandError("invalid_input", "No active turn or empty note");
    if (isBuiltinAgent(active.agentId, db.customAgents)) {
      activeOllieStream(threadId, turnId);
      const encoder = new TextEncoder();
      const bytes = encoder.encode(note.trim()).length;
      if (note.includes("\0") || bytes > STEER_BYTES || encoder.encode(active.steeringNotes.join("")).length + bytes > 16384) {
        throw new IpcCommandError("invalid_input", "Shorten the instruction or send a new message.");
      }
      if (db.pendingApprovals.some(item => item.turnId === turnId)) throw new IpcCommandError("invalid_input", "Resolve the pending approval first.");
      const steps = previewRevision(note.trim());
      if (steps.length) previewPlan(active, steps);
    }
    active.steeringNotes.push(note.trim());
  },

  async cancelTurn(threadId: string): Promise<void> {
    const turnSeq = queuedReviews.get(threadId);
    if (turnSeq != null) {
      queuedReviews.delete(threadId);
      emit({ type: "review_skipped", threadId, turnSeq, reason: "Cancelled", code: "cancelled" });
      return;
    }
    const stream = activeStreams.get(threadId);
    if (stream) {
      stream.cancelled = true;
      activeStreams.delete(threadId);
    }
    for (const approval of db.pendingApprovals.filter((item) => item.threadId === threadId)) {
      db.pendingApprovals = db.pendingApprovals.filter((item) => item !== approval);
      emit({ type: "approval_resolved", approval: { ...approval, status: "expired", decidedAt: nowIso() } });
    }
    for (const question of db.pendingQuestions.filter((item) => item.threadId === threadId)) {
      db.pendingQuestions = db.pendingQuestions.filter((item) => item !== question);
      emit({ type: "question_resolved", question: { ...question, status: "cancelled", answeredAt: nowIso() } });
    }
    const turns = db.turnsByThread[threadId] ?? [];
    const active = turns[turns.length - 1];
    if (active && active.status === "running") {
      active.status = "cancelled";
      active.completedAt = nowIso();
      for (const toolCall of active.toolCalls) {
        if (toolCall.status !== "running") continue;
        toolCall.status = "failed";
        toolCall.completedAt = active.completedAt;
        toolCall.outputPreview = db.settings.locale === "zh-CN" ? "已取消" : "Cancelled";
        emit({ type: "tool_call_updated", threadId, turnId: active.turnId, toolCall: clone(toolCall) });
      }
      emit({ type: "turn_finished", turn: clone(active) });
    }
    const thread = db.threads.find((t) => t.threadId === threadId);
    if (thread) {
      thread.status = "idle";
      thread.updatedAt = nowIso();
      emit({ type: "thread_updated", thread: clone(thread) });
    }
  },

  async stageAttachment(sourcePath: string): Promise<AttachmentRef> {
    const parts = sourcePath.split(/[\\/]/);
    const name = parts[parts.length - 1] || "attachment.txt";
    return {
      attachmentId: uid("att"),
      name,
      mimeType: /\.png$/i.test(name) ? "image/png" : /\.jpe?g$/i.test(name) ? "image/jpeg" :
        /\.webp$/i.test(name) ? "image/webp" : name.endsWith(".wav") ? "audio/wav" : documentMime(name) ?? "text/plain",
      path: sourcePath,
      sizeBytes: 4096,
    };
  },

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
    _reason?: string | null
  ): Promise<ApprovalRequest> {
    const idx = db.pendingApprovals.findIndex((a) => a.approvalId === approvalId);
    if (idx === -1) throw new IpcCommandError("invalid_input", "Approval not found");
    const target = db.pendingApprovals[idx]!;
    const thread = db.threads.find((t) => t.threadId === target.threadId);
    const ssh = previewSsh(thread);
    const isBuiltinApproval = target.agentId === "ollie";
    if (
      ssh &&
      (decision === "allow_always" ||
        (!isBuiltinApproval && (decision === "allow_turn" || decision === "allow_session")) ||
        !sshConnections.has(ssh.identity))
    ) {
      throw new IpcCommandError("invalid_input", "Only a connected SSH session can grant a one-time approval");
    }
    const project = db.projects.find((p) => p.projectId === thread?.projectId);
    const { action, canAllow, canAllowTurn, canAllowSession, canRemember } = approvalChoices(target, thread, project);
    const active = db.turnsByThread[target.threadId]?.find((turn) => turn.turnId === target.turnId);
    if (
      (decision === "allow_always" && !canRemember) ||
      (decision === "allow_turn" && !canAllowTurn) ||
      (decision === "allow_session" && (!canAllowSession || active?.status !== "running" ||
        active.executionMode === "plan" || active.reviewOfSeq != null || active.agentId !== target.agentId)) ||
      (decision === "allow" && !canAllow)
    ) {
      throw new IpcCommandError("invalid_input", "The CLI did not offer that permission scope");
    }
    if (decision === "allow_session" && thread) {
      thread.executionMode = "auto";
      thread.updatedAt = nowIso();
      emit({ type: "thread_updated", thread: clone(thread) });
    }
    const approved = decision !== "deny";
    target.status = approved ? "allowed" : "denied";
    target.decidedAt = nowIso();
    db.pendingApprovals.splice(idx, 1);
    emit({ type: "approval_resolved", approval: clone(target) });

    if (decision === "allow_turn" || decision === "allow_session") {
      for (let i = db.pendingApprovals.length - 1; i >= 0; i--) {
        const sibling = db.pendingApprovals[i]!;
        if (sibling.threadId !== target.threadId || sibling.turnId !== target.turnId) continue;
        const choices = approvalChoices(sibling);
        if (choices.canAllowTurn || (decision === "allow_session" && choices.profile)) {
          sibling.status = "allowed";
          sibling.decidedAt = nowIso();
          db.pendingApprovals.splice(i, 1);
          emit({ type: "approval_resolved", approval: clone(sibling) });
        }
      }
    }

    // An approved step stays pending while paused. Resuming the same
    // stream completes it once. Cancelling removes the stream instead.
    const stream = activeStreams.get(target.threadId);
    const finish = () => {
      // Complete running turn in preview when resolved
      const turns = db.turnsByThread[target.threadId] ?? [];
      const turn = turns.find((t) => t.turnId === target.turnId);
      if (turn && turn.status === "running") {
        const skipped = action && approved && turn.steeringNotes.length > 0;
        for (const tc of turn.toolCalls) {
          if (tc.status === "running") {
            tc.status = decision === "deny" ? "denied" : skipped ? "failed" : "completed";
            tc.outputPreview = skipped ? "Skipped after user instruction." :
              action ? (decision === "deny" ? "Preview · denied" : "Preview · allowed") : decision === "deny"
                ? "Denied by user via Fail-Closed approval gate."
                : "test result: ok. 42 passed; 0 failed.\n✓ built in 1.18s";
            tc.completedAt = nowIso();
          }
        }
        turn.status = "completed";
        turn.completedAt = nowIso();
        turn.postSnapshotRef = action && !turn.preSnapshotRef ? null : `refs/ollie/snapshots/t${turn.seq}-post-9e12`;
        if (action || ssh) {
          if (activeStreams.get(target.threadId)?.autoReview) queuePeerReview(target.threadId, turn.seq, turn.agentId);
          activeStreams.delete(target.threadId);
          turn.footprint = {
            filesRead: [], filesModified: !skipped && approved && (!action || action.kind === "edit") ? ["tests/health.test.ts"] : [],
            commandsRun: !skipped && approved && action?.kind === "shell" ? [action.command] : [], summary: "Preview",
          };
        }
        turn.assistantText +=
          action?.kind === "external" ? db.settings.locale === "zh-CN"
            ? "模拟审批已结束。预览模式不会联网、操控设备或调用外部服务。"
            : "Simulated approval complete. Preview does not access the web, control devices or call external services."
            : action ? db.settings.locale === "zh-CN" ? "浏览器模拟审批已结束。未联系服务商、修改文件或运行命令。"
            : "Simulated approval complete. No provider was contacted, files changed or commands executed."
            : decision === "deny"
            ? "\n\n> Command execution was denied. No changes were executed."
            : ssh ? "Added a test for `GET /health` in `tests/health.test.ts`."
            : "\n\n**Verification passed**: `cargo test --workspace` (42/42 green) and `pnpm run build` completed cleanly.";
        emit({ type: "turn_finished", turn: clone(turn) });
      }

      if (thread) {
        const stillHasQuestion = db.pendingQuestions.some(
          (q) => q.threadId === thread.threadId
        );
        thread.status = stillHasQuestion ? "awaiting_question" : "idle";
        emit({ type: "thread_updated", thread: clone(thread) });
      }
    };
    if (stream?.paused && stream.turnId === target.turnId && thread) {
      stream.resume = finish;
      thread.status = "running";
      emit({ type: "thread_updated", thread: clone(thread) });
    } else {
      finish();
    }
    return clone(target);
  },

  async answerQuestion(
    questionId: string,
    answer: string
  ): Promise<QuestionRequest> {
    const idx = db.pendingQuestions.findIndex((q) => q.questionId === questionId);
    if (idx === -1) throw new IpcCommandError("invalid_input", "Question not found");
    const target = db.pendingQuestions[idx]!;
    target.status = "answered";
    target.answer = answer;
    target.answeredAt = nowIso();
    db.pendingQuestions.splice(idx, 1);
    emit({ type: "question_resolved", question: clone(target) });

    const thread = db.threads.find((t) => t.threadId === target.threadId);
    if (thread && thread.status === "awaiting_question") {
      thread.status = "idle";
      emit({ type: "thread_updated", thread: clone(thread) });
    }
    return clone(target);
  },

  async getThreadDiff(
    threadId: string,
    turnSeq?: number | null
  ): Promise<WorktreeDiffResponse> {
    const thread = db.threads.find((t) => t.threadId === threadId);
    const ssh = previewSsh(thread);
    const turn = db.turnsByThread[threadId]?.find((item) => item.seq === turnSeq);
    if (ssh || isBuiltinAgent(turn?.agentId, db.customAgents)) {
      if (ssh && !sshConnections.has(ssh.identity)) throw new IpcCommandError("invalid_input", "SSH disconnected");
      const changed = db.turnsByThread[threadId]?.some((turn) =>
        (turnSeq == null || turn.seq === turnSeq) && turn.footprint?.filesModified.length
      );
      const patch = previewHealthPatch;
      return {
        threadId, baseRef: "main", headRef: "WORKTREE",
        files: changed ? [{ path: "tests/health.test.ts", oldPath: null, status: "added",
          additions: 4, deletions: 0, patch }] : [],
        rawDiff: changed ? patch : "", totalAdditions: changed ? 4 : 0, totalDeletions: 0,
      };
    }
    if (!thread || thread.projectId === null || threadId === "thr_ag_bench") {
      return {
        threadId,
        baseRef: "HEAD",
        headRef: "WORKTREE",
        files: [],
        rawDiff: "",
        totalAdditions: 0,
        totalDeletions: 0,
      };
    }

    const files = [
      {
        path: "src/ipc/store.ts",
        oldPath: null,
        status: "modified" as const,
        additions: 11,
        deletions: 3,
        patch: sampleDiffPatchMain,
      },
      {
        path: "crates/ollie-git/src/snapshot.rs",
        oldPath: null,
        status: "added" as const,
        additions: 22,
        deletions: 0,
        patch: sampleDiffPatchSnapshot,
      },
      {
        path: "src/legacy/loopback.ts",
        oldPath: null,
        status: "deleted" as const,
        additions: 0,
        deletions: 5,
        patch: sampleDiffPatchRemoved,
      },
    ];

    const filtered = turnSeq === 1 ? files.slice(0, 2) : files;
    const totalAdditions = filtered.reduce((acc, f) => acc + f.additions, 0);
    const totalDeletions = filtered.reduce((acc, f) => acc + f.deletions, 0);
    return {
      threadId,
      baseRef: turnSeq != null ? `refs/ollie/snapshots/t${turnSeq}-pre` : "main",
      headRef: turnSeq != null ? `refs/ollie/snapshots/t${turnSeq}-post` : "WORKTREE",
      files: filtered,
      rawDiff: filtered.map((f) => f.patch).join("\n\n"),
      totalAdditions,
      totalDeletions,
    };
  },

  async listRescues(threadId: string): Promise<Rescue[]> {
    const thread = db.threads.find((t) => t.threadId === threadId);
    if (!thread?.projectId) throw new IpcCommandError("invalid_input", "Missing project");
    requireSshOnline(thread);
    return clone(recoveryPoints.get(thread.projectId) ?? []);
  },

  async previewRecovery(threadId: string, target: RecoveryTarget): Promise<RecoveryPreview> {
    const thread = db.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new IpcCommandError("not_found", "Thread not found");
    requireSshOnline(thread);
    const turns = db.turnsByThread[threadId] ?? [];
    const latestSeq = turns.at(-1)?.seq ?? 0;
    if (target.kind === "turn" && target.seq !== 0 && !turns.some((t) => t.seq === target.seq)) {
      throw new IpcCommandError("invalid_input", "Invalid turn number");
    }
    if (target.kind === "rescue" &&
        !recoveryPoints.get(thread.projectId ?? "")?.some((r) => r.commit === target.commit)) {
      throw new IpcCommandError("invalid_input", "Unknown rescue snapshot");
    }
    const queue = pendingMessages.get(threadId) ?? [];
    const revision = JSON.stringify([threadId, thread.historyEpoch, latestSeq, target, queue]);
    const git = db.projects.find((p) => p.projectId === thread.projectId)?.isGitRepo;
    if (target.kind === "before_turn") {
      const latest = turns.at(-1);
      if (!git || previewSsh(thread) || !latest?.preSnapshotRef || !latest.postSnapshotRef ||
          latest.seq !== target.seq || !isBuiltinAgent(latest.agentId, db.customAgents)) {
        throw new IpcCommandError("invalid_input", "Only the latest local Ollie turn with Git snapshots can be undone.");
      }
    }
    const files = git ? (await previewBackend.getThreadDiff(threadId, target.kind === "before_turn" ? target.seq : null)).files : [];
    return {
      stamp: { threadId, target: clone(target), revision,
        trees: git ? { current: "WORKTREE", target: "snapshot", latest: "latest", head: "HEAD" } : null },
      removedTurns: target.kind === "turn" ? turns.filter((t) => t.seq > target.seq).length : 0,
      latestSeq, pendingRequestIds: queue.map((entry) => entry.requestId),
      changes: files.map((file) => ({ path: file.path, status: "M" })),
      sinceLatest: [], blocked: false,
    };
  },

  async applyRecovery(stamp: RecoveryStamp): Promise<ThreadRecord> {
    const { threadId, target } = stamp;
    const plan = await previewBackend.previewRecovery(threadId, target);
    if (plan.stamp.revision !== stamp.revision) throw new IpcCommandError("invalid_input", "Recovery preview expired");
    const thread = db.threads.find((t) => t.threadId === threadId)!;
    if (target.kind === "turn" && target.seq < plan.latestSeq) {
      await previewBackend.forkThread(threadId, null, true);
      const remaining = (db.turnsByThread[threadId] ?? []).filter((t) => t.seq <= target.seq);
      db.turnsByThread[threadId] = remaining;
      prunePreviewPrototypes(threadId, remaining);
      updateTokenTotals(thread, remaining);
    }
    if (thread.projectId && plan.changes.length) {
      const destination = target.kind === "rescue"
        ? `refs/ollie/rescue/${target.commit}`
        : `refs/ollie/threads/${threadId}/turns/${target.seq}/${target.kind === "before_turn" ? "pre" : "post"}`;
      recoveryPoints.set(thread.projectId, [
        { commit: uid("preview"), createdAt: Math.floor(Date.now() / 1000), destination },
        ...(recoveryPoints.get(thread.projectId) ?? []),
      ]);
    }
    thread.nativeSessionId = null;
    thread.nativeSessionAgentId = null;
    thread.historyEpoch += 1;
    thread.updatedAt = nowIso();
    emit({ type: "thread_updated", thread: clone(thread) });
    return clone(thread);
  },

  async landWorktree(
    threadId: string,
    targetBranch?: string | null,
    _commitMessage?: string | null
  ): Promise<LandWorktreeResult> {
    const thread = db.threads.find((t) => t.threadId === threadId);
    if (thread && thread.projectId === null) {
      throw new IpcCommandError("invalid_input", "Standalone chat does not use a Git worktree");
    }
    requireSshOnline(thread);
    const branch = targetBranch?.trim() || "main";
    emit({
      type: "system_notice", meta: null,
      level: "info",
      message: `Merged worktree into ${branch} (commit 7f3c91a).`,
    });
    return {
      threadId,
      targetBranch: branch,
      mergedCommit: "7f3c91a2e8b0",
      filesChanged: 3,
    };
  },

  async searchThreads(query: string, limit = 20, filters: SearchFilters = {}): Promise<SearchHit[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits: SearchHit[] = [];
    for (const thread of db.threads) {
      if (filters.projectId != null && filters.projectId !== (thread.projectId ?? "")) continue;
      if (filters.archived != null && filters.archived !== thread.archived) continue;
      if ((!filters.agentId || filters.agentId === thread.activeAgentId) && thread.title.toLowerCase().includes(q)) {
        hits.push({
          threadId: thread.threadId,
          threadTitle: thread.title,
          projectId: thread.projectId,
          turnId: null,
          turnSeq: null,
          snippet: thread.title,
          updatedAt: thread.updatedAt,
        });
      }
      const turns = db.turnsByThread[thread.threadId] ?? [];
      for (const turn of turns) {
        if (filters.agentId && filters.agentId !== turn.agentId) continue;
        const hay = [turn.prompt, ...turn.steeringNotes, turn.assistantText].join("\n");
        const pos = hay.toLowerCase().indexOf(q);
        if (pos !== -1) {
          const start = Math.max(0, pos - 36);
          const snippet = hay.slice(start, start + 120).replace(/\s+/g, " ");
          hits.push({
            threadId: thread.threadId,
            threadTitle: thread.title,
            projectId: thread.projectId,
            turnId: turn.turnId,
            turnSeq: turn.seq,
            snippet,
            updatedAt: turn.completedAt ?? turn.startedAt,
          });
        }
      }
    }
    return hits.slice(0, Math.min(200, Math.max(1, limit)));
  },

  async runAgentDoctor(): Promise<AgentDoctorItem[]> {
    return clone(db.doctorItems);
  },

  async refreshAgentModels(
    agentId: string,
    _force = false
  ): Promise<RefreshAgentModelsResponse> {
    const doc = db.doctorItems.find((d) => d.agentId === agentId);
    return {
      agentId,
      models: clone(doc?.models ?? []),
      supportedEfforts: clone(doc?.supportedEfforts ?? []),
      supportedSpeeds: clone(doc?.supportedSpeeds ?? []),
      live: Boolean(doc?.installed),
    };
  },

  async upsertCustomAgent(config: CustomAgentConfig): Promise<CustomAgentConfig> {
    const idx = db.customAgents.findIndex((c) => c.agentId === config.agentId);
    if (idx === -1 && config.agentId.trim() === "ollie") throw new IpcCommandError("invalid_input", "Reserved agent ID.");
    const saved = { ...clone(config), createdAt: config.createdAt || nowIso() };
    if (idx === -1) db.customAgents.push(saved);
    else db.customAgents[idx] = saved;
    const dIdx = db.doctorItems.findIndex((d) => d.agentId === config.agentId);
    const docEntry: AgentDoctorItem = { modelsLive: false, supportedSpeeds: [],
      agentId: saved.agentId,
      displayName: saved.displayName,
      protocol: saved.protocol,
      custom: true,
      installed: true,
      binaryPath: saved.command[0] ?? null,
      version: "custom",
      models: [],
      supportedEfforts: ["medium", "high"],
      error: null,
    };
    if (dIdx === -1) db.doctorItems.push(docEntry);
    else db.doctorItems[dIdx] = docEntry;
    return clone(saved);
  },

  async deleteCustomAgent(agentId: string): Promise<void> {
    db.customAgents = db.customAgents.filter((c) => c.agentId !== agentId);
    db.doctorItems = db.doctorItems.filter((d) => d.agentId !== agentId);
  },

  async probeBrowserDoctor(): Promise<BrowserDoctorStatus> {
    const customPath = db.settings.browserUse?.binaryPath?.trim() || null;
    const customCdp = db.settings.browserUse?.cdpEndpoint?.trim() || null;
    const headless = db.settings.browserUse?.headless ?? false;
    return clone({
      ...db.browserStatus,
      binaryPath: customPath ?? db.browserStatus.binaryPath,
      managedHeadless: db.browserStatus.managedRunning ? headless : null,
      activeEndpoint: db.browserStatus.managedRunning
        ? (customCdp ?? db.browserStatus.activeEndpoint)
        : customCdp,
    });
  },

  async connectCurrentChrome(): Promise<CurrentChromeStatus> {
    if (db.settings.browserUse?.enabled === false) throw new IpcCommandError("invalid_input", "Browser-Use is disabled");
    const pending: CurrentChromeStatus = makePreviewChromeStatus({ state: "connecting" });
    previewChrome = pending;
    emit({ type: "chrome_status_changed", status: clone(previewChrome) });
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (previewChrome === pending) {
      previewChrome = makePreviewChromeStatus({
        state: "connected",
        source: "remote_debugging",
        extensionVersion: null,
        tabs: clone(PREVIEW_CHROME_TABS),
        selectedTargetId: "docs",
      });
      emit({ type: "chrome_status_changed", status: clone(previewChrome) });
    }
    return clone(previewChrome);
  },

  async reconnectChromeExtension(): Promise<CurrentChromeStatus> {
    if (db.settings.browserUse?.enabled === false) throw new IpcCommandError("invalid_input", "Browser-Use is disabled");
    if (db.settings.browserUse?.extensionEnabled === false) {
      throw new IpcCommandError("invalid_input", "Chrome Extension bridge is disabled");
    }
    previewChrome = makePreviewChromeStatus({
      state: "connected",
      source: "extension",
      extensionVersion: manifest.version,
      tabs: clone(PREVIEW_CHROME_TABS),
      selectedTargetId: null,
    });
    emit({ type: "chrome_status_changed", status: clone(previewChrome) });
    return clone(previewChrome);
  },

  async prepareChromeExtensionDir(): Promise<string> {
    return PREVIEW_EXTENSION_DIR;
  },

  async checkChromeExtension(): Promise<ChromeExtensionCheckReport> {
    const expectedVersion = manifest.version;
    const browserEnabled = db.settings.browserUse?.enabled !== false;
    const extensionEnabled = db.settings.browserUse?.extensionEnabled !== false;
    const bridgeDisabled = !browserEnabled || !extensionEnabled;
    const liveConnected =
      previewChrome.state === "connected" && previewChrome.source === "extension";
    const extensionVersion = liveConnected
      ? (previewChrome.extensionVersion ?? expectedVersion)
      : null;

    const installations: ChromeExtensionInstallRecord[] = liveConnected
      ? [
          {
            browserName: "Google Chrome",
            profileName: "Default",
            extensionId: PREVIEW_BUILTIN_EXTENSION_ID,
            enabled: true,
            unpacked: true,
            allowedOriginMatched: true,
            version: extensionVersion,
            installPath: PREVIEW_EXTENSION_DIR,
            disableReasons: [],
          },
        ]
      : [];

    const pingMs = liveConnected ? 12 : null;
    const openTabCount = liveConnected ? previewChrome.tabs.length : null;

    const items: ChromeExtensionCheckItem[] = [
      {
        id: "extension_files",
        status: "ok",
        code: "ready",
        detail: `${PREVIEW_EXTENSION_DIR}/manifest.json (v${expectedVersion})`,
      },
      {
        id: "native_host",
        status: "ok",
        code: "registered",
        detail: "Google Chrome",
      },
      liveConnected
        ? {
            id: "browser_install",
            status: "ok",
            code: "installed_enabled",
            detail: "Google Chrome (Default)",
          }
        : {
            id: "browser_install",
            status: "warn",
            code: "not_installed",
            detail: "No matching Ollie extension found in scanned Chromium profiles",
          },
      bridgeDisabled
        ? {
            id: "bridge_server",
            status: "warn",
            code: "disabled_in_settings",
            detail: "Chrome Extension bridge is disabled in settings",
          }
        : {
            id: "bridge_server",
            status: "ok",
            code: "listening",
            detail: "Extension bridge listening on local loopback",
          },
      liveConnected
        ? {
            id: "live_connection",
            status: "ok",
            code: "connected",
            detail: `RTT ${pingMs} ms · ${openTabCount} tabs`,
          }
        : {
            id: "live_connection",
            status: "warn",
            code: "disconnected",
            detail: "Waiting for Chrome extension to connect",
          },
    ];

    const overallStatus: ChromeExtensionCheckLevel = items.some(
      (item) => item.status === "error"
    )
      ? "error"
      : items.some((item) => item.status === "warn")
        ? "warn"
        : "ok";

    return clone({
      overallStatus,
      ready: liveConnected && overallStatus === "ok",
      installedInBrowser: liveConnected,
      liveConnected,
      extensionVersion,
      expectedVersion,
      builtinExtensionId: PREVIEW_BUILTIN_EXTENSION_ID,
      extensionDir: PREVIEW_EXTENSION_DIR,
      registeredBrowsers: ["Google Chrome"],
      installations,
      pingMs,
      openTabCount,
      checkedAt: nowIso(),
      items,
    });
  },

  async currentChromeStatus(): Promise<CurrentChromeStatus> {
    return clone(previewChrome);
  },

  async selectChromeTab(targetId: string | null): Promise<CurrentChromeStatus> {
    if (previewChrome.state !== "connected") throw new IpcCommandError("invalid_input", "Chrome is not connected");
    const normalized = targetId?.trim() ? targetId.trim() : null;
    if (normalized === null) {
      previewChrome.selectedTargetId = null;
      emit({ type: "chrome_status_changed", status: clone(previewChrome) });
      return clone(previewChrome);
    }
    if (!previewChrome.tabs.some((t) => t.targetId === normalized)) {
      throw new IpcCommandError("invalid_input", "Tab unavailable");
    }
    previewChrome.selectedTargetId = normalized;
    emit({ type: "chrome_status_changed", status: clone(previewChrome) });
    return clone(previewChrome);
  },

  async disconnectCurrentChrome(): Promise<CurrentChromeStatus> {
    previewChrome = makePreviewChromeStatus();
    emit({ type: "chrome_status_changed", status: clone(previewChrome) });
    return clone(previewChrome);
  },

  async closeManagedBrowser(): Promise<BrowserDoctorStatus> {
    db.browserStatus = {
      ...db.browserStatus,
      managedRunning: false,
      managedHeadless: null,
      activeEndpoint: null,
    };
    return previewBackend.probeBrowserDoctor();
  },

  async probeComputerDoctor(): Promise<ComputerDoctorStatus> {
    const shortcut =
      db.settings.computerUse?.emergencyStopShortcut?.trim() ||
      db.computerDoctor.emergencyStopShortcut;
    db.computerDoctor.emergencyStopShortcut = shortcut;
    return clone(db.computerDoctor);
  },

  async requestComputerPermission(
    kind: ComputerPermissionKind
  ): Promise<ComputerDoctorStatus> {
    if (kind === "screen_recording") {
      db.computerDoctor.screenRecordingGranted = true;
      db.computerDoctor.needsRestartAfterGrant = true;
    } else if (kind === "accessibility") {
      db.computerDoctor.accessibilityGranted = true;
    }
    return clone(db.computerDoctor);
  },

  async listDesktopWindows(): Promise<DesktopWindowInfo[]> {
    const allowTerminal = db.settings.computerUse?.allowTerminalApps === true;
    const customBlocked = new Set(
      (db.settings.computerUse?.customBlockedApps ?? []).map((s) =>
        s.trim().toLowerCase()
      )
    );
    const rawWindows: DesktopWindowInfo[] = [
      {
        windowId: 1042,
        appName: "Figma",
        processName: "Figma",
        pid: 4120,
        title: "Ollie Design System — Figma",
        displayId: 1,
        x: 120,
        y: 68,
        width: 1440,
        height: 920,
        isFocused: true,
        blockedReason: null,
      },
      {
        windowId: 1088,
        appName: "Google Chrome",
        processName: "Google Chrome",
        pid: 3891,
        title: "Ollie Preview — localhost:1420",
        displayId: 1,
        x: 64,
        y: 88,
        width: 1320,
        height: 860,
        isFocused: false,
        blockedReason: null,
      },
      {
        windowId: 1125,
        appName: "Visual Studio Code",
        processName: "Code",
        pid: 5104,
        title: "ollie-desktop — ComputerUseSection.tsx",
        displayId: 2,
        x: 1800,
        y: 60,
        width: 1600,
        height: 1040,
        isFocused: false,
        blockedReason: null,
      },
      {
        windowId: 1190,
        appName: "Notes",
        processName: "Notes",
        pid: 2802,
        title: "Release Checklist v1.4",
        displayId: 1,
        x: 220,
        y: 140,
        width: 820,
        height: 640,
        isFocused: false,
        blockedReason: null,
      },
      {
        windowId: 1204,
        appName: "iTerm2",
        processName: "iTerm2",
        pid: 6200,
        title: "zsh — ~/codes/Ollie",
        displayId: 2,
        x: 1920,
        y: 200,
        width: 960,
        height: 620,
        isFocused: false,
        blockedReason: allowTerminal ? null : "denylist",
      },
      {
        windowId: 1299,
        appName: "1Password",
        processName: "1Password",
        pid: 2110,
        title: "1Password Vault",
        displayId: 1,
        x: 420,
        y: 220,
        width: 780,
        height: 540,
        isFocused: false,
        blockedReason: "denylist",
      },
      {
        windowId: 1301,
        appName: "Ollie",
        processName: "ollie-desktop",
        pid: 1001,
        title: "Ollie",
        displayId: 1,
        x: 100,
        y: 50,
        width: 1380,
        height: 880,
        isFocused: false,
        blockedReason: "ollie_self",
      },
    ];
    return rawWindows.map((win) => {
      if (win.blockedReason) return win;
      const appLower = win.appName.toLowerCase();
      const procLower = win.processName.toLowerCase();
      if (
        Array.from(customBlocked).some(
          (entry) =>
            entry && (appLower.includes(entry) || procLower.includes(entry))
        )
      ) {
        return { ...win, blockedReason: "denylist" };
      }
      return win;
    });
  },

  async getThreadComputerScope(
    threadId: string
  ): Promise<ThreadComputerScope> {
    return clone(
      db.threadComputerScopes[threadId] ?? { mode: "full_desktop" }
    );
  },

  async setThreadComputerScope(
    threadId: string,
    scope: ThreadComputerScope
  ): Promise<ThreadComputerScope> {
    const saved = clone(scope);
    db.threadComputerScopes[threadId] = saved;
    emit({
      type: "thread_computer_scope_changed",
      threadId,
      scope: clone(saved),
    });
    return clone(saved);
  },

  async getComputerControlStatus(): Promise<ComputerControlStatus> {
    return clone(db.computerControlStatus);
  },

  async emergencyStopComputer(): Promise<EmergencyStopComputerResult> {
    const stoppedThreadIds = db.computerControlStatus.threadId
      ? [db.computerControlStatus.threadId]
      : [];
    db.computerControlStatus = {
      ...db.computerControlStatus,
      active: false,
      threadId: null,
      targetApp: null,
      targetWindowTitle: null,
      queuedCount: 0,
    };
    emit({
      type: "computer_control_changed",
      status: clone(db.computerControlStatus),
    });
    return { stoppedThreadIds };
  },

  async clearComputerScreenshots(): Promise<ClearComputerScreenshotsResult> {
    const deletedCount = db.computerDoctor.screenshotCount;
    db.computerDoctor.screenshotCount = 0;
    db.computerDoctor.screenshotBytes = 0;
    return { deletedCount };
  },

  async createAccount(input: CreateAccountInput): Promise<ByosAccount> {
    const acc: ByosAccount = {
      accountId: uid("acc"),
      agentId: input.agentId,
      label: input.label,
      homeDir: `/Users/dev/.ollie/homes/${uid("home")}`,
      priority: input.priority ?? 50,
      enabled: true,
      cooldownUntil: null,
      lastError: null,
      lastUsedAt: null,
      createdAt: nowIso(),
    };
    db.accounts.push(acc);
    emit({ type: "account_updated", account: clone(acc) });
    return clone(acc);
  },

  async updateAccount(
    accountId: string,
    label?: string | null,
    priority?: number | null,
    enabled?: boolean | null
  ): Promise<ByosAccount> {
    const acc = db.accounts.find((a) => a.accountId === accountId);
    if (!acc) throw new IpcCommandError("not_found", "Account not found");
    if (label != null) acc.label = label;
    if (priority != null) acc.priority = priority;
    if (enabled != null) acc.enabled = enabled;
    emit({ type: "account_updated", account: clone(acc) });
    return clone(acc);
  },

  async clearAccountCooldown(accountId: string): Promise<ByosAccount> {
    const acc = db.accounts.find((a) => a.accountId === accountId);
    if (!acc) throw new IpcCommandError("not_found", "Account not found");
    acc.cooldownUntil = null;
    acc.lastError = null;
    emit({ type: "account_updated", account: clone(acc) });
    return clone(acc);
  },

  async deleteAccount(accountId: string): Promise<void> {
    db.accounts = db.accounts.filter((a) => a.accountId !== accountId);
    emit({ type: "account_deleted", accountId });
  },

  async launchAccountLoginTerminal(accountId: string): Promise<void> {
    emit({
      type: "system_notice", meta: null,
      level: "info",
      message: `Preview: would launch isolated login terminal for ${accountId}.`,
    });
  },

  async openInIde(path: string, ideId?: string | null): Promise<void> {
    emit({
      type: "system_notice", meta: null,
      level: "info",
      message: `Preview: open ${path} in ${ideId ?? db.settings.preferredIde}.`,
    });
  },

  async revealInFileManager(path: string): Promise<void> {
    emit({
      type: "system_notice", meta: null,
      level: "info",
      message: `Preview: reveal ${path} in Finder/Explorer.`,
    });
  },

  async readAttachmentDataUrl(path: string): Promise<string> {
    const label = (path.split("/").pop() ?? "image").replace(/[<>&"']/g, "");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><rect width="320" height="200" rx="12" fill="#e8e5dc"/><circle cx="105" cy="76" r="22" fill="#2557a7" opacity="0.24"/><path d="M52 152l58-56 44 40 36-32 78 48H52z" fill="#2557a7" opacity="0.45"/><text x="160" y="182" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#4c5563">${label}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  },

  async listWorkspaceFiles(params: {
    threadId?: string | null;
    projectId?: string | null;
    query?: string;
    limit?: number;
  }): Promise<string[]> {
    const sample = [
      "src/App.tsx",
      "src/styles.css",
      "src/panes/Header.tsx",
      "src/panes/Sidebar.tsx",
      "src/panes/ConversationPane.tsx",
      "src/panes/GitDiffPane.tsx",
      "src/components/Composer.tsx",
      "src/components/ConversationConfig.tsx",
      "src/ipc/store.ts",
      "crates/ollie-engine/src/workspace.rs",
      "crates/ollie-engine/src/session_manager.rs",
      "src-tauri/tauri.conf.json",
      "README.md",
      "package.json",
    ];
    const q = (params.query ?? "").trim().toLowerCase();
    const limit = params.limit ?? 40;
    if (!q) return sample.slice(0, limit);
    return sample.filter((p) => p.toLowerCase().includes(q)).slice(0, limit);
  },

  async getRemoteControlStatus(): Promise<import("./types").RemoteControlStatus> {
    return clone(previewRemoteStatus);
  },

  async setRemoteControlEnabled(enabled: boolean): Promise<import("./types").RemoteControlStatus> {
    previewRemoteStatus.enabled = enabled;
    previewRemoteStatus.listening = enabled;
    previewRemoteStatus.mdnsActive = enabled;
    previewRemoteStatus.settings.enabled = enabled;
    previewRemoteStatus.lanEndpoints = enabled ? ["192.168.31.42:51820"] : [];
    if (!enabled) {
      previewRemoteStatus.activeInvite = null;
      previewRemoteStatus.pendingRequests = [];
    }
    return clone(previewRemoteStatus);
  },

  async updateRemoteControlSettings(
    settings: import("./types").RemoteControlSettings
  ): Promise<import("./types").RemoteControlStatus> {
    previewRemoteStatus.settings = clone(settings);
    return clone(previewRemoteStatus);
  },

  async createRemotePairingInvite(): Promise<import("./types").PairingInvite> {
    const invite: import("./types").PairingInvite = {
      protocolVersion: 1,
      inviteId: uid("inv"),
      hostPubkeyB64: previewRemoteStatus.host.hostPubkeyB64,
      hostFingerprint: previewRemoteStatus.host.fingerprint,
      hostName: previewRemoteStatus.host.displayName,
      lanEndpoints: previewRemoteStatus.lanEndpoints.length ? previewRemoteStatus.lanEndpoints : ["192.168.31.42:51820"],
      qrUri: `ollie://pair?v=1&id=inv_preview&pk=${previewRemoteStatus.host.hostPubkeyB64}&host=Ollie-Mac&ep=192.168.31.42:51820#s=preview_secret_128bit`,
      dynamicPin: "842917",
      expiresAt: nowIso(120_000),
    };
    previewRemoteStatus.activeInvite = invite;
    return clone(invite);
  },

  async cancelRemotePairingInvite(): Promise<void> {
    previewRemoteStatus.activeInvite = null;
    previewRemoteStatus.pendingRequests = [];
  },

  async confirmRemotePairing(
    requestId: string,
    scope?: import("./types").DeviceScope | null,
    capabilities?: import("./types").DeviceCapabilities | null
  ): Promise<import("./types").RemoteDeviceRecord> {
    const pending = previewRemoteStatus.pendingRequests.find((r) => r.requestId === requestId);
    previewRemoteStatus.pendingRequests = previewRemoteStatus.pendingRequests.filter((r) => r.requestId !== requestId);
    previewRemoteStatus.activeInvite = null;
    const device: import("./types").RemoteDeviceRecord = {
      deviceId: uid("mdev"),
      devicePubkeyB64: pending?.devicePubkeyB64 ?? "preview_phone_pk",
      deviceFingerprint: pending?.deviceFingerprint ?? "ollie:4B19:A02C:7E11:E08A",
      displayName: pending?.displayName ?? "iPhone 16 Pro",
      platform: pending?.platform ?? "ios",
      scope: scope ?? { allLocalProjects: true, allOnlineSshProjects: true, projectIds: [], excludedProjectIds: [], allowDirectChats: true },
      capabilities: capabilities ?? { read: true, send: true, approveOnce: true, elevatePermissions: true, answer: true, control: true, manageThreads: true, workspaceActions: true, uploadAttachments: true },
      authVersion: 1,
      createdAt: nowIso(),
      lastSeenAt: nowIso(),
      revokedAt: null,
      online: true,
      peerAddr: "192.168.31.77:54312",
    };
    previewRemoteStatus.devices.unshift(device);
    return clone(device);
  },

  async rejectRemotePairing(requestId: string): Promise<void> {
    previewRemoteStatus.pendingRequests = previewRemoteStatus.pendingRequests.filter((r) => r.requestId !== requestId);
  },

  async updateRemoteDevice(
    deviceId: string,
    displayName?: string | null,
    scope?: import("./types").DeviceScope | null,
    capabilities?: import("./types").DeviceCapabilities | null
  ): Promise<import("./types").RemoteDeviceRecord> {
    const dev = previewRemoteStatus.devices.find((d) => d.deviceId === deviceId);
    if (!dev) throw new IpcCommandError("not_found", "Remote device not found");
    if (displayName) dev.displayName = displayName;
    if (scope) dev.scope = clone(scope);
    if (capabilities) dev.capabilities = clone(capabilities);
    dev.authVersion += 1;
    return clone(dev);
  },

  async revokeRemoteDevice(deviceId: string): Promise<import("./types").RemoteDeviceRecord> {
    const dev = previewRemoteStatus.devices.find((d) => d.deviceId === deviceId);
    if (!dev) throw new IpcCommandError("not_found", "Remote device not found");
    dev.revokedAt = nowIso();
    dev.online = false;
    previewRemoteStatus.devices = previewRemoteStatus.devices.filter((d) => d.deviceId !== deviceId);
    return clone(dev);
  },
};

const previewRemoteStatus: import("./types").RemoteControlStatus = {
  enabled: false,
  listening: false,
  host: {
    hostPubkeyB64: "preview_host_pubkey_32bytes_base64url",
    fingerprint: "ollie:7F3A:91B0:44E2:9C12",
    displayName: "Ollie Preview Mac",
  },
  lanEndpoints: [],
  mdnsActive: false,
  settings: {
    enabled: false,
    keepAwakeOnAc: true,
    keepAwakeOnBatteryWhenBusy: true,
    autoIncludeNewProjects: true,
    listenPort: 51820,
  },
  activeInvite: null,
  pendingRequests: [],
  devices: [],
  onBattery: false,
  keepAwakeActive: false,
  minimizeToTrayEnforced: true,
};

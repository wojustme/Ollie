import type { RecoveryPreview, RecoveryStamp, RecoveryTarget } from "./recovery";
import manifest from "../../package.json" with { type: "json" };
import { useCallback, useSyncExternalStore } from "react";
import type { Scope, TaskKind } from "../workbench/model";
import { createTranslator } from "../i18n";
import { preferredDiffWidth } from "./diffLayout";
import * as cmd from "./commands";
import { getLlmConfig, type LlmConfig } from "./llm";
import { toolStateIssue, toolsAvailable } from "./ollieTools";
import { STEER_BYTES } from "./ollieSteering";
import { recoveryDraft } from "./ollieUsage";
import { builtinDefault, builtinDefaultEffort, builtinInputIssue, executionGrantMatches, findBuiltinModel, isBuiltinAgent, isBuiltinContextFull, isChatgptModel, limitedChatgptVersion, PROJECT_EXECUTION_VERSION } from "./builtin";
import { clearPreparing, isThreadRunning, reviewerForTurn, type PendingTurn } from "./collaboration";
import {
  createDefaultComputerUseSettings,
  DEFAULT_THREAD_COMPUTER_SCOPE,
  loadDraftComputerScope,
  saveDraftComputerScope,
} from "./computer";
import { composerDrafts, createDraftCache } from "./drafts";
import { createThreadUpdates, shouldApplyThreadUpdate } from "./threadUpdates";
import { MAX_CACHED_THREADS, mergeLatestPage, mergeTurnPage, PAGE_SIZE, seekPage } from "./history";
import {
  clampExecutionMode,
  isAgentEnabled,
  isAgentInstalled,
  isDoctorReady,
  mergeTurnMetadata,
  resolveDefaultSelectableAgent,
} from "../utils/agents";
import type {
  AgentDoctorItem,
  AgentExecutionMode,
  AgentModelDescriptor,
  AppSettings,
  ApprovalDecision,
  ApprovalRequest,
  BrowserDoctorStatus,
  BrowserUseSettings,
  ByosAccount,
  ClearComputerScreenshotsResult,
  ComputerControlStatus,
  ComputerDoctorStatus,
  ComputerPermissionKind,
  ComputerUseSettings,
  CreateAccountInput,
  CreateProjectInput,
  CreateThreadInput,
  CurrentChromeStatus,
  CustomAgentConfig,
  EmergencyStopComputerResult,
  EngineEvent,
  IdeDescriptor,
  KeepAwakeMode,
  ProjectRecord,
  QuestionRequest,
  QueueContext,
  QueueEntry,
  QueueMutation,
  SendMessageInput,
  ThreadComputerScope,
  ThreadRecord,
  ToolCallRecord,
  TrajectoryStep,
  TurnRecord,
  TurnSaveFailure,
  UpdateProjectInput,
  UpdateThreadInput,
} from "./types";

export type SettingsSection = "general" | "agents" | "llm" | "mcp" | "shortcuts";
export type WorkbenchTool = "files" | "terminal" | "checks" | "services";
export type WorkbenchTarget = { id: string; kind: "terminal" | TaskKind };
export type ActiveTab = "workbench" | "chat" | "diff" | "approvals" | "arena" | "agents" | "settings";
export type ConversationViewMode = "chat" | "trajectory";
export type ActiveModal =
  | null
  | "project"
  | "ssh"
  | "ssh-disconnect"
  | { type: "ssh-delete-thread"; threadId: string }
  | { type: "delete-thread"; threadId: string }
  | { type: "delete-threads"; threadIds: string[] }
  | { type: "recovery"; threadId: string; seq?: number; undoFiles?: boolean }
  | "search"
  | "tasks"
  | "command";

export const DRAFT_THREAD_PREFIX = "__draft__:";

export function draftKeyForProject(projectId: string | null): string {
  const normalized = projectId?.trim() || null;
  return normalized
    ? `${DRAFT_THREAD_PREFIX}${normalized}`
    : `${DRAFT_THREAD_PREFIX}direct`;
}

export function isDraftThreadId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(DRAFT_THREAD_PREFIX);
}

export interface DraftThread {
  draftKey: string;
  projectId: string | null;
  activeAgentId: string;
  activeModelId: string | null;
  reasoningEffort: string | null;
  inferenceSpeed: string | null;
  executionMode: AgentExecutionMode;
}

export interface UpdateDraftThreadPatch {
  draftKey?: string;
  activeAgentId?: string;
  activeModelId?: string | null;
  reasoningEffort?: string | null;
  inferenceSpeed?: string | null;
  executionMode?: AgentExecutionMode;
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: string;
  level: "info" | "warn" | "error";
  message: string;
  action?: ToastAction;
}

export interface QueueSettings {
  agentId: string;
  modelId: string | null;
  executionMode: AgentExecutionMode;
}

interface QueuedMessage extends QueueEntry {
  id: number;
  settings: QueueSettings;
  editDraft?: ReturnType<typeof composerDrafts.forThread>;
  steering?: boolean;
  unsaved?: boolean;
}

export interface MessageQueue {
  items: QueuedMessage[];
  paused: boolean;
  restored?: boolean;
}

export interface OllieState {
  bootstrapped: boolean;
  bootstrapError: string | null;
  isPreviewMode: boolean;
  platform: string;
  arch: string;
  appVersion: string;
  settings: AppSettings;
  llmConfig: LlmConfig;
  projects: ProjectRecord[];
  connectedSsh: ReadonlySet<string>;
  sshAgents: ReadonlyMap<string, AgentDoctorItem[]>;
  threads: ThreadRecord[];
  turnsByThread: Record<string, TurnRecord[]>;
  loadedTurnThreads: Record<string, boolean>;
  preparingThreads: Record<string, PendingTurn>;
  messageQueues: Record<string, MessageQueue>;
  turnSaveFailures: Record<string, TurnSaveFailure>;
  forkingThreads: Record<string, boolean>;
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
  accounts: ByosAccount[];
  customAgents: CustomAgentConfig[];
  doctorItems: AgentDoctorItem[];
  doctorLoading: boolean;
  doctorChecked: boolean;
  browserStatus: BrowserDoctorStatus | null;
  browserLoading: boolean;
  chromeStatus: CurrentChromeStatus | null;
  computerDoctor: ComputerDoctorStatus | null;
  computerDoctorLoading: boolean;
  computerControlStatus: ComputerControlStatus | null;
  threadComputerScopes: Record<string, ThreadComputerScope>;
  discoveredModels: Record<string, AgentModelDescriptor[]>;
  modelsLoadingByAgent: Record<string, boolean>;
  modelsLiveByAgent: Record<string, boolean>;
  keepAwakeActive: boolean;
  onBattery: boolean;
  availableIdes: IdeDescriptor[];
  activeThreadId: string | null;
  draftThread: DraftThread | null;
  composerFocusSeq: number;
  activeTab: ActiveTab;
  conversationView: ConversationViewMode;
  liveTrajectoryByTurn: Record<string, TrajectoryStep[]>;
  trajectoryVersionByThread: Record<string, number>;
  workbenchTool: WorkbenchTool;
  workbenchTarget?: Scope & WorkbenchTarget;
  workbenchLaunch: number;
  settingsSection: SettingsSection;
  agentSettingsTab?: "context";
  activeModal: ActiveModal;
  editingProjectId: string | null;
  sidebarCollapsed: boolean;
  diffDrawerOpen: boolean;
  diffDrawerWidth: number;
  diffSelectedFile: string | null;
  diffTurnSeq: number | null;
  diffCountByThread: Record<string, number>;
  diffStatsByThread: Record<string, { additions: number; deletions: number }>;
  scrollToTurnSeq: number | null;
  arenaLeftThreadId: string | null;
  arenaRightThreadId: string | null;
  toasts: ToastItem[];
}

export const DEFAULT_BROWSER_USE_SETTINGS: BrowserUseSettings = {
  enabled: true,
  headless: false,
  binaryPath: null,
  cdpEndpoint: null,
  viewportWidth: 1280,
  viewportHeight: 800,
  extensionEnabled: true,
  extensionGroupTabs: true,
  customExtensionIds: [],
};

export const DEFAULT_COMPUTER_USE_SETTINGS: ComputerUseSettings =
  createDefaultComputerUseSettings();

const DEFAULT_SETTINGS: AppSettings = {
  performanceMode: "balanced",
  locale: "zh-CN",
  theme: "light",
  sendShortcut: "enter",
  keepAwakeMode: "auto",
  preferredIde: "cursor",
  defaultAgentId: "codex",
  sidebarWidth: 276,
  minimizeToTray: true,
  browserUse: { ...DEFAULT_BROWSER_USE_SETTINGS },
  computerUse: { ...DEFAULT_COMPUTER_USE_SETTINGS },
  mcpServers: [],
};

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    if (typeof window === "undefined") return fallback;
    const raw = window.localStorage.getItem(key);
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
  } catch {
    // ignore storage restrictions
  }
  return fallback;
}

function readDiffWidth() {
  try {
    return preferredDiffWidth(window.localStorage.getItem("ollie:diffDrawerWidth"));
  } catch {
    return preferredDiffWidth(null);
  }
}

let state: OllieState = {
  bootstrapped: false,
  bootstrapError: null,
  isPreviewMode: !cmd.isTauriRuntime(),
  platform: "macos",
  arch: "aarch64",
  appVersion: manifest.version,
  settings: DEFAULT_SETTINGS,
  llmConfig: { providers: [], primary: "", reasoningEffort: null },
  projects: [],
  connectedSsh: new Set(),
  sshAgents: new Map(),
  threads: [],
  turnsByThread: {},
  loadedTurnThreads: {},
  preparingThreads: {},
  messageQueues: {},
  turnSaveFailures: {},
  forkingThreads: {},
  pendingApprovals: [],
  pendingQuestions: [],
  accounts: [],
  customAgents: [],
  doctorItems: [],
  doctorLoading: false,
  doctorChecked: false,
  browserStatus: null,
  browserLoading: false,
  chromeStatus: null,
  computerDoctor: null,
  computerDoctorLoading: false,
  computerControlStatus: null,
  threadComputerScopes: {},
  discoveredModels: {},
  modelsLoadingByAgent: {},
  modelsLiveByAgent: {},
  keepAwakeActive: false,
  onBattery: false,
  availableIdes: [],
  activeThreadId: null,
  draftThread: null,
  composerFocusSeq: 0,
  activeTab: "chat",
  conversationView: "chat",
  liveTrajectoryByTurn: {},
  trajectoryVersionByThread: {},
  workbenchTool: "files",
  workbenchLaunch: 0,
  settingsSection: "general",
  activeModal: null,
  editingProjectId: null,
  sidebarCollapsed: readStoredBool("ollie:sidebarCollapsed", false),
  diffDrawerOpen: false,
  diffDrawerWidth: readDiffWidth(),
  diffSelectedFile: null,
  diffTurnSeq: null,
  diffCountByThread: {},
  diffStatsByThread: {},
  scrollToTurnSeq: null,
  arenaLeftThreadId: null,
  arenaRightThreadId: null,
  toasts: [],
};

const EMPTY_THREAD_TURNS: TurnRecord[] = [];
type Listener = () => void;
const listeners = new Set<Listener>();
const uiListeners = new Set<Listener>();
const turnDeltaListeners = new Map<string, Set<Listener>>();

function notify() {
  for (const fn of listeners) {
    fn();
  }
  for (const fn of uiListeners) {
    fn();
  }
}

function notifyTurnDeltas(touchedThreads: Set<string>) {
  for (const fn of listeners) {
    fn();
  }
  for (const threadId of touchedThreads) {
    const bucket = turnDeltaListeners.get(threadId);
    if (!bucket) continue;
    for (const fn of bucket) {
      fn();
    }
  }
}

const recentlyViewed = new Set<string>();
const pageRequests = new Map<string, Map<number, Promise<boolean>>>();
const diffRequests = new Map<string, symbol>();
const draftConfigsByKey = new Map<string, DraftThread>();
const savingComputerScopes = new Set<string>();
const draftUserModifiedKeys = new Set<string>();
const pendingSshRestore = new Set<string>();
// A pointer drag holds automatic dispatch until the user commits or cancels.
const queueDrags = new Map<string, number>();

function touchThread(threadId: string) {
  recentlyViewed.delete(threadId);
  recentlyViewed.add(threadId);
}

function trimTurnCache(next: OllieState, limit = MAX_CACHED_THREADS): OllieState {
  const ids = Object.keys(next.turnsByThread);
  if (ids.length <= limit) return next;
  const keep = new Set([next.activeThreadId]);
  if (next.activeTab === "arena") {
    keep.add(next.arenaLeftThreadId);
    keep.add(next.arenaRightThreadId);
  }
  const turnsByThread = { ...next.turnsByThread };
  const loadedTurnThreads = { ...next.loadedTurnThreads };
  let count = ids.length;
  for (const id of new Set([...recentlyViewed, ...ids])) {
    if (count <= limit) break;
    const turns = turnsByThread[id];
    if (!turns || keep.has(id) || next.messageQueues[id]?.paused === false || next.turnSaveFailures[id]) continue;
    const latest = turns.at(-1);
    if (latest?.status === "running" || latest?.status === "pending") continue;
    delete turnsByThread[id];
    delete loadedTurnThreads[id];
    recentlyViewed.delete(id);
    pageRequests.delete(id);
    count--;
  }
  return { ...next, turnsByThread, loadedTurnThreads };
}

function setState(updater: (prev: OllieState) => OllieState) {
  const next = updater(state);
  if (next !== state) {
    state = next.turnsByThread === state.turnsByThread ? next : trimTurnCache(next);
    notify();
  }
}

export function getState(): OllieState {
  return state;
}

/** Subscribe to all store updates, including per-frame streaming turn deltas. */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Subscribe to non-delta UI state updates (turn lifecycle, threads, settings, modals).
 * Per-frame text/reasoning/tool streaming deltas do not wake these subscribers.
 */
export function subscribeUi(listener: Listener): () => void {
  uiListeners.add(listener);
  return () => {
    uiListeners.delete(listener);
  };
}

/**
 * Subscribe to turn updates for a single thread (both lifecycle events and streaming deltas).
 * Streaming deltas on unrelated threads never wake this listener.
 */
export function subscribeThreadTurns(
  threadId: string | null,
  listener: Listener
): () => void {
  uiListeners.add(listener);
  let bucket: Set<Listener> | undefined;
  if (threadId) {
    bucket = turnDeltaListeners.get(threadId);
    if (!bucket) {
      bucket = new Set();
      turnDeltaListeners.set(threadId, bucket);
    }
    bucket.add(listener);
  }
  return () => {
    uiListeners.delete(listener);
    if (threadId && bucket) {
      bucket.delete(listener);
      if (bucket.size === 0) {
        turnDeltaListeners.delete(threadId);
      }
    }
  };
}

export function useStoreSelector<T>(selector: (s: OllieState) => T): T {
  return useSyncExternalStore(
    subscribeUi,
    () => selector(state),
    () => selector(state)
  );
}

/**
 * Subscribe to a single thread's turn list with per-thread streaming delta isolation.
 */
export function useThreadTurns(threadId: string | null): TurnRecord[] {
  const subscribeForThread = useCallback(
    (listener: Listener) => subscribeThreadTurns(threadId, listener),
    [threadId]
  );
  return useSyncExternalStore(
    subscribeForThread,
    () => (threadId ? state.turnsByThread[threadId] ?? EMPTY_THREAD_TURNS : EMPTY_THREAD_TURNS),
    () => (threadId ? state.turnsByThread[threadId] ?? EMPTY_THREAD_TURNS : EMPTY_THREAD_TURNS)
  );
}

// ============================================================================
// Coalesce text, reasoning and tool previews in a single frame.
// ============================================================================

type PendingTrajectoryOp =
  | { kind: "reasoning"; delta: string }
  | { kind: "text"; delta: string }
  | { kind: "tool"; callId: string }
  | { kind: "step"; step: TrajectoryStep };

interface PendingDelta {
  threadId: string;
  text: string;
  reasoning: string;
  tools: Map<string, ToolCallRecord>;
  ops: PendingTrajectoryOp[];
}

const pendingDeltas = new Map<string, PendingDelta>();
let deltaRafId: number | null = null;

function applyLiveTrajectoryOps(
  turnId: string,
  prevSteps: TrajectoryStep[],
  ops: PendingTrajectoryOp[]
): TrajectoryStep[] {
  if (ops.length === 0) return prevSteps;
  const steps = prevSteps.slice();
  const seenTools = new Set<string>();
  for (const s of steps) {
    if (s.kind === "tool") seenTools.add(s.callId);
  }
  const closeLastAssistant = (ts: string) => {
    const last = steps[steps.length - 1];
    if (last && last.kind === "assistant" && !last.completedAt) {
      steps[steps.length - 1] = { ...last, completedAt: ts };
    }
  };
  for (const op of ops) {
    const nowIso = new Date().toISOString();
    if (op.kind === "reasoning" || op.kind === "text") {
      if (!op.delta) continue;
      const last = steps[steps.length - 1];
      if (last && last.kind === "assistant" && last.phase === op.kind && !last.completedAt) {
        steps[steps.length - 1] = { ...last, text: last.text + op.delta };
      } else {
        closeLastAssistant(nowIso);
        steps.push({
          kind: "assistant",
          id: `${turnId}:live:${op.kind}:${steps.length + 1}`,
          phase: op.kind,
          text: op.delta,
          startedAt: nowIso,
          completedAt: null,
        });
      }
    } else if (op.kind === "tool") {
      closeLastAssistant(nowIso);
      if (!seenTools.has(op.callId)) {
        seenTools.add(op.callId);
        steps.push({ kind: "tool", callId: op.callId });
      }
    } else if (op.kind === "step") {
      closeLastAssistant(nowIso);
      const step = op.step;
      if (step.kind === "tool") {
        if (!seenTools.has(step.callId)) {
          seenTools.add(step.callId);
          steps.push(step);
        }
      } else {
        const existingIdx = steps.findIndex((s) => s.kind !== "tool" && s.id === step.id);
        if (existingIdx >= 0) {
          steps[existingIdx] = step;
        } else {
          steps.push(step);
        }
      }
    }
  }
  return steps;
}

function flushPendingDeltas() {
  deltaRafId = null;
  if (pendingDeltas.size === 0) return;

  const batch = new Map(pendingDeltas);
  pendingDeltas.clear();

  let nextTurnsByThread: Record<string, TurnRecord[]> | null = null;
  let nextLiveTrajectory: Record<string, TrajectoryStep[]> | null = null;
  const touchedThreads = new Set<string>();

  for (const [turnId, delta] of batch.entries()) {
    const sourceMap: Record<string, TurnRecord[]> =
      nextTurnsByThread ?? state.turnsByThread;
    const currentTurns: TurnRecord[] | undefined = sourceMap[delta.threadId];
    if (!currentTurns) continue;
    const idx = currentTurns.findIndex((t) => t.turnId === turnId);
    if (idx === -1) continue;

    const existing = currentTurns[idx]!;
    if (existing.status !== "running" && existing.status !== "pending") continue;
    let toolCalls = existing.toolCalls;
    if (delta.tools.size) {
      toolCalls = existing.toolCalls.map((call) => {
        const replacement = delta.tools.get(call.callId);
        delta.tools.delete(call.callId);
        return replacement ?? call;
      });
      toolCalls.push(...delta.tools.values());
    }
    const updatedTurn: TurnRecord = {
      ...existing,
      toolCalls,
      assistantText: delta.text
        ? existing.assistantText + delta.text
        : existing.assistantText,
      reasoningText: delta.reasoning
        ? existing.reasoningText + delta.reasoning
        : existing.reasoningText,
    };

    const nextArr = currentTurns.slice();
    nextArr[idx] = updatedTurn;
    if (!nextTurnsByThread) {
      nextTurnsByThread = { ...state.turnsByThread };
    }
    nextTurnsByThread[delta.threadId] = nextArr;
    if (delta.ops.length > 0) {
      if (!nextLiveTrajectory) {
        nextLiveTrajectory = { ...state.liveTrajectoryByTurn };
      }
      const prevSteps = nextLiveTrajectory[turnId] ?? [];
      nextLiveTrajectory[turnId] = applyLiveTrajectoryOps(turnId, prevSteps, delta.ops);
    }
    touchedThreads.add(delta.threadId);
  }

  if (!nextTurnsByThread) return;
  state = trimTurnCache({
    ...state,
    turnsByThread: nextTurnsByThread,
    liveTrajectoryByTurn: nextLiveTrajectory ?? state.liveTrajectoryByTurn,
  });
  notifyTurnDeltas(touchedThreads);
}

function enqueueTurnDelta(
  threadId: string,
  turnId: string,
  textDelta?: string | null,
  reasoningDelta?: string | null,
  tool?: ToolCallRecord,
  step?: TrajectoryStep
) {
  if (!textDelta && !reasoningDelta && !tool && !step) return;
  let entry = pendingDeltas.get(turnId);
  if (!entry) {
    entry = { threadId, text: "", reasoning: "", tools: new Map(), ops: [] };
    pendingDeltas.set(turnId, entry);
  }
  if (reasoningDelta) {
    entry.reasoning += reasoningDelta;
    entry.ops.push({ kind: "reasoning", delta: reasoningDelta });
  }
  if (textDelta) {
    entry.text += textDelta;
    entry.ops.push({ kind: "text", delta: textDelta });
  }
  if (tool) {
    entry.tools.set(tool.callId, tool);
    entry.ops.push({ kind: "tool", callId: tool.callId });
  }
  if (step) {
    entry.ops.push({ kind: "step", step });
  }
  // WebKit may suspend animation frames while hidden. Bound pending UI work
  // even if the CLI keeps streaming until the user restores the window.
  if (typeof window === "undefined" || typeof document === "undefined") {
    flushPendingDeltas();
    return;
  }
  if (document.hidden && (entry.text.length + entry.reasoning.length >= 65536 || entry.tools.size >= 128)) {
    if (deltaRafId !== null) window.cancelAnimationFrame(deltaRafId);
    flushPendingDeltas();
    return;
  }
  if (deltaRafId === null) {
    deltaRafId = window.requestAnimationFrame(flushPendingDeltas);
  }
}

// ============================================================================
// Helpers
// ============================================================================

function upsertById<T>(
  list: T[],
  item: T,
  getId: (x: T) => string,
  prepend = true
): T[] {
  const id = getId(item);
  const idx = list.findIndex((x) => getId(x) === id);
  if (idx === -1) return prepend ? [item, ...list] : [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

export function pushToast(
  message: string,
  level: ToastItem["level"] = "info",
  action?: ToastAction,
  durationMs = action ? 6000 : 4200
) {
  const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  setState((prev) => ({
    ...prev,
    toasts: [...prev.toasts.slice(-3), { id, level, message, action }],
  }));
  const timer: unknown = globalThis.setTimeout(() => {
    dismissToast(id);
  }, durationMs);
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: unknown }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
}

export function dismissToast(id: string) {
  setState((prev) => ({
    ...prev,
    toasts: prev.toasts.filter((t) => t.id !== id),
  }));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Unexpected error";
}

// ============================================================================
// Engine Event Dispatcher
// ============================================================================

function applyThreadUpdate(thread: ThreadRecord, fromReply = false) {
  if (state.turnSaveFailures[thread.threadId]) thread = { ...thread, status: "error" };
  setState((prev) => {
    const index = prev.threads.findIndex((t) => t.threadId === thread.threadId);
    // A reply arriving after deletion must not resurrect the thread.
    if (index < 0) return fromReply ? prev : { ...prev, threads: [thread, ...prev.threads] };
    if (!shouldApplyThreadUpdate(prev.threads[index]!, thread)) return prev;
    const threads = prev.threads.slice();
    threads[index] = thread;
    return { ...prev, threads };
  });
}

const threadUpdates = createThreadUpdates(
  async (input) => applyThreadUpdate(await cmd.updateThread(input), true),
  (err) => pushToast(`Update thread failed: ${errorMessage(err)}`, "error"),
);

export function usePendingThreadUpdate(threadId: string) {
  return useSyncExternalStore(threadUpdates.subscribe, () => threadUpdates.latest(threadId));
}

// The native host emits a single project_deleted event for a cascading delete.
function forgetProjectDraft(projectId: string) {
  const key = draftKeyForProject(projectId);
  try { saveDraftComputerScope(key); } catch { /* Retain restriction if storage is unavailable. */ }
  draftConfigsByKey.delete(key);
  draftUserModifiedKeys.delete(key);
  if (state.messageQueues[key]) setMessageQueue(key, [], false);
  composerDrafts.discard(key);
  setState((prev) => {
    const clearDraft = prev.draftThread?.projectId === projectId;
    const hasPrep = key in prev.preparingThreads;
    const hasScope = key in prev.threadComputerScopes;
    if (!clearDraft && !hasPrep && !hasScope) return prev;
    let preparingThreads = prev.preparingThreads;
    if (hasPrep) {
      preparingThreads = { ...prev.preparingThreads };
      delete preparingThreads[key];
    }
    let threadComputerScopes = prev.threadComputerScopes;
    if (hasScope) {
      threadComputerScopes = { ...prev.threadComputerScopes };
      delete threadComputerScopes[key];
    }
    return {
      ...prev,
      draftThread: clearDraft ? null : prev.draftThread,
      preparingThreads,
      threadComputerScopes,
    };
  });
}

function syncProjectDraftSettings(proj: ProjectRecord) {
  const key = draftKeyForProject(proj.projectId);
  const cached = draftConfigsByKey.get(key);
  if (!cached) return;
  const clamped = clampExecutionMode(cached.executionMode, proj.maxExecutionMode);
  const changedAgent = proj.ssh && !draftUserModifiedKeys.has(key) && cached.activeAgentId !== proj.defaultAgentId;
  if (clamped === cached.executionMode && !changedAgent) return;
  const updated: DraftThread = {
    ...cached, executionMode: clamped,
    ...(changedAgent && {
      activeAgentId: proj.defaultAgentId, activeModelId: null, reasoningEffort: null, inferenceSpeed: null,
    }),
  };
  draftConfigsByKey.set(key, updated);
  setState((prev) =>
    prev.draftThread?.draftKey === key ? { ...prev, draftThread: updated } : prev
  );
}

// Every direct chat reuses the same key. A blank composer may take new
// defaults, but a pending submission must stay bound to its original agent.
function hasDraftContent(key: string): boolean {
  const editor = composerDrafts.forThread(key).read();
  return !!(editor.prompt || editor.attachments.length || editor.pending || editor.reEdit ||
    state.messageQueues[key]?.items.length || state.preparingThreads[key]);
}

function resolveNewAgent(
  project?: ProjectRecord,
  doctorItems = state.doctorChecked ? state.doctorItems : undefined
) {
  const preferred = project?.defaultAgentId ?? state.settings.defaultAgentId;
  // Never reroute a project prompt to the desktop agent. If the saved
  // agent is unavailable, the composer asks for an explicit new choice.
  if (project || !doctorItems) return preferred;
  return resolveDefaultSelectableAgent(
    [preferred], doctorItems, state.settings, state.customAgents, true
  ) ?? preferred;
}

function buildFreshDraft(projectId: string | null, doctorItems?: AgentDoctorItem[]): DraftThread {
  const normalizedProjectId = projectId?.trim() || null;
  const draftKey = draftKeyForProject(normalizedProjectId);
  const proj = normalizedProjectId
    ? state.projects.find((p) => p.projectId === normalizedProjectId)
    : undefined;

  const activeAgentId = resolveNewAgent(proj, doctorItems);
  const defaults = normalizedProjectId ? proj : state.settings.agentOverrides?.[activeAgentId];
  const builtin = !proj?.ssh && isBuiltinAgent(activeAgentId, state.customAgents);

  const executionMode = clampExecutionMode(
    proj?.defaultExecutionMode ?? "supervised",
    proj?.maxExecutionMode
  );

  return {
    draftKey,
    projectId: normalizedProjectId,
    activeAgentId,
    activeModelId: builtin ? builtinDefault(state.llmConfig, proj) : defaults?.defaultModelId ?? null,
    reasoningEffort: builtin ? builtinDefaultEffort(state.llmConfig, proj) : defaults?.defaultReasoningEffort ?? null,
    inferenceSpeed: builtin ? null : proj?.defaultInferenceSpeed ?? null,
    executionMode,
  };
}

function forgetThreads(ids: Set<string>) {
  if (!ids.size) return;
  for (const id of ids) {
    composerDrafts.discard(id);
    queueDrags.delete(id);
    recentlyViewed.delete(id);
    pageRequests.delete(id);
    diffRequests.delete(id);
  }
  setState((prev) => {
    const threads = prev.threads.filter((thread) => !ids.has(thread.threadId));
    const turnsByThread = { ...prev.turnsByThread };
    const preparingThreads = { ...prev.preparingThreads };
    const messageQueues = { ...prev.messageQueues };
    const loadedTurnThreads = { ...prev.loadedTurnThreads };
    const diffCountByThread = { ...prev.diffCountByThread };
    const diffStatsByThread = { ...prev.diffStatsByThread };
    const threadComputerScopes = { ...prev.threadComputerScopes };
    const turnSaveFailures = { ...prev.turnSaveFailures };
    for (const id of ids) {
      delete turnsByThread[id];
      delete preparingThreads[id];
      delete messageQueues[id];
      delete loadedTurnThreads[id];
      delete diffCountByThread[id];
      delete diffStatsByThread[id];
      delete threadComputerScopes[id];
      delete turnSaveFailures[id];
    }
    const nextActiveId =
      prev.activeThreadId && ids.has(prev.activeThreadId)
        ? threads.find((thread) => !thread.archived)?.threadId ?? null
        : prev.activeThreadId;
    const nextActiveThread = nextActiveId
      ? threads.find((thread) => thread.threadId === nextActiveId)
      : null;
    const nextTab =
      nextActiveThread && nextActiveThread.projectId === null && prev.activeTab === "diff"
        ? "chat"
        : prev.activeTab;
    return {
      ...prev, threads, turnsByThread, preparingThreads, messageQueues, loadedTurnThreads, diffCountByThread, diffStatsByThread,
      threadComputerScopes, turnSaveFailures,
      activeThreadId: nextActiveId,
      activeTab: nextTab,
    };
  });
}

function updateOlliePause(threadId: string, turnId: string, paused: boolean, hydrate = false) {
  setState((prev) => {
    const turns = prev.turnsByThread[threadId];
    const last = turns?.at(-1);
    // A late reply cannot change a newer event, finished turn or queued successor.
    if (!turns || !last || last.turnId !== turnId || last.status !== "running" ||
        !isBuiltinAgent(last.agentId, prev.customAgents) || last.olliePaused === paused ||
        (hydrate && last.olliePaused !== undefined)) return prev;
    return {
      ...prev,
      turnsByThread: { ...prev.turnsByThread, [threadId]: [...turns.slice(0, -1), { ...last, olliePaused: paused }] },
    };
  });
}

export function handleEngineEvent(event: EngineEvent) {
  switch (event.type) {
    case "turn_save_failed": {
      const { turn } = event.failure;
      pendingDeltas.delete(turn.turnId);
      pauseMessageQueue(turn.threadId);
      setState((prev) => ({
        ...prev,
        turnSaveFailures: { ...prev.turnSaveFailures, [turn.threadId]: event.failure },
        turnsByThread: {
          ...prev.turnsByThread,
          [turn.threadId]: upsertById(prev.turnsByThread[turn.threadId] ?? [], turn, (t) => t.turnId, false),
        },
        threads: prev.threads.map((thread) => thread.threadId === turn.threadId
          ? { ...thread, status: "error" } : thread),
      }));
      break;
    }
    case "ssh_status_changed":
      storeActions.setSshConnected(event.identity, event.connected, event.agents);
      break;
    case "project_updated":
      setState((prev) => ({
        ...prev,
        projects: upsertById(prev.projects, event.project, (p) => p.projectId),
      }));
      syncProjectDraftSettings(event.project);
      break;

    case "project_deleted":
      forgetProjectDraft(event.projectId);
      forgetThreads(new Set(state.threads
        .filter((thread) => thread.projectId !== null && thread.projectId === event.projectId)
        .map((thread) => thread.threadId)));
      setState((prev) => ({
        ...prev,
        projects: prev.projects.filter((p) => p.projectId !== event.projectId),
      }));
      break;

    case "thread_updated": {
      const { threadId, status } = event.thread;
      const wasBusy = state.messageQueues[threadId] && status === "idle" &&
        state.threads.some((thread) => thread.threadId === threadId && isThreadRunning(thread, undefined));
      applyThreadUpdate(event.thread);
      if (wasBusy) scheduleNextMessage(threadId);
      break;
    }

    case "thread_deleted":
      forgetThreads(new Set([event.threadId]));
      break;

    case "review_queued":
      setState((prev) => ({
        ...prev,
        preparingThreads: {
          ...prev.preparingThreads,
          [event.threadId]: { kind: "review", turnSeq: event.turnSeq, agentId: event.agentId },
        },
      }));
      break;

    case "review_skipped": {
      const job = state.preparingThreads[event.threadId];
      if (job?.kind === "review" && job.turnSeq === event.turnSeq) {
        setState((prev) => ({
          ...prev,
          preparingThreads: clearPreparing(prev.preparingThreads, event.threadId, job),
        }));
        if (/cancelled/i.test(event.reason)) pauseMessageQueue(event.threadId);
        else scheduleNextMessage(event.threadId);
      }
      pushToast(createTranslator(state.settings.locale)("reviewSkipped", {
        seq: event.turnSeq, reason: event.reason,
      }), "warn");
      break;
    }

    case "turn_started": {
      for (const [turnId, delta] of pendingDeltas.entries()) {
        if (delta.threadId === event.turn.threadId && turnId !== event.turn.turnId) {
          pendingDeltas.delete(turnId);
        }
      }
      const prevCached = state.turnsByThread[event.turn.threadId];
      const truncated = !!prevCached?.some(
        (t) => t.seq >= event.turn.seq && t.turnId !== event.turn.turnId
      );
      if (truncated) {
        pageRequests.delete(event.turn.threadId);
        diffRequests.delete(event.turn.threadId);
      }
      const activeReEdit = composerDrafts.forThread(event.turn.threadId).read().reEdit;
      if (activeReEdit && activeReEdit.turnSeq >= event.turn.seq) {
        composerDrafts.forThread(event.turn.threadId).clearReEdit();
      }
      setState((prev) => {
        const { threadId, reviewOfSeq } = event.turn;
        const job = prev.preparingThreads[threadId];
        const reviewStarted = job?.kind === "review" && job.turnSeq === reviewOfSeq;
        const existing = (prev.turnsByThread[threadId] ?? []).filter(
          (t) => t.seq < event.turn.seq || t.turnId === event.turn.turnId
        );
        const updated = upsertById(existing, event.turn, (t) => t.turnId, false);
        const clearStaleDiffSeq =
          prev.activeThreadId === threadId &&
          prev.diffTurnSeq !== null &&
          prev.diffTurnSeq >= event.turn.seq;
        return {
          ...prev,
          preparingThreads: reviewStarted
            ? clearPreparing(prev.preparingThreads, threadId, job)
            : prev.preparingThreads,
          scrollToTurnSeq: reviewStarted && prev.activeThreadId === threadId
            ? event.turn.seq
            : prev.scrollToTurnSeq,
          diffTurnSeq: clearStaleDiffSeq ? null : prev.diffTurnSeq,
          turnsByThread: {
            ...prev.turnsByThread,
            [threadId]: updated.length > 4 * PAGE_SIZE
              ? updated.slice(-3 * PAGE_SIZE)
              : updated,
          },
          liveTrajectoryByTurn: {
            ...prev.liveTrajectoryByTurn,
            [event.turn.turnId]: [],
          },
          trajectoryVersionByThread: truncated
            ? {
                ...prev.trajectoryVersionByThread,
                [threadId]: (prev.trajectoryVersionByThread[threadId] ?? 0) + 1,
              }
            : prev.trajectoryVersionByThread,
        };
      });
      break;
    }

    case "turn_metadata_updated":
      setState((prev) => {
        const existing = prev.turnsByThread[event.threadId];
        if (!existing) return prev;
        const idx = existing.findIndex((t) => t.turnId === event.turnId);
        if (idx === -1) return prev;
        const turn = existing[idx]!;
        const updatedTurn = mergeTurnMetadata(turn, {
          modelId: event.modelId,
          reasoningEffort: event.reasoningEffort,
          inferenceSpeed: event.inferenceSpeed,
        });
        if (updatedTurn === turn) return prev;
        const nextArr = existing.slice();
        nextArr[idx] = updatedTurn;
        return {
          ...prev,
          turnsByThread: { ...prev.turnsByThread, [event.threadId]: nextArr },
        };
      });
      break;

    case "turn_delta":
      enqueueTurnDelta(
        event.threadId,
        event.turnId,
        event.textDelta,
        event.reasoningDelta
      );
      break;

    case "tool_call_updated":
      enqueueTurnDelta(event.threadId, event.turnId, null, null, event.toolCall);
      break;

    case "trajectory_step_added":
      enqueueTurnDelta(event.threadId, event.turnId, null, null, undefined, event.step);
      break;

    case "ollie_pause_changed":
      updateOlliePause(event.threadId, event.turnId, event.paused);
      break;

    case "plan_updated":
      setState((prev) => {
        const existing = prev.turnsByThread[event.threadId];
        if (!existing) return prev;
        const idx = existing.findIndex((t) => t.turnId === event.turnId);
        if (idx === -1) return prev;
        const turn = existing[idx]!;
        if (turn.status !== "running" && turn.status !== "pending") return prev;
        const nextArr = existing.slice();
        nextArr[idx] = { ...turn, planItems: event.planItems };
        return {
          ...prev,
          turnsByThread: { ...prev.turnsByThread, [event.threadId]: nextArr },
        };
      });
      break;

    case "turn_finished":
      // Drop any queued delta for this finished turn before committing canonical record
      pendingDeltas.delete(event.turn.turnId);
      setState((prev) => {
        const existing = prev.turnsByThread[event.turn.threadId] ?? [];
        const prevTurn = existing.find((t) => t.turnId === event.turn.turnId);
        const mergedTurn: TurnRecord = prevTurn
          ? {
              ...event.turn,
              modelId: event.turn.modelId?.trim() || prevTurn.modelId,
              reasoningEffort:
                event.turn.reasoningEffort?.trim() || prevTurn.reasoningEffort,
              inferenceSpeed:
                event.turn.inferenceSpeed?.trim() || prevTurn.inferenceSpeed || null,
            }
          : event.turn;
        const updated = upsertById(
          existing,
          mergedTurn,
          (t) => t.turnId,
          false
        );
        const { [event.turn.turnId]: _droppedLive, ...restLive } = prev.liveTrajectoryByTurn;
        const turnSaveFailures = { ...prev.turnSaveFailures };
        if (turnSaveFailures[event.turn.threadId]?.turn.turnId === event.turn.turnId) {
          delete turnSaveFailures[event.turn.threadId];
        }
        return {
          ...prev,
          turnSaveFailures,
          turnsByThread: {
            ...prev.turnsByThread,
            [event.turn.threadId]: updated,
          },
          liveTrajectoryByTurn: restLive,
          trajectoryVersionByThread: {
            ...prev.trajectoryVersionByThread,
            [event.turn.threadId]: (prev.trajectoryVersionByThread[event.turn.threadId] ?? 0) + 1,
          },
        };
      });
      // The same plan may have automated follow-ups in several chats. Pause
      // those queues together without applying an inferred reset time to them.
      const limited = limitedChatgptVersion(event.turn, state.customAgents);
      if (limited) {
        for (const [id, queue] of Object.entries(state.messageQueues)) {
          if (queue.items.some(({ settings }) => {
            if (!isBuiltinAgent(settings.agentId, state.customAgents)) return false;
            const provider = findBuiltinModel(state.llmConfig, settings.modelId)?.provider;
            return provider?.id === "chatgpt" && provider.version === limited;
          })) pauseMessageQueue(id);
        }
      }
      // Refresh diff file count badge for this thread
      if (event.turn.reviewOfSeq == null) {
        void storeActions.refreshDiffCount(event.turn.threadId, event.turn.seq);
      }
      if (state.turnsByThread[event.turn.threadId]?.at(-1)?.turnId === event.turn.turnId) {
        if (event.turn.status === "completed") scheduleNextMessage(event.turn.threadId);
        else pauseMessageQueue(event.turn.threadId);
      }
      break;

    case "approval_requested":
      setState((prev) => ({
        ...prev,
        pendingApprovals: upsertById(
          prev.pendingApprovals,
          event.approval,
          (a) => a.approvalId,
          false
        ),
      }));
      break;

    case "approval_resolved":
      setState((prev) => ({
        ...prev,
        pendingApprovals: prev.pendingApprovals.filter(
          (a) => a.approvalId !== event.approval.approvalId
        ),
      }));
      break;

    case "question_requested":
      setState((prev) => ({
        ...prev,
        pendingQuestions: upsertById(
          prev.pendingQuestions,
          event.question,
          (q) => q.questionId,
          false
        ),
      }));
      break;

    case "question_resolved":
      setState((prev) => ({
        ...prev,
        pendingQuestions: prev.pendingQuestions.filter(
          (q) => q.questionId !== event.question.questionId
        ),
      }));
      break;

    case "account_updated":
      setState((prev) => ({
        ...prev,
        accounts: upsertById(
          prev.accounts,
          event.account,
          (a) => a.accountId,
          false
        ),
      }));
      break;

    case "account_deleted":
      setState((prev) => ({
        ...prev,
        accounts: prev.accounts.filter((a) => a.accountId !== event.accountId),
      }));
      break;

    case "models_discovered":
      lastModelFetchAt.set(event.agentId, Date.now());
      setState((prev) => {
        const derivedEfforts = deriveEffortsFromModels(event.models);
        const hasSpeedMetadata = event.models.some(
          (m) => m.supportedSpeeds !== undefined
        );
        const derivedSpeeds = deriveSpeedsFromModels(event.models);
        const nextDoctorItems = prev.doctorItems.map((item) =>
          item.agentId === event.agentId
            ? {
                ...item,
                models: event.models,
                modelsLive: true,
                supportedEfforts:
                  derivedEfforts.length > 0 ? derivedEfforts : item.supportedEfforts,
                supportedSpeeds: hasSpeedMetadata
                  ? derivedSpeeds
                  : item.supportedSpeeds,
              }
            : item
        );
        return {
          ...prev,
          doctorItems: nextDoctorItems,
          discoveredModels: {
            ...prev.discoveredModels,
            [event.agentId]: event.models,
          },
          modelsLiveByAgent: {
            ...prev.modelsLiveByAgent,
            [event.agentId]: true,
          },
          modelsLoadingByAgent: {
            ...prev.modelsLoadingByAgent,
            [event.agentId]: false,
          },
        };
      });
      break;

    case "keep_awake_changed":
      setState((prev) => ({
        ...prev,
        keepAwakeActive: event.active,
        settings: { ...prev.settings, keepAwakeMode: event.mode },
      }));
      break;

    case "power_changed":
      setState((prev) => ({ ...prev, onBattery: event.onBattery }));
      break;

    case "settings_updated":
      setState((prev) => ({
        ...prev,
        settings: event.settings,
      }));
      if (isBuiltinAgent("ollie", state.customAgents)) {
        for (const [id, queue] of Object.entries(state.messageQueues)) {
          if (queue.items.some(({ settings, input }) => settings.agentId === "ollie" &&
            (!isAgentEnabled("ollie", event.settings) || !toolsAvailable(input, event.settings, true)))) pauseMessageQueue(id);
        }
      }
      break;

    case "chrome_status_changed":
      setState((prev) => ({
        ...prev,
        chromeStatus: event.status,
      }));
      break;

    case "computer_control_changed":
      setState((prev) => ({
        ...prev,
        computerControlStatus: event.status,
      }));
      break;

    case "thread_computer_scope_changed":
      if (event.scope.mode === "paused" &&
          state.threadComputerScopes[event.threadId]?.mode === "locked_window" &&
          !savingComputerScopes.has(event.threadId)) {
        pushToast(createTranslator(state.settings.locale)("computerScopeWindowLost"), "warn");
      }
      setState((prev) => ({
        ...prev,
        threadComputerScopes: {
          ...prev.threadComputerScopes,
          [event.threadId]: event.scope,
        },
      }));
      break;

    case "system_notice": {
      const level: ToastItem["level"] =
        event.level === "error"
          ? "error"
          : event.level === "warn" || event.level === "warning"
            ? "warn"
            : "info";
      pushToast(event.message, level);
      break;
    }
  }
}

// ============================================================================
// Actions
// ============================================================================

let initTask: Promise<void> | null = null;
let settingsWrite: Promise<boolean> | null = null;
let inFlightDoctor: Promise<void> | null = null;
let inFlightBrowserDoctor: Promise<void> | null = null;
let browserRequestSeq = 0;
let inFlightComputerDoctor: Promise<ComputerDoctorStatus | null> | null = null;
let computerDoctorRequestSeq = 0;
const inFlightModelRefreshes = new Map<string, Promise<void>>();
const lastModelFetchAt = new Map<string, number>();
const MODEL_REFRESH_TTL_MS = 60_000;

async function saveSettings(patch: Partial<AppSettings>): Promise<boolean> {
  const previous = state.settings;
  const next = { ...previous, ...patch };
  // Renaming or removing a server unmounts its editor. Keep the old list
  // and its drafts until the backend accepts the change.
  if (patch.mcpServers === undefined) {
    setState((prev) => ({ ...prev, settings: next }));
  }
  try {
    const saved = await cmd.updateSettings(next);
    setState((prev) => ({ ...prev, settings: saved }));
    return true;
  } catch (err) {
    setState((prev) => prev.settings === next ? { ...prev, settings: previous } : prev);
    pushToast(`Failed to save settings: ${errorMessage(err)}`, "error");
    return false;
  }
}

function deriveEffortsFromModels(models: AgentModelDescriptor[]): string[] {
  const order = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ];
  const seen = new Set<string>();
  const extra: string[] = [];
  for (const m of models) {
    if (!m.supportedEfforts) continue;
    for (const ef of m.supportedEfforts) {
      const norm = ef.trim().toLowerCase();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      if (!order.includes(norm)) extra.push(norm);
    }
  }
  const ordered = order.filter((ef) => seen.has(ef));
  return [...ordered, ...extra];
}

function deriveSpeedsFromModels(models: AgentModelDescriptor[]): string[] {
  const order = ["standard", "fast"];
  const seen = new Set<string>();
  const extra: string[] = [];
  for (const m of models) {
    if (!m.supportedSpeeds) continue;
    for (const sp of m.supportedSpeeds) {
      const raw = sp.trim().toLowerCase();
      const norm = raw === "priority" ? "fast" : raw;
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      if (!order.includes(norm)) extra.push(norm);
    }
  }
  const ordered = order.filter((sp) => seen.has(sp));
  return [...ordered, ...extra];
}

async function bootstrap() {
  // Listen before reading the snapshot, but do not apply events until it has
  // been installed. In particular a WebView reload can observe a running
  // turn completing while the configuration/keychain reads are still pending.
  let buffering = true;
  let disposed = false;
  const events: EngineEvent[] = [];
  let bufferedBytes = 0;
  let overflow = false;
  let unlisten: (() => void) | undefined;
  setState((prev) => ({ ...prev, bootstrapError: null }));
  try {
    unlisten = await cmd.subscribeEngineEvents((event) => {
      if (disposed) return;
      if (!buffering) return handleEngineEvent(event);
      if (overflow) return;
      bufferedBytes += JSON.stringify(event).length * 2;
      if (events.length >= 4096 || bufferedBytes > 8 * 1024 * 1024) {
        overflow = true;
        return;
      }
      events.push(event);
    });
    const [boot, pending, llmConfig] = await Promise.all([
      cmd.bootstrapState(), cmd.listPendingMessages(),
      getLlmConfig().catch((error) => {
        pushToast(`LLM configuration: ${errorMessage(error)}`, "error");
        return state.llmConfig;
      }),
    ]);
    if (overflow) throw new Error("Startup event buffer exceeded its limit. Please retry.");
    const firstThread = boot.threads.find((t) => !t.archived) ?? null;
    const arenaThreads = boot.threads.filter((th) => !th.archived);

    setState((prev) => ({
      ...prev,
      isPreviewMode: !cmd.isTauriRuntime(),
      platform: boot.platform,
      arch: boot.arch,
      appVersion: boot.appVersion,
      settings: boot.settings,
      llmConfig,
      projects: boot.projects,
      threads: boot.threads,
      messageQueues: restoreMessageQueues(pending),
      pendingApprovals: boot.pendingApprovals,
      pendingQuestions: boot.pendingQuestions,
      accounts: boot.accounts,
      customAgents: boot.customAgents,
      keepAwakeActive: boot.keepAwakeActive,
      onBattery: boot.onBattery,
      availableIdes: boot.availableIdes,
      activeThreadId: prev.draftThread
        ? null
        : (prev.activeThreadId ?? firstThread?.threadId ?? null),
      arenaLeftThreadId: prev.arenaLeftThreadId ?? arenaThreads[0]?.threadId ?? null,
      arenaRightThreadId:
        prev.arenaRightThreadId ?? arenaThreads[1]?.threadId ?? null,
    }));

    // Replay synchronously in delivery order. Snapshot entities are upserts;
    // deletions and resolved gates must win over an older snapshot. Keep
    // buffering during replay in case a subscriber synchronously emits.
    for (const failure of boot.unsavedTurns ?? []) handleEngineEvent({ type: "turn_save_failed", failure });
    for (let index = 0; index < events.length; index++) handleEngineEvent(events[index]!);
    events.length = 0;
    buffering = false;
    setState((prev) => ({ ...prev, bootstrapped: true }));

    // A webview reload may keep the native session alive. This only queries
    // the engine's in-memory status and never initiates SSH during startup.
    const targets = new Map(boot.projects.flatMap(({ ssh }) => ssh ? [[ssh.identity, ssh] as const] : []));
    for (const [identity, ssh] of targets) {
      if (state.connectedSsh.has(identity)) continue;
      pendingSshRestore.add(identity);
      void cmd.sshAgents(ssh).then((agents) => {
        // Disconnected hosts return no agents. A newer connection event
        // invalidates this in-flight lookup for that identity only.
        if (pendingSshRestore.has(identity) && agents.length) {
          storeActions.setSshConnected(identity, true, agents);
        }
      }).catch(() => {}).finally(() => pendingSshRestore.delete(identity));
    }
    // The mounted chat/arena pane requests its own history. Doctor only
    // checks executable availability; model probing follows the UI policy.
    void storeActions.runDoctor();
    void storeActions.refreshComputerControlStatus();
  } catch (err) {
    disposed = true;
    unlisten?.();
    events.length = 0;
    setState((prev) => ({
      ...prev, bootstrapped: false, bootstrapError: errorMessage(err),
    }));
  }
}

function requestPage(threadId: string, beforeSeq: number | null, force = false, limit = PAGE_SIZE) {
  if (force) pageRequests.delete(threadId);
  const requests = pageRequests.get(threadId) ?? new Map<number, Promise<boolean>>();
  pageRequests.set(threadId, requests);
  // A short seek and a full page may share the same upper bound.
  const requestId = (beforeSeq ?? 0) * (limit === PAGE_SIZE ? 1 : -1);
  const existing = requests.get(requestId);
  if (existing) return existing;
  const task = cmd.listTurnsPage(threadId, beforeSeq, limit)
    .then((page) => {
      // A revert, deletion or eviction invalidates all older replies.
      if (pageRequests.get(threadId) !== requests) return false;
      setState((prev) => {
        const current = prev.turnsByThread[threadId] ?? [];
        const turns = beforeSeq == null
          ? mergeLatestPage(current, page, force)
          : mergeTurnPage(current, page, beforeSeq - 1);
        return {
          ...prev,
          turnsByThread: { ...prev.turnsByThread, [threadId]: turns },
          loadedTurnThreads: { ...prev.loadedTurnThreads, [threadId]: true },
        };
      });
      return true;
    })
    .catch((err) => {
      if (pageRequests.get(threadId) === requests) {
        if (beforeSeq == null) {
          setState((prev) => ({
            ...prev,
            loadedTurnThreads: { ...prev.loadedTurnThreads, [threadId]: false },
          }));
        }
        pushToast(`Failed to load turns: ${errorMessage(err)}`, "error");
      }
      return false;
    })
    .finally(() => {
      requests.delete(requestId);
      if (!requests.size && pageRequests.get(threadId) === requests) pageRequests.delete(threadId);
    });
  requests.set(requestId, task);
  return task;
}

let nextMessageId = 0;
// A local preparation can be stopped before the native scheduler knows
// about it. Key by job identity so a late stop never poisons the next send.
const localPreparations = new WeakMap<PendingTurn, "waiting" | "cancelled">();

function queueSettings(thread: ThreadRecord | DraftThread, input?: SendMessageInput): QueueSettings {
  const project = state.projects.find((p) => p.projectId === thread.projectId);
  const agentId = input?.agentId ?? thread.activeAgentId;
  return {
    agentId,
    modelId: input?.modelId !== undefined ? input.modelId :
      agentId === thread.activeAgentId ? thread.activeModelId : null,
    executionMode: clampExecutionMode(input?.executionMode ?? thread.executionMode, project?.maxExecutionMode),
  };
}

// Bind before creation or durable enqueue. Never route a retry or a pending message
// through a new default, even if its original provider has been disconnected.
function prepareMessage(input: SendMessageInput, thread?: ThreadRecord | DraftThread, queued = false) {
  const agentId = input.agentId ?? thread?.activeAgentId;
  if (!isBuiltinAgent(agentId, state.customAgents)) return input.toolGrants?.length || input.ollieSkill ? undefined : input;
  const project = state.projects.find((p) => p.projectId === thread?.projectId);
  const modelId = queued ? input.modelId : input.modelId ??
    (thread?.activeAgentId === agentId ? thread?.activeModelId : undefined);
  const target = findBuiltinModel(state.llmConfig, modelId);
  const t = createTranslator(state.settings.locale);
  if (!isAgentEnabled("ollie", state.settings)) {
    pushToast(t("savedAgentMissingHint"), "warn", { label: t("openAgentsManager"), onClick: () => storeActions.openSettings("agents") });
    return;
  }
  if (!executionGrantMatches(input, thread?.activeModelId, thread && queueSettings(thread).executionMode) ||
      ((input.projectReadVersion === PROJECT_EXECUTION_VERSION || input.toolGrants?.length || input.ollieSkill) && thread?.activeAgentId !== "ollie")) {
    pushToast(t("ollieReauthorize"), "warn");
    return;
  }
  if (!target || !modelId) {
    pushToast(t("ollieModelMissing"), "warn", { label: t("ollieConnect"), onClick: () => storeActions.openSettings("llm") });
    return;
  }
  const reasoningEffort = input.reasoningEffort !== undefined ? input.reasoningEffort :
    !queued && thread?.activeAgentId === agentId && thread?.activeModelId === modelId ? thread.reasoningEffort : null;
  const issue = builtinInputIssue(target, input.attachments, reasoningEffort);
  if (issue) {
    pushToast(t(issue), "warn");
    return;
  }
  if (!toolsAvailable(input, state.settings, target.model.tools, project?.ssh)) {
    pushToast(t("ollieToolsChanged"), "warn");
    return;
  }
  const toolIssue = toolStateIssue(input.toolGrants, state.chromeStatus, state.threadComputerScopes[input.threadId]);
  if (toolIssue) {
    pushToast(t(toolIssue), "warn");
    return;
  }
  if (input.autoReview || input.inferenceSpeed ||
    (input.allowProjectRead && (!project || !target.model.tools))) {
    pushToast(t("ollieUnsupported"), "warn");
    return;
  }
  return { ...input, agentId, modelId, reasoningEffort, inferenceSpeed: null };
}

export function queueNeedsReview(saved: QueueSettings, current: QueueSettings, projectReadVersion?: number,
  toolGrants?: SendMessageInput["toolGrants"]) {
  return saved.agentId !== current.agentId || saved.modelId !== current.modelId ||
    ((projectReadVersion === PROJECT_EXECUTION_VERSION || !!toolGrants?.length) && saved.executionMode !== current.executionMode) ||
    clampExecutionMode(saved.executionMode, current.executionMode) !== saved.executionMode;
}

export function queueContext(thread: ThreadRecord | DraftThread, project?: ProjectRecord): QueueContext {
  return {
    historyEpoch: "historyEpoch" in thread ? thread.historyEpoch : 0,
    projectId: thread.projectId,
    worktreePath: "worktreePath" in thread ? thread.worktreePath : null,
    worktreeBranch: "worktreeBranch" in thread ? thread.worktreeBranch : null,
    repoRootPath: project?.repoRootPath ?? null,
    worktreePolicy: project?.worktreePolicy ?? null,
    defaultBranch: project?.defaultBranch ?? null,
    sshIdentity: project?.ssh?.identity ?? null,
  };
}

export function queueContextChanged(saved: QueueContext, thread: ThreadRecord | DraftThread, project?: ProjectRecord) {
  const current = queueContext(thread, project);
  return (Object.keys(current) as (keyof QueueContext)[]).some((key) => saved[key] !== current[key]);
}

function queuedMessage(thread: ThreadRecord | DraftThread, input: SendMessageInput): QueuedMessage {
  const project = state.projects.find((p) => p.projectId === thread.projectId);
  return {
    ...queueContext(thread, project), requestId: crypto.randomUUID(), uncertain: false,
    id: ++nextMessageId, input, settings: queueSettings(thread, input),
  };
}

function durableEntry({ id, settings, editDraft, steering, unsaved, ...entry }: QueuedMessage): QueueEntry {
  return { ...entry, input: { ...entry.input, ...settings } };
}

function restoreMessageQueues(entries: QueueEntry[]) {
  const queues: Record<string, MessageQueue> = {};
  for (const entry of entries) {
    const { threadId, agentId, modelId, executionMode } = entry.input;
    if (!agentId || !executionMode || modelId === undefined) throw new Error("Incomplete queued message");
    const queue = queues[threadId] ??= { items: [], paused: true, restored: true };
    queue.items.push({
      ...entry, id: ++nextMessageId,
      settings: { agentId, modelId, executionMode },
    });
  }
  return queues;
}

// Serialize optimistic edits per conversation, including drag/drop and removals.
// The native head stays durable until its turn and receipt commit together.
const queueWrites = new Map<string, Promise<boolean>>();
async function flushMessageQueue(threadId: string): Promise<boolean> {
  while (queueWrites.has(threadId)) {
    if (!await queueWrites.get(threadId)) return false;
  }
  return true;
}

function persistQueue(threadId: string, change: QueueMutation): Promise<boolean> {
  const previous = queueWrites.get(threadId);
  const write: Promise<boolean> = (async () => {
    if (previous && !await previous) return false;
    try {
      await cmd.mutateMessageQueue(threadId, change);
      return true;
    } catch (err) {
      if (change.kind === "add") {
        const saved = await cmd.listPendingMessages(threadId).catch(() => []);
        if (saved.some((entry) => entry.requestId === change.entry.requestId)) return true;
      }
      pauseMessageQueue(threadId);
      pushToast(createTranslator(state.settings.locale)("queueSaveFailed", { reason: errorMessage(err) }), "error");
      return false;
    }
  })().then(async (ok) => {
    if (queueWrites.get(threadId) !== write) return ok;
    if (!ok) {
      try {
        const saved = await cmd.listPendingMessages(threadId);
        if (isDraftThreadId(threadId) || state.threads.some((th) => th.threadId === threadId)) {
          setMessageQueue(threadId, restoreMessageQueues(saved)[threadId]?.items ?? [], true);
        }
      } catch {
        pauseMessageQueue(threadId);
      }
    }
    if (queueWrites.get(threadId) === write) {
      queueWrites.delete(threadId);
      if (ok) scheduleNextMessage(threadId);
    }
    return ok;
  });
  queueWrites.set(threadId, write);
  return write;
}

// The editor may already contain a different message after a failed first
// send. Keep both available even when storage itself is temporarily offline.
async function retainFirstSubmission(item: QueuedMessage) {
  const { threadId } = item.input;
  const prepend = (head: QueuedMessage) => {
    const rest = state.messageQueues[threadId]?.items.filter((i) => i.requestId !== head.requestId) ?? [];
    setMessageQueue(threadId, [head, ...rest], true);
  };
  prepend({ ...item, unsaved: false });
  const saved = await persistQueue(threadId, { kind: "add", entry: durableEntry(item), front: true });
  if (!saved && (isDraftThreadId(threadId) ? draftConfigsByKey.has(threadId)
    : state.threads.some((th) => th.threadId === threadId))) {
    prepend({ ...item, unsaved: true });
  }
  return saved;
}

export function currentComposerDraft(threadId: string) {
  return state.messageQueues[threadId]?.items.find((item) => item.editDraft)?.editDraft
    ?? composerDrafts.forThread(threadId);
}

function setMessageQueue(threadId: string, items: MessageQueue["items"], paused: boolean) {
  setState((prev) => {
    const messageQueues = { ...prev.messageQueues };
    if (items.length) messageQueues[threadId] = { items, paused, restored: paused && messageQueues[threadId]?.restored };
    else delete messageQueues[threadId];
    return { ...prev, messageQueues };
  });
}

function pauseMessageQueue(threadId: string) {
  const queue = state.messageQueues[threadId];
  if (queue && !queue.paused) setMessageQueue(threadId, queue.items, true);
}

function updateQueuedMessage(threadId: string, item: QueuedMessage) {
  const queue = state.messageQueues[threadId];
  if (!queue) return;
  const items = queue.items.map((entry) => entry.id === item.id ? item : entry);
  setMessageQueue(threadId, items, queue.paused);
}

// The turn and the thread can become idle in separate events. Wait for both
// and for any automatic review. A send acknowledgement alone is not enough.
function scheduleNextMessage(threadId: string) {
  if (!state.messageQueues[threadId] || state.preparingThreads[threadId] || state.turnSaveFailures[threadId]) return;
  const thread = state.threads.find((th) => th.threadId === threadId);
  if (!thread || isThreadRunning(thread, state.turnsByThread[threadId]?.at(-1))) return;
  queueMicrotask(async () => {
    const queue = state.messageQueues[threadId];
    if (!queue || queue.paused || queueDrags.has(threadId) || queueWrites.has(threadId) ||
        state.preparingThreads[threadId] || state.forkingThreads[threadId] || state.turnSaveFailures[threadId]) return;
    const current = state.threads.find((th) => th.threadId === threadId);
    if (!current || isThreadRunning(current, state.turnsByThread[threadId]?.at(-1))) return;
    const [head, ...rest] = queue.items;
    // Never send a half-edited message or race an outstanding steer acknowledgement.
    if (!head || head.editDraft || queue.items.some((item) => item.steering)) return;
    if (head.unsaved || head.uncertain || queueContextChanged(head, current, state.projects.find((p) => p.projectId === current.projectId))) {
      pauseMessageQueue(threadId);
      return;
    }
    setMessageQueue(threadId, rest, false);
    const sent = await storeActions.sendMessage(head.input, head.settings, head);
    if (!sent && state.threads.some((th) => th.threadId === threadId)) {
      const pending = state.messageQueues[threadId]?.items ?? [];
      if (pending.some((item) => item.requestId === head.requestId)) return;
      // Preserve follow-ups added while the native scheduler was preparing this turn.
      setMessageQueue(threadId, [head, ...pending], true);
    }
  });
}

async function sendPreparedMessage(input: SendMessageInput, requestId?: string) {
  try {
    return await cmd.sendMessage(input, requestId);
  } catch (error) {
    // A failed token refresh can invalidate the local account and model list
    // before a turn exists. Never overwrite a newer choice made in Settings.
    if (isChatgptModel(input.modelId)) {
      const previous = state.llmConfig;
      const current = await getLlmConfig().catch(() => null);
      if (current && state.llmConfig === previous) storeActions.setLlmConfig(current);
    }
    throw error;
  }
}

async function submitTurn(
  threadId: string,
  job: PendingTurn,
  invoke: () => Promise<TurnRecord> | undefined,
  requestId?: string,
): Promise<boolean> {
  if (state.preparingThreads[threadId] || state.forkingThreads[threadId]) return false;
  if (localPreparations.get(job) === "cancelled") return false;
  localPreparations.set(job, "waiting");
  setState((prev) => ({
    ...prev,
    preparingThreads: { ...prev.preparingThreads, [threadId]: job },
  }));
  let started: TurnRecord | undefined;
  try {
    const settings = threadUpdates.pending(threadId);
    if (settings && !(await settings)) return false;
    if (localPreparations.get(job) === "cancelled" || state.preparingThreads[threadId] !== job) return false;
    localPreparations.delete(job);
    started = await invoke();
    return !!started;
  } catch (err) {
    if (requestId && await cmd.queueReceipt(threadId, requestId).catch(() => null)) {
      // Keep follow-ups paused until the user can inspect the committed turn.
      if (state.threads.some((th) => th.threadId === threadId)) await requestPage(threadId, null, true);
      return true;
    }
    const reason = errorMessage(err);
    if (!/cancelled/i.test(reason)) {
      const t = createTranslator(state.settings.locale);
      pushToast(t(job.kind === "review" ? "reviewFailed" : "sendFailed", {
        reason: isBuiltinContextFull(reason) ? t(requestId ? "ollieQueueContextFull" : "ollieContextFull") : reason,
      }), "error");
    }
    return false;
  } finally {
    setState((prev) => {
      const preparingThreads = clearPreparing(prev.preparingThreads, threadId, job);
      return preparingThreads === prev.preparingThreads ? prev : { ...prev, preparingThreads };
    });
    // A very short turn can finish before its start acknowledgement arrives.
    const last = state.turnsByThread[threadId]?.at(-1);
    if (!started) pauseMessageQueue(threadId);
    else if (last?.turnId === started.turnId && last.status === "completed") scheduleNextMessage(threadId);
  }
}

async function prepareRecovery(threadId: string) {
  const check = () => {
    const thread = state.threads.find((th) => th.threadId === threadId);
    if (!thread || state.preparingThreads[threadId] || state.forkingThreads[threadId] ||
        isThreadRunning(thread, state.turnsByThread[threadId]?.at(-1))) {
      throw new Error("Wait for this conversation to finish before recovery.");
    }
  };
  check();
  storeActions.pauseMessageQueue(threadId);
  if (!await storeActions.flushMessageQueue(threadId)) throw new Error("Could not save pending messages.");
  check();
}

export const storeActions = {
  pauseMessageQueue,
  flushMessageQueue,
  async retryTurnSave(threadId: string) {
    const failure = state.turnSaveFailures[threadId];
    if (!failure) return;
    try {
      await cmd.retryTurnSave(threadId, failure.turn.turnId);
    } catch (error) {
      pushToast(errorMessage(error), "error");
    }
  },
  init() {
    if (!initTask) {
      const task = bootstrap().finally(() => {
        // A failed attempt is retryable. Successful initialization retains
        // its single listener and concurrent callers share the same task.
        if (!state.bootstrapped && initTask === task) initTask = null;
      });
      initTask = task;
    }
    return initTask;
  },

  setLlmConfig(llmConfig: LlmConfig) {
    // An unconfigured draft can gain its first target when the user returns from
    // Settings. Already selected targets, including stale ones, must stay pinned.
    for (const [key, draft] of draftConfigsByKey) {
      if (draft.activeModelId || !isBuiltinAgent(draft.activeAgentId, state.customAgents)) continue;
      const project = state.projects.find((p) => p.projectId === draft.projectId);
      if (project?.ssh) continue;
      const activeModelId = builtinDefault(llmConfig, project);
      if (activeModelId) draftConfigsByKey.set(key, {
        ...draft, activeModelId, reasoningEffort: builtinDefaultEffort(llmConfig, project),
      });
    }
    setState((prev) => ({
      ...prev, llmConfig,
      draftThread: prev.draftThread && (draftConfigsByKey.get(prev.draftThread.draftKey) ?? prev.draftThread),
    }));
    for (const [id, queue] of Object.entries(state.messageQueues)) {
      const queueProjectId = state.threads.find((t) => t.threadId === id)?.projectId
        ?? (state.draftThread?.draftKey === id ? state.draftThread.projectId : undefined);
      const queueSsh = state.projects.find((p) => p.projectId === queueProjectId)?.ssh;
      if (queue.items.some(({ settings, input }) => {
        if (!isBuiltinAgent(settings.agentId, state.customAgents)) return false;
        const found = findBuiltinModel(llmConfig, settings.modelId);
        return !found || !!builtinInputIssue(found, input.attachments, input.reasoningEffort) ||
          !toolsAvailable(input, state.settings, found.model.tools, queueSsh) || (input.allowProjectRead && !found.model.tools);
      })) pauseMessageQueue(id);
    }
  },

  async loadTurns(threadId: string, force = false) {
    touchThread(threadId);
    if (!force && state.loadedTurnThreads[threadId]) return true;
    return requestPage(threadId, null, force);
  },

  releaseInactiveHistory() {
    setState((prev) => trimTurnCache(prev, 0));
  },

  async loadTurnAt(threadId: string, seq: number, jump = false) {
    const turns = state.turnsByThread[threadId];
    if (turns?.some((turn) => turn.seq === seq)) return true;
    const { before, limit } = jump ? seekPage(seq) : {
      before: Math.ceil(seq / PAGE_SIZE) * PAGE_SIZE + 1, limit: PAGE_SIZE,
    };
    await requestPage(threadId, before, false, limit);
    return state.turnsByThread[threadId]?.some((turn) => turn.seq === seq) ?? false;
  },

  async refreshDiffCount(threadId: string, afterTurnSeq: number | null = null) {
    const thread = state.threads.find((th) => th.threadId === threadId);
    const ssh = state.projects.find((p) => p.projectId === thread?.projectId)?.ssh;
    if (ssh && (!thread?.worktreePath || !state.connectedSsh.has(ssh.identity))) return;
    if (thread && thread.projectId === null) {
      storeActions.setDiffCount(threadId, 0);
      return;
    }
    if (afterTurnSeq == null && diffRequests.has(threadId)) return;
    const id = Symbol();
    diffRequests.set(threadId, id);
    try {
      const count = await cmd.getThreadDiffCount(threadId, afterTurnSeq);
      if (diffRequests.get(threadId) !== id) return;
      storeActions.setDiffCount(threadId, count);
    } catch {
      // ignore diff count failures on non-git repos
    } finally {
      if (diffRequests.get(threadId) === id) diffRequests.delete(threadId);
    }
  },

  // Hydrate line totals only when a live summary is available. A fresh
  // count alone cannot certify that the previous line totals still match.
  setDiffCount(threadId: string, count: number, stats?: { additions: number; deletions: number }) {
    diffRequests.delete(threadId);
    setState((prev) => {
      const prior = prev.diffStatsByThread[threadId];
      if (prev.diffCountByThread[threadId] === count && prior?.additions === stats?.additions &&
          prior?.deletions === stats?.deletions) return prev;
      const diffStatsByThread = { ...prev.diffStatsByThread };
      if (stats && count) diffStatsByThread[threadId] = stats;
      else delete diffStatsByThread[threadId];
      return {
        ...prev, diffStatsByThread,
        diffCountByThread: { ...prev.diffCountByThread, [threadId]: count },
      };
    });
  },

  selectThread(threadId: string, opts?: { tab?: ActiveTab; turnSeq?: number | null }) {
    setState((prev) => {
      const target = prev.threads.find((th) => th.threadId === threadId);
      let nextTab = opts?.tab ?? prev.activeTab;
      let nextSettingsSection = prev.settingsSection;
      if (nextTab === "agents") {
        nextTab = "settings";
        nextSettingsSection = "agents";
      }
      const isDirect = !!target && target.projectId === null;
      if ((isDirect && nextTab === "diff") ||
          (nextTab === "workbench" && !prev.projects.some((p) => p.projectId === target?.projectId && !p.ssh))) {
        nextTab = "chat";
      }
      return {
        ...prev,
        activeThreadId: threadId,
        draftThread: null,
        activeTab: nextTab,
        settingsSection: nextSettingsSection,
        diffDrawerOpen: isDirect ? false : prev.diffDrawerOpen,
        diffSelectedFile: null,
        scrollToTurnSeq: opts?.turnSeq ?? null,
        diffTurnSeq: null,
      };
    });
  },

  startDraftThread(projectId: string | null = null): DraftThread {
    const normalizedProjectId = projectId?.trim() || null;
    const draftKey = draftKeyForProject(normalizedProjectId);
    const proj = normalizedProjectId
      ? state.projects.find((p) => p.projectId === normalizedProjectId)
      : undefined;
    const cached = draftConfigsByKey.get(draftKey);
    const refresh = cached && !normalizedProjectId && !hasDraftContent(draftKey);
    if (refresh) draftUserModifiedKeys.delete(draftKey);
    const draft: DraftThread =
      cached && !refresh
        ? {
            ...cached,
            executionMode: clampExecutionMode(
              cached.executionMode,
              proj?.maxExecutionMode
            ),
          }
        : buildFreshDraft(normalizedProjectId);
    draftConfigsByKey.set(draftKey, draft);
    const scope = state.threadComputerScopes[draftKey] ?? loadDraftComputerScope(draftKey);
    setState((prev) => ({
      ...prev,
      threadComputerScopes: scope
        ? { ...prev.threadComputerScopes, [draftKey]: scope }
        : prev.threadComputerScopes,
      activeThreadId: null,
      draftThread: draft,
      activeTab: "chat",
  conversationView: "chat",
  liveTrajectoryByTurn: {},
  trajectoryVersionByThread: {},
      diffDrawerOpen: false,
      diffSelectedFile: null,
      scrollToTurnSeq: null,
      diffTurnSeq: null,
      composerFocusSeq: prev.composerFocusSeq + 1,
    }));
    return draft;
  },

  updateDraftThread(patch: UpdateDraftThreadPatch): boolean {
    const targetKey = patch.draftKey ?? state.draftThread?.draftKey;
    if (!targetKey) return false;
    const current =
      state.draftThread?.draftKey === targetKey
        ? state.draftThread
        : draftConfigsByKey.get(targetKey) ?? null;
    if (!current) return false;

    const project = current.projectId
      ? state.projects.find((p) => p.projectId === current.projectId)
      : undefined;
    const agentChanged =
      patch.activeAgentId !== undefined &&
      patch.activeAgentId !== current.activeAgentId;
    const nextAgentId = patch.activeAgentId ?? current.activeAgentId;
    const nextModelId =
      patch.activeModelId !== undefined
        ? patch.activeModelId
        : agentChanged
          ? null
          : current.activeModelId;
    const nextEffort =
      patch.reasoningEffort !== undefined
        ? patch.reasoningEffort
        : agentChanged
          ? null
          : current.reasoningEffort;
    const nextSpeed =
      patch.inferenceSpeed !== undefined
        ? patch.inferenceSpeed
        : agentChanged
          ? null
          : current.inferenceSpeed;
    const nextMode = clampExecutionMode(
      patch.executionMode ?? current.executionMode,
      project?.maxExecutionMode
    );

    const builtin = isBuiltinAgent(nextAgentId, state.customAgents);
    const nextDraft: DraftThread = {
      ...current,
      activeAgentId: nextAgentId,
      activeModelId: builtin
        ? nextModelId ?? builtinDefault(state.llmConfig, project) : nextModelId,
      reasoningEffort: builtin && !nextModelId ? builtinDefaultEffort(state.llmConfig, project) : nextEffort,
      inferenceSpeed: builtin ? null : nextSpeed,
      executionMode: nextMode,
    };

    if (patch.activeAgentId !== undefined || patch.activeModelId !== undefined) {
      draftUserModifiedKeys.add(targetKey);
    }
    draftConfigsByKey.set(targetKey, nextDraft);
    if (state.draftThread?.draftKey === targetKey) {
      setState((prev) =>
        prev.draftThread?.draftKey === targetKey
          ? { ...prev, draftThread: nextDraft }
          : prev
      );
    }
    return true;
  },

  clearScrollTarget() {
    setState((prev) =>
      prev.scrollToTurnSeq === null ? prev : { ...prev, scrollToTurnSeq: null }
    );
  },

  openWorkbench(tool?: WorkbenchTool, target?: WorkbenchTarget) {
    const thread = state.threads.find((th) => th.threadId === state.activeThreadId);
    const pid = thread ? thread.projectId : state.draftThread?.projectId;
    if (!pid || !state.projects.some((p) => p.projectId === pid && !p.ssh)) return;
    setState((prev) => ({
      ...prev,
      activeTab: "workbench",
      workbenchTool: tool ?? prev.workbenchTool,
      workbenchTarget: target ? { ...target, projectId: pid, threadId: thread?.threadId } : undefined,
      workbenchLaunch: target ? prev.workbenchLaunch + 1 : prev.workbenchLaunch,
      activeModal: null,
      editingProjectId: null,
      diffDrawerOpen: false,
    }));
  },

  prepareInterruptedTurn(turn: TurnRecord) {
    const id = turn.threadId;
    const thread = state.threads.find(item => item.threadId === id);
    if (state.activeThreadId !== id || !thread || state.preparingThreads[id] || state.messageQueues[id] ||
        isThreadRunning(thread, state.turnsByThread[id]?.at(-1)) || !isBuiltinAgent(thread.activeAgentId, state.customAgents) ||
        !turn.modelId || thread.activeModelId !== turn.modelId) return;
    const text = recoveryDraft(turn, state.settings.locale === "zh-CN");
    if (!text) return;
    const t = createTranslator(state.settings.locale);
    if (!currentComposerDraft(id).restoreIfEmpty(text, turn.attachments)) {
      pushToast(t("ollieExistingDraft"), "warn");
      return;
    }
    setState((prev) => ({ ...prev, composerFocusSeq: prev.composerFocusSeq + 1 }));
    pushToast(t("ollieResumeHint"));
  },

  prepareContinuation(turn: TurnRecord) {
    const { threadId } = turn;
    const thread = state.threads.find((th) => th.threadId === threadId);
    const latest = state.turnsByThread[threadId]?.at(-1);
    if (state.activeThreadId !== threadId || !thread || latest?.turnId !== turn.turnId ||
        !latest.footprint?.builtinContext?.builtin?.canContinue || isThreadRunning(thread, latest) ||
        state.preparingThreads[threadId] || state.messageQueues[threadId]) return;
    const t = createTranslator(state.settings.locale);
    if (!isBuiltinAgent(thread.activeAgentId, state.customAgents)) {
      pushToast(t("ollieReauthorize"), "warn");
      return;
    }
    if (!currentComposerDraft(threadId).restoreIfEmpty(t("ollieContinuePrompt"))) {
      pushToast(t("ollieExistingDraft"), "warn");
      return;
    }
    setState((prev) => ({ ...prev, composerFocusSeq: prev.composerFocusSeq + 1 }));
  },

  insertFromWorkbench(draftId: string, text: string) {
    if (!text || (state.activeThreadId ?? state.draftThread?.draftKey) !== draftId) return;
    const draft = currentComposerDraft(draftId);
    const before = draft.read();
    if (before.pending || before.reEdit) {
      pushToast(state.settings.locale === "zh-CN" ? "请先完成当前草稿操作" : "Finish editing the current draft first", "warn");
      return;
    }
    draft.setPrompt(before.prompt ? before.prompt + "\n" + text : text);
    setState((prev) => ({ ...prev, activeTab: "chat", composerFocusSeq: prev.composerFocusSeq + 1 }));
  },

  setActiveTab(tab: ActiveTab, diffTurnSeq?: number | null) {
    setState((prev) => {
      if (tab === "diff" && !prev.activeThreadId && prev.draftThread) {
        return prev;
      }
      if (tab === "agents") {
        return {
          ...prev,
          activeTab: "settings",
          settingsSection: "agents",
          agentSettingsTab: undefined,
          activeModal: null,
          editingProjectId: null,
        };
      }
      return {
        ...prev,
        activeTab: tab,
        diffDrawerOpen: tab === "diff" ? false : prev.diffDrawerOpen,
        diffTurnSeq: diffTurnSeq !== undefined ? diffTurnSeq : prev.diffTurnSeq,
      };
    });
  },

  setConversationView(view: ConversationViewMode, turnSeq?: number | null) {
    setState((prev) => ({
      ...prev,
      activeTab: "chat",
      conversationView: view,
      scrollToTurnSeq: turnSeq !== undefined ? turnSeq : prev.scrollToTurnSeq,
    }));
  },

  toggleConversationView() {
    setState((prev) => ({
      ...prev,
      activeTab: "chat",
      conversationView: prev.conversationView === "trajectory" ? "chat" : "trajectory",
    }));
  },

  openSettings(section: SettingsSection = "general", agentSettingsTab?: "context") {
    setState((prev) => ({
      ...prev,
      activeTab: "settings",
      settingsSection: section,
      agentSettingsTab,
      activeModal: null,
      editingProjectId: null,
    }));
  },

  setSettingsSection(section: SettingsSection) {
    setState((prev) =>
      prev.settingsSection === section && prev.activeTab === "settings"
        ? prev
        : { ...prev, activeTab: "settings", settingsSection: section, agentSettingsTab: undefined }
    );
  },

  toggleSidebar(collapsed?: boolean) {
    setState((prev) => {
      const next = collapsed !== undefined ? collapsed : !prev.sidebarCollapsed;
      try {
        if (typeof window !== "undefined") {
          window.localStorage.setItem("ollie:sidebarCollapsed", next ? "1" : "0");
        }
      } catch {
        // ignore storage restrictions
      }
      return { ...prev, sidebarCollapsed: next };
    });
  },

  toggleDiffDrawer(
    open?: boolean,
    opts?: { turnSeq?: number | null; filePath?: string | null }
  ) {
    setState((prev) => {
      const thread = prev.threads.find((th) => th.threadId === prev.activeThreadId);
      if (!thread || thread.projectId === null) return prev;
      // Store the user's intent. App measures the available width and can
      // restore the drawer after a temporary full-page presentation.
      const nextOpen = open ?? !(prev.activeTab === "diff" || (prev.activeTab === "chat" && prev.diffDrawerOpen));
      return {
        ...prev,
        activeTab: nextOpen || prev.activeTab === "diff" ? "chat" : prev.activeTab,
        diffDrawerOpen: nextOpen,
        diffTurnSeq: opts?.turnSeq !== undefined ? opts.turnSeq : prev.diffTurnSeq,
        diffSelectedFile: opts?.filePath !== undefined ? opts.filePath : prev.diffSelectedFile,
      };
    });
  },

  setDiffDrawerWidth(width: number) {
    const clamped = preferredDiffWidth(width);
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem("ollie:diffDrawerWidth", String(clamped));
      }
    } catch {
      // ignore storage restrictions
    }
    setState((prev) =>
      prev.diffDrawerWidth === clamped ? prev : { ...prev, diffDrawerWidth: clamped }
    );
  },

  setDiffSelectedFile(filePath: string | null) {
    setState((prev) =>
      prev.diffSelectedFile === filePath ? prev : { ...prev, diffSelectedFile: filePath }
    );
  },

  setDiffTurnSeq(turnSeq: number | null) {
    setState((prev) => ({ ...prev, diffTurnSeq: turnSeq }));
  },

  openModal(modal: ActiveModal, editingProjectId: string | null = null) {
    setState((prev) => ({
      ...prev,
      activeModal: modal,
      editingProjectId,
    }));
  },

  closeModal() {
    setState((prev) => ({
      ...prev,
      activeModal: null,
      editingProjectId: null,
    }));
  },

  setArenaThreads(leftId: string | null, rightId: string | null) {
    setState((prev) => ({
      ...prev,
      arenaLeftThreadId: leftId,
      arenaRightThreadId: rightId,
    }));
  },

  async updateSettings(patch: Partial<AppSettings>) {
    // IPC replaces the entire settings object. Merge each patch only after
    // earlier saves finish so a quick toggle cannot undo a pending MCP edit.
    const save = () => saveSettings(patch);
    const task = settingsWrite ? settingsWrite.then(save) : save();
    settingsWrite = task;
    try {
      return await task;
    } finally {
      if (settingsWrite === task) settingsWrite = null;
    }
  },

  async setKeepAwake(mode: KeepAwakeMode) {
    try {
      const res = await cmd.setKeepAwakeMode(mode);
      setState((prev) => ({
        ...prev,
        keepAwakeActive: res.active,
        settings: { ...prev.settings, keepAwakeMode: res.mode },
      }));
    } catch (err) {
      pushToast(`Keep-awake error: ${errorMessage(err)}`, "error");
    }
  },

  setSshConnected(identity: string, connected: boolean, agents: AgentDoctorItem[] = []) {
    pendingSshRestore.delete(identity);
    setState((prev) => {
      const connectedSsh = new Set(prev.connectedSsh);
      const sshAgents = new Map(prev.sshAgents);
      if (connected) {
        connectedSsh.add(identity);
        sshAgents.set(identity, agents);
      } else {
        connectedSsh.delete(identity);
        sshAgents.delete(identity);
      }
      return { ...prev, connectedSsh, sshAgents };
    });
  },

  async createProject(input: CreateProjectInput): Promise<ProjectRecord | null> {
    try {
      const proj = await cmd.createProject(input);
      setState((prev) => ({
        ...prev,
        projects: upsertById(prev.projects, proj, (p) => p.projectId),
      }));
      return proj;
    } catch (err) {
      pushToast(`Create project failed: ${errorMessage(err)}`, "error");
      return null;
    }
  },

  async updateProject(input: UpdateProjectInput): Promise<ProjectRecord | null> {
    try {
      const proj = await cmd.updateProject(input);
      setState((prev) => ({
        ...prev,
        projects: upsertById(prev.projects, proj, (p) => p.projectId),
      }));
      syncProjectDraftSettings(proj);
      return proj;
    } catch (err) {
      pushToast(`Update project failed: ${errorMessage(err)}`, "error");
      return null;
    }
  },

  async deleteProject(
    projectId: string,
    keepWorkspaces = true,
    expectedThreadIds = state.threads.filter((th) => th.projectId === projectId).map((th) => th.threadId),
  ) {
    try {
      await cmd.deleteProject(projectId, keepWorkspaces, expectedThreadIds);
      forgetProjectDraft(projectId);
      forgetThreads(
        new Set(
          state.threads
            .filter((th) => th.projectId !== null && th.projectId === projectId)
            .map((th) => th.threadId)
        )
      );
      setState((prev) => ({
        ...prev,
        projects: prev.projects.filter((p) => p.projectId !== projectId),
      }));
      return true;
    } catch (err) {
      pushToast(`Delete project failed: ${errorMessage(err)}`, "error");
      return false;
    }
  },

  async createThread(input: CreateThreadInput, select = true): Promise<ThreadRecord | null> {
    try {
      const normalizedProjectId = input.projectId?.trim() || null;
      let effectiveInput: CreateThreadInput = {
        ...input,
        projectId: normalizedProjectId,
      };
      const proj = state.projects.find((p) => p.projectId === normalizedProjectId);
      const agentId = input.agentId ?? resolveNewAgent(proj);
      if (!input.agentId && agentId !== (proj?.defaultAgentId ?? state.settings.defaultAgentId)) {
        effectiveInput = {
          ...effectiveInput, agentId, modelId: undefined, reasoningEffort: undefined, inferenceSpeed: null,
        };
      }
      if (isBuiltinAgent(agentId, state.customAgents)) {
        if (proj?.ssh || !isAgentEnabled("ollie", state.settings)) return null;
        effectiveInput = {
          ...effectiveInput, agentId: "ollie", inferenceSpeed: null,
          reasoningEffort: effectiveInput.reasoningEffort !== undefined ? effectiveInput.reasoningEffort :
            effectiveInput.modelId ? null : builtinDefaultEffort(state.llmConfig, proj),
          modelId: effectiveInput.modelId ?? builtinDefault(state.llmConfig, proj),
        };
      } else if (!normalizedProjectId) {
        // Bind the resolved CLI with its model. An explicit null requests
        // the CLI's own defaults, including in parallel Arena conversations.
        effectiveInput.agentId = agentId;
        if (effectiveInput.modelId === undefined) {
          const defaults = state.settings.agentOverrides?.[agentId];
          effectiveInput.modelId = defaults?.defaultModelId;
          if (effectiveInput.reasoningEffort === undefined) {
            effectiveInput.reasoningEffort = defaults?.defaultReasoningEffort;
          }
        }
      }
      const thread = await cmd.createThread(effectiveInput);
      touchThread(thread.threadId);
      setState((prev) => ({
        ...prev,
        threads: upsertById(prev.threads, thread, (t) => t.threadId),
        turnsByThread: { ...prev.turnsByThread, [thread.threadId]: [] },
        loadedTurnThreads: { ...prev.loadedTurnThreads, [thread.threadId]: true },
        activeThreadId: select ? thread.threadId : prev.activeThreadId,
        draftThread: select ? null : prev.draftThread,
        activeTab: select ? "chat" : prev.activeTab,
      }));
      return thread;
    } catch (err) {
      pushToast(`Create thread failed: ${errorMessage(err)}`, "error");
      return null;
    }
  },

  async updateThread(input: UpdateThreadInput) {
    if (isBuiltinAgent(input.activeAgentId, state.customAgents)) {
      const thread = draftConfigsByKey.get(input.threadId) ?? state.threads.find((th) => th.threadId === input.threadId);
      const project = state.projects.find((p) => p.projectId === thread?.projectId);
      if (project?.ssh) return false;
      // Switching agents explicitly requests defaults, even if the previous write is still pending.
      const selected = input.activeModelId !== undefined
        ? input.activeModelId
        : thread?.activeAgentId === "ollie" ? thread.activeModelId : null;
      const same = thread?.activeAgentId === "ollie" && selected === thread.activeModelId;
      input = {
        ...input, inferenceSpeed: null,
        activeModelId: selected ?? builtinDefault(state.llmConfig, project),
        reasoningEffort: !selected ? builtinDefaultEffort(state.llmConfig, project) :
          input.reasoningEffort !== undefined ? input.reasoningEffort : same ? thread.reasoningEffort : null,
      };
    }
    if (isDraftThreadId(input.threadId)) {
      return storeActions.updateDraftThread({
        draftKey: input.threadId,
        activeAgentId: input.activeAgentId,
        activeModelId: input.activeModelId,
        reasoningEffort: input.reasoningEffort,
        inferenceSpeed: input.inferenceSpeed,
        executionMode: input.executionMode,
      });
    }
    const agent = input.activeAgentId
      ? state.threads.find((thread) => thread.threadId === input.threadId)?.activeAgentId
      : undefined;
    return threadUpdates.enqueue(input, agent);
  },

  async deleteThread(threadId: string, keepWorkspaces = true) {
    try {
      const settings = threadUpdates.pending(threadId);
      if (settings) await settings;
      await cmd.deleteThread(threadId, keepWorkspaces);
      return true;
    } catch (err) {
      pushToast(`Delete thread failed: ${errorMessage(err)}`, "error");
      return false;
    }
  },

  async archiveThreads(threadIds: string[], archived: boolean): Promise<{
    succeeded: string[];
    failed: string[];
  }> {
    const succeeded: string[] = [];
    const failed: string[] = [];
    const chunkSize = 6;
    for (let i = 0; i < threadIds.length; i += chunkSize) {
      const batch = threadIds.slice(i, i + chunkSize);
      const results = await Promise.all(
        batch.map(async (threadId) => ({
          threadId,
          ok: await storeActions.updateThread({ threadId, archived }),
        }))
      );
      for (const item of results) {
        if (item.ok) succeeded.push(item.threadId);
        else failed.push(item.threadId);
      }
    }
    return { succeeded, failed };
  },

  async deleteThreads(threadIds: string[], keepWorkspaces = true): Promise<{
    deletedIds: string[];
    failed: { threadId: string; error: string }[];
  }> {
    const deletedIds: string[] = [];
    const failed: { threadId: string; error: string }[] = [];
    for (const threadId of threadIds) {
      try {
        const settings = threadUpdates.pending(threadId);
        if (settings) await settings;
        await cmd.deleteThread(threadId, keepWorkspaces);
        deletedIds.push(threadId);
      } catch (err) {
        failed.push({ threadId, error: errorMessage(err) });
      }
    }
    return { deletedIds, failed };
  },

  async forkThread(threadId: string, throughSeq?: number | null) {
    if (state.forkingThreads[threadId] || state.preparingThreads[threadId]) return;
    setState((prev) => ({
      ...prev,
      forkingThreads: { ...prev.forkingThreads, [threadId]: true },
    }));
    const t = createTranslator(state.settings.locale);
    try {
      const settings = threadUpdates.pending(threadId);
      if (settings && !(await settings)) return;
      const forked = await cmd.forkThread(threadId, throughSeq);
      setState((prev) => ({
        ...prev,
        threads: upsertById(prev.threads, forked, (t) => t.threadId),
      }));
      if (state.activeThreadId === threadId && state.activeTab === "chat") {
        storeActions.selectThread(forked.threadId);
      }
      pushToast(t(forked.nativeSessionId ? "nativeForkCreated" : "replayForkCreated", {
        title: forked.title,
      }));
    } catch (err) {
      pushToast(t("forkFailed", { reason: errorMessage(err) }), "error");
    } finally {
      setState((prev) => {
        const forkingThreads = { ...prev.forkingThreads };
        delete forkingThreads[threadId];
        return { ...prev, forkingThreads };
      });
    }
  },

  async sendDraftMessage(input: SendMessageInput, queued?: QueueSettings): Promise<boolean> {
    if (!isDraftThreadId(input.threadId)) {
      return storeActions.sendMessage(input);
    }
    const draftKey = input.threadId;
    if (state.preparingThreads[draftKey] || state.forkingThreads[draftKey]) {
      return false;
    }
    const draft =
      state.draftThread?.draftKey === draftKey
        ? state.draftThread
        : draftConfigsByKey.get(draftKey) ?? null;
    if (!draft) {
      return false;
    }

    const source = composerDrafts.forThread(draftKey);
    const retry = state.messageQueues[draftKey]?.items[0];
    if (retry) {
      if (retry.settings !== queued || retry.editDraft || retry.uncertain ||
          queueContextChanged(retry, draft, state.projects.find((p) => p.projectId === draft.projectId)) ||
          queueNeedsReview(retry.settings, queueSettings(draft), retry.input.projectReadVersion, retry.input.toolGrants)) {
        return false;
      }
      input = { ...retry.input, ...retry.settings };
    }
    const prepared = prepareMessage(input, draft, !!retry);
    if (!prepared) return false;
    input = prepared;
    // Retrying a failed creation must carry the new draft across untouched.
    const finishRetry = retry && source.begin(source.read(), "send");
    if (retry && !finishRetry) return false;
    const submitted = source.read();
    // Only the submitted files move with the first message. Edits made while
    // creating the conversation belong to the next draft, even on failure.
    const followUp = () => {
      const latest = source.read();
      if (latest.pending !== submitted.pending) return;
      const prompt = retry || latest.revision !== submitted.revision ? latest.prompt : "";
      const files = retry ? latest.attachments : latest.attachments.filter((file) =>
        !input.attachments?.some((sent) => sent.attachmentId === file.attachmentId));
      return { prompt, files, changed: latest.revision !== submitted.revision };
    };
    const job: PendingTurn = { kind: "message" };
    localPreparations.set(job, "waiting");
    if (retry) setMessageQueue(draftKey, [], false);
    setState((prev) => ({
      ...prev,
      preparingThreads: { ...prev.preparingThreads, [draftKey]: job },
    }));

    const project = draft.projectId
      ? state.projects.find((p) => p.projectId === draft.projectId)
      : undefined;
    const effectiveMode = clampExecutionMode(
      input.executionMode ?? draft.executionMode,
      project?.maxExecutionMode
    );

    const requestedScope = state.threadComputerScopes[draftKey];
    const pendingDraftScope = requestedScope?.mode === "locked_window" && !state.settings.computerUse?.enabled
      ? { mode: "paused" as const }
      : requestedScope;
    let created: ThreadRecord;
    try {
      created = await cmd.createThread({
        projectId: draft.projectId,
        agentId: input.agentId ?? draft.activeAgentId,
        modelId: input.modelId !== undefined ? input.modelId : draft.activeModelId,
        reasoningEffort:
          input.reasoningEffort !== undefined
            ? input.reasoningEffort
            : draft.reasoningEffort,
        inferenceSpeed:
          input.inferenceSpeed !== undefined
            ? input.inferenceSpeed
            : draft.inferenceSpeed,
        executionMode: effectiveMode,
      }, pendingDraftScope, retry?.requestId);
    } catch (err) {
      if (state.preparingThreads[draftKey] === job) {
        const edits = followUp();
        if (retry) {
          finishRetry?.(false);
          setMessageQueue(draftKey, [retry], true);
        } else if (edits && (edits.changed || edits.files.length)) {
          // No real thread exists yet. Separate the original submission
          // from the user's edits and expose the same explicit retry.
          composerDrafts.discard(draftKey);
          if (edits.prompt || edits.files.length) {
            source.restoreIfEmpty(edits.prompt, edits.files);
            await retainFirstSubmission(queuedMessage(draft, input));
          } else {
            source.restoreIfEmpty(input.prompt, input.attachments);
          }
        }
      }
      setState((prev) => {
        const preparingThreads = clearPreparing(prev.preparingThreads, draftKey, job);
        return preparingThreads === prev.preparingThreads
          ? prev
          : { ...prev, preparingThreads };
      });
      const t = createTranslator(state.settings.locale);
      pushToast(t("sendFailed", { reason: errorMessage(err) }), "error");
      return false;
    }

    if (state.preparingThreads[draftKey] !== job) return false;
    const target = composerDrafts.forThread(created.threadId);
    const edits = followUp();
    // Release the reusable draft key now, not when the CLI finally replies.
    if (edits) {
      const { prompt, files } = edits;
      composerDrafts.discard(draftKey);
      if ((prompt || files.length) && !target.restoreIfEmpty(prompt, files)) {
        source.restoreIfEmpty(prompt, files);
      }
    }
    touchThread(created.threadId);
    try { saveDraftComputerScope(draftKey); } catch { /* Keep the safer restriction on the next draft. */ }
    draftConfigsByKey.delete(draftKey);
    draftUserModifiedKeys.delete(draftKey);
    setState((prev) => {
      const stillOnDraft = prev.draftThread?.draftKey === draftKey;
      const preparingThreads = clearPreparing(prev.preparingThreads, draftKey, job);
      let threadComputerScopes = prev.threadComputerScopes;
      if (draftKey in prev.threadComputerScopes) {
        threadComputerScopes = { ...prev.threadComputerScopes };
        delete threadComputerScopes[draftKey];
        if (pendingDraftScope) {
          threadComputerScopes[created.threadId] = pendingDraftScope;
        }
      }
      return {
        ...prev,
        threads: upsertById(prev.threads, created, (t) => t.threadId),
        turnsByThread: {
          ...prev.turnsByThread,
          [created.threadId]: prev.turnsByThread[created.threadId] ?? [],
        },
        loadedTurnThreads: { ...prev.loadedTurnThreads, [created.threadId]: true },
        preparingThreads,
        threadComputerScopes,
        activeThreadId: stillOnDraft ? created.threadId : prev.activeThreadId,
        draftThread: stillOnDraft ? null : prev.draftThread,
        activeTab: stillOnDraft ? "chat" : prev.activeTab,
        scrollToTurnSeq: stillOnDraft ? null : prev.scrollToTurnSeq,
        diffTurnSeq: stillOnDraft ? null : prev.diffTurnSeq,
      };
    });

    const message = { ...input, threadId: created.threadId, executionMode: effectiveMode };
    const sent = await submitTurn(created.threadId, job, () => {
      const checked = prepareMessage(message, created, !!retry);
      return checked && sendPreparedMessage(checked, retry?.requestId);
    }, retry?.requestId);
    if (sent) return true;
    if (!state.threads.some((th) => th.threadId === created.threadId)) return false;
    const queue = state.messageQueues[created.threadId];
    if (retry) {
      const moved = { ...retry, ...queueContext(created, project), input: message };
      setMessageQueue(created.threadId, [moved, ...(queue?.items ?? [])], true);
      return false;
    }
    if (queue || !target.restoreIfEmpty(input.prompt, input.attachments)) {
      await retainFirstSubmission(queuedMessage(created, message));
    }
    return false;
  },

  async sendOrQueueMessage(input: SendMessageInput): Promise<boolean> {
    const { threadId } = input;
    if (isDraftThreadId(threadId)) return storeActions.sendMessage(input);
    const thread = state.threads.find((th) => th.threadId === threadId);
    if (!thread || state.forkingThreads[threadId]) return false;
    const queue = state.messageQueues[threadId];
    const busy = state.preparingThreads[threadId] || isThreadRunning(thread, state.turnsByThread[threadId]?.at(-1));
    if (!busy && !queue) return storeActions.sendMessage(input);
    // Replacing history must always be an explicit, immediate action.
    if (input.editFromSeq != null) return false;
    const prepared = prepareMessage(input, thread);
    if (!prepared) return false;
    const item = queuedMessage(thread, prepared);
    setMessageQueue(threadId, [...(queue?.items ?? []), item], queue?.paused ?? false);
    return persistQueue(threadId, { kind: "add", entry: durableEntry(item), front: false });
  },

  beginQueueReorder(threadId: string, id: number) {
    const items = state.messageQueues[threadId]?.items;
    if (!items || items.length < 2 || queueDrags.has(threadId) ||
        !items.some((item) => item.id === id) || items.some((item) => item.steering)) return false;
    queueDrags.set(threadId, id);
    return true;
  },

  finishQueueReorder(threadId: string, id: number, targetId?: number) {
    if (queueDrags.get(threadId) !== id) return;
    queueDrags.delete(threadId);
    const queue = state.messageQueues[threadId];
    if (!queue) return;
    const from = queue.items.findIndex((item) => item.id === id);
    const to = queue.items.findIndex((item) => item.id === targetId);
    if (from >= 0 && to >= 0 && from !== to) {
      const items = queue.items.slice();
      const [moved] = items.splice(from, 1);
      items.splice(to, 0, moved!);
      setMessageQueue(threadId, items, queue.paused);
      void persistQueue(threadId, { kind: "order", requestIds: items.map((item) => item.requestId) });
    }
    scheduleNextMessage(threadId);
  },

  removeQueuedMessage(threadId: string, id: number) {
    const queue = state.messageQueues[threadId];
    const item = queue?.items.find((item) => item.id === id);
    if (!queue || !item || item.steering) return;
    setMessageQueue(threadId, queue.items.filter((item) => item.id !== id), queue.paused);
    void persistQueue(threadId, { kind: "remove", requestId: item.requestId });
    if (queue.items[0]?.id === id) scheduleNextMessage(threadId);
  },

  beginQueuedEdit(threadId: string, id: number) {
    const items = state.messageQueues[threadId]?.items;
    const item = items?.find((entry) => entry.id === id);
    if (!item || item.unsaved || item.uncertain || item.steering || items?.some((entry) => entry.editDraft)) return;
    // Keep the edit alive across thread switches, but never persist it over
    // the regular draft. Late picker replies only reach this instance.
    const editDraft = createDraftCache(1, Infinity).forThread(threadId);
    editDraft.setPrompt(item.input.prompt);
    if (item.input.attachments?.length) {
      editDraft.begin(editDraft.read(), "stage")?.(true, item.input.attachments);
    }
    updateQueuedMessage(threadId, { ...item, editDraft });
    return editDraft;
  },

  finishQueuedEdit(threadId: string, id: number, save: boolean,
    read?: Pick<SendMessageInput, "allowProjectRead" | "projectReadVersion" | "toolGrants" | "ollieSkill">) {
    const item = state.messageQueues[threadId]?.items.find((entry) => entry.id === id);
    if (!item?.editDraft) return;
    const { prompt, attachments, pending } = item.editDraft.read();
    if (save && (pending || (!prompt.trim() && !attachments.length))) return;
    if (save && isBuiltinAgent(item.settings.agentId, state.customAgents)) {
      const target = findBuiltinModel(state.llmConfig, item.settings.modelId);
      const issue = builtinInputIssue(target, attachments, item.input.reasoningEffort);
      if (issue) {
        pushToast(createTranslator(state.settings.locale)(issue), "warn");
        return;
      }
    }
    const input = save ? {
      ...item.input,
      // Editing replaces the original grant. Only choices made in this editor survive.
      ...((item.input.toolGrants || read?.toolGrants) && { toolGrants: read?.toolGrants }),
      ...((item.input.ollieSkill || read?.ollieSkill) && { ollieSkill: read?.ollieSkill }),
      ...((read || item.input.projectReadVersion === PROJECT_EXECUTION_VERSION) && {
        allowProjectRead: !!read?.allowProjectRead,
        projectReadVersion: read?.allowProjectRead ? read.projectReadVersion : undefined,
      }),
      prompt: prompt.trim() ? prompt : "",
      attachments: attachments.length ? attachments : undefined,
    } : item.input;
    const updated = { ...item, input, editDraft: undefined };
    updateQueuedMessage(threadId, updated);
    if (save) void persistQueue(threadId, { kind: "replace", entry: durableEntry(updated) });
    scheduleNextMessage(threadId);
  },

  async steerQueuedMessage(threadId: string, id: number): Promise<boolean> {
    if (queueWrites.has(threadId) && !await flushMessageQueue(threadId)) return false;
    const queue = state.messageQueues[threadId];
    const item = queue?.items.find((entry) => entry.id === id);
    const turn = state.turnsByThread[threadId]?.at(-1);
    const thread = state.threads.find((th) => th.threadId === threadId);
    if (!queue || !item || !thread || item.unsaved || item.uncertain || item.editDraft || queueDrags.has(threadId) ||
        isBuiltinAgent(item.settings.agentId, state.customAgents) ||
        queueContextChanged(item, thread, state.projects.find((p) => p.projectId === thread.projectId)) ||
        queueNeedsReview(item.settings, queueSettings(thread)) ||
        queue.items.some((entry) => entry.steering) ||
        turn?.status !== "running" || turn.reviewOfSeq != null || state.preparingThreads[threadId] ||
        queueNeedsReview(turn, item.settings) ||
        item.input.attachments?.length || !item.input.prompt.trim()) return false;

    updateQueuedMessage(threadId, { ...item, steering: true });
    const accepted = await storeActions.steerTurn(threadId, item.input.prompt.trim(), item.requestId)
      || !!await cmd.queueReceipt(threadId, item.requestId).catch(() => null);
    const latest = state.messageQueues[threadId];
    if (!latest) return accepted;
    if (accepted) {
      setMessageQueue(threadId, latest.items.filter((entry) => entry.id !== id), latest.paused);
    } else {
      const saved = await cmd.listPendingMessages(threadId).catch(() => undefined);
      const uncertain = saved?.find((entry) => entry.requestId === item.requestId)?.uncertain ?? true;
      const current = state.turnsByThread[threadId]?.at(-1);
      if (uncertain || current?.turnId !== turn.turnId || current.status !== "running") pauseMessageQueue(threadId);
      updateQueuedMessage(threadId, { ...item, uncertain });
    }
    scheduleNextMessage(threadId);
    return accepted;
  },

  applyCurrentQueueSettings(threadId: string, id: number) {
    const queue = state.messageQueues[threadId];
    const head = queue?.items[0];
    const thread = draftConfigsByKey.get(threadId) ?? state.threads.find((th) => th.threadId === threadId);
    if (!queue?.paused || !head || head.id !== id || head.uncertain || head.editDraft || head.steering ||
        !thread || threadUpdates.pending(threadId) || state.preparingThreads[threadId] ||
        ("status" in thread && isThreadRunning(thread, state.turnsByThread[threadId]?.at(-1)))) return;
    const settings = queueSettings(thread);
    // Opting into a new recipient must not also elevate a stricter queued
    // permission or silently share the request with a different reviewer.
    settings.executionMode = clampExecutionMode(head.settings.executionMode, settings.executionMode);
    const input = prepareMessage({
      ...head.input, ...settings,
      reasoningEffort: thread.reasoningEffort,
      inferenceSpeed: thread.inferenceSpeed ?? null,
      autoReview: head.settings.agentId === settings.agentId && !!head.input.autoReview,
      // A new recipient or workspace needs fresh consent for reading files.
      allowProjectRead: false,
      projectReadVersion: undefined,
      toolGrants: undefined,
      ollieSkill: undefined,
    }, thread);
    if (!input) return;
    const project = state.projects.find((p) => p.projectId === thread.projectId);
    const updated = { ...head, ...queueContext(thread, project), input, settings };
    updateQueuedMessage(threadId, updated);
    void persistQueue(threadId, { kind: "replace", entry: durableEntry(updated) });
  },

  resumeMessageQueue(threadId: string) {
    const queue = state.messageQueues[threadId];
    if (!queue?.paused || state.preparingThreads[threadId] || state.forkingThreads[threadId] || state.turnSaveFailures[threadId]) return;
    if (queue.items[0]?.unsaved) {
      void retainFirstSubmission(queue.items[0]);
      return;
    }
    if (isDraftThreadId(threadId)) {
      if (queueWrites.has(threadId)) {
        void flushMessageQueue(threadId).then((ok) => { if (ok) storeActions.resumeMessageQueue(threadId); });
        return;
      }
      const head = queue.items[0];
      if (head) void storeActions.sendMessage(head.input, head.settings);
      return;
    }
    const thread = state.threads.find((th) => th.threadId === threadId);
    if (!thread || isThreadRunning(thread, state.turnsByThread[threadId]?.at(-1))) return;
    setMessageQueue(threadId, queue.items, false);
    scheduleNextMessage(threadId);
  },

  async sendMessage(input: SendMessageInput, queued?: QueueSettings, item?: QueuedMessage) {
    if (state.turnSaveFailures[input.threadId]) {
      pushToast(state.settings.locale === "zh-CN" ? "请先重试保存上一轮结果。" : "Retry saving the previous turn first.", "error");
      return false;
    }
    if (savingComputerScopes.has(input.threadId)) {
      pushToast(createTranslator(state.settings.locale)("computerScopeBusy"), "warn");
      return false;
    }
    const source = draftConfigsByKey.get(input.threadId) ?? state.threads.find((th) => th.threadId === input.threadId);
    const projectId = source?.projectId;
    const ssh = state.projects.find((p) => p.projectId === projectId)?.ssh;
    if (ssh && !state.connectedSsh.has(ssh.identity)) {
      pushToast(createTranslator(state.settings.locale)("sshOfflineDraft"), "warn");
      return false;
    }
    if (isDraftThreadId(input.threadId)) {
      return storeActions.sendDraftMessage(input, queued);
    }
    const prepared = prepareMessage(input, source, !!queued);
    if (!prepared) return false;
    return submitTurn(input.threadId, { kind: "message" }, () => {
      const thread = state.threads.find((th) => th.threadId === input.threadId);
      const checked = prepareMessage(prepared, thread, !!queued);
      if (!checked) return;
      if (!queued) return sendPreparedMessage(checked);
      // Re-read after pending preference writes, including on automatic
      // dispatch after a review, reorder or queue edit.
      if (!thread || !item || queueNeedsReview(queued, queueSettings(thread), item.input.projectReadVersion, item.input.toolGrants) ||
          queueContextChanged(item, thread, state.projects.find((p) => p.projectId === thread.projectId))) return;
      return sendPreparedMessage({ ...checked, ...queued }, item.requestId);
    }, item?.requestId);
  },

  async reviewTurn(source: TurnRecord) {
    const agentId = reviewerForTurn(source);
    if (!agentId) return false;
    const { threadId, seq } = source;
    return submitTurn(threadId, { kind: "review", turnSeq: seq, agentId },
      () => cmd.reviewTurn(threadId, seq));
  },

  async loadOlliePause(threadId: string, turnId: string) {
    try {
      const paused = await cmd.getOlliePaused(threadId, turnId);
      updateOlliePause(threadId, turnId, paused, true);
    } catch {
      // The runner may already have finished while the view was mounting.
    }
  },

  async setOlliePaused(threadId: string, turnId: string, paused: boolean) {
    const turn = state.turnsByThread[threadId]?.at(-1);
    if (!turn || turn.turnId !== turnId || turn.status !== "running" ||
        !isBuiltinAgent(turn.agentId, state.customAgents)) return false;
    try {
      await cmd.setOlliePaused(threadId, turnId, paused);
      updateOlliePause(threadId, turnId, paused);
      return true;
    } catch (err) {
      pushToast(errorMessage(err), "error");
      return false;
    }
  },

  async steerTurn(threadId: string, note: string, requestId?: string, expectedTurnId?: string) {
    try {
      const current = state.turnsByThread[threadId]?.at(-1);
      if (expectedTurnId && (current?.turnId !== expectedTurnId || current.status !== "running")) return false;
      if (isBuiltinAgent(current?.agentId, state.customAgents) &&
          (requestId || current?.status !== "running" || !note.trim() ||
            new TextEncoder().encode(note.trim()).length > STEER_BYTES ||
            state.pendingApprovals.some(gate => gate.turnId === current.turnId))) return false;
      await cmd.steerTurn(threadId, note, requestId, current?.turnId);
      // The native acknowledgement follows persistence. A final event may
      // already have arrived with the same note while awaiting the IPC call.
      setState((prev) => {
        const turns = prev.turnsByThread[threadId];
        const last = turns?.at(-1);
        if (!current || !turns || !last || last.turnId !== current.turnId ||
            last.status !== "running" || last.steeringNotes.length !== current.steeringNotes.length) return prev;
        const updated = { ...last, steeringNotes: [...last.steeringNotes, note.trim()] };
        return {
          ...prev,
          turnsByThread: { ...prev.turnsByThread, [threadId]: [...turns.slice(0, -1), updated] },
        };
      });
      return true;
    } catch (err) {
      pushToast(errorMessage(err), "error");
      return false;
    }
  },

  cancelLocalPreparation(threadId: string, job: PendingTurn) {
    if (state.preparingThreads[threadId] !== job || !localPreparations.has(job)) return false;
    localPreparations.set(job, "cancelled");
    pauseMessageQueue(threadId);
    return true;
  },

  async cancelTurn(threadId: string) {
    const preparing = state.preparingThreads[threadId];
    // Before submission, cancel only the local job. A thread-wide cancel
    // arriving late could otherwise stop the user's next attempt.
    if (preparing && storeActions.cancelLocalPreparation(threadId, preparing)) return;
    pauseMessageQueue(threadId);
    if (isDraftThreadId(threadId)) return;
    try {
      await cmd.cancelTurn(threadId);
    } catch (err) {
      pushToast(`Cancel failed: ${errorMessage(err)}`, "error");
    }
  },

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string | null
  ) {
    try {
      await cmd.resolveApproval(approvalId, decision, reason);
    } catch (err) {
      pushToast(`Approval error: ${errorMessage(err)}`, "error");
    }
  },

  async answerQuestion(questionId: string, answer: string) {
    try {
      await cmd.answerQuestion(questionId, answer);
    } catch (err) {
      pushToast(`Answer error: ${errorMessage(err)}`, "error");
    }
  },

  async previewRecovery(threadId: string, target: RecoveryTarget): Promise<RecoveryPreview> {
    await prepareRecovery(threadId);
    return cmd.previewRecovery(threadId, target);
  },

  async applyRecovery(stamp: RecoveryStamp): Promise<void> {
    const { threadId, target } = stamp;
    await prepareRecovery(threadId);
    const updated = await cmd.applyRecovery(stamp);
    applyThreadUpdate(updated, true);
    if (target.kind === "turn") {
      const threadDraft = composerDrafts.forThread(threadId);
      const activeReEdit = threadDraft.read().reEdit;
      if (activeReEdit && activeReEdit.turnSeq > target.seq) threadDraft.cancelReEdit();
      setState((prev) => ({
        ...prev,
        turnsByThread: {
          ...prev.turnsByThread,
          [threadId]: (prev.turnsByThread[threadId] ?? []).filter((t) => t.seq <= target.seq),
        },
      }));
      await storeActions.loadTurns(threadId, true);
    }
    if (state.activeThreadId === threadId) storeActions.setDiffTurnSeq(null);
    diffRequests.delete(threadId);
    await storeActions.refreshDiffCount(threadId);
  },

  async runDoctor(): Promise<void> {
    if (inFlightDoctor) {
      return inFlightDoctor;
    }
    const task = (async () => {
      setState((prev) => ({ ...prev, doctorLoading: true }));
      try {
        const items = await cmd.runAgentDoctor();
        const now = Date.now();
        setState((prev) => {
          const nextDiscovered = { ...prev.discoveredModels };
          const nextLive = { ...prev.modelsLiveByAgent };
          for (const item of items) {
            if (item.modelsLive && item.models.length > 0) {
              nextDiscovered[item.agentId] = item.models;
              nextLive[item.agentId] = true;
              lastModelFetchAt.set(item.agentId, now);
            }
          }
          let nextDraftThread = prev.draftThread;
          if (
            nextDraftThread &&
            !nextDraftThread.projectId &&
            !draftUserModifiedKeys.has(nextDraftThread.draftKey) &&
            !hasDraftContent(nextDraftThread.draftKey) &&
            !isBuiltinAgent(nextDraftThread.activeAgentId, prev.customAgents) &&
            !isAgentInstalled(nextDraftThread.activeAgentId, items)
          ) {
            const fresh = buildFreshDraft(nextDraftThread.projectId, items);
            if (fresh.activeAgentId !== nextDraftThread.activeAgentId) {
              nextDraftThread = { ...fresh, executionMode: nextDraftThread.executionMode };
              draftConfigsByKey.set(nextDraftThread.draftKey, nextDraftThread);
            }
          }
          return {
            ...prev,
            doctorItems: items,
            doctorChecked: true,
            discoveredModels: nextDiscovered,
            modelsLiveByAgent: nextLive,
            doctorLoading: false,
            draftThread: nextDraftThread,
          };
        });
      } catch (err) {
        setState((prev) => ({ ...prev, doctorLoading: false }));
        pushToast(`Doctor failed: ${errorMessage(err)}`, "error");
      } finally {
        inFlightDoctor = null;
      }
    })();
    inFlightDoctor = task;
    return task;
  },

  async probeBrowserDoctor(): Promise<void> {
    if (inFlightBrowserDoctor) {
      return inFlightBrowserDoctor;
    }
    const reqSeq = ++browserRequestSeq;
    const task = (async () => {
      setState((prev) => ({ ...prev, browserLoading: true }));
      try {
        const status = await cmd.probeBrowserDoctor();
        if (reqSeq !== browserRequestSeq) return;
        setState((prev) => ({
          ...prev,
          browserStatus: status,
          browserLoading: false,
        }));
      } catch (err) {
        if (reqSeq !== browserRequestSeq) return;
        setState((prev) => ({ ...prev, browserLoading: false }));
        const t = createTranslator(state.settings.locale);
        pushToast(t("browserDoctorFailed", { reason: errorMessage(err) }), "error");
      } finally {
        inFlightBrowserDoctor = null;
      }
    })();
    inFlightBrowserDoctor = task;
    return task;
  },

  async closeManagedBrowser(): Promise<void> {
    const reqSeq = ++browserRequestSeq;
    setState((prev) => ({ ...prev, browserLoading: true }));
    const t = createTranslator(state.settings.locale);
    try {
      const status = await cmd.closeManagedBrowser();
      if (reqSeq !== browserRequestSeq) return;
      setState((prev) => ({
        ...prev,
        browserStatus: status,
        browserLoading: false,
      }));
      pushToast(t("browserClosedToast"), "info");
    } catch (err) {
      if (reqSeq !== browserRequestSeq) return;
      setState((prev) => ({ ...prev, browserLoading: false }));
      pushToast(t("browserCloseFailed", { reason: errorMessage(err) }), "error");
    }
  },

  async probeComputerDoctor(): Promise<ComputerDoctorStatus | null> {
    if (inFlightComputerDoctor) {
      return inFlightComputerDoctor;
    }
    const reqSeq = ++computerDoctorRequestSeq;
    const task = (async () => {
      setState((prev) => ({ ...prev, computerDoctorLoading: true }));
      try {
        const status = await cmd.probeComputerDoctor();
        if (reqSeq !== computerDoctorRequestSeq) return null;
        setState((prev) => ({
          ...prev,
          computerDoctor: status,
          computerDoctorLoading: false,
        }));
        return status;
      } catch (err) {
        if (reqSeq !== computerDoctorRequestSeq) return null;
        setState((prev) => ({ ...prev, computerDoctorLoading: false }));
        const t = createTranslator(state.settings.locale);
        pushToast(
          t("computerDoctorFailed", { reason: errorMessage(err) }),
          "error"
        );
        return null;
      } finally {
        inFlightComputerDoctor = null;
      }
    })();
    inFlightComputerDoctor = task;
    return task;
  },

  async requestComputerPermission(
    kind: ComputerPermissionKind
  ): Promise<ComputerDoctorStatus | null> {
    const reqSeq = ++computerDoctorRequestSeq;
    setState((prev) => ({ ...prev, computerDoctorLoading: true }));
    const t = createTranslator(state.settings.locale);
    try {
      const status = await cmd.requestComputerPermission(kind);
      if (reqSeq !== computerDoctorRequestSeq) return null;
      setState((prev) => ({
        ...prev,
        computerDoctor: status,
        computerDoctorLoading: false,
      }));
      return status;
    } catch (err) {
      if (reqSeq !== computerDoctorRequestSeq) return null;
      setState((prev) => ({ ...prev, computerDoctorLoading: false }));
      pushToast(
        t("computerPermissionRequestFailed", { reason: errorMessage(err) }),
        "error"
      );
      return null;
    }
  },

  async fetchThreadComputerScope(
    threadId: string
  ): Promise<ThreadComputerScope | null> {
    if (!threadId || isDraftThreadId(threadId)) {
      return (
        state.threadComputerScopes[threadId] ?? DEFAULT_THREAD_COMPUTER_SCOPE
      );
    }
    const before = state.threadComputerScopes[threadId];
    try {
      const scope = await cmd.getThreadComputerScope(threadId);
      if (!savingComputerScopes.has(threadId) && state.threadComputerScopes[threadId] === before) {
        setState((prev) => ({
          ...prev,
          threadComputerScopes: {
            ...prev.threadComputerScopes,
            [threadId]: scope,
          },
        }));
      }
      return state.threadComputerScopes[threadId] ?? null;
    } catch (err) {
      pushToast(createTranslator(state.settings.locale)("computerScopeUpdateFailed", {
        reason: errorMessage(err),
      }), "error");
      return null;
    }
  },

  async setThreadComputerScope(
    threadId: string,
    scope: ThreadComputerScope
  ): Promise<ThreadComputerScope | null> {
    if (!threadId || savingComputerScopes.has(threadId)) return null;
    if (isDraftThreadId(threadId)) {
      if (state.preparingThreads[threadId]) return null;
      try {
        saveDraftComputerScope(threadId, scope);
      } catch (err) {
        pushToast(createTranslator(state.settings.locale)("computerScopeUpdateFailed", {
          reason: errorMessage(err),
        }), "error");
        return null;
      }
      setState((prev) => ({
        ...prev,
        threadComputerScopes: {
          ...prev.threadComputerScopes,
          [threadId]: scope,
        },
      }));
      return scope;
    }
    const before = state.threadComputerScopes[threadId];
    savingComputerScopes.add(threadId);
    try {
      const saved = await cmd.setThreadComputerScope(threadId, scope);
      // A window can disappear between the host saving its lock and this
      // reply. Preserve any newer scope event (including a forced pause).
      if (state.threadComputerScopes[threadId] !== before) {
        return state.threadComputerScopes[threadId] ?? null;
      }
      setState((prev) => ({
        ...prev,
        threadComputerScopes: {
          ...prev.threadComputerScopes,
          [threadId]: saved,
        },
      }));
      return saved;
    } catch (err) {
      const t = createTranslator(state.settings.locale);
      pushToast(
        t("computerScopeUpdateFailed", { reason: errorMessage(err) }),
        "error"
      );
      return null;
    } finally {
      savingComputerScopes.delete(threadId);
    }
  },

  async refreshComputerControlStatus(): Promise<ComputerControlStatus | null> {
    try {
      const status = await cmd.getComputerControlStatus();
      setState((prev) => ({
        ...prev,
        computerControlStatus: status,
      }));
      return status;
    } catch {
      return null;
    }
  },

  async emergencyStopComputer(): Promise<EmergencyStopComputerResult | null> {
    const t = createTranslator(state.settings.locale);
    try {
      const res = await cmd.emergencyStopComputer();
      await storeActions.refreshComputerControlStatus();
      pushToast(
        res.stoppedThreadIds.length > 0
          ? t("computerEmergencyStoppedToast", {
              count: res.stoppedThreadIds.length,
            })
          : t("computerEmergencyStopIdleToast"),
        "warn"
      );
      return res;
    } catch (err) {
      pushToast(
        t("computerEmergencyStopFailed", { reason: errorMessage(err) }),
        "error"
      );
      return null;
    }
  },

  async clearComputerScreenshots(): Promise<ClearComputerScreenshotsResult | null> {
    const t = createTranslator(state.settings.locale);
    try {
      const res = await cmd.clearComputerScreenshots();
      pushToast(
        t("computerScreenshotsClearedToast", { count: res.deletedCount }),
        "info"
      );
      void storeActions.probeComputerDoctor();
      return res;
    } catch (err) {
      pushToast(
        t("computerScreenshotsClearFailed", { reason: errorMessage(err) }),
        "error"
      );
      return null;
    }
  },

  async refreshAgentModels(agentId: string, force = false): Promise<void> {
    if (!agentId || isBuiltinAgent(agentId, state.customAgents)) return;
    if (
      isDoctorReady(state.doctorItems) &&
      !isAgentInstalled(agentId, state.doctorItems)
    ) {
      return;
    }
    if (!force) {
      const last = lastModelFetchAt.get(agentId) ?? 0;
      if (state.modelsLiveByAgent[agentId] && Date.now() - last < MODEL_REFRESH_TTL_MS) {
        return;
      }
    }
    const existing = inFlightModelRefreshes.get(agentId);
    if (existing) {
      return existing;
    }

    const task = (async () => {
      setState((prev) => ({
        ...prev,
        modelsLoadingByAgent: {
          ...prev.modelsLoadingByAgent,
          [agentId]: true,
        },
      }));
      try {
        const res = await cmd.refreshAgentModels(agentId, force);
        setState((prev) => {
          const nextDiscovered =
            res.live && res.models.length > 0
              ? { ...prev.discoveredModels, [agentId]: res.models }
              : prev.discoveredModels;
          const nextLive = res.live
            ? { ...prev.modelsLiveByAgent, [agentId]: true }
            : prev.modelsLiveByAgent;
          const derivedSpeeds = deriveSpeedsFromModels(res.models);
          const hasSpeedMetadata = res.models.some(
            (m) => m.supportedSpeeds !== undefined
          );
          const nextDoctorItems =
            res.live && res.models.length > 0
              ? prev.doctorItems.map((item) =>
                  item.agentId === agentId
                    ? {
                        ...item,
                        models: res.models,
                        modelsLive: true,
                        supportedEfforts:
                          res.supportedEfforts.length > 0
                            ? res.supportedEfforts
                            : item.supportedEfforts,
                        supportedSpeeds:
                          res.supportedSpeeds && res.supportedSpeeds.length > 0
                            ? res.supportedSpeeds
                            : hasSpeedMetadata
                              ? derivedSpeeds
                              : res.supportedSpeeds !== undefined
                                ? res.supportedSpeeds
                                : item.supportedSpeeds,
                      }
                    : item
                )
              : prev.doctorItems;
          if (res.live && res.models.length > 0) {
            lastModelFetchAt.set(agentId, Date.now());
          }
          return {
            ...prev,
            doctorItems: nextDoctorItems,
            discoveredModels: nextDiscovered,
            modelsLiveByAgent: nextLive,
            modelsLoadingByAgent: {
              ...prev.modelsLoadingByAgent,
              [agentId]: false,
            },
          };
        });
      } catch (err) {
        setState((prev) => ({
          ...prev,
          modelsLoadingByAgent: {
            ...prev.modelsLoadingByAgent,
            [agentId]: false,
          },
        }));
        if (force) {
          pushToast(`Refresh models failed: ${errorMessage(err)}`, "error");
        }
      } finally {
        inFlightModelRefreshes.delete(agentId);
      }
    })();

    inFlightModelRefreshes.set(agentId, task);
    return task;
  },

  async upsertCustomAgent(config: CustomAgentConfig) {
    try {
      const saved = await cmd.upsertCustomAgent(config);
      setState((prev) => ({
        ...prev,
        customAgents: upsertById(
          prev.customAgents,
          saved,
          (c) => c.agentId,
          false
        ),
      }));
      void storeActions.runDoctor();
    } catch (err) {
      pushToast(`Register custom agent failed: ${errorMessage(err)}`, "error");
    }
  },

  async deleteCustomAgent(agentId: string) {
    try {
      await cmd.deleteCustomAgent(agentId);
      setState((prev) => ({
        ...prev,
        customAgents: prev.customAgents.filter((c) => c.agentId !== agentId),
      }));
      void storeActions.runDoctor();
    } catch (err) {
      pushToast(`Delete custom agent failed: ${errorMessage(err)}`, "error");
    }
  },

  async createAccount(input: CreateAccountInput) {
    try {
      const acc = await cmd.createAccount(input);
      setState((prev) => ({
        ...prev,
        accounts: upsertById(prev.accounts, acc, (a) => a.accountId, false),
      }));
    } catch (err) {
      pushToast(`Create account failed: ${errorMessage(err)}`, "error");
    }
  },

  async updateAccount(
    accountId: string,
    label?: string | null,
    priority?: number | null,
    enabled?: boolean | null
  ) {
    try {
      const acc = await cmd.updateAccount(accountId, label, priority, enabled);
      setState((prev) => ({
        ...prev,
        accounts: upsertById(prev.accounts, acc, (a) => a.accountId, false),
      }));
    } catch (err) {
      pushToast(`Update account failed: ${errorMessage(err)}`, "error");
    }
  },

  async clearAccountCooldown(accountId: string) {
    try {
      const acc = await cmd.clearAccountCooldown(accountId);
      setState((prev) => ({
        ...prev,
        accounts: upsertById(prev.accounts, acc, (a) => a.accountId, false),
      }));
    } catch (err) {
      pushToast(`Clear cooldown failed: ${errorMessage(err)}`, "error");
    }
  },

  async deleteAccount(accountId: string) {
    try {
      await cmd.deleteAccount(accountId);
      setState((prev) => ({
        ...prev,
        accounts: prev.accounts.filter((a) => a.accountId !== accountId),
      }));
    } catch (err) {
      pushToast(`Delete account failed: ${errorMessage(err)}`, "error");
    }
  },

  async launchAccountLogin(accountId: string) {
    try {
      await cmd.launchAccountLoginTerminal(accountId);
    } catch (err) {
      pushToast(`Launch login failed: ${errorMessage(err)}`, "error");
    }
  },
};

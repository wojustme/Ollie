import {
  clampExecutionMode,
  configuredTurnModelId,
  getEffortsForModel,
  getModelsForAgent,
  getSelectableAgents,
  getSpeedsForModel,
  supportsQueuedSteering,
  type SelectableAgentItem,
} from "../utils/agents.ts";
import type {
  AgentDoctorItem,
  AgentExecutionMode,
  AgentModelDescriptor,
  AgentOverrideConfig,
  ApprovalRequest,
  CustomAgentConfig,
  DeletionEntry,
  DeviceCapabilities,
  DeviceScope,
  EngineEvent,
  OllieHostRef,
  PlanItem,
  ProjectRecord,
  PrototypeSummary,
  QuestionRequest,
  QueueEntry,
  RemoteDeviceRecord,
  ThreadRecord,
  ToolCallRecord,
  TurnRecord,
} from "../ipc/types.ts";
import type { LlmConfig, LlmModel, LlmProvider } from "../ipc/generated.ts";

export const EXECUTION_MODE_ORDER: readonly AgentExecutionMode[] = [
  "plan",
  "supervised",
  "accept_edits",
  "auto",
];

export const MOBILE_DRAFT_PREFIX = "__draft__:";

export function mobileDraftKey(projectId: string | null | undefined): string {
  const normalized = projectId?.trim();
  return normalized ? `${MOBILE_DRAFT_PREFIX}${normalized}` : `${MOBILE_DRAFT_PREFIX}direct`;
}

export function isMobileDraftThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && threadId.startsWith(MOBILE_DRAFT_PREFIX);
}

export function buildMobileDraftThread(params: {
  project: ProjectRecord | null;
  agentId: string;
  modelId: string | null;
  reasoningEffort: string | null;
  inferenceSpeed: string | null;
  executionMode: AgentExecutionMode;
}): ThreadRecord {
  const now = new Date().toISOString();
  return {
    threadId: mobileDraftKey(params.project?.projectId ?? null),
    projectId: params.project?.projectId ?? null,
    title: "新会话",
    activeAgentId: params.agentId,
    activeModelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    inferenceSpeed: params.inferenceSpeed,
    executionMode: params.executionMode,
    worktreePath: null,
    worktreeBranch: null,
    nativeSessionId: null,
    nativeSessionAgentId: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    historyEpoch: 0,
    pinned: false,
    archived: false,
    status: "idle",
    createdAt: now,
    updatedAt: now,
  };
}

export type MobileLinkPhase =
  | "unpaired"
  | "pairing_pending"
  | "connecting"
  | "resyncing"
  | "ready"
  | "offline"
  | "revoked";

export interface MobileRemoteError {
  code: string;
  message: string;
}

export interface MobileConnectionState {
  phase: MobileLinkPhase;
  linkReady: boolean;
  controlReady: boolean;
  connectionGeneration: number;
  host: OllieHostRef | null;
  deviceId: string | null;
  activeEndpoint: string | null;
  serverEpoch: string | null;
  lastCursor: number;
  latencyMs?: number | null;
  reconnecting?: boolean;
  reconnectAttempt?: number;
  sasCode: string | null;
  lastError: MobileRemoteError | null;
}

export interface ThreadQueueState {
  threadId: string;
  paused: boolean;
  editingBy: string | null;
  revision: number;
  entries: QueueEntry[];
}

export interface RemoteQueueSteerResult {
  steered: boolean;
  note: string;
  queue: ThreadQueueState;
}

export interface MobileQueueSettings {
  agentId: string;
  modelId: string | null;
  executionMode: AgentExecutionMode;
}

export interface ActiveTurnSummary {
  threadId: string;
  turnId: string;
}

export type RemoteApprovalDecision =
  | "allow_once"
  | "allow_turn"
  | "allow_session"
  | "allow_always"
  | "deny";

export interface RemoteAgentsCatalog {
  doctorItems: AgentDoctorItem[];
  sshAgents: Record<string, AgentDoctorItem[]>;
  customAgents: CustomAgentConfig[];
  agentOverrides: Record<string, AgentOverrideConfig>;
  llmConfig: LlmConfig;
}

export interface RemoteAgentModelsResult {
  agentId: string;
  models: AgentModelDescriptor[];
  supportedEfforts: string[];
  supportedSpeeds: string[];
  live: boolean;
}

export interface RemoteBootstrapSnapshot {
  serverEpoch: string;
  cursor: number;
  authVersion: number;
  host: OllieHostRef;
  device: RemoteDeviceRecord;
  projects: ProjectRecord[];
  connectedSshIdentities: string[];
  threads: ThreadRecord[];
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
  queues: ThreadQueueState[];
  runningTurns: ActiveTurnSummary[];
  desktopOnBattery: boolean;
  desktopKeepAwakeActive: boolean;
  customAgents?: CustomAgentConfig[];
  agentOverrides?: Record<string, AgentOverrideConfig>;
  llmConfig?: LlmConfig;
  sshAgents?: Record<string, AgentDoctorItem[]>;
}

export type MessageDeliveryStage = "persisted" | "queued" | "running" | "completed";

export interface MessageSendReceipt {
  requestId: string;
  threadId: string;
  stage: MessageDeliveryStage;
  queueRevision: number;
  turnId?: string | null;
}

export interface SequencedControlEvent {
  serverEpoch: string;
  cursor: number;
  authVersion: number;
  payload: ControlEventPayload;
}

export type ControlEventPayload =
  | { type: "project_updated"; project: ProjectRecord }
  | { type: "project_deleted"; project_id: string }
  | { type: "thread_updated"; thread: ThreadRecord }
  | { type: "thread_deleted"; thread_id: string }
  | { type: "turn_started"; turn: TurnRecord }
  | {
      type: "turn_delta";
      thread_id: string;
      turn_id: string;
      text_delta: string | null;
      reasoning_delta: string | null;
    }
  | { type: "turn_finished"; turn: TurnRecord }
  | { type: "approval_requested"; approval: ApprovalRequest }
  | { type: "approval_resolved"; approval: ApprovalRequest }
  | { type: "question_requested"; question: QuestionRequest }
  | { type: "question_resolved"; question: QuestionRequest }
  | { type: "queue_updated"; queue: ThreadQueueState }
  | { type: "prototype_changed"; thread_id: string; prototype: PrototypeSummary }
  | {
      type: "ssh_status_changed";
      identity: string;
      connected: boolean;
      agents?: AgentDoctorItem[];
    }
  | { type: "power_status_changed"; on_battery: boolean; keep_awake_active: boolean }
  | { type: "scope_changed"; auth_version: number; resync_required: boolean }
  | { type: "device_revoked"; reason: string }
  | { type: "engine_event"; thread_id: string | null; event: EngineEvent };

export type TurnsByThread = Record<string, TurnRecord[]>;
export type MobileStreamEvent = SequencedControlEvent | ControlEventPayload | EngineEvent;

export interface CoalescedTurnDelta {
  threadId: string;
  turnId: string;
  textDelta: string;
  reasoningDelta: string;
  toolCalls: ToolCallRecord[];
  planItems: PlanItem[] | null;
}

export interface StreamingDeltaBufferOptions {
  /** Invoked at most once per animation frame with all coalesced deltas keyed by turnId. */
  onFlush: (deltas: readonly CoalescedTurnDelta[]) => void;
  /** Optional frame scheduler override (defaults to `requestAnimationFrame` or 16ms `setTimeout`). */
  scheduleFrame?: (cb: () => void) => number;
  /** Optional frame canceller paired with `scheduleFrame`. */
  cancelFrame?: (id: number) => void;
  /** Optional hidden-document probe matching Desktop's WebKit background frame guard. */
  isHidden?: () => boolean;
  /** Immediate flush char limit while hidden (default 65536). */
  hiddenFlushCharLimit?: number;
}

export interface StreamingDeltaBuffer {
  /**
   * Buffer a coalescible streaming event (`turn_delta`, `tool_call_updated`, `plan_updated`).
   * Returns `true` if buffered for the next animation frame, or `false` if this is a lifecycle
   * or control event that should be applied immediately via `applyStreamEventToTurns`.
   *
   * Automatically discards stale queued deltas for the finished turn on `turn_finished` /
   * `turn_save_failed`, clears prior turns on the same thread on `turn_started`, and clears
   * deleted threads on `thread_deleted`.
   */
  enqueueEvent(event: MobileStreamEvent): boolean;
  /** Direct delta enqueue matching Desktop's `enqueueTurnDelta`. */
  enqueueDelta(
    threadId: string,
    turnId: string,
    textDelta?: string | null,
    reasoningDelta?: string | null,
    toolCall?: ToolCallRecord | null,
    planItems?: PlanItem[] | null
  ): void;
  /** Immediately flush all buffered deltas via `onFlush` (e.g. on thread switch or turn finalize). */
  flush(): void;
  /** Discard any buffered deltas for a finished/cancelled turn so late deltas never overwrite it. */
  discardTurn(turnId: string): void;
  /** Discard buffered deltas for other turns on the same thread when a new turn starts. */
  discardOtherTurns(threadId: string, keepTurnId: string): void;
  /** Discard all buffered deltas for a deleted thread. */
  discardThread(threadId: string): void;
  /** Cancel any scheduled frame and drop all buffered deltas without disposing the buffer. */
  clear(): void;
  /** Cancel any scheduled frame and optionally flush pending deltas (call on unmount). */
  dispose(flushPending?: boolean): void;
  /** True when at least one turn has un-flushed deltas queued. */
  hasPending(): boolean;
}

export type { DeviceCapabilities, DeviceScope };

/** True when a thread's isolated worktree cannot be safely removed without losing work. */
export function isDeletionEntryProtected(entry: Pick<DeletionEntry, "state">): boolean {
  return (
    entry.state === "dirty" ||
    entry.state === "unmerged" ||
    entry.state === "dirty_unmerged" ||
    entry.state === "unknown"
  );
}

/**
 * Compute effective `keepWorkspaces` policy on Mobile matching Desktop's safety guarantees:
 * - Protected worktrees (`dirty`/`unmerged`/`dirty_unmerged`/`unknown`) always force `keepWorkspaces = true`.
 * - Devices without `workspaceActions` capability cannot remove local worktrees and stay locked to `keepWorkspaces = true`.
 */
export function resolveEffectiveKeepWorkspaces(params: {
  entry: Pick<DeletionEntry, "state"> | null | undefined;
  requestedKeep: boolean;
  canWorkspaceActions: boolean;
}): { hasLocalWorktree: boolean; mustKeep: boolean; keepWorkspaces: boolean } {
  if (!params.entry) {
    return { hasLocalWorktree: false, mustKeep: false, keepWorkspaces: true };
  }
  const protectedEntry = isDeletionEntryProtected(params.entry);
  const hasLocalWorktree = protectedEntry || params.entry.state === "clean";
  if (!hasLocalWorktree) {
    return { hasLocalWorktree: false, mustKeep: false, keepWorkspaces: true };
  }
  const mustKeep = protectedEntry || !params.canWorkspaceActions;
  return {
    hasLocalWorktree: true,
    mustKeep,
    keepWorkspaces: mustKeep || params.requestedKeep,
  };
}

export const PULL_REFRESH_THRESHOLD_PX = 64;
export const PULL_REFRESH_MAX_PX = 98;

/**
 * Compute rubber-banded pull-to-refresh indicator height from raw downward touch delta.
 * Uses responsive 0.55x drag up to `threshold`, then heavier 0.22x resistance up to `maxPull`.
 */
export function computePullRefreshOffset(
  rawDeltaY: number,
  threshold = PULL_REFRESH_THRESHOLD_PX,
  maxPull = PULL_REFRESH_MAX_PX
): number {
  if (!Number.isFinite(rawDeltaY) || rawDeltaY <= 0) return 0;
  const primarySlope = 0.55;
  const thresholdRaw = threshold / primarySlope;
  if (rawDeltaY <= thresholdRaw) {
    return Math.min(maxPull, Math.round(rawDeltaY * primarySlope));
  }
  const extra = (rawDeltaY - thresholdRaw) * 0.22;
  return Math.min(maxPull, Math.round(threshold + extra));
}

/** Enforce the lower-only execution mode ratchet when elevation is disabled on a device. */
export function canLowerModeTo(
  current: AgentExecutionMode,
  requested: AgentExecutionMode
): boolean {
  const curIdx = EXECUTION_MODE_ORDER.indexOf(current);
  const reqIdx = EXECUTION_MODE_ORDER.indexOf(requested);
  if (curIdx < 0 || reqIdx < 0) return false;
  return reqIdx <= curIdx;
}

/**
 * Desktop-parity execution mode eligibility check for Mobile UI:
 * - Honors device `elevatePermissions` (falling back to lower-only ratchet when false)
 * - Restricts non-built-in SSH CLI threads to `plan | supervised`
 * - Enforces project `maxExecutionMode` ceiling
 */
export function canSelectModeOnMobile(
  current: AgentExecutionMode,
  requested: AgentExecutionMode,
  project: ProjectRecord | null | undefined,
  agentId: string,
  allowElevation = true
): boolean {
  if (!allowElevation && !canLowerModeTo(current, requested)) {
    return false;
  }
  if (project?.ssh && agentId !== "ollie" && requested !== "plan" && requested !== "supervised") {
    return false;
  }
  if (project?.maxExecutionMode) {
    const reqIdx = EXECUTION_MODE_ORDER.indexOf(requested);
    const maxIdx = EXECUTION_MODE_ORDER.indexOf(project.maxExecutionMode);
    if (reqIdx < 0 || maxIdx < 0 || reqIdx > maxIdx) return false;
  }
  return true;
}

export type MobileThemePreference = "system" | "dark" | "light";

const MOBILE_THEME_KEY = "ollie:mobile:theme";

export function readMobileThemePreference(): MobileThemePreference {
  try {
    const saved = localStorage.getItem(MOBILE_THEME_KEY);
    if (saved === "dark" || saved === "light" || saved === "system") return saved;
  } catch {
    // ignore storage errors
  }
  return "system";
}

export function resolveMobileTheme(pref: MobileThemePreference): "dark" | "light" {
  if (pref === "dark" || pref === "light") return pref;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function applyMobileTheme(pref: MobileThemePreference): "dark" | "light" {
  try {
    localStorage.setItem(MOBILE_THEME_KEY, pref);
  } catch {
    // ignore storage errors
  }
  const resolved = resolveMobileTheme(pref);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
  }
  return resolved;
}

/** Two-layer readiness gate: write controls remain disabled until link + snapshot converge. */
export function canWriteToDesktop(conn: MobileConnectionState): boolean {
  return conn.linkReady && conn.controlReady && conn.phase === "ready";
}

/**
 * Determine whether the Pairing / SAS confirmation view must be shown.
 * Always prioritizes active revocation or SAS pairing handshakes even if an old snapshot exists,
 * preventing stale host data from masking device revocation or deep-link re-pairing.
 */
export function shouldShowPairingScreen(
  conn: MobileConnectionState,
  snapshot: RemoteBootstrapSnapshot | null
): boolean {
  if (
    conn.phase === "revoked" ||
    conn.phase === "pairing_pending" ||
    Boolean(conn.sasCode)
  ) {
    return true;
  }
  if (!snapshot) {
    return (
      conn.phase === "unpaired" ||
      conn.phase === "offline" ||
      conn.phase === "connecting"
    );
  }
  return false;
}

/**
 * Merge a queue update while ignoring stale lower revisions (unless `force` is set by a fresh
 * bootstrap snapshot). Preserves array reference when ignored.
 */
export function mergeQueueState(
  queues: readonly ThreadQueueState[],
  next: ThreadQueueState,
  opts?: { force?: boolean }
): ThreadQueueState[] {
  const existing = queues.find((q) => q.threadId === next.threadId);
  if (!opts?.force && existing && next.revision < existing.revision) {
    return queues as ThreadQueueState[];
  }
  return [...queues.filter((q) => q.threadId !== next.threadId), next];
}

/**
 * Safely roll back an optimistic queue mutation (e.g. reorder failure) without clobbering a newer
 * `queue_updated` revision that arrived concurrently over WebSocket.
 */
export function rollbackQueueState(
  queues: readonly ThreadQueueState[],
  previousQueue: ThreadQueueState
): { queues: ThreadQueueState[]; rolledBack: boolean; conflicted: boolean } {
  const current = queues.find((q) => q.threadId === previousQueue.threadId);
  if (current && current.revision > previousQueue.revision) {
    return { queues: queues as ThreadQueueState[], rolledBack: false, conflicted: true };
  }
  return {
    queues: [...queues.filter((q) => q.threadId !== previousQueue.threadId), previousQueue],
    rolledBack: true,
    conflicted: false,
  };
}

/** Client-side cap matching Desktop (~10 MiB raw so Base64 JSON stays well under 16 MiB Noise frame). */
export const MOBILE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Validate an image file prior to reading/Base64-encoding. Returns an error message or `null`. */
export function validateMobileImageUpload(file: { size: number; name?: string }): string | null {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return "图片文件为空，无法上传。";
  }
  if (file.size > MOBILE_MAX_IMAGE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return `图片过大（${mb} MB），单张图片不能超过 10 MB。`;
  }
  return null;
}

export const MOBILE_MAX_INACTIVE_TURNS_THREADS = 12;
export const MOBILE_MAX_INACTIVE_DIFF_THREADS = 6;

/** Move `threadId` to the most-recently-used tail of `order`. */
export function touchLruThread(order: readonly string[], threadId: string): string[] {
  if (!threadId) return order.slice();
  const next = order.filter((id) => id !== threadId);
  next.push(threadId);
  return next;
}

/**
 * Evict oldest inactive thread entries from a cache map so memory stays bounded under iOS WKWebView
 * Jetsam limits. Always preserves `activeThreadId` and up to `maxInactive` most-recently-used others.
 */
export function pruneThreadCacheLru<T>(
  cache: Record<string, T>,
  lruOrder: readonly string[],
  activeThreadId: string | null,
  maxInactive: number
): { cache: Record<string, T>; lruOrder: string[]; evicted: string[] } {
  const keys = Object.keys(cache);
  if (keys.length === 0) {
    return { cache, lruOrder: [], evicted: [] };
  }
  const present = new Set(keys);
  const normalizedOrder: string[] = [];
  const seen = new Set<string>();
  for (const id of lruOrder) {
    if (present.has(id) && !seen.has(id)) {
      normalizedOrder.push(id);
      seen.add(id);
    }
  }
  for (const id of keys) {
    if (!seen.has(id)) {
      normalizedOrder.push(id);
      seen.add(id);
    }
  }

  const inactive = normalizedOrder.filter((id) => id !== activeThreadId);
  const limit = Math.max(0, maxInactive);
  if (inactive.length <= limit) {
    return { cache, lruOrder: normalizedOrder, evicted: [] };
  }

  const toEvict = inactive.slice(0, inactive.length - limit);
  const evictSet = new Set(toEvict);
  const nextCache: Record<string, T> = {};
  for (const id of keys) {
    if (!evictSet.has(id)) {
      nextCache[id] = cache[id]!;
    }
  }
  const nextOrder = normalizedOrder.filter((id) => !evictSet.has(id));
  return { cache: nextCache, lruOrder: nextOrder, evicted: toEvict };
}

/**
 * Decide whether PIN pairing should retry the next discovered LAN endpoint on error.
 * Auth / PIN / identity / rate-limit rejections stop immediately instead of burning PIN retries.
 */
export function shouldRetryPinEndpointOnError(err: unknown): boolean {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && "message" in err
          ? String((err as { message?: unknown }).message ?? "")
          : String(err ?? "");
  const codeMatch = raw.match(/\[([a-z_]+)\]/i);
  const code = codeMatch?.[1]?.toLowerCase() ?? "";
  if (
    code === "unauthorized" ||
    code === "forbidden" ||
    code === "invalid_input" ||
    code === "identity_changed" ||
    code === "invalid_pin" ||
    code === "rate_limited" ||
    code === "expired"
  ) {
    return false;
  }
  if (/invalid\s+pin|wrong\s+pin|pin.*expired|配对码.*错误|配对码.*过期|公钥认证失败|权限不足/i.test(raw)) {
    return false;
  }
  return true;
}

export const MOBILE_MAX_PATCH_LINES = 1200;

/** Split a unified diff patch with explicit truncation detection past `maxLines`. */
export function slicePatchForDisplay(
  patch: string,
  maxLines = MOBILE_MAX_PATCH_LINES
): { lines: string[]; truncated: boolean } {
  if (!patch) return { lines: [], truncated: false };
  const parts = patch.split("\n", maxLines + 1);
  if (parts.length > maxLines) {
    return { lines: parts.slice(0, maxLines), truncated: true };
  }
  return { lines: parts, truncated: false };
}

/**
 * Resolve the isolated `ollie-prototype://` runner URL for Mobile prototype previews.
 * Never returns `srcDoc` or app-origin HTML.
 */
export function resolveMobilePrototypeFrameUrl(opts: {
  isTauri: boolean;
  convertFileSrc?: (filePath: string, protocol?: string) => string;
  userAgent?: string;
  baseHref?: string;
}): string {
  if (opts.isTauri) {
    if (typeof opts.convertFileSrc === "function") {
      try {
        const resolved = opts.convertFileSrc("frame", "ollie-prototype");
        if (resolved) return resolved;
      } catch {
        // fall through to deterministic platform custom-scheme URL
      }
    }
    const ua = opts.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
    const useHttpScheme = /android|windows/i.test(ua);
    return useHttpScheme
      ? "http://ollie-prototype.localhost/frame"
      : "ollie-prototype://localhost/frame";
  }
  const base =
    opts.baseHref ??
    (typeof window !== "undefined" ? window.location.href : "http://localhost/");
  return new URL("/prototype-frame.html", base).href;
}

/** Ignore stale events or state callbacks emitted by superseded connection generations. */
export function isGenerationCurrent(activeGeneration: number, eventGeneration: number): boolean {
  return eventGeneration === activeGeneration;
}

/** Check whether an SSH project is currently online on Desktop. */
export function isProjectInteractive(
  project: ProjectRecord | null | undefined,
  connectedSshIdentities: readonly string[]
): boolean {
  if (!project || !project.ssh) return true;
  return connectedSshIdentities.includes(project.ssh.identity);
}

/** Monotonic progression of 3-stage server-authoritative message receipts. */
export function mergeReceiptStage(
  current: MessageDeliveryStage,
  next: MessageDeliveryStage
): MessageDeliveryStage {
  const rank: Record<MessageDeliveryStage, number> = {
    persisted: 0,
    queued: 1,
    running: 2,
    completed: 3,
  };
  return rank[next] >= rank[current] ? next : current;
}

/** True when a turn is still live and eligible to receive streaming deltas. */
export function isTurnActive(turn: TurnRecord | null | undefined): boolean {
  return turn?.status === "running" || turn?.status === "pending";
}

export interface MobileEventApplyResult {
  snapshot: RemoteBootstrapSnapshot;
  needsResync: boolean;
  revokedReason: string | null;
  /** False when the event was ignored as a stale/duplicate cursor or epoch mismatch. */
  applied: boolean;
}

/**
 * Returns true if applying `event` changes any field of `RemoteBootstrapSnapshot` other than
 * `cursor`. Callers can use this alongside a cursor ref to avoid redundant top-level snapshot
 * re-renders during high-frequency 60fps `turn_delta` streaming.
 */
export function doesEventMutateSnapshot(event: SequencedControlEvent): boolean {
  const p = event.payload;
  switch (p.type) {
    case "turn_delta":
      return false;
    case "engine_event":
      return p.event.type === "turn_save_failed";
    default:
      return true;
  }
}

/** Check whether `event` is strictly newer than `lastCursor` within the same `serverEpoch`. */
export function isEventFreshForSnapshot(
  snapshot: Pick<RemoteBootstrapSnapshot, "serverEpoch" | "cursor">,
  event: SequencedControlEvent
): boolean {
  if (event.serverEpoch !== snapshot.serverEpoch) return false;
  if (event.payload.type === "device_revoked" || event.payload.type === "scope_changed") {
    return true;
  }
  return event.cursor > snapshot.cursor;
}

/** Pure reducer applying a sequenced control event to the mobile snapshot with cursor deduplication. */
export function applyControlEvent(
  snapshot: RemoteBootstrapSnapshot,
  event: SequencedControlEvent
): MobileEventApplyResult {
  if (event.serverEpoch !== snapshot.serverEpoch) {
    return { snapshot, needsResync: true, revokedReason: null, applied: false };
  }
  if (event.payload.type === "device_revoked") {
    return { snapshot, needsResync: false, revokedReason: event.payload.reason, applied: true };
  }
  if (event.payload.type === "scope_changed") {
    return {
      snapshot: { ...snapshot, authVersion: event.payload.auth_version },
      needsResync: event.payload.resync_required,
      revokedReason: null,
      applied: true,
    };
  }
  if (event.cursor <= snapshot.cursor) {
    return { snapshot, needsResync: false, revokedReason: null, applied: false };
  }

  let next: RemoteBootstrapSnapshot = { ...snapshot, cursor: event.cursor };
  const p = event.payload;
  switch (p.type) {
    case "project_updated": {
      const idx = next.projects.findIndex((x) => x.projectId === p.project.projectId);
      const projects = next.projects.slice();
      if (idx >= 0) projects[idx] = p.project;
      else projects.unshift(p.project);
      next = { ...next, projects };
      break;
    }
    case "project_deleted": {
      next = {
        ...next,
        projects: next.projects.filter((x) => x.projectId !== p.project_id),
      };
      break;
    }
    case "thread_updated": {
      const idx = next.threads.findIndex((x) => x.threadId === p.thread.threadId);
      const threads = next.threads.slice();
      if (idx >= 0) threads[idx] = p.thread;
      else threads.unshift(p.thread);
      next = { ...next, threads };
      break;
    }
    case "thread_deleted": {
      next = {
        ...next,
        threads: next.threads.filter((x) => x.threadId !== p.thread_id),
        runningTurns: next.runningTurns.filter((r) => r.threadId !== p.thread_id),
        pendingApprovals: next.pendingApprovals.filter((a) => a.threadId !== p.thread_id),
        pendingQuestions: next.pendingQuestions.filter((q) => q.threadId !== p.thread_id),
        queues: next.queues.filter((q) => q.threadId !== p.thread_id),
      };
      break;
    }
    case "turn_started": {
      const rest = next.runningTurns.filter((r) => r.threadId !== p.turn.threadId);
      next = {
        ...next,
        runningTurns: [...rest, { threadId: p.turn.threadId, turnId: p.turn.turnId }],
      };
      break;
    }
    case "turn_finished": {
      next = {
        ...next,
        runningTurns: next.runningTurns.filter((r) => r.turnId !== p.turn.turnId),
      };
      break;
    }
    case "approval_requested": {
      const idx = next.pendingApprovals.findIndex(
        (a) => a.approvalId === p.approval.approvalId
      );
      const pendingApprovals = next.pendingApprovals.slice();
      if (idx >= 0) pendingApprovals[idx] = p.approval;
      else pendingApprovals.unshift(p.approval);
      next = { ...next, pendingApprovals };
      break;
    }
    case "approval_resolved": {
      next = {
        ...next,
        pendingApprovals: next.pendingApprovals.filter(
          (a) => a.approvalId !== p.approval.approvalId
        ),
      };
      break;
    }
    case "question_requested": {
      const idx = next.pendingQuestions.findIndex(
        (q) => q.questionId === p.question.questionId
      );
      const pendingQuestions = next.pendingQuestions.slice();
      if (idx >= 0) pendingQuestions[idx] = p.question;
      else pendingQuestions.unshift(p.question);
      next = { ...next, pendingQuestions };
      break;
    }
    case "question_resolved": {
      next = {
        ...next,
        pendingQuestions: next.pendingQuestions.filter(
          (q) => q.questionId !== p.question.questionId
        ),
      };
      break;
    }
    case "queue_updated": {
      const queues = mergeQueueState(next.queues, p.queue);
      if (queues !== next.queues) {
        next = { ...next, queues };
      }
      break;
    }
    case "ssh_status_changed": {
      const set = new Set(next.connectedSshIdentities);
      const sshAgents = { ...(next.sshAgents ?? {}) };
      if (p.connected) {
        set.add(p.identity);
        if (Array.isArray(p.agents)) {
          sshAgents[p.identity] = p.agents;
        }
      } else {
        set.delete(p.identity);
        delete sshAgents[p.identity];
      }
      next = { ...next, connectedSshIdentities: Array.from(set), sshAgents };
      break;
    }
    case "power_status_changed": {
      next = {
        ...next,
        desktopOnBattery: p.on_battery,
        desktopKeepAwakeActive: p.keep_awake_active,
      };
      break;
    }
    case "engine_event": {
      if (p.event.type === "turn_save_failed") {
        const failedTurn = p.event.failure.turn;
        next = {
          ...next,
          runningTurns: next.runningTurns.filter((r) => r.turnId !== failedTurn.turnId),
          threads: next.threads.map((th) =>
            th.threadId === failedTurn.threadId ? { ...th, status: "error" } : th
          ),
        };
      }
      break;
    }
    default:
      break;
  }

  return { snapshot: next, needsResync: false, revokedReason: null, applied: true };
}

// ============================================================================
// Desktop-Parity Streaming Turns State Management & 60fps Delta Coalescer
// ============================================================================

type NormalizedStreamAction =
  | { kind: "turn_started"; turn: TurnRecord }
  | {
      kind: "turn_delta";
      threadId: string;
      turnId: string;
      textDelta: string | null;
      reasoningDelta: string | null;
    }
  | { kind: "tool_call_updated"; threadId: string; turnId: string; toolCall: ToolCallRecord }
  | { kind: "plan_updated"; threadId: string; turnId: string; planItems: PlanItem[] }
  | {
      kind: "turn_metadata_updated";
      threadId: string;
      turnId: string;
      modelId: string | null;
      reasoningEffort: string | null;
      inferenceSpeed: string | null;
    }
  | { kind: "ollie_pause_changed"; threadId: string; turnId: string; paused: boolean }
  | { kind: "turn_steered"; threadId: string; turnId: string; note: string }
  | { kind: "turn_finished"; turn: TurnRecord }
  | { kind: "turn_save_failed"; turn: TurnRecord }
  | { kind: "thread_deleted"; threadId: string }
  | null;

function isSequencedControlEvent(ev: MobileStreamEvent): ev is SequencedControlEvent {
  return "payload" in ev && typeof ev.payload === "object" && ev.payload !== null;
}

function normalizeStreamEvent(event: MobileStreamEvent): NormalizedStreamAction {
  const raw: ControlEventPayload | EngineEvent = isSequencedControlEvent(event)
    ? event.payload
    : event;

  if (raw.type === "engine_event") {
    return normalizeStreamEvent(raw.event);
  }

  switch (raw.type) {
    case "turn_started":
      return { kind: "turn_started", turn: raw.turn };
    case "turn_delta": {
      if ("thread_id" in raw) {
        return {
          kind: "turn_delta",
          threadId: raw.thread_id,
          turnId: raw.turn_id,
          textDelta: raw.text_delta,
          reasoningDelta: raw.reasoning_delta,
        };
      }
      return {
        kind: "turn_delta",
        threadId: raw.threadId,
        turnId: raw.turnId,
        textDelta: raw.textDelta,
        reasoningDelta: raw.reasoningDelta,
      };
    }
    case "tool_call_updated":
      return {
        kind: "tool_call_updated",
        threadId: raw.threadId,
        turnId: raw.turnId,
        toolCall: raw.toolCall,
      };
    case "plan_updated":
      return {
        kind: "plan_updated",
        threadId: raw.threadId,
        turnId: raw.turnId,
        planItems: raw.planItems,
      };
    case "turn_metadata_updated":
      return {
        kind: "turn_metadata_updated",
        threadId: raw.threadId,
        turnId: raw.turnId,
        modelId: raw.modelId,
        reasoningEffort: raw.reasoningEffort,
        inferenceSpeed: raw.inferenceSpeed,
      };
    case "ollie_pause_changed":
      return {
        kind: "ollie_pause_changed",
        threadId: raw.threadId,
        turnId: raw.turnId,
        paused: raw.paused,
      };
    case "turn_steered":
      return {
        kind: "turn_steered",
        threadId: raw.threadId,
        turnId: raw.turnId,
        note: raw.note,
      };
    case "turn_finished":
      return { kind: "turn_finished", turn: raw.turn };
    case "turn_save_failed":
      return { kind: "turn_save_failed", turn: raw.failure.turn };
    case "thread_deleted":
      return {
        kind: "thread_deleted",
        threadId: "thread_id" in raw ? raw.thread_id : raw.threadId,
      };
    default:
      return null;
  }
}

function sortTurnsChronologically(turns: TurnRecord[]): TurnRecord[] {
  let sorted = true;
  for (let i = 1; i < turns.length; i += 1) {
    if (turns[i - 1]!.seq > turns[i]!.seq) {
      sorted = false;
      break;
    }
  }
  if (sorted) return turns;
  return turns.slice().sort((a, b) => a.seq - b.seq);
}

function upsertToolCalls(
  existing: readonly ToolCallRecord[],
  updates: readonly ToolCallRecord[]
): ToolCallRecord[] {
  if (updates.length === 0) return existing as ToolCallRecord[];
  const pendingById = new Map<string, ToolCallRecord>();
  for (const call of updates) {
    pendingById.set(call.callId, call);
  }
  const next = existing.map((call) => {
    const replacement = pendingById.get(call.callId);
    if (replacement) {
      pendingById.delete(call.callId);
      return replacement;
    }
    return call;
  });
  for (const added of pendingById.values()) {
    next.push(added);
  }
  return next;
}

function mergeTurnMetadataFields(
  turn: TurnRecord,
  patch: {
    modelId?: string | null;
    reasoningEffort?: string | null;
    inferenceSpeed?: string | null;
  },
  preserveRequested = false
): TurnRecord {
  const nextModelId = patch.modelId?.trim() || null;
  const currentModelId = turn.modelId ?? null;
  const modelId = nextModelId ?? currentModelId;
  const reasoningEffort = patch.reasoningEffort?.trim() || turn.reasoningEffort;
  const inferenceSpeed = patch.inferenceSpeed?.trim() || turn.inferenceSpeed || null;
  if (
    modelId === currentModelId &&
    reasoningEffort === turn.reasoningEffort &&
    inferenceSpeed === (turn.inferenceSpeed ?? null)
  ) {
    return turn;
  }
  const keepRequested =
    preserveRequested &&
    nextModelId !== null &&
    nextModelId !== currentModelId &&
    !("requestedModelId" in turn && turn.requestedModelId !== undefined);
  return {
    ...turn,
    ...(keepRequested ? { requestedModelId: currentModelId } : {}),
    modelId,
    reasoningEffort,
    inferenceSpeed,
  };
}

function mergeToolCallPair(a: ToolCallRecord, b: ToolCallRecord): ToolCallRecord {
  const aTerminal = a.status !== "running";
  const bTerminal = b.status !== "running";
  if (bTerminal && !aTerminal) return b;
  if (aTerminal && !bTerminal) return a;
  return b.outputPreview.length >= a.outputPreview.length ? b : a;
}

/**
 * Safely reconcile a fetched `turns_page` response with live streamed turns already in memory.
 * - Canonical terminal turns win over running turns.
 * - A stale `running` turn from `turns_page` never clobbers a turn that already finished locally.
 * - When both copies are still active (`running`/`pending`), preserves the richer accumulated
 *   `assistantText`, `reasoningText`, `toolCalls`, `planItems`, and metadata.
 */
export function mergeFetchedTurns(
  existing: readonly TurnRecord[] | undefined,
  fetched: readonly TurnRecord[]
): TurnRecord[] {
  if (!existing || existing.length === 0) {
    return sortTurnsChronologically(fetched.slice());
  }
  const existingById = new Map<string, TurnRecord>();
  for (const turn of existing) {
    existingById.set(turn.turnId, turn);
  }

  let maxFetchedSeq = -Infinity;
  const merged: TurnRecord[] = fetched.map((incoming) => {
    if (incoming.seq > maxFetchedSeq) maxFetchedSeq = incoming.seq;
    const prev = existingById.get(incoming.turnId);
    if (!prev) return incoming;
    existingById.delete(incoming.turnId);

    const prevActive = isTurnActive(prev);
    const incomingActive = isTurnActive(incoming);

    if (!incomingActive) {
      return mergeTurnMetadataFields(incoming, {
        modelId: prev.modelId,
        reasoningEffort: prev.reasoningEffort,
        inferenceSpeed: prev.inferenceSpeed,
      });
    }
    if (!prevActive && incomingActive) {
      // Stale page read racing behind an already-received `turn_finished`.
      return prev;
    }

    // Both active: preserve whichever has progressed further without losing live deltas.
    const toolMap = new Map<string, ToolCallRecord>();
    for (const tc of prev.toolCalls) toolMap.set(tc.callId, tc);
    for (const tc of incoming.toolCalls) {
      const prior = toolMap.get(tc.callId);
      toolMap.set(tc.callId, prior ? mergeToolCallPair(prior, tc) : tc);
    }

    const requestedModelId =
      "requestedModelId" in incoming && incoming.requestedModelId !== undefined
        ? incoming.requestedModelId
        : "requestedModelId" in prev && prev.requestedModelId !== undefined
          ? prev.requestedModelId
          : undefined;

    return mergeTurnMetadataFields(
      {
        ...incoming,
        ...(requestedModelId !== undefined ? { requestedModelId } : {}),
        assistantText:
          prev.assistantText.length > incoming.assistantText.length
            ? prev.assistantText
            : incoming.assistantText,
        reasoningText:
          prev.reasoningText.length > incoming.reasoningText.length
            ? prev.reasoningText
            : incoming.reasoningText,
        toolCalls: Array.from(toolMap.values()),
        planItems:
          incoming.planItems.length >= prev.planItems.length
            ? incoming.planItems
            : prev.planItems,
        olliePaused: prev.olliePaused ?? incoming.olliePaused,
      },
      {
        modelId: prev.modelId,
        reasoningEffort: prev.reasoningEffort,
        inferenceSpeed: prev.inferenceSpeed,
      },
      true
    );
  });

  // Preserve any brand-new live turn that started after `turns_page` was queried on Desktop.
  for (const leftover of existingById.values()) {
    if (isTurnActive(leftover) && leftover.seq > maxFetchedSeq) {
      merged.push(leftover);
    }
  }

  return sortTurnsChronologically(merged);
}

/**
 * Merge an older history page (`beforeSeq != null`) with already-loaded turns on the thread.
 * Unlike `mergeFetchedTurns` (which replaces the latest window), older-page pagination preserves
 * all existing newer completed/live turns while prepending newly fetched older turns chronologically.
 */
export function mergeOlderTurnsPage(
  existing: readonly TurnRecord[] | undefined,
  olderFetched: readonly TurnRecord[]
): TurnRecord[] {
  if (!existing || existing.length === 0) {
    return sortTurnsChronologically(olderFetched.slice());
  }
  if (olderFetched.length === 0) {
    return sortTurnsChronologically(existing.slice());
  }
  const byId = new Map<string, TurnRecord>();
  for (const turn of olderFetched) {
    byId.set(turn.turnId, turn);
  }
  for (const turn of existing) {
    byId.set(turn.turnId, turn);
  }
  return sortTurnsChronologically(Array.from(byId.values()));
}

/**
 * Pure reducer applying a single streaming or turn-lifecycle event to `turnsByThread`.
 * Mirrors Desktop's `src/ipc/store/events.ts` + `src/ipc/store/stream.ts` invariants:
 * - Ordered chronologically by `seq` (and truncates re-edited turns at `>= turn.seq`).
 * - Idempotent on repeated `turn_started` (never wipes streamed text or resurrects finished turns).
 * - Immune to late `turn_delta` / `tool_call_updated` / `plan_updated` after terminal status.
 * - Preserves referential equality when an event produces no state change.
 */
export function applyStreamEventToTurns(
  turnsByThread: TurnsByThread,
  event: MobileStreamEvent
): TurnsByThread {
  const action = normalizeStreamEvent(event);
  if (!action) return turnsByThread;

  switch (action.kind) {
    case "turn_started": {
      const { turn } = action;
      const existing = turnsByThread[turn.threadId] ?? [];
      if (existing.some((t) => t.turnId === turn.turnId)) {
        // Repeated start is not a new execution and must never wipe text or resurrect a finished turn.
        return turnsByThread;
      }
      const kept = existing.filter((t) => t.seq < turn.seq || t.turnId === turn.turnId);
      kept.push(turn);
      return {
        ...turnsByThread,
        [turn.threadId]: sortTurnsChronologically(kept),
      };
    }

    case "turn_delta": {
      if (!action.textDelta && !action.reasoningDelta) return turnsByThread;
      const current = turnsByThread[action.threadId];
      if (!current) return turnsByThread;
      const idx = current.findIndex((t) => t.turnId === action.turnId);
      if (idx === -1) return turnsByThread;
      const existing = current[idx]!;
      if (!isTurnActive(existing)) return turnsByThread;

      const updated: TurnRecord = {
        ...existing,
        assistantText: action.textDelta
          ? existing.assistantText + action.textDelta
          : existing.assistantText,
        reasoningText: action.reasoningDelta
          ? existing.reasoningText + action.reasoningDelta
          : existing.reasoningText,
      };
      const nextArr = current.slice();
      nextArr[idx] = updated;
      return {
        ...turnsByThread,
        [action.threadId]: nextArr,
      };
    }

    case "tool_call_updated": {
      const current = turnsByThread[action.threadId];
      if (!current) return turnsByThread;
      const idx = current.findIndex((t) => t.turnId === action.turnId);
      if (idx === -1) return turnsByThread;
      const existing = current[idx]!;
      if (!isTurnActive(existing)) return turnsByThread;

      const nextArr = current.slice();
      nextArr[idx] = {
        ...existing,
        toolCalls: upsertToolCalls(existing.toolCalls, [action.toolCall]),
      };
      return {
        ...turnsByThread,
        [action.threadId]: nextArr,
      };
    }

    case "plan_updated": {
      const current = turnsByThread[action.threadId];
      if (!current) return turnsByThread;
      const idx = current.findIndex((t) => t.turnId === action.turnId);
      if (idx === -1) return turnsByThread;
      const existing = current[idx]!;
      if (!isTurnActive(existing)) return turnsByThread;

      const nextArr = current.slice();
      nextArr[idx] = {
        ...existing,
        planItems: action.planItems,
      };
      return {
        ...turnsByThread,
        [action.threadId]: nextArr,
      };
    }

    case "turn_metadata_updated": {
      const current = turnsByThread[action.threadId];
      if (!current) return turnsByThread;
      const idx = current.findIndex((t) => t.turnId === action.turnId);
      if (idx === -1) return turnsByThread;
      const existing = current[idx]!;
      const updated = mergeTurnMetadataFields(
        existing,
        {
          modelId: action.modelId,
          reasoningEffort: action.reasoningEffort,
          inferenceSpeed: action.inferenceSpeed,
        },
        true
      );
      if (updated === existing) return turnsByThread;
      const nextArr = current.slice();
      nextArr[idx] = updated;
      return {
        ...turnsByThread,
        [action.threadId]: nextArr,
      };
    }

    case "ollie_pause_changed": {
      const current = turnsByThread[action.threadId];
      if (!current) return turnsByThread;
      const idx = current.findIndex((t) => t.turnId === action.turnId);
      if (idx === -1) return turnsByThread;
      const existing = current[idx]!;
      if (existing.olliePaused === action.paused) return turnsByThread;
      const nextArr = current.slice();
      nextArr[idx] = { ...existing, olliePaused: action.paused };
      return {
        ...turnsByThread,
        [action.threadId]: nextArr,
      };
    }

    case "turn_steered":
      return appendSteeringNoteToTurns(
        turnsByThread,
        action.threadId,
        action.turnId,
        action.note
      );

    case "turn_finished":
    case "turn_save_failed": {
      const { turn } = action;
      const existing = turnsByThread[turn.threadId] ?? [];
      const idx = existing.findIndex((t) => t.turnId === turn.turnId);
      const prevTurn = idx >= 0 ? existing[idx]! : null;
      const mergedTurn = prevTurn
        ? mergeTurnMetadataFields(turn, {
            modelId: prevTurn.modelId,
            reasoningEffort: prevTurn.reasoningEffort,
            inferenceSpeed: prevTurn.inferenceSpeed,
          })
        : turn;

      const nextArr = existing.slice();
      if (idx >= 0) nextArr[idx] = mergedTurn;
      else nextArr.push(mergedTurn);

      return {
        ...turnsByThread,
        [turn.threadId]: sortTurnsChronologically(nextArr),
      };
    }

    case "thread_deleted": {
      if (!(action.threadId in turnsByThread)) return turnsByThread;
      const { [action.threadId]: _removed, ...rest } = turnsByThread;
      return rest;
    }
  }
}

/** Apply an ordered sequence of streaming events to `turnsByThread`. */
export function applyStreamEventsToTurns(
  turnsByThread: TurnsByThread,
  events: readonly MobileStreamEvent[]
): TurnsByThread {
  let state = turnsByThread;
  for (const ev of events) {
    state = applyStreamEventToTurns(state, ev);
  }
  return state;
}

/**
 * Pure coalescer that collapses a burst of `turn_delta`, `tool_call_updated`, and `plan_updated`
 * events into one `CoalescedTurnDelta` per `turnId`, matching Desktop's frame batching semantics.
 */
export function batchTurnDeltas(events: readonly MobileStreamEvent[]): CoalescedTurnDelta[] {
  const byTurn = new Map<
    string,
    {
      threadId: string;
      turnId: string;
      textDelta: string;
      reasoningDelta: string;
      tools: Map<string, ToolCallRecord>;
      planItems: PlanItem[] | null;
    }
  >();

  const ensureEntry = (threadId: string, turnId: string) => {
    let entry = byTurn.get(turnId);
    if (!entry) {
      entry = {
        threadId,
        turnId,
        textDelta: "",
        reasoningDelta: "",
        tools: new Map(),
        planItems: null,
      };
      byTurn.set(turnId, entry);
    }
    return entry;
  };

  for (const ev of events) {
    const action = normalizeStreamEvent(ev);
    if (!action) continue;
    switch (action.kind) {
      case "turn_delta": {
        if (!action.textDelta && !action.reasoningDelta) break;
        const entry = ensureEntry(action.threadId, action.turnId);
        if (action.textDelta) entry.textDelta += action.textDelta;
        if (action.reasoningDelta) entry.reasoningDelta += action.reasoningDelta;
        break;
      }
      case "tool_call_updated": {
        const entry = ensureEntry(action.threadId, action.turnId);
        entry.tools.set(action.toolCall.callId, action.toolCall);
        break;
      }
      case "plan_updated": {
        const entry = ensureEntry(action.threadId, action.turnId);
        entry.planItems = action.planItems;
        break;
      }
      case "turn_finished":
      case "turn_save_failed": {
        byTurn.delete(action.turn.turnId);
        break;
      }
      default:
        break;
    }
  }

  const out: CoalescedTurnDelta[] = [];
  for (const entry of byTurn.values()) {
    out.push({
      threadId: entry.threadId,
      turnId: entry.turnId,
      textDelta: entry.textDelta,
      reasoningDelta: entry.reasoningDelta,
      toolCalls: Array.from(entry.tools.values()),
      planItems: entry.planItems,
    });
  }
  return out;
}

/**
 * Apply a flushed batch of `CoalescedTurnDelta` records to `turnsByThread` in a single immutable
 * state update. Ignores deltas targeting unknown or already-terminal turns (late-delta immunity).
 */
export function applyCoalescedDeltasToTurns(
  turnsByThread: TurnsByThread,
  deltas: readonly CoalescedTurnDelta[]
): TurnsByThread {
  if (deltas.length === 0) return turnsByThread;
  let nextMap: TurnsByThread | null = null;

  for (const delta of deltas) {
    const source = nextMap ?? turnsByThread;
    const current = source[delta.threadId];
    if (!current) continue;
    const idx = current.findIndex((t) => t.turnId === delta.turnId);
    if (idx === -1) continue;
    const existing = current[idx]!;
    if (!isTurnActive(existing)) continue;

    const hasText = delta.textDelta.length > 0;
    const hasReasoning = delta.reasoningDelta.length > 0;
    const hasTools = delta.toolCalls.length > 0;
    const hasPlan = delta.planItems !== null;
    if (!hasText && !hasReasoning && !hasTools && !hasPlan) continue;

    const updatedTurn: TurnRecord = {
      ...existing,
      assistantText: hasText ? existing.assistantText + delta.textDelta : existing.assistantText,
      reasoningText: hasReasoning
        ? existing.reasoningText + delta.reasoningDelta
        : existing.reasoningText,
      toolCalls: hasTools ? upsertToolCalls(existing.toolCalls, delta.toolCalls) : existing.toolCalls,
      planItems: hasPlan ? delta.planItems! : existing.planItems,
    };

    const nextArr = current.slice();
    nextArr[idx] = updatedTurn;
    if (!nextMap) nextMap = { ...turnsByThread };
    nextMap[delta.threadId] = nextArr;
  }

  return nextMap ?? turnsByThread;
}

interface PendingTurnEntry {
  threadId: string;
  turnId: string;
  textDelta: string;
  reasoningDelta: string;
  tools: Map<string, ToolCallRecord>;
  planItems: PlanItem[] | null;
}

/**
 * 60fps `requestAnimationFrame` delta coalescer matching Desktop Ollie's `src/ipc/store/stream.ts`:
 * - Coalesces bursts of `turn_delta`, `tool_call_updated`, and `plan_updated` into one render
 *   callback per animation frame.
 * - Immediately discards stale deltas on `turn_finished` / `turn_save_failed` so canonical
 *   final turns are never overwritten by late chunks.
 * - Guards against WebKit background rAF suspension via configurable hidden char/tool thresholds.
 */
export function createStreamingDeltaBuffer(
  options: StreamingDeltaBufferOptions
): StreamingDeltaBuffer {
  const {
    onFlush,
    hiddenFlushCharLimit = 65_536,
  } = options;

  const scheduleFrame: (cb: () => void) => number =
    options.scheduleFrame ??
    ((cb) => {
      if (typeof globalThis.requestAnimationFrame === "function") {
        return globalThis.requestAnimationFrame(cb);
      }
      return Number(globalThis.setTimeout(cb, 16));
    });

  const cancelFrame: (id: number) => void =
    options.cancelFrame ??
    ((id) => {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(id);
      } else {
        globalThis.clearTimeout(id);
      }
    });

  const isHidden: () => boolean =
    options.isHidden ??
    (() => typeof document !== "undefined" && Boolean(document.hidden));

  const pending = new Map<string, PendingTurnEntry>();
  let frameId: number | null = null;
  let disposed = false;

  function clearScheduledFrame() {
    if (frameId !== null) {
      cancelFrame(frameId);
      frameId = null;
    }
  }

  function flush() {
    clearScheduledFrame();
    if (pending.size === 0) return;

    const batch: CoalescedTurnDelta[] = [];
    for (const entry of pending.values()) {
      batch.push({
        threadId: entry.threadId,
        turnId: entry.turnId,
        textDelta: entry.textDelta,
        reasoningDelta: entry.reasoningDelta,
        toolCalls: Array.from(entry.tools.values()),
        planItems: entry.planItems,
      });
    }
    pending.clear();
    onFlush(batch);
  }

  function enqueueDelta(
    threadId: string,
    turnId: string,
    textDelta?: string | null,
    reasoningDelta?: string | null,
    toolCall?: ToolCallRecord | null,
    planItems?: PlanItem[] | null
  ) {
    if (disposed) return;
    if (!textDelta && !reasoningDelta && !toolCall && planItems == null) return;

    let entry = pending.get(turnId);
    if (!entry) {
      entry = {
        threadId,
        turnId,
        textDelta: "",
        reasoningDelta: "",
        tools: new Map(),
        planItems: null,
      };
      pending.set(turnId, entry);
    }
    if (textDelta) entry.textDelta += textDelta;
    if (reasoningDelta) entry.reasoningDelta += reasoningDelta;
    if (toolCall) entry.tools.set(toolCall.callId, toolCall);
    if (planItems != null) entry.planItems = planItems;

    // WebKit may suspend animation frames while backgrounded; bound buffered work just like Desktop.
    if (
      isHidden() &&
      (entry.textDelta.length + entry.reasoningDelta.length >= hiddenFlushCharLimit ||
        entry.tools.size >= 128)
    ) {
      flush();
      return;
    }

    if (frameId === null) {
      frameId = scheduleFrame(() => {
        frameId = null;
        flush();
      });
    }
  }

  function discardTurn(turnId: string) {
    pending.delete(turnId);
    if (pending.size === 0) {
      clearScheduledFrame();
    }
  }

  function discardOtherTurns(threadId: string, keepTurnId: string) {
    for (const [turnId, entry] of pending) {
      if (entry.threadId === threadId && turnId !== keepTurnId) {
        pending.delete(turnId);
      }
    }
    if (pending.size === 0) {
      clearScheduledFrame();
    }
  }

  function discardThread(threadId: string) {
    for (const [turnId, entry] of pending) {
      if (entry.threadId === threadId) {
        pending.delete(turnId);
      }
    }
    if (pending.size === 0) {
      clearScheduledFrame();
    }
  }

  function enqueueEvent(event: MobileStreamEvent): boolean {
    const action = normalizeStreamEvent(event);
    if (!action) return false;

    switch (action.kind) {
      case "turn_delta":
        enqueueDelta(
          action.threadId,
          action.turnId,
          action.textDelta,
          action.reasoningDelta
        );
        return true;
      case "tool_call_updated":
        enqueueDelta(action.threadId, action.turnId, null, null, action.toolCall, null);
        return true;
      case "plan_updated":
        enqueueDelta(action.threadId, action.turnId, null, null, null, action.planItems);
        return true;
      case "turn_started":
        discardOtherTurns(action.turn.threadId, action.turn.turnId);
        return false;
      case "turn_finished":
      case "turn_save_failed":
        discardTurn(action.turn.turnId);
        return false;
      case "thread_deleted":
        discardThread(action.threadId);
        return false;
      default:
        return false;
    }
  }

  function clear() {
    clearScheduledFrame();
    pending.clear();
  }

  function dispose(flushPending = false) {
    if (flushPending) {
      flush();
    } else {
      clear();
    }
    disposed = true;
  }

  return {
    enqueueEvent,
    enqueueDelta,
    flush,
    discardTurn,
    discardOtherTurns,
    discardThread,
    clear,
    dispose,
    hasPending: () => pending.size > 0,
  };
}

// ============================================================================
// Desktop-Parity Message Queue, Reorder & Direct-Steer Helpers
// ============================================================================

const PROJECT_EXECUTION_VERSION = 3;

export function isMobileBuiltinAgent(
  agentId: string | undefined,
  customAgents: CustomAgentConfig[]
): boolean {
  return agentId === "ollie" && !customAgents.some((agent) => agent.agentId === "ollie");
}

export function mobileBuiltinModelName(
  config: LlmConfig | undefined,
  modelId?: string | null
): string | null {
  if (!modelId) return null;
  let parsed: [string, string, string] | null = null;
  try {
    const parts: unknown = JSON.parse(modelId);
    if (Array.isArray(parts) && parts.length === 3 && parts.every((p) => typeof p === "string")) {
      parsed = parts as [string, string, string];
    }
  } catch {
    return modelId;
  }
  if (!parsed) return modelId;
  const [providerId, version, rawModelId] = parsed;
  const found = config?.providers
    .find((p) => p.id === providerId && p.version === version)
    ?.models.find((m) => m.id === rawModelId);
  return found?.name ?? rawModelId;
}

export function mobileQueueSettings(
  thread: ThreadRecord,
  project?: ProjectRecord | null
): MobileQueueSettings {
  return {
    agentId: thread.activeAgentId,
    modelId: thread.activeModelId ?? null,
    executionMode: clampExecutionMode(thread.executionMode, project?.maxExecutionMode),
  };
}

export function mobileEntrySettings(
  entry: QueueEntry,
  fallback: MobileQueueSettings
): MobileQueueSettings {
  const agentId = entry.input.agentId ?? fallback.agentId;
  const modelId =
    entry.input.modelId !== undefined
      ? entry.input.modelId
      : agentId === fallback.agentId
        ? fallback.modelId
        : null;
  const executionMode = entry.input.executionMode ?? fallback.executionMode;
  return { agentId, modelId, executionMode };
}

export function mobileQueueContextChanged(
  entry: QueueEntry,
  thread: ThreadRecord,
  project?: ProjectRecord | null
): boolean {
  return (
    entry.historyEpoch !== thread.historyEpoch ||
    (entry.projectId ?? null) !== (thread.projectId ?? null) ||
    (entry.worktreePath ?? null) !== (thread.worktreePath ?? null) ||
    (entry.worktreeBranch ?? null) !== (thread.worktreeBranch ?? null) ||
    (entry.repoRootPath ?? null) !== (project?.repoRootPath ?? null) ||
    (entry.worktreePolicy ?? null) !== (project?.worktreePolicy ?? null) ||
    (entry.defaultBranch ?? null) !== (project?.defaultBranch ?? null) ||
    (entry.sshIdentity ?? null) !== (project?.ssh?.identity ?? null)
  );
}

export function mobileQueueNeedsReview(
  saved: MobileQueueSettings,
  current: MobileQueueSettings,
  projectReadVersion?: number | null,
  toolGrants?: QueueEntry["input"]["toolGrants"]
): boolean {
  return (
    saved.agentId !== current.agentId ||
    saved.modelId !== current.modelId ||
    ((projectReadVersion === PROJECT_EXECUTION_VERSION || !!toolGrants?.length) &&
      saved.executionMode !== current.executionMode) ||
    clampExecutionMode(saved.executionMode, current.executionMode) !== saved.executionMode
  );
}

export interface MobileQueuedSteerEligibility {
  /** Whether the steer button should be rendered for this queued item (hidden for built-in Ollie). */
  supported: boolean;
  /** Whether tapping steer is currently allowed. */
  enabled: boolean;
  reason: "ok" | "builtin" | "attachments" | "empty" | "unavailable";
}

/**
 * Exact Desktop parity (`QueuedMessages.tsx` + `Composer.tsx` + `messages.ts`) eligibility check
 * for steering the currently running turn with a specific queued message.
 */
export function canSteerQueuedEntry(params: {
  entry: QueueEntry;
  activeTurn: TurnRecord | null;
  thread: ThreadRecord;
  project?: ProjectRecord | null;
  customAgents: CustomAgentConfig[];
  sshConnected: boolean;
  canWrite: boolean;
  steeringRequestId: string | null;
  editingRequestId: string | null;
}): MobileQueuedSteerEligibility {
  const {
    entry,
    activeTurn,
    thread,
    project,
    customAgents,
    sshConnected,
    canWrite,
    steeringRequestId,
    editingRequestId,
  } = params;
  const current = mobileQueueSettings(thread, project);
  const entrySettings = mobileEntrySettings(entry, current);

  if (isMobileBuiltinAgent(entrySettings.agentId, customAgents)) {
    return { supported: false, enabled: false, reason: "builtin" };
  }

  const hasAttachments = (entry.input.attachments?.length ?? 0) > 0;
  if (hasAttachments) {
    return { supported: true, enabled: false, reason: "attachments" };
  }

  if (!entry.input.prompt.trim()) {
    return { supported: true, enabled: false, reason: "empty" };
  }

  const sshOnline = !project?.ssh || sshConnected;
  const isEditingThis = editingRequestId === entry.requestId;
  const running =
    activeTurn &&
    activeTurn.status === "running" &&
    activeTurn.reviewOfSeq == null &&
    !isMobileBuiltinAgent(activeTurn.agentId, customAgents) &&
    supportsQueuedSteering(activeTurn.agentId, customAgents, Boolean(project?.ssh))
      ? {
          agentId: activeTurn.agentId,
          modelId: configuredTurnModelId(activeTurn),
          executionMode: activeTurn.executionMode,
        }
      : null;

  const eligible =
    canWrite &&
    sshOnline &&
    !steeringRequestId &&
    !isEditingThis &&
    !entry.uncertain &&
    running !== null &&
    !mobileQueueContextChanged(entry, thread, project) &&
    !mobileQueueNeedsReview(entrySettings, current) &&
    !mobileQueueNeedsReview(running, entrySettings);

  return {
    supported: true,
    enabled: eligible,
    reason: eligible ? "ok" : "unavailable",
  };
}

/** Move `draggedRequestId` to the position of `targetRequestId` (matching Desktop `finishQueueReorder`). */
export function reorderQueueEntries(
  entries: readonly QueueEntry[],
  draggedRequestId: string,
  targetRequestId: string
): QueueEntry[] | null {
  const from = entries.findIndex((e) => e.requestId === draggedRequestId);
  const to = entries.findIndex((e) => e.requestId === targetRequestId);
  if (from < 0 || to < 0 || from === to) return null;
  const next = entries.slice();
  const [moved] = next.splice(from, 1);
  if (!moved) return null;
  next.splice(to, 0, moved);
  return next;
}

export interface AppendSteeringNoteOptions {
  expectedPriorCount?: number;
  allowDuplicateTail?: boolean;
}

/**
 * Optimistically append an acknowledged steering note onto the running turn in `turnsByThread`
 * (matching Desktop `messages.ts` `steerTurn`), idempotently deduplicating so RPC resolution +
 * `turn_steered` WS event never render the same steering note twice regardless of arrival order.
 */
export function appendSteeringNoteToTurns(
  turnsByThread: TurnsByThread,
  threadId: string,
  turnId: string,
  note: string,
  optionsOrExpectedCount?: number | AppendSteeringNoteOptions
): TurnsByThread {
  const trimmed = note.trim();
  if (!trimmed) return turnsByThread;
  const list = turnsByThread[threadId];
  if (!list || list.length === 0) return turnsByThread;
  const idx = list.findIndex((t) => t.turnId === turnId);
  if (idx < 0) return turnsByThread;
  const target = list[idx]!;
  if (target.status !== "running" && target.status !== "pending") return turnsByThread;

  const expectedPriorCount =
    typeof optionsOrExpectedCount === "number"
      ? optionsOrExpectedCount
      : optionsOrExpectedCount?.expectedPriorCount;
  const allowDuplicateTail =
    typeof optionsOrExpectedCount === "object" && Boolean(optionsOrExpectedCount?.allowDuplicateTail);

  if (expectedPriorCount !== undefined && target.steeringNotes.length !== expectedPriorCount) {
    return turnsByThread;
  }
  if (!allowDuplicateTail && target.steeringNotes[target.steeringNotes.length - 1] === trimmed) {
    return turnsByThread;
  }
  const updated: TurnRecord = {
    ...target,
    steeringNotes: [...target.steeringNotes, trimmed],
  };
  const nextList = list.slice();
  nextList[idx] = updated;
  return { ...turnsByThread, [threadId]: nextList };
}

// ============================================================================
// Mobile Agent / Model Catalog Resolution & Slash Command Guards
// ============================================================================

export interface MobileCatalogContext {
  doctorItems: AgentDoctorItem[];
  sshAgents: Record<string, AgentDoctorItem[]>;
  customAgents: CustomAgentConfig[];
  agentOverrides: Record<string, AgentOverrideConfig>;
  llmConfig?: LlmConfig;
  discoveredModels: Record<string, AgentModelDescriptor[]>;
  modelsLiveByAgent: Record<string, boolean>;
}

function parseBuiltinKey(key?: string | null): [string, string, string] | null {
  if (!key) return null;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 3 && parts.every((p) => typeof p === "string")
      ? (parts as [string, string, string])
      : null;
  } catch {
    return null;
  }
}

function isProviderConnected(config: LlmConfig, provider: LlmProvider): boolean {
  if (
    (provider.id !== "deepseek" && provider.id !== "chatgpt") ||
    !provider.connected ||
    !provider.version
  ) {
    return false;
  }
  if (provider.id !== "chatgpt") return true;
  const status = config.chatgpt;
  return Boolean(
    status?.accounts.some((a) => a.id === status.activeId && a.signedIn && a.sharing)
  );
}

function builtinModelDisplayName(provider: LlmProvider, model: LlmModel): string {
  const label =
    provider.id === "deepseek" && model.name.startsWith("DeepSeek ") ? "" : provider.name;
  return [label, model.name || model.id].filter(Boolean).join(" · ");
}

function builtinAvailableEfforts(provider: LlmProvider, model: LlmModel): string[] {
  const protocol = provider.protocol ?? "openai-completions";
  const allowed =
    provider.id === "deepseek"
      ? protocol === "openai-completions" || protocol === "anthropic-messages"
        ? ["none", "low", "high", "max"]
        : []
      : provider.id === "chatgpt" && protocol === "openai-responses"
        ? ["low", "medium", "high"]
        : [];
  return allowed.filter((v) => model.efforts?.includes(v));
}

function builtinModels(config: LlmConfig): AgentModelDescriptor[] {
  return config.providers.flatMap((provider) =>
    !isProviderConnected(config, provider)
      ? []
      : provider.models
          .filter((model) => model.enabled)
          .map((model) => {
            const id = JSON.stringify([provider.id, provider.version, model.id]);
            return {
              id,
              displayName: builtinModelDisplayName(provider, model),
              contextWindow: model.context,
              isDefault: id === config.primary,
              supportedEfforts: builtinAvailableEfforts(provider, model),
              supportedSpeeds: [],
            };
          })
  );
}

function builtinModelNameFromConfig(config: LlmConfig, key?: string | null): string {
  const parts = parseBuiltinKey(key);
  if (!parts) return "";
  const [providerId, version, modelId] = parts;
  const provider = config.providers.find(
    (p) => p.id === providerId && p.version === version && isProviderConnected(config, p)
  );
  const model = provider?.models.find((m) => m.enabled && m.id === modelId);
  if (provider && model) return builtinModelDisplayName(provider, model);
  const fallbackProvider = config.providers.find((p) => p.id === providerId);
  return `${fallbackProvider ? fallbackProvider.name : "Ollie"} · ${modelId}`;
}

export function resolveMobileSelectableAgents(
  catalog: MobileCatalogContext,
  project: ProjectRecord | null | undefined,
  sshConnected: boolean,
  currentAgentId: string
): SelectableAgentItem[] {
  const ssh = project?.ssh ?? null;
  const doctorItems = ssh ? catalog.sshAgents[ssh.identity] ?? [] : catalog.doctorItems;
  const agentOverrides = ssh
    ? catalog.agentOverrides.ollie
      ? { ollie: catalog.agentOverrides.ollie }
      : undefined
    : catalog.agentOverrides;
  const customAgents = ssh ? [] : catalog.customAgents;
  const includeBuiltin = !ssh || sshConnected || currentAgentId === "ollie";
  return getSelectableAgents({
    doctorItems,
    settings: { agentOverrides },
    customAgents,
    currentAgentId,
    includeBuiltin,
  });
}

export function resolveMobileModelChoices(
  catalog: MobileCatalogContext,
  project: ProjectRecord | null | undefined,
  agentId: string,
  modelId: string
) {
  const ssh = project?.ssh ?? null;
  const remoteAgents = ssh ? catalog.sshAgents[ssh.identity] ?? [] : undefined;
  const effectiveCustomAgents = ssh ? [] : catalog.customAgents;
  // Built-in "ollie" always uses Desktop's llmConfig (even on SSH projects, where Desktop drives LLM calls).
  const builtinCfg = isMobileBuiltinAgent(agentId, effectiveCustomAgents)
    ? catalog.llmConfig
    : undefined;
  const doctor = remoteAgents ?? catalog.doctorItems;
  const discovered = remoteAgents ? {} : catalog.discoveredModels;
  const overrides = remoteAgents ? undefined : catalog.agentOverrides;
  const live = !remoteAgents && Boolean(catalog.modelsLiveByAgent[agentId]);

  const available = builtinCfg
    ? builtinModels(builtinCfg)
    : getModelsForAgent(agentId, doctor, discovered, overrides);

  const tiersForModel = (id: string) =>
    builtinCfg
      ? {
          efforts: available.find((m) => m.id === id)?.supportedEfforts ?? [],
          defaultEffort: null as string | null,
          speeds: [] as string[],
        }
      : {
          ...getEffortsForModel(agentId, id, doctor, discovered, overrides),
          speeds: getSpeedsForModel(agentId, id, doctor, discovered, overrides),
        };

  const current = available.find((m) =>
    modelId ? m.id === modelId : !builtinCfg && live && m.isDefault
  );
  const missingName = builtinCfg ? builtinModelNameFromConfig(builtinCfg, modelId) : undefined;
  const tiers = tiersForModel(modelId);
  return {
    builtin: Boolean(builtinCfg),
    available,
    current,
    missingName,
    live: Boolean(builtinCfg) || live,
    unlisted:
      !current && (Boolean(builtinCfg) || (Boolean(modelId) && live && available.length > 0)),
    ...tiers,
    tiersForModel,
  };
}

export type MobileSlashCommandId =
  | "/plan"
  | "/supervised"
  | "/edits"
  | "/auto"
  | "/diff"
  | "/git-diff"
  | "/git-branch"
  | "/new";

export interface MobileSlashCommandDescriptor {
  cmd: MobileSlashCommandId;
  desc: string;
}

/**
 * Filter slash commands by current thread permissions, running state, execution-mode policy,
 * and project context so disallowed actions are never offered in the slash menu.
 */
export function resolveMobileSlashCommands(params: {
  filter: string | null;
  thread: Pick<ThreadRecord, "threadId" | "executionMode" | "activeAgentId" | "archived">;
  project: ProjectRecord | null;
  canWrite: boolean;
  interactive: boolean;
  canManageThread: boolean;
  isRunning: boolean;
  allowElevation: boolean;
}): MobileSlashCommandDescriptor[] {
  const {
    filter,
    thread,
    project,
    canWrite,
    interactive,
    canManageThread,
    isRunning,
    allowElevation,
  } = params;
  if (filter === null) return [];

  const items: MobileSlashCommandDescriptor[] = [];
  const canChangeMode = canWrite && interactive && canManageThread && !isRunning;
  const modeEntries: Array<{ cmd: MobileSlashCommandId; mode: AgentExecutionMode; desc: string }> = [
    { cmd: "/plan", mode: "plan", desc: "切换至「仅规划（只读）」" },
    { cmd: "/supervised", mode: "supervised", desc: "切换至「每次确认」" },
    { cmd: "/edits", mode: "accept_edits", desc: "切换至「自动编辑」" },
    { cmd: "/auto", mode: "auto", desc: "切换至「自动执行」" },
  ];

  if (canChangeMode) {
    for (const entry of modeEntries) {
      if (
        canSelectModeOnMobile(
          thread.executionMode,
          entry.mode,
          project,
          thread.activeAgentId,
          allowElevation
        )
      ) {
        items.push({ cmd: entry.cmd, desc: entry.desc });
      }
    }
  }

  const isDraft = isMobileDraftThreadId(thread.threadId);
  if (project !== null && !isDraft) {
    items.push({ cmd: "/diff", desc: "切换到代码变更视图" });
  }
  if (project !== null && canWrite && interactive) {
    items.push(
      { cmd: "/git-diff", desc: "插入 @git:diff 引用当前变更" },
      { cmd: "/git-branch", desc: "插入 @git:branch 引用分支上下文" }
    );
  }
  if (canWrite && canManageThread && !isDraft) {
    items.push({
      cmd: "/new",
      desc: project ? "在当前项目下新建会话" : "新建临时单聊",
    });
  }

  const query = filter.toLowerCase();
  return items.filter(
    (i) => i.cmd.slice(1).includes(query) || i.desc.toLowerCase().includes(query)
  );
}

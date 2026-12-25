import { useSyncExternalStore } from "react";
import * as cmd from "./commands";
import {
  getModelsForAgent,
  isAgentInstalled,
  isDoctorReady,
  resolveDefaultSelectableAgent,
} from "../utils/agents";
import type {
  AgentDoctorItem,
  AgentModelDescriptor,
  AppSettings,
  ApprovalDecision,
  ApprovalRequest,
  ByosAccount,
  CreateAccountInput,
  CreateProjectInput,
  CreateThreadInput,
  CustomAgentConfig,
  EngineEvent,
  IdeDescriptor,
  KeepAwakeMode,
  ProjectRecord,
  QuestionRequest,
  SendMessageInput,
  ThreadRecord,
  TurnRecord,
  UpdateProjectInput,
  UpdateThreadInput,
} from "./types";

export type ActiveTab = "chat" | "diff" | "approvals" | "arena" | "agents";
export type ActiveModal =
  | null
  | "project"
  | "accounts"
  | "search"
  | "command"
  | "settings";

export interface ToastItem {
  id: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface OllieState {
  bootstrapped: boolean;
  isPreviewMode: boolean;
  platform: string;
  arch: string;
  appVersion: string;
  settings: AppSettings;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  turnsByThread: Record<string, TurnRecord[]>;
  loadedTurnThreads: Record<string, boolean>;
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
  accounts: ByosAccount[];
  customAgents: CustomAgentConfig[];
  doctorItems: AgentDoctorItem[];
  doctorLoading: boolean;
  discoveredModels: Record<string, AgentModelDescriptor[]>;
  modelsLoadingByAgent: Record<string, boolean>;
  modelsLiveByAgent: Record<string, boolean>;
  keepAwakeActive: boolean;
  availableIdes: IdeDescriptor[];
  activeThreadId: string | null;
  activeTab: ActiveTab;
  activeModal: ActiveModal;
  editingProjectId: string | null;
  diffTurnSeq: number | null;
  diffCountByThread: Record<string, number>;
  scrollToTurnSeq: number | null;
  arenaLeftThreadId: string | null;
  arenaRightThreadId: string | null;
  toasts: ToastItem[];
}

const DEFAULT_SETTINGS: AppSettings = {
  locale: "zh-CN",
  theme: "light",
  sendShortcut: "enter",
  keepAwakeMode: "auto",
  preferredIde: "cursor",
  defaultAgentId: "codex",
  sidebarWidth: 276,
  minimizeToTray: true,
};

let state: OllieState = {
  bootstrapped: false,
  isPreviewMode: !cmd.isTauriRuntime(),
  platform: "macos",
  arch: "aarch64",
  appVersion: "1.0.0",
  settings: DEFAULT_SETTINGS,
  projects: [],
  threads: [],
  turnsByThread: {},
  loadedTurnThreads: {},
  pendingApprovals: [],
  pendingQuestions: [],
  accounts: [],
  customAgents: [],
  doctorItems: [],
  doctorLoading: false,
  discoveredModels: {},
  modelsLoadingByAgent: {},
  modelsLiveByAgent: {},
  keepAwakeActive: false,
  availableIdes: [],
  activeThreadId: null,
  activeTab: "chat",
  activeModal: null,
  editingProjectId: null,
  diffTurnSeq: null,
  diffCountByThread: {},
  scrollToTurnSeq: null,
  arenaLeftThreadId: null,
  arenaRightThreadId: null,
  toasts: [],
};

type Listener = () => void;
const listeners = new Set<Listener>();

function notify() {
  for (const fn of listeners) {
    fn();
  }
}

function setState(updater: (prev: OllieState) => OllieState) {
  const next = updater(state);
  if (next !== state) {
    state = next;
    notify();
  }
}

export function getState(): OllieState {
  return state;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useStoreSelector<T>(selector: (s: OllieState) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state)
  );
}

// ============================================================================
// 60fps requestAnimationFrame Delta Coalescer for `turn_delta`
// ============================================================================

interface PendingDelta {
  threadId: string;
  text: string;
  reasoning: string;
}

const pendingDeltas = new Map<string, PendingDelta>();
let deltaRafId: number | null = null;

function flushPendingDeltas() {
  deltaRafId = null;
  if (pendingDeltas.size === 0) return;

  const batch = new Map(pendingDeltas);
  pendingDeltas.clear();

  setState((prev) => {
    let nextTurnsByThread: Record<string, TurnRecord[]> | null = null;

    for (const [turnId, delta] of batch.entries()) {
      const sourceMap: Record<string, TurnRecord[]> =
        nextTurnsByThread ?? prev.turnsByThread;
      const currentTurns: TurnRecord[] | undefined = sourceMap[delta.threadId];
      if (!currentTurns) continue;
      const idx = currentTurns.findIndex((t) => t.turnId === turnId);
      if (idx === -1) continue;

      const existing = currentTurns[idx]!;
      const updatedTurn: TurnRecord = {
        ...existing,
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
        nextTurnsByThread = { ...prev.turnsByThread };
      }
      nextTurnsByThread[delta.threadId] = nextArr;
    }

    if (!nextTurnsByThread) return prev;
    return { ...prev, turnsByThread: nextTurnsByThread };
  });
}

function enqueueTurnDelta(
  threadId: string,
  turnId: string,
  textDelta?: string | null,
  reasoningDelta?: string | null
) {
  if (!textDelta && !reasoningDelta) return;
  const entry = pendingDeltas.get(turnId);
  if (entry) {
    if (textDelta) entry.text += textDelta;
    if (reasoningDelta) entry.reasoning += reasoningDelta;
  } else {
    pendingDeltas.set(turnId, {
      threadId,
      text: textDelta ?? "",
      reasoning: reasoningDelta ?? "",
    });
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
  level: ToastItem["level"] = "info"
) {
  const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  setState((prev) => ({
    ...prev,
    toasts: [...prev.toasts.slice(-3), { id, level, message }],
  }));
  window.setTimeout(() => {
    dismissToast(id);
  }, 4200);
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

export function handleEngineEvent(event: EngineEvent) {
  switch (event.type) {
    case "project_updated":
      setState((prev) => ({
        ...prev,
        projects: upsertById(prev.projects, event.project, (p) => p.projectId),
      }));
      break;

    case "project_deleted":
      setState((prev) => ({
        ...prev,
        projects: prev.projects.filter((p) => p.projectId !== event.projectId),
      }));
      break;

    case "thread_updated":
      setState((prev) => ({
        ...prev,
        threads: upsertById(prev.threads, event.thread, (t) => t.threadId),
      }));
      break;

    case "thread_deleted":
      setState((prev) => {
        const nextThreads = prev.threads.filter(
          (t) => t.threadId !== event.threadId
        );
        const nextTurns = { ...prev.turnsByThread };
        delete nextTurns[event.threadId];
        const nextActive =
          prev.activeThreadId === event.threadId
            ? nextThreads.find((t) => !t.archived)?.threadId ?? null
            : prev.activeThreadId;
        return {
          ...prev,
          threads: nextThreads,
          turnsByThread: nextTurns,
          activeThreadId: nextActive,
        };
      });
      break;

    case "turn_started":
      setState((prev) => {
        const existing = prev.turnsByThread[event.turn.threadId] ?? [];
        const updated = upsertById(
          existing,
          event.turn,
          (t) => t.turnId,
          false
        );
        return {
          ...prev,
          turnsByThread: {
            ...prev.turnsByThread,
            [event.turn.threadId]: updated,
          },
          loadedTurnThreads: {
            ...prev.loadedTurnThreads,
            [event.turn.threadId]: true,
          },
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
      setState((prev) => {
        const existing = prev.turnsByThread[event.threadId];
        if (!existing) return prev;
        const idx = existing.findIndex((t) => t.turnId === event.turnId);
        if (idx === -1) return prev;
        const turn = existing[idx]!;
        const nextToolCalls = upsertById(
          turn.toolCalls,
          event.toolCall,
          (c) => c.callId,
          false
        );
        const nextArr = existing.slice();
        nextArr[idx] = { ...turn, toolCalls: nextToolCalls };
        return {
          ...prev,
          turnsByThread: { ...prev.turnsByThread, [event.threadId]: nextArr },
        };
      });
      break;

    case "plan_updated":
      setState((prev) => {
        const existing = prev.turnsByThread[event.threadId];
        if (!existing) return prev;
        const idx = existing.findIndex((t) => t.turnId === event.turnId);
        if (idx === -1) return prev;
        const turn = existing[idx]!;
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
        const updated = upsertById(
          existing,
          event.turn,
          (t) => t.turnId,
          false
        );
        return {
          ...prev,
          turnsByThread: {
            ...prev.turnsByThread,
            [event.turn.threadId]: updated,
          },
        };
      });
      // Refresh diff file count badge for this thread
      void storeActions.refreshDiffCount(event.turn.threadId);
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

    case "settings_updated":
      setState((prev) => ({
        ...prev,
        settings: event.settings,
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

let unlistenFn: (() => void) | null = null;
let inFlightDoctor: Promise<void> | null = null;
const inFlightModelRefreshes = new Map<string, Promise<void>>();
const lastModelFetchAt = new Map<string, number>();
const MODEL_REFRESH_TTL_MS = 60_000;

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

export const storeActions = {
  async init() {
    try {
      if (!unlistenFn) {
        unlistenFn = await cmd.subscribeEngineEvents(handleEngineEvent);
      }
      const boot = await cmd.bootstrapState();
      const firstThread = boot.threads.find((t) => !t.archived) ?? null;
      const secondThread =
        boot.threads.find(
          (t) => !t.archived && t.threadId !== firstThread?.threadId
        ) ?? null;

      setState((prev) => ({
        ...prev,
        bootstrapped: true,
        isPreviewMode: !cmd.isTauriRuntime(),
        platform: boot.platform,
        arch: boot.arch,
        appVersion: boot.appVersion,
        settings: boot.settings,
        projects: boot.projects,
        threads: boot.threads,
        pendingApprovals: boot.pendingApprovals,
        pendingQuestions: boot.pendingQuestions,
        accounts: boot.accounts,
        customAgents: boot.customAgents,
        keepAwakeActive: boot.keepAwakeActive,
        availableIdes: boot.availableIdes,
        activeThreadId: prev.activeThreadId ?? firstThread?.threadId ?? null,
        arenaLeftThreadId: prev.arenaLeftThreadId ?? firstThread?.threadId ?? null,
        arenaRightThreadId:
          prev.arenaRightThreadId ?? secondThread?.threadId ?? null,
      }));

      if (firstThread) {
        await storeActions.loadTurns(firstThread.threadId);
        void storeActions.refreshDiffCount(firstThread.threadId);
      }
      if (secondThread) {
        void storeActions.loadTurns(secondThread.threadId);
      }
      // Run doctor in background to populate model catalog
      void storeActions.runDoctor();
    } catch (err) {
      pushToast(`Bootstrap failed: ${errorMessage(err)}`, "error");
    }
  },

  async loadTurns(threadId: string, force = false) {
    if (!force && state.loadedTurnThreads[threadId]) return;
    try {
      const turns = await cmd.listTurns(threadId);
      setState((prev) => ({
        ...prev,
        turnsByThread: { ...prev.turnsByThread, [threadId]: turns },
        loadedTurnThreads: { ...prev.loadedTurnThreads, [threadId]: true },
      }));
    } catch (err) {
      pushToast(`Failed to load turns: ${errorMessage(err)}`, "error");
    }
  },

  async refreshDiffCount(threadId: string) {
    try {
      const diff = await cmd.getThreadDiff(threadId, null);
      setState((prev) => ({
        ...prev,
        diffCountByThread: {
          ...prev.diffCountByThread,
          [threadId]: diff.files.length,
        },
      }));
    } catch {
      // ignore diff count failures on non-git repos
    }
  },

  selectThread(threadId: string, opts?: { tab?: ActiveTab; turnSeq?: number | null }) {
    setState((prev) => ({
      ...prev,
      activeThreadId: threadId,
      activeTab: opts?.tab ?? prev.activeTab,
      scrollToTurnSeq: opts?.turnSeq ?? null,
      diffTurnSeq: null,
    }));
    void storeActions.loadTurns(threadId);
    void storeActions.refreshDiffCount(threadId);
  },

  clearScrollTarget() {
    setState((prev) =>
      prev.scrollToTurnSeq === null ? prev : { ...prev, scrollToTurnSeq: null }
    );
  },

  setActiveTab(tab: ActiveTab, diffTurnSeq?: number | null) {
    setState((prev) => ({
      ...prev,
      activeTab: tab,
      diffTurnSeq: diffTurnSeq !== undefined ? diffTurnSeq : prev.diffTurnSeq,
    }));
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
    if (leftId) void storeActions.loadTurns(leftId);
    if (rightId) void storeActions.loadTurns(rightId);
  },

  async updateSettings(patch: Partial<AppSettings>) {
    const next: AppSettings = { ...state.settings, ...patch };
    setState((prev) => ({ ...prev, settings: next }));
    try {
      const saved = await cmd.updateSettings(next);
      setState((prev) => ({ ...prev, settings: saved }));
    } catch (err) {
      pushToast(`Failed to save settings: ${errorMessage(err)}`, "error");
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
      return proj;
    } catch (err) {
      pushToast(`Update project failed: ${errorMessage(err)}`, "error");
      return null;
    }
  },

  async deleteProject(projectId: string) {
    try {
      await cmd.deleteProject(projectId);
      setState((prev) => ({
        ...prev,
        projects: prev.projects.filter((p) => p.projectId !== projectId),
      }));
    } catch (err) {
      pushToast(`Delete project failed: ${errorMessage(err)}`, "error");
    }
  },

  async createThread(input: CreateThreadInput, select = true): Promise<ThreadRecord | null> {
    try {
      let effectiveInput = input;
      if (!input.agentId && isDoctorReady(state.doctorItems)) {
        const proj = state.projects.find((p) => p.projectId === input.projectId);
        const preferred = proj?.defaultAgentId ?? state.settings.defaultAgentId;
        const resolved = resolveDefaultSelectableAgent(
          [proj?.defaultAgentId, state.settings.defaultAgentId],
          state.doctorItems,
          state.settings,
          state.customAgents
        );
        if (resolved && resolved !== preferred) {
          const fallbackModel =
            input.modelId !== undefined
              ? input.modelId
              : getModelsForAgent(
                  resolved,
                  state.doctorItems,
                  state.discoveredModels,
                  state.settings.agentOverrides
                ).find((m) => m.isDefault)?.id ?? null;
          effectiveInput = {
            ...input,
            agentId: resolved,
            modelId: fallbackModel,
            reasoningEffort: input.reasoningEffort ?? null,
            inferenceSpeed: input.inferenceSpeed ?? null,
          };
        }
      }
      const thread = await cmd.createThread(effectiveInput);
      setState((prev) => ({
        ...prev,
        threads: upsertById(prev.threads, thread, (t) => t.threadId),
        turnsByThread: { ...prev.turnsByThread, [thread.threadId]: [] },
        loadedTurnThreads: { ...prev.loadedTurnThreads, [thread.threadId]: true },
        activeThreadId: select ? thread.threadId : prev.activeThreadId,
        activeTab: select ? "chat" : prev.activeTab,
      }));
      return thread;
    } catch (err) {
      pushToast(`Create thread failed: ${errorMessage(err)}`, "error");
      return null;
    }
  },

  async updateThread(input: UpdateThreadInput) {
    try {
      const updated = await cmd.updateThread(input);
      setState((prev) => ({
        ...prev,
        threads: upsertById(prev.threads, updated, (t) => t.threadId),
      }));
    } catch (err) {
      pushToast(`Update thread failed: ${errorMessage(err)}`, "error");
    }
  },

  async deleteThread(threadId: string) {
    try {
      await cmd.deleteThread(threadId);
    } catch (err) {
      pushToast(`Delete thread failed: ${errorMessage(err)}`, "error");
    }
  },

  async forkThread(threadId: string, throughSeq?: number | null) {
    try {
      const forked = await cmd.forkThread(threadId, throughSeq);
      setState((prev) => ({
        ...prev,
        threads: upsertById(prev.threads, forked, (t) => t.threadId),
        activeThreadId: forked.threadId,
        activeTab: "chat",
      }));
      await storeActions.loadTurns(forked.threadId, true);
      pushToast(`Forked "${forked.title}"`, "info");
    } catch (err) {
      pushToast(`Fork failed: ${errorMessage(err)}`, "error");
    }
  },

  async sendMessage(input: SendMessageInput) {
    try {
      await cmd.sendMessage(input);
    } catch (err) {
      pushToast(`Send failed: ${errorMessage(err)}`, "error");
    }
  },

  async steerTurn(threadId: string, note: string) {
    try {
      await cmd.steerTurn(threadId, note);
    } catch (err) {
      pushToast(`Steer failed: ${errorMessage(err)}`, "error");
    }
  },

  async cancelTurn(threadId: string) {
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

  async revertToTurn(threadId: string, turnSeq: number) {
    try {
      await cmd.revertThreadToTurn(threadId, turnSeq);
      await storeActions.loadTurns(threadId, true);
      await storeActions.refreshDiffCount(threadId);
    } catch (err) {
      pushToast(`Revert failed: ${errorMessage(err)}`, "error");
    }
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
          return {
            ...prev,
            doctorItems: items,
            discoveredModels: nextDiscovered,
            modelsLiveByAgent: nextLive,
            doctorLoading: false,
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

  async refreshAgentModels(agentId: string, force = false): Promise<void> {
    if (!agentId) return;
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

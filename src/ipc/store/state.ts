import manifest from "../../../package.json" with { type: "json" };
import type { Scope, TaskKind } from "../../workbench/model";
import { type PendingTurn } from "../collaboration";
import {
  createDefaultComputerUseSettings
} from "../computer";
import { preferredDiffWidth } from "../diffLayout";
import { composerDrafts } from "../drafts";
import { type LlmConfig } from "../llm";
import type {
  AgentDoctorItem,
  AgentExecutionMode,
  AgentModelDescriptor,
  ApprovalRequest,
  AppSettings,
  BrowserDoctorStatus,
  BrowserUseSettings,
  ByosAccount,
  ComputerControlStatus,
  ComputerDoctorStatus,
  ComputerUseSettings,
  CurrentChromeStatus,
  CustomAgentConfig,
  IdeDescriptor,
  ProjectRecord,
  PrototypeUseSettings,
  QuestionRequest,
  QueueEntry,
  ThreadComputerScope,
  ThreadRecord,
  TrajectoryStep,
  TurnRecord,
  TurnSaveFailure
} from "../types";
export type SettingsSection = "general" | "agents" | "llm" | "mcp" | "remote" | "shortcuts";

export type WorkbenchTool = "files" | "terminal" | "checks" | "services";

export type WorkbenchTarget = { id: string; kind: "terminal" | TaskKind; };

export type ActiveTab = "workbench" | "chat" | "diff" | "approvals" | "arena" | "agents" | "settings";

export type ConversationViewMode = "chat" | "trajectory";

export type ActiveModal =
  | null
  | "project"
  | "ssh"
  | "ssh-disconnect"
  | { type: "ssh-delete-thread"; threadId: string; }
  | { type: "delete-thread"; threadId: string; }
  | { type: "delete-threads"; threadIds: string[]; }
  | { type: "move-threads"; threadIds: string[]; preselectProjectId?: string | null; }
  | { type: "recovery"; threadId: string; seq?: number; undoFiles?: boolean; }
  | "search"
  | "tasks"
  | "command";

export interface PendingMoveAfterCreateProject {
  threadIds: string[];
  keepWorkspaces: boolean;
}

export interface LastMovedTarget {
  projectId: string | null;
  seq: number;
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

export type ToastPlacement = "bottom-right" | "top-center";

export interface ToastItem {
  id: string;
  level: "info" | "warn" | "error";
  message: string;
  action?: ToastAction;
  placement?: ToastPlacement;
}

export interface QueueSettings {
  agentId: string;
  modelId: string | null;
  executionMode: AgentExecutionMode;
}

export interface QueuedMessage extends QueueEntry {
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
  prototypeRevisionByThread: Record<string, number>;
  workbenchTool: WorkbenchTool;
  workbenchTarget?: Scope & WorkbenchTarget;
  workbenchLaunch: number;
  settingsSection: SettingsSection;
  agentSettingsTab?: "context";
  activeModal: ActiveModal;
  editingProjectId: string | null;
  pendingMoveAfterCreateProject: PendingMoveAfterCreateProject | null;
  lastMovedTarget: LastMovedTarget | null;
  sidebarCollapsed: boolean;
  diffDrawerOpen: boolean;
  diffDrawerWidth: number;
  diffSelectedFile: string | null;
  diffTurnSeq: number | null;
  diffCountByThread: Record<string, number>;
  diffStatsByThread: Record<string, { additions: number; deletions: number; }>;
  scrollToTurnSeq: number | null;
  arenaLeftThreadId: string | null;
  arenaRightThreadId: string | null;
  toasts: ToastItem[];
}

export type Listener = () => void;

export const DRAFT_THREAD_PREFIX = "__draft__:";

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

export const DEFAULT_PROTOTYPE_USE_SETTINGS: PrototypeUseSettings = {
  enabled: true,
};

const DEFAULT_SETTINGS: AppSettings = {
  agentOverrides: {},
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
  prototypeUse: { ...DEFAULT_PROTOTYPE_USE_SETTINGS },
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

export function initialState(preview: boolean): OllieState {
  return {
    bootstrapped: false,
    bootstrapError: null,
    isPreviewMode: preview,
    platform: "macos",
    arch: "aarch64",
    appVersion: manifest.version,
    settings: structuredClone(DEFAULT_SETTINGS),
    llmConfig: { chatgpt: { accounts: [], activeId: null }, searchFallback: null, providers: [], primary: "", reasoningEffort: null },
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
    prototypeRevisionByThread: {},
    workbenchTool: "files",
    workbenchLaunch: 0,
    settingsSection: "general",
    activeModal: null,
    editingProjectId: null,
    pendingMoveAfterCreateProject: null,
    lastMovedTarget: null,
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
}

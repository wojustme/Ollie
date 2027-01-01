import { type PendingTurn } from "../collaboration";
import * as cmd from "../commands";
import { composerDrafts } from "../drafts";
import { getLlmConfig, type LlmConfig } from "../llm";
import type { RecoveryPreview, RecoveryStamp, RecoveryTarget } from "../recovery";
import type {
  AgentDoctorItem,
  AgentModelDescriptor,
  ApprovalDecision,
  AppSettings,
  ClearComputerScreenshotsResult,
  ComputerControlStatus,
  ComputerDoctorStatus,
  ComputerPermissionKind,
  CreateAccountInput,
  CreateProjectInput,
  CreateThreadInput,
  CustomAgentConfig,
  EmergencyStopComputerResult,
  EngineEvent,
  KeepAwakeMode,
  ProjectRecord,
  QueueEntry,
  SendMessageInput,
  ThreadComputerScope,
  ThreadRecord,
  ToolCallRecord,
  TrajectoryStep,
  TurnRecord,
  UpdateProjectInput,
  UpdateThreadInput
} from "../types";
import type { ActiveModal, ActiveTab, ConversationViewMode, DraftThread, MessageQueue, OllieState, QueuedMessage, QueueSettings, SettingsSection, ToastAction, ToastItem, UpdateDraftThreadPatch, WorkbenchTarget, WorkbenchTool } from './state';

export interface StoreActions {
  pauseMessageQueue(threadId: string): void;
  flushMessageQueue(threadId: string): Promise<boolean>;
  retryTurnSave(threadId: string): Promise<void>;
  init(): Promise<void>;
  setLlmConfig(llmConfig: LlmConfig): void;
  loadTurns(threadId: string, force?: boolean): Promise<boolean>;
  releaseInactiveHistory(): void;
  loadTurnAt(threadId: string, seq: number, jump?: boolean): Promise<boolean>;
  refreshDiffCount(threadId: string, afterTurnSeq?: number | null): Promise<void>;
  setDiffCount(threadId: string, count: number, stats?: { additions: number; deletions: number; }): void;
  selectThread(threadId: string, opts?: { tab?: ActiveTab; turnSeq?: number | null; }): void;
  startDraftThread(projectId?: string | null): DraftThread;
  updateDraftThread(patch: UpdateDraftThreadPatch): boolean;
  clearScrollTarget(): void;
  openWorkbench(tool?: WorkbenchTool, target?: WorkbenchTarget): void;
  prepareInterruptedTurn(turn: TurnRecord): void;
  prepareContinuation(turn: TurnRecord): void;
  insertFromWorkbench(draftId: string, text: string): void;
  setActiveTab(tab: ActiveTab, diffTurnSeq?: number | null): void;
  setConversationView(view: ConversationViewMode, turnSeq?: number | null): void;
  toggleConversationView(): void;
  openSettings(section?: SettingsSection, agentSettingsTab?: "context"): void;
  setSettingsSection(section: SettingsSection): void;
  toggleSidebar(collapsed?: boolean): void;
  toggleDiffDrawer(open?: boolean, opts?: { turnSeq?: number | null; filePath?: string | null; }): void;
  setDiffDrawerWidth(width: number): void;
  setDiffSelectedFile(filePath: string | null): void;
  setDiffTurnSeq(turnSeq: number | null): void;
  openModal(modal: ActiveModal, editingProjectId?: string | null): void;
  closeModal(): void;
  beginCreateProjectForMove(threadIds: string[], keepWorkspaces: boolean): void;
  clearPendingMoveAfterCreateProject(): void;
  setArenaThreads(leftId: string | null, rightId: string | null): void;
  updateSettings(patch: Partial<AppSettings>): Promise<boolean>;
  setKeepAwake(mode: KeepAwakeMode): Promise<void>;
  setSshConnected(identity: string, connected: boolean, agents?: AgentDoctorItem[]): void;
  createProject(input: CreateProjectInput): Promise<ProjectRecord | null>;
  updateProject(input: UpdateProjectInput): Promise<ProjectRecord | null>;
  deleteProject(projectId: string, keepWorkspaces?: boolean, expectedThreadIds?: string[]): Promise<boolean>;
  createThread(input: CreateThreadInput, select?: boolean): Promise<ThreadRecord | null>;
  updateThread(input: UpdateThreadInput): Promise<boolean>;
  deleteThread(threadId: string, keepWorkspaces?: boolean): Promise<boolean>;
  moveThread(threadId: string, targetProjectId: string | null, keepWorkspaces?: boolean, options?: { silent?: boolean }): Promise<ThreadRecord | null>;
  moveThreads(threadIds: string[], targetProjectId: string | null, keepWorkspaces?: boolean, options?: { silent?: boolean }): Promise<{ moved: { thread: ThreadRecord; previousProjectId: string | null }[]; failed: { threadId: string; error: string }[] }>;
  archiveThreads(threadIds: string[], archived: boolean): Promise<{ succeeded: string[]; failed: string[]; }>;
  deleteThreads(threadIds: string[], keepWorkspaces?: boolean): Promise<{ deletedIds: string[]; failed: { threadId: string; error: string; }[]; }>;
  forkThread(threadId: string, throughSeq?: number | null): Promise<void>;
  sendDraftMessage(input: SendMessageInput, queued?: QueueSettings): Promise<boolean>;
  sendOrQueueMessage(input: SendMessageInput): Promise<boolean>;
  beginQueueReorder(threadId: string, id: number): boolean;
  finishQueueReorder(threadId: string, id: number, targetId?: number): void;
  removeQueuedMessage(threadId: string, id: number): void;
  beginQueuedEdit(threadId: string, id: number): ReturnType<typeof composerDrafts.forThread> | undefined;
  finishQueuedEdit(threadId: string, id: number, save: boolean, read?: Pick<SendMessageInput, "allowProjectRead" | "projectReadVersion" | "toolGrants" | "ollieSkill">): void;
  steerQueuedMessage(threadId: string, id: number): Promise<boolean>;
  applyCurrentQueueSettings(threadId: string, id: number): void;
  resumeMessageQueue(threadId: string): void;
  sendMessage(input: SendMessageInput, queued?: QueueSettings, item?: QueuedMessage): Promise<boolean>;
  reviewTurn(source: TurnRecord): Promise<boolean>;
  loadOlliePause(threadId: string, turnId: string): Promise<void>;
  setOlliePaused(threadId: string, turnId: string, paused: boolean): Promise<boolean>;
  steerTurn(threadId: string, note: string, requestId?: string, expectedTurnId?: string): Promise<boolean>;
  cancelLocalPreparation(threadId: string, job: PendingTurn): boolean;
  cancelTurn(threadId: string): Promise<void>;
  resolveApproval(approvalId: string, decision: ApprovalDecision, reason?: string | null): Promise<void>;
  answerQuestion(questionId: string, answer: string): Promise<void>;
  previewRecovery(threadId: string, target: RecoveryTarget): Promise<RecoveryPreview>;
  applyRecovery(stamp: RecoveryStamp): Promise<void>;
  runDoctor(): Promise<void>;
  probeBrowserDoctor(): Promise<void>;
  closeManagedBrowser(): Promise<void>;
  probeComputerDoctor(): Promise<ComputerDoctorStatus | null>;
  requestComputerPermission(kind: ComputerPermissionKind): Promise<ComputerDoctorStatus | null>;
  fetchThreadComputerScope(threadId: string): Promise<ThreadComputerScope | null>;
  setThreadComputerScope(threadId: string, scope: ThreadComputerScope): Promise<ThreadComputerScope | null>;
  refreshComputerControlStatus(): Promise<ComputerControlStatus | null>;
  emergencyStopComputer(): Promise<EmergencyStopComputerResult | null>;
  clearComputerScreenshots(): Promise<ClearComputerScreenshotsResult | null>;
  refreshAgentModels(agentId: string, force?: boolean): Promise<void>;
  upsertCustomAgent(config: CustomAgentConfig): Promise<void>;
  deleteCustomAgent(agentId: string): Promise<void>;
  createAccount(input: CreateAccountInput): Promise<void>;
  updateAccount(accountId: string, label?: string | null, priority?: number | null, enabled?: boolean | null): Promise<void>;
  clearAccountCooldown(accountId: string): Promise<void>;
  deleteAccount(accountId: string): Promise<void>;
  launchAccountLogin(accountId: string): Promise<void>;
}

export interface StoreContext {
  readonly state: OllieState;
  readonly actions: StoreActions;
  readonly api: typeof cmd;
  readonly composerDrafts: typeof composerDrafts;
  readonly getLlmConfig: typeof getLlmConfig;
  setState(update: (state: OllieState) => OllieState): void;
  setStreamingState(state: OllieState, threads: Set<string>): void;
  getState(): OllieState;
  isDisposed(): boolean;
  readonly applyThreadUpdate: (thread: ThreadRecord, fromReply?: boolean) => void;
  readonly buildFreshDraft: (projectId: string | null, doctorItems?: AgentDoctorItem[]) => DraftThread;
  readonly currentComposerDraft: (threadId: string) => ReturnType<typeof composerDrafts.forThread>;
  readonly deriveEffortsFromModels: (models: AgentModelDescriptor[]) => string[];
  readonly deriveSpeedsFromModels: (models: AgentModelDescriptor[]) => string[];
  readonly invalidateDiffCount: (id: string) => void;
  readonly getDraftConfig: (id: string) => DraftThread | undefined;
  readonly hasDraftConfig: (id: string) => boolean;
  readonly setDraftConfig: (id: string, draft: DraftThread) => void;
  readonly clearDraftConfig: (id: string) => void;
  readonly isDraftModified: (id: string) => boolean;
  readonly enqueueTurnDelta: (threadId: string, turnId: string, textDelta?: string | null, reasoningDelta?: string | null, tool?: ToolCallRecord, step?: TrajectoryStep) => void;
  readonly forgetProjectDraft: (projectId: string) => void;
  readonly forgetThreads: (ids: Set<string>) => void;
  readonly handleEngineEvent: (event: EngineEvent) => void;
  readonly hasDraftContent: (key: string) => boolean;
  readonly recordModelFetch: (id: string, time: number) => void;
  readonly invalidateTurnPages: (id: string) => void;
  readonly pauseMessageQueue: (threadId: string) => void;
  readonly discardTurnDelta: (id: string) => void;
  readonly discardOtherTurnDeltas: (thread: string, turn: string) => void;
  readonly pushToast: (message: string, level?: ToastItem["level"], action?: ToastAction, durationMs?: number, placement?: ToastItem["placement"]) => void;
  readonly forgetQueueDrag: (id: string) => void;
  readonly forgetViewedThread: (id: string) => void;
  readonly requestPage: (threadId: string, beforeSeq: number | null, force?: boolean, limit?: number) => Promise<boolean>;
  readonly resolveNewAgent: (project?: ProjectRecord, doctorItems?: AgentDoctorItem[] | undefined) => string;
  readonly restoreMessageQueues: (entries: QueueEntry[]) => Record<string, MessageQueue>;
  readonly isScopeSaving: (id: string) => boolean;
  readonly scheduleNextMessage: (threadId: string) => void;
  readonly setMessageQueue: (threadId: string, items: MessageQueue["items"], paused: boolean) => void;
  readonly syncMessageQueue: (threadId: string, entries: QueueEntry[], paused: boolean) => void;
  readonly syncProjectDraftSettings: (proj: ProjectRecord) => void;
  readonly threadUpdates: { enqueue(input: UpdateThreadInput, savedAgent?: string): Promise<boolean>; pending: (id: string) => Promise<boolean> | undefined; latest: (id: string) => UpdateThreadInput | undefined; subscribe(listener: () => void): () => void; };
  readonly touchThread: (threadId: string) => void;
  readonly trimTurnCache: (next: OllieState, limit?: number) => OllieState;
  readonly updateOlliePause: (threadId: string, turnId: string, paused: boolean, hydrate?: boolean) => void;
}

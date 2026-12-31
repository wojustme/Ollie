// Canonical TypeScript mirror of Rust `ollie-core::types` & Tauri IPC payloads.

export const BUILTIN_AGENT_IDS = [
  "codex",
  "claude",
  "antigravity",
  "dsh",
] as const;

export type BuiltinAgentId = (typeof BUILTIN_AGENT_IDS)[number];
export type AgentId = BuiltinAgentId | (string & {});

export type AgentExecutionMode = "plan" | "supervised" | "accept_edits" | "auto";

export type AgentProtocolKind =
  | "codex-app-server"
  | "claude-stream-json"
  | "acp"
  | "dsh-headless"
  | "generic-stdio";

export type WorktreePolicy = "isolated_worktree" | "shared_in_place";

export interface SshTarget {
  host: string;
  user?: string | null;
  port?: number | null;
}

// A proxy with no port uses Ollie's built-in relay. A port selects a local
// HTTP CONNECT proxy on 127.0.0.1. The SSH login is shared, this choice is not.
export interface SshProxy {
  port?: number | null;
}

export type SshMcpServer = Pick<McpServerConfig, "id" | "command" | "args">;

export interface SshBinding {
  mcpServers?: SshMcpServer[];
  target: SshTarget;
  identity: string;
  address: string;
  proxy?: SshProxy | null;
}

export interface RemoteAgentSync {
  reason: "up_to_date" | "missing" | "version_mismatch" | "checksum_mismatch" | string;
  remoteVersion?: string | null;
  desktopVersion: string;
  autoUpdated: boolean;
}

export interface SshProbe extends SshBinding {
  agents: AgentDoctorItem[];
  state: "untrusted" | "install_required" | "ready";
  fingerprint?: string | null;
  message: string;
  home?: string | null;
  ollieAgentVersion?: string | null;
  agentSync?: RemoteAgentSync | null;
}

export interface ConnectSshInput {
  target: SshTarget;
  fingerprint?: string | null;
  install?: boolean;
  expectedIdentity?: string | null;
}

export interface RemoteDirs {
  path: string;
  entries: { name: string; isGit: boolean }[];
  truncated?: boolean;
}

export interface ProjectRecord {
  projectId: string;
  ssh?: SshBinding | null;
  name: string;
  repoRootPath: string;
  isGitRepo: boolean;
  defaultBranch: string | null;
  defaultAgentId: string;
  defaultModelId: string | null;
  defaultReasoningEffort?: string | null;
  defaultInferenceSpeed?: string | null;
  defaultExecutionMode: AgentExecutionMode;
  maxExecutionMode: AgentExecutionMode | null;
  worktreePolicy: WorktreePolicy;
  systemPrompt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  ssh?: SshBinding | null;
  name: string;
  repoRootPath: string;
  defaultAgentId?: string;
  defaultModelId?: string | null;
  defaultReasoningEffort?: string | null;
  defaultInferenceSpeed?: string | null;
  defaultExecutionMode?: AgentExecutionMode;
  maxExecutionMode?: AgentExecutionMode | null;
  worktreePolicy?: WorktreePolicy;
  systemPrompt?: string | null;
}

export interface UpdateProjectInput {
  projectId: string;
  sshProxy?: SshProxy | null;
  sshMcpServers?: SshMcpServer[];
  name?: string;
  defaultAgentId?: string;
  defaultModelId?: string | null;
  defaultReasoningEffort?: string | null;
  defaultInferenceSpeed?: string | null;
  defaultExecutionMode?: AgentExecutionMode;
  maxExecutionMode?: AgentExecutionMode | null;
  worktreePolicy?: WorktreePolicy;
  systemPrompt?: string | null;
}

export type ThreadStatus =
  | "idle"
  | "running"
  | "awaiting_approval"
  | "awaiting_question"
  | "error"
  | "archived";

export interface ThreadRecord {
  threadId: string;
  projectId: string | null;
  title: string;
  status: ThreadStatus;
  activeAgentId: string;
  activeModelId: string | null;
  reasoningEffort: string | null;
  inferenceSpeed?: string | null;
  executionMode: AgentExecutionMode;
  nativeSessionId: string | null;
  nativeSessionAgentId: string | null;
  historyEpoch: number;
  pinned: boolean;
  archived: boolean;
  worktreePath: string | null;
  worktreeBranch: string | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface DeletionEntry {
  threadId: string;
  title: string;
  path: string | null;
  branch: string | null;
  recoveryPath: string | null;
  state: "clean" | "dirty" | "unmerged" | "dirty_unmerged" | "unknown"
    | "remote" | "shared" | "chat_files" | "chat_empty";
}

export interface CreateThreadInput {
  projectId?: string | null;
  title?: string;
  agentId?: string;
  modelId?: string | null;
  reasoningEffort?: string | null;
  inferenceSpeed?: string | null;
  executionMode?: AgentExecutionMode;
}

export interface UpdateThreadInput {
  threadId: string;
  title?: string;
  activeAgentId?: string;
  activeModelId?: string | null;
  reasoningEffort?: string | null;
  inferenceSpeed?: string | null;
  executionMode?: AgentExecutionMode;
  pinned?: boolean;
  archived?: boolean;
}

export type TurnStatus = "pending" | "running" | "completed" | "cancelled" | "failed";
export type ContextExecutionMode = "native_resume" | "replay_folded";
export type ToolCallKind = "read" | "edit" | "shell" | "search" | "web" | "mcp" | "other";
export type ToolCallStatus = "running" | "completed" | "failed" | "denied";

export interface ComputerActivity {
  cursor: [number, number];
  threadId: string;
  title: string;
  turnSeq: number;
  agentId: string;
  toolName: string;
  turnStatus: TurnStatus;
  status: ToolCallStatus;
  startedAt: string;
}

export interface ToolCallRecord {
  parentCallId?: string | null;
  callId: string;
  name: string;
  kind: ToolCallKind;
  inputSummary: string;
  outputPreview: string;
  status: ToolCallStatus;
  startedAt: string;
  completedAt: string | null;
}

export type SystemStepKind = "initial_prompt" | "prompt_updated";
export type ContextStepKind =
  | "policy_changed"
  | "model_changed"
  | "environment"
  | "skill"
  | "note"
  | "attachment"
  | "steering"
  | "compaction"
  | "approval"
  | "question";
export type AssistantStepPhase = "reasoning" | "text";

export type TrajectoryStep =
  | {
      kind: "system";
      id: string;
      event: SystemStepKind;
      summary: string;
      detail?: string | null;
      timestamp: string;
    }
  | {
      kind: "context";
      id: string;
      event: ContextStepKind;
      summary: string;
      detail?: string | null;
      timestamp: string;
    }
  | {
      kind: "user";
      id: string;
      timestamp: string;
    }
  | {
      kind: "model_call";
      id: string;
      step: number;
      model: string;
      protocol: string;
      effort?: string | null;
      toolNames?: string[];
      hasImage?: boolean;
      messageCount?: number;
      inputTokens?: number | null;
      cacheReadTokens?: number | null;
      outputTokens?: number | null;
      estimatedTokens?: boolean;
      responseSummary?: string | null;
      returnedTools?: string[];
      isError?: boolean;
      requestPreview?: string | null;
      startedAt: string;
      completedAt?: string | null;
    }
  | {
      kind: "assistant";
      id: string;
      phase: AssistantStepPhase;
      text: string;
      startedAt: string;
      completedAt?: string | null;
    }
  | {
      kind: "tool";
      callId: string;
    };

export interface TrajectoryTurn {
  turnId: string;
  seq: number;
  agentId: string;
  modelId: string | null;
  reasoningEffort: string | null;
  executionMode: AgentExecutionMode;
  status: TurnStatus;
  errorMessage: string | null;
  prompt: string;
  attachments: AttachmentRef[];
  steeringNotes: string[];
  toolCalls: ToolCallRecord[];
  usage: TokenUsage | null;
  contextMode: ContextExecutionMode;
  reviewOfSeq?: number | null;
  handoffFromAgentId?: string | null;
  hasSnapshot: boolean;
  startedAt: string;
  completedAt: string | null;
  steps: TrajectoryStep[];
}

export interface ThreadTrajectorySummary {
  activeDurationMs: number;
  turnCount: number;
  callCount: number;
  subCallCount: number;
  modelSteps: number;
  errorCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
}

export interface ThreadTrajectoryResponse {
  threadId: string;
  summary: ThreadTrajectorySummary;
  turns: TrajectoryTurn[];
}

export interface ThreadTrajectoryPage extends ThreadTrajectoryResponse {
  hasMore: boolean;
  historyEpoch: number;
}

export type PlanItemStatus = "pending" | "in_progress" | "completed";

export interface PlanItem {
  id: string;
  title: string;
  status: PlanItemStatus;
}

export interface AttachmentRef {
  attachmentId: string;
  name: string;
  mimeType: string;
  path: string;
  sizeBytes: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalCostUsd: number | null;
}

export interface WriterContextUsage {
  modelId: string | null;
  inputTokens: number;
  cacheReadTokens: number;
  /** Last model request, not the sum of all requests in a tool loop. */
  builtin?: {
    estimated: boolean;
    historyTurns: number;
    compactedTurns: number;
    omittedTurns: number;
    compactedSteps?: number;
    canContinue?: boolean;
  } | null;
}

export interface ThreadUsage {
  finishedTurns: number;
  pricedTurns: number;
  totalCostUsd: number | null;
  context: WriterContextUsage | null;
}

export interface PlanWindow {
  remainingPercent: number;
  resetAt: string | null;
}

export interface PlanSnapshot {
  observedAt: string;
  primary: PlanWindow | null;
  secondary: PlanWindow | null;
}

export interface BuiltinMeter {
  id?: string;
  requests: number;
  retries: number;
  meteredRequests: number;
  pricedRequests: number;
  rateLimited: boolean;
  retryAfter: string | null;
  plan?: PlanSnapshot | null;
}

export interface TurnArtifactFootprint {
  builtinMeter?: BuiltinMeter | null;
  filesRead: string[];
  filesModified: string[];
  commandsRun: string[];
  summary: string;
  builtinContext?: WriterContextUsage | null;
}

export interface TurnRecord {
  turnId: string;
  threadId: string;
  seq: number;
  agentId: string;
  modelId: string | null;
  reasoningEffort: string | null;
  inferenceSpeed?: string | null;
  executionMode: AgentExecutionMode;
  prompt: string;
  attachments: AttachmentRef[];
  steeringNotes: string[];
  /** Runtime-only, cleared when the canonical finished turn arrives. */
  olliePaused?: boolean;
  assistantText: string;
  reasoningText: string;
  toolCalls: ToolCallRecord[];
  planItems: PlanItem[];
  status: TurnStatus;
  errorMessage: string | null;
  preSnapshotRef: string | null;
  postSnapshotRef: string | null;
  footprint: TurnArtifactFootprint | null;
  usage: TokenUsage | null;
  contextMode: ContextExecutionMode;
  reviewOfSeq?: number | null;
  handoffFromAgentId?: string | null;
  startedAt: string;
  completedAt: string | null;
}

export type OllieToolGrant = "web" | "browser" | "computer" | "mcp" | "parallel";

export interface SendMessageInput {
  threadId: string;
  prompt: string;
  agentId?: string;
  modelId?: string | null;
  reasoningEffort?: string | null;
  inferenceSpeed?: string | null;
  executionMode?: AgentExecutionMode;
  attachments?: AttachmentRef[];
  autoReview?: boolean;
  /** One request only. Absent means the built-in agent cannot read the project. */
  allowProjectRead?: boolean;
  /** v1 lists/reads files, v2 adds search and Git, v3 explicitly enables edits and shell for this message. */
  projectReadVersion?: number;
  /** Optional tool groups for this message only. Each invocation still requires approval. */
  toolGrants?: OllieToolGrant[];
  /** One immutable, locally imported SKILL.md snapshot for this message. */
  ollieSkill?: { id: string; name: string };
  editFromSeq?: number | null;
}

export interface QueueContext {
  historyEpoch: number;
  projectId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  repoRootPath: string | null;
  worktreePolicy: WorktreePolicy | null;
  defaultBranch: string | null;
  sshIdentity: string | null;
}

export interface QueueEntry extends QueueContext {
  requestId: string;
  input: SendMessageInput;
  uncertain: boolean;
}

export type QueueMutation =
  | { kind: "add"; entry: QueueEntry; front: boolean }
  | { kind: "replace"; entry: QueueEntry }
  | { kind: "remove"; requestId: string }
  | { kind: "order"; requestIds: string[] };

export type RiskLevel = "low" | "medium" | "high";
export type ApprovalStatus = "pending" | "allowed" | "denied" | "expired";
export type ApprovalDecision = "allow" | "allow_turn" | "allow_session" | "allow_always" | "deny";

export interface ApprovalRequest {
  approvalId: string;
  shortCode: string;
  threadId: string;
  turnId: string;
  agentId: string;
  toolName: string;
  riskLevel: RiskLevel;
  targetSummary: string;
  detail: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: string;
  decidedAt: string | null;
}

export interface QuestionOption {
  id: string;
  label: string;
  description: string | null;
}

export type QuestionStatus = "pending" | "answered" | "cancelled";

export interface QuestionRequest {
  questionId: string;
  threadId: string;
  turnId: string;
  agentId: string;
  prompt: string;
  options: QuestionOption[];
  allowMultiple: boolean;
  allowFreeText: boolean;
  status: QuestionStatus;
  answer: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface ByosAccount {
  accountId: string;
  agentId: string;
  label: string;
  homeDir: string;
  priority: number;
  enabled: boolean;
  cooldownUntil: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateAccountInput {
  agentId: string;
  label: string;
  priority?: number;
  apiKeySecret?: string | null;
}

export interface CustomAgentConfig {
  agentId: string;
  displayName: string;
  command: string[];
  protocol: AgentProtocolKind;
  envAllowlist: string[];
  enabled: boolean;
  createdAt: string;
}

export interface AgentModelDescriptor {
  id: string;
  displayName: string;
  contextWindow: number | null;
  isDefault?: boolean;
  supportedEfforts?: string[];
  defaultEffort?: string | null;
  supportedSpeeds?: string[];
}

export interface AgentDoctorItem {
  agentId: string;
  displayName: string;
  protocol: AgentProtocolKind;
  custom: boolean;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  models: AgentModelDescriptor[];
  modelsLive?: boolean;
  supportedEfforts: string[];
  supportedSpeeds?: string[];
  error: string | null;
}

export interface RefreshAgentModelsResponse {
  agentId: string;
  models: AgentModelDescriptor[];
  supportedEfforts: string[];
  supportedSpeeds?: string[];
  live: boolean;
}

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffFileEntry {
  reviewKey?: string;
  path: string;
  oldPath: string | null;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  patch: string;
}

export interface WorktreeDiffResponse {
  threadId: string;
  baseRef: string;
  headRef: string;
  files: DiffFileEntry[];
  rawDiff: string;
  totalAdditions: number;
  totalDeletions: number;
}

export interface LandingPreview {
  targetBranch: string;
  revision: string;
  hasUncommitted: boolean;
  preserveSource: boolean;
  diff: WorktreeDiffResponse;
}

export interface LandingRequest {
  targetBranch: string;
  revision: string;
  selectedPaths: string[];
  commitMessage: string | null;
}

export interface LandWorktreeResult {
  threadId: string;
  targetBranch: string;
  mergedCommit: string;
  filesChanged: number;
}

export interface SearchFilters {
  /** An empty ID selects standalone chats. Omit to include all projects. */
  projectId?: string;
  agentId?: string;
  archived?: boolean;
}

export interface SearchHit {
  threadId: string;
  threadTitle: string;
  projectId: string | null;
  turnId: string | null;
  turnSeq: number | null;
  snippet: string;
  updatedAt: string;
}

export type KeepAwakeMode = "auto" | "on" | "off";

export interface AgentOverrideConfig {
  enabled: boolean;
  binaryPath?: string | null;
  defaultModelId?: string | null;
  defaultReasoningEffort?: string | null;
  customModels: AgentModelDescriptor[];
}

export interface BrowserUseSettings {
  enabled: boolean;
  headless: boolean;
  binaryPath?: string | null;
  cdpEndpoint?: string | null;
  viewportWidth: number;
  viewportHeight: number;
  extensionEnabled?: boolean;
  extensionGroupTabs?: boolean;
  customExtensionIds?: string[];
}

export type ChromeConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "lost";

export type ChromeConnectionSource = "extension" | "remote_debugging";

export interface ChromeTab {
  targetId: string;
  title: string;
  url: string;
}

export interface CurrentChromeStatus {
  state: ChromeConnectionState;
  tabs: ChromeTab[];
  selectedTargetId: string | null;
  source?: ChromeConnectionSource | null;
  extensionVersion?: string | null;
  nativeHostInstalled?: boolean;
  extensionDir?: string;
  builtinExtensionId?: string;
}

export type ChromeExtensionCheckLevel = "ok" | "warn" | "error";

export interface ChromeExtensionInstallRecord {
  browserName: string;
  profileName: string;
  extensionId: string;
  enabled: boolean;
  unpacked: boolean;
  allowedOriginMatched: boolean;
  version: string | null;
  installPath: string | null;
  disableReasons: string[];
}

export interface ChromeExtensionCheckItem {
  id: string; // "extension_files" | "native_host" | "browser_install" | "bridge_server" | "live_connection"
  status: ChromeExtensionCheckLevel;
  code: string;
  detail: string;
}

export interface ChromeExtensionCheckReport {
  overallStatus: ChromeExtensionCheckLevel;
  ready: boolean;
  installedInBrowser: boolean;
  liveConnected: boolean;
  extensionVersion: string | null;
  expectedVersion: string;
  builtinExtensionId: string;
  extensionDir: string;
  registeredBrowsers: string[];
  installations: ChromeExtensionInstallRecord[];
  pingMs: number | null;
  openTabCount: number | null;
  checkedAt: string;
  items: ChromeExtensionCheckItem[];
}

export type McpTransport = "stdio" | "streamable-http";

export interface McpServerConfig {
  id: string;
  name: string;
  transport?: McpTransport;
  command: string;
  url?: string | null;
  args: string[];
  env: Record<string, string>;
  envKeys?: string[];
  envSecretId?: string | null;
  envReplace?: boolean;
  enabled: boolean;
}

export interface BrowserDoctorStatus {
  installed: boolean;
  browserName: string | null;
  binaryPath: string | null;
  version: string | null;
  managedRunning: boolean;
  managedHeadless: boolean | null;
  activeEndpoint: string | null;
  profileDir: string;
  error: string | null;
}

export interface ComputerUseSettings {
  driver: "auto" | "native";
  enabled: boolean;
  maxScreenshotDimension: number;
  allowTerminalApps: boolean;
  customBlockedApps: string[];
  emergencyStopShortcut: string;
  restorePreviousFocus?: boolean;
}

export interface DesktopDisplayInfo {
  displayId: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface DesktopWindowInfo {
  windowId: number;
  appName: string;
  processName: string;
  pid: number;
  title: string;
  displayId: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
  isFocused: boolean;
  blockedReason: string | null;
}

export interface ComputerDoctorStatus {
  cuaAvailable: boolean;
  supported: boolean;
  platform: string;
  screenRecordingGranted: boolean;
  accessibilityGranted: boolean;
  needsRestartAfterGrant: boolean;
  displays: DesktopDisplayInfo[];
  screenshotCount: number;
  screenshotBytes: number;
  screenshotsDir: string;
  emergencyStopShortcut: string;
  shortcutRegistered: boolean;
  error: string | null;
}

export type ThreadComputerScope =
  | { mode: "full_desktop" }
  | { mode: "locked_window"; windowId: number; pid: number; appName: string; title: string }
  | { mode: "locked_app"; appName: string }
  | { mode: "paused" };

export interface ComputerControlStatus {
  active: boolean;
  threadId: string | null;
  targetApp: string | null;
  targetWindowTitle: string | null;
  queuedCount: number;
  emergencyStopShortcut: string;
  latestScreenshotPath?: string | null;
}

export type ComputerPermissionKind = "screen_recording" | "accessibility";

export interface EmergencyStopComputerResult {
  stoppedThreadIds: string[];
}

export interface ClearComputerScreenshotsResult {
  deletedCount: number;
}

export interface AppSettings {
  performanceMode: "eco" | "balanced" | "performance";
  locale: "zh-CN" | "en-US";
  theme: "light" | "dark" | "system";
  sendShortcut: "enter" | "mod_enter";
  keepAwakeMode: KeepAwakeMode;
  preferredIde: string;
  defaultAgentId: string;
  sidebarWidth: number;
  minimizeToTray: boolean;
  agentOverrides?: Record<string, AgentOverrideConfig>;
  browserUse?: BrowserUseSettings;
  computerUse?: ComputerUseSettings;
  mcpServers?: McpServerConfig[];
}

export interface IdeDescriptor {
  id: string;
  name: string;
  installed: boolean;
}

export interface BootstrapState {
  platform: string;
  arch: string;
  appVersion: string;
  settings: AppSettings;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  pendingApprovals: ApprovalRequest[];
  pendingQuestions: QuestionRequest[];
  accounts: ByosAccount[];
  customAgents: CustomAgentConfig[];
  keepAwakeActive: boolean;
  onBattery: boolean;
  availableIdes: IdeDescriptor[];
  unsavedTurns?: TurnSaveFailure[];
}

export interface TurnSaveFailure {
  turn: TurnRecord;
  error: string;
}

export type EngineEvent =
  | { type: "turn_save_failed"; failure: TurnSaveFailure }
  | { type: "ssh_status_changed"; identity: string; connected: boolean; agents: AgentDoctorItem[] }
  | { type: "project_updated"; project: ProjectRecord }
  | { type: "project_deleted"; projectId: string }
  | { type: "thread_updated"; thread: ThreadRecord }
  | { type: "thread_deleted"; threadId: string }
  | { type: "review_queued"; threadId: string; turnSeq: number; agentId: string }
  | { type: "review_skipped"; threadId: string; turnSeq: number; reason: string }
  | { type: "turn_started"; turn: TurnRecord }
  | { type: "ollie_pause_changed"; threadId: string; turnId: string; paused: boolean }
  | {
      type: "turn_metadata_updated";
      threadId: string;
      turnId: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      inferenceSpeed?: string | null;
    }
  | {
      type: "turn_delta";
      threadId: string;
      turnId: string;
      textDelta?: string | null;
      reasoningDelta?: string | null;
    }
  | {
      type: "tool_call_updated";
      threadId: string;
      turnId: string;
      toolCall: ToolCallRecord;
    }
  | {
      type: "trajectory_step_added";
      threadId: string;
      turnId: string;
      step: TrajectoryStep;
    }
  | {
      type: "plan_updated";
      threadId: string;
      turnId: string;
      planItems: PlanItem[];
    }
  | { type: "turn_finished"; turn: TurnRecord }
  | { type: "approval_requested"; approval: ApprovalRequest }
  | { type: "approval_resolved"; approval: ApprovalRequest }
  | { type: "question_requested"; question: QuestionRequest }
  | { type: "question_resolved"; question: QuestionRequest }
  | { type: "account_updated"; account: ByosAccount }
  | { type: "account_deleted"; accountId: string }
  | {
      type: "models_discovered";
      agentId: string;
      models: AgentModelDescriptor[];
    }
  | { type: "keep_awake_changed"; active: boolean; mode: KeepAwakeMode }
  | { type: "power_changed"; onBattery: boolean }
  | { type: "settings_updated"; settings: AppSettings }
  | { type: "chrome_status_changed"; status: CurrentChromeStatus }
  | { type: "computer_control_changed"; status: ComputerControlStatus }
  | {
      type: "thread_computer_scope_changed";
      threadId: string;
      scope: ThreadComputerScope;
    }
  | {
      type: "system_notice";
      level: string;
      message: string;
      meta?: Record<string, string> | null;
    };

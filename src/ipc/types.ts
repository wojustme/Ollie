// Rust wire DTOs are generated; only UI projections/options live here.
import type * as Wire from './generated.ts';
export type { AgentDoctorItem, AgentExecutionMode, AgentModelDescriptor, AgentOverrideConfig, AgentProtocolKind, ApprovalDecision, ApprovalRequest, ApprovalStatus, AppSettings, AssistantStepPhase, AttachmentRef, BootstrapState, BrowserDoctorStatus, BrowserUseSettings, BuiltinMeter, ByosAccount, ChromeConnectionSource, ChromeConnectionState, ChromeExtensionCheckItem, ChromeExtensionCheckLevel, ChromeExtensionCheckReport, ChromeExtensionInstallRecord, ChromeTab, ComputerActivity, ComputerControlStatus, ComputerDoctorStatus, ComputerUseSettings, ContextExecutionMode, ContextStepKind, CurrentChromeStatus, CustomAgentConfig, DeletionEntry, DesktopDisplayInfo, DesktopWindowInfo, DeviceCapabilities, DeviceScope, DiffFileEntry, DiffFileStatus, EngineEvent, IdeDescriptor, KeepAwakeMode, LandingPreview, LandingRequest, LandWorktreeResult, McpServerConfig, McpTransport, MobilePlatform, OllieHostRef, PairingInvite, PendingPairingRequest, PlanItem, PlanItemStatus, PlanSnapshot, PlanWindow, ProjectRecord, PrototypeSummary, PrototypeUseSettings, QuestionOption, QuestionRequest, QuestionStatus, RefreshAgentModelsResponse, RemoteAgentSync, RemoteControlSettings, RemoteControlStatus, RemoteDeviceRecord, RiskLevel, SearchHit, SshBinding, SshMcpServer, SshProbe, SshProxy, SshTarget, SystemStepKind, ThreadComputerScope, ThreadRecord, ThreadStatus, ThreadTrajectoryPage, ThreadTrajectoryResponse, ThreadTrajectorySummary, ThreadUsage, TokenUsage, ToolCallKind, ToolCallRecord, ToolCallStatus, TrajectoryStep, TrajectoryTurn, TurnArtifactFootprint, TurnSaveFailure, TurnStatus, WorktreeDiffResponse, WorktreePolicy, WriterContextUsage } from './generated.ts';
export const BUILTIN_AGENT_IDS = [
  "codex",
  "claude",
  "antigravity",
  "dsh",
] as const;

export type BuiltinAgentId = (typeof BUILTIN_AGENT_IDS)[number];

export type AgentId = BuiltinAgentId | (string & {});

export type ConnectSshInput = Wire.CommandArgs["connect_ssh"];

export type RemoteDirs = Wire.Directories;

export type TurnRecord = Wire.TurnRecord & { olliePaused?: boolean; };

export type OllieToolGrant = Wire.BuiltinToolGrant;

export type QueueContext = Pick<Wire.QueueEntry, "historyEpoch" | "projectId" | "worktreePath" | "worktreeBranch" | "repoRootPath" | "worktreePolicy" | "defaultBranch" | "sshIdentity">;

export type SearchFilters = Pick<Wire.CommandArgs["search_threads"], "projectId" | "agentId" | "archived">;

export type ComputerPermissionKind = "screen_recording" | "accessibility";

export type EmergencyStopComputerResult = Wire.EmergencyStopResult;

export type ClearComputerScreenshotsResult = Wire.ClearScreenshotsResult;

/** Form state is a normalized subset of the Rust input, not a second wire schema. */
type UiInput<T, K extends keyof T, R extends keyof T> = T & { [P in K]?: NonNullable<T[P]> } & Required<Pick<T, R>>;
export type CreateProjectInput = UiInput<Wire.CreateProjectInput, "defaultAgentId" | "defaultExecutionMode" | "worktreePolicy", "name" | "repoRootPath">;
export type UpdateProjectInput = UiInput<Wire.UpdateProjectInput, "sshMcpServers" | "name" | "defaultAgentId" | "defaultExecutionMode" | "worktreePolicy", "projectId">;
export type CreateThreadInput = UiInput<Wire.CreateThreadInput, "title" | "agentId" | "executionMode", never>;
export type UpdateThreadInput = UiInput<Wire.UpdateThreadInput, "title" | "activeAgentId" | "executionMode" | "pinned" | "archived", "threadId">;
export type SendMessageInput = UiInput<Wire.SendMessageInput, "agentId" | "executionMode" | "attachments" | "autoReview" | "allowProjectRead" | "projectReadVersion" | "toolGrants" | "ollieSkill", "threadId" | "prompt">;
export type CreateAccountInput = UiInput<Wire.CreateAccountInput, "priority", "agentId" | "label">;

export type QueueEntry = Omit<Wire.QueueEntry, "input"> & { input: SendMessageInput; };
type UiQueue<T> = T extends { entry: unknown; } ? Omit<T, "entry"> & { entry: QueueEntry; } : T;
export type QueueMutation = UiQueue<Wire.QueueMutation>;

/**
 * Core platform-agnostic domain types for Ollie.
 * INVARIANT: Zero IM vendor or CLI protocol specifics may leak into this module.
 */

export const BUILTIN_AGENT_IDS = ["codex", "antigravity"] as const;
export type BuiltinAgentId = (typeof BUILTIN_AGENT_IDS)[number];
export type AgentId = BuiltinAgentId | (string & {});

export const BOT_PLATFORMS = ["feishu", "dingtalk", "wecom"] as const;
export type BotPlatform = (typeof BOT_PLATFORMS)[number];

export type BotAdapterMode =
  | "feishu_ws"
  | "dingtalk_stream"
  | "wecom_aibot_ws"
  | "wecom_app_webhook"
  | (string & {});

export type SurfaceKind = "tui" | "web" | "desktop" | BotPlatform;
export type DecisionSurface = "tui" | "web" | "desktop_toast" | "bot_card" | "bot_text";

export type UserRole = "owner" | "admin" | "member" | "viewer";
export type WorktreePolicy = "isolated_worktree" | "shared_in_place";
export type ApprovalPolicy = "on_request" | "strict" | "workspace_auto";
export type ExecutionMode = "native_resume" | "platform_replay";

export const TERMINAL_TURN_STATES = ["completed", "failed", "cancelled", "discarded"] as const;
export type TerminalTurnState = (typeof TERMINAL_TURN_STATES)[number];
export type TurnState = "queued" | "running" | "awaiting_approval" | TerminalTurnState;

export type ReactorQueueKind = "agent_run" | "channel_outbound" | "git_snapshot" | "compaction";
export type ReactorJobStatus = "pending" | "leased" | "completed" | "failed" | "cancelled";

export type OllieErrorCode =
  | "invalid_input"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "internal_error";

export class OllieError extends Error {
  readonly code: OllieErrorCode;
  readonly retryable: boolean;

  constructor(code: OllieErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "OllieError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function requireInvariant(
  condition: unknown,
  code: OllieErrorCode,
  message: string,
): asserts condition {
  if (!condition) {
    throw new OllieError(code, message);
  }
}

export interface UserRecord {
  userId: string;
  handle: string;
  displayName: string;
  role: UserRole;
  status: "active" | "disabled";
  createdAt: string;
}

export interface ExternalIdentityRecord {
  identityId: string;
  userId: string;
  platform: BotPlatform;
  /** Tenant or application namespace, e.g. `appId:tenantKey` or `corpId:agentId` */
  botOrTenant: string;
  externalUid: string;
  externalName: string;
  verifiedVia: "oauth" | "bind_code" | "admin_whitelist";
  createdAt: string;
}

export interface CompactionPolicy {
  enabled: boolean;
  hotTailTurns: number;
  minHotTailTurns: number;
  /** Background L1 checkpoint warmup watermark (e.g. 0.60) */
  asyncThresholdRatio: number;
  /** Foreground L1/L0 protection watermark (e.g. 0.90) */
  syncThresholdRatio: number;
}

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  enabled: true,
  hotTailTurns: 4,
  minHotTailTurns: 2,
  asyncThresholdRatio: 0.6,
  syncThresholdRatio: 0.9,
};

export interface ProjectRecord {
  projectId: string;
  slug: string;
  name: string;
  repoRootPath: string;
  worktreePolicy: WorktreePolicy;
  defaultAgent: AgentId;
  defaultModel: string;
  approvalPolicy: ApprovalPolicy;
  systemPrompt: string;
  compaction: CompactionPolicy;
  /** Optional regex patterns for automatic IM on-call group claiming */
  autoClaimPatterns: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorktreeRecord {
  worktreeId: string;
  projectId: string;
  threadId: string | null;
  path: string;
  branchName: string;
  baseCommitSha: string;
  headCommitSha: string;
  dirtyFiles: number;
  status: "active" | "archived" | "cleaned";
  createdAt: string;
  updatedAt: string;
}

export interface ThreadRecord {
  threadId: string;
  projectId: string;
  worktreeId: string | null;
  title: string;
  sourceSurface: SurfaceKind;
  activeTurnId: string | null;
  runningTurnId: string | null;
  preferredAgent: AgentId;
  preferredModel: string;
  preferredReasoningEffort?: string | null;
  preferredAgentMode?: string | null;
  /** Incremented whenever history is rolled back, edited, or deleted; invalidates stale sessions & checkpoints */
  historyEpoch: number;
  nativeSessionRef: string | null;
  nativeSessionKey: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AmbientMessage {
  messageId: string;
  senderUid: string;
  senderName: string;
  contentText: string;
  mediaRefs: { name: string; mime: string; blobSha256: string }[];
  sentAt: string;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  contextWindow: number | null;
  durationMs: number;
}

export interface TurnRecord {
  turnId: string;
  threadId: string;
  parentTurnId: string | null;
  seq: number;
  state: TurnState;
  agentId: AgentId;
  accountId: string | null;
  modelId: string;
  reasoningEffort?: string | null;
  agentMode?: string | null;
  executionMode: ExecutionMode;
  promptText: string;
  /** Protected mid-run steering instructions from the user; never swallowed by compaction */
  steering: string[];
  /** Group chat messages captured between previous cursor and trigger */
  ambientMessages: AmbientMessage[];
  answerText: string;
  /** Git hidden ref before turn execution: `refs/ollie/threads/<thId>/turns/<seq>/pre` */
  preGitRef: string | null;
  /** Git hidden ref after turn execution: `refs/ollie/threads/<thId>/turns/<seq>/post` */
  postGitRef: string | null;
  usage: TokenUsage | null;
  failureReason: string | null;
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * Compact deterministic micro-summary of files read/changed & commands run in a turn.
 * Prevents "codebase amnesia" when switching across heterogeneous CLI agents.
 */
export interface TurnArtifactFootprint {
  turnId: string;
  filesRead: string[];
  filesChanged: { path: string; insertions: number; deletions: number }[];
  commandsRun: { command: string; exitCode: number }[];
  summaryLine: string;
}

export interface ApprovalRecord {
  approvalId: string;
  /** Human-typable short token (e.g. "A104") for text-only channels like WeCom/WeChat */
  shortCode: string;
  threadId: string;
  turnId: string;
  toolName: string;
  targetSummary: string;
  riskDetail: Record<string, unknown>;
  status: "pending" | "allowed" | "denied" | "expired";
  decidedBy: string | null;
  decisionSurface: DecisionSurface | null;
  decisionReason: string | null;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

export interface CompactionCheckpointRecord {
  checkpointId: string;
  threadId: string;
  historyEpoch: number;
  coveredToTurnId: string;
  coveredTurnCount: number;
  sourceDigest: string;
  summaryMarkdown: string;
  savedTokens: number;
  status: "active" | "disabled" | "superseded";
  createdAt: string;
}

export interface BotInstanceRecord {
  botId: string;
  name: string;
  platform: BotPlatform;
  adapterMode: BotAdapterMode;
  defaultProjectId: string | null;
  config: Record<string, unknown>;
  secretRef: string;
  enabled: boolean;
  connectionState: "disconnected" | "connecting" | "connected" | "degraded" | "error";
  statusDetail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelBindingRecord {
  bindingId: string;
  botId: string;
  platform: BotPlatform;
  externalChatId: string;
  externalThreadId: string;
  chatKind: "direct" | "group_topic" | "group_shared";
  projectId: string;
  threadId: string | null;
  lastReadCursor: string | null;
  autoClaimedRule: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentAccountRecord {
  accountId: string;
  agentId: AgentId;
  label: string;
  isolatedHomePath: string;
  status: "healthy" | "cooldown" | "auth_expired" | "disabled";
  cooldownUntil: string | null;
  priority: number;
  updatedAt: string;
}

export interface ReactorJobRecord {
  jobId: string;
  queueKind: ReactorQueueKind;
  concurrencyKey: string;
  status: ReactorJobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseUntil: string | null;
  runAfter: string;
  payload: Record<string, unknown>;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * @fileoverview `@ollie/contracts` 核心领域模型、错误类型与不变式契约。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md`）：
 * - 本包位于全仓依赖 DAG 最底层，零外部运行时依赖，同时供服务端 `ollied`、纯领域层 `@ollie/core`
 *   以及浏览器 / Tauri WebView / TUI 三端客户端 `@ollie/client` 复用。
 * - **架构铁律（零通道污染）**：本模块严禁引入任何特定 IM 厂商字段（如飞书 `open_id` 规则、
 *   卡片协议）或特定 CLI Agent 私有协议细节，所有异构扩展一律抽象为平台无关的领域记录。
 */

/** Phase 1 内置支持的 5 款 CLI Agent 标识符列表（按 UI 展示标准顺序排列）。 */
export const BUILTIN_AGENT_IDS = ["codex", "claude", "traex", "antigravity", "dsh"] as const;

/** 内置 CLI Agent ID 联合类型。 */
export type BuiltinAgentId = (typeof BUILTIN_AGENT_IDS)[number];

/** 可扩展 Agent 标识符：在 5 款内置 Agent 基础上允许第三方插件或本地 ACP 配置注册自定义 ID。 */
export type AgentId = BuiltinAgentId | (string & {});

/** CLI Agent 底层传输协议类型（解耦协议实现与 Agent ID 硬编码分支）。 */
export type AgentProtocolKind =
  | "codex-app-server"
  | "claude-stream-json"
  | "acp"
  | "dsh-headless"
  | "generic-stdio";

/** 全平台统一四档执行模式（严格有序：`plan < supervised < accept_edits < auto`）。 */
export const AGENT_EXECUTION_MODES = ["plan", "supervised", "accept_edits", "auto"] as const;

/** 面向用户与跨 Agent 统一的执行模式联合类型。 */
export type AgentExecutionMode = (typeof AGENT_EXECUTION_MODES)[number];

/** 非只读的执行态档位集合（用于在退出 `plan` 时恢复此前执行模式）。 */
export type AgentBuildExecutionMode = Exclude<AgentExecutionMode, "plan">;

/** 统一四档执行模式描述元信息（供 Web / Desktop / TUI 全三端共享渲染）。 */
export interface UnifiedExecutionModeDescriptor {
  readonly id: AgentExecutionMode;
  readonly displayName: string;
  readonly description: string;
  readonly isDefault?: boolean;
}

/** 全平台所有 Agent 共享的唯一标准四档 Execution Mode 列表。 */
export const UNIFIED_AGENT_EXECUTION_MODES: readonly UnifiedExecutionModeDescriptor[] = [
  {
    id: "plan",
    displayName: "Plan",
    description: "Read-only research and structured planning without editing files",
  },
  {
    id: "supervised",
    displayName: "Supervised",
    description: "Ask for approval before editing files or running commands",
    isDefault: true,
  },
  {
    id: "accept_edits",
    displayName: "Accept Edits",
    description: "Auto-approve workspace file edits; still ask before shell commands",
  },
  {
    id: "auto",
    displayName: "Auto",
    description: "Auto-approve edits and routine commands inside the current workspace",
  },
] as const;

const EXECUTION_MODE_RANK: Readonly<Record<AgentExecutionMode, number>> = {
  plan: 0,
  supervised: 1,
  accept_edits: 2,
  auto: 3,
};

/** 返回统一执行模式的权限等级序数（`0 = plan` .. `3 = auto`）。 */
export function executionModeRank(mode: AgentExecutionMode): number {
  return EXECUTION_MODE_RANK[mode];
}

/**
 * 将历史或异构模式字符串规范化为统一四档 {@link AgentExecutionMode}。
 *
 * 兼容历史持久化值：
 * - `plan` / `read-only` / `readonly` -> `plan`
 * - `supervised` / `default` / `on_request` / `strict` / `manual` / `ask` -> `supervised`
 * - `accept_edits` / `acceptEdits` / `accept-edits` / `workspace-write` -> `accept_edits`
 * - `auto` / `workspace_auto` / `full-access` / `full_access` / `yolo` -> `auto`
 */
export function normalizeAgentExecutionMode(
  raw: string | null | undefined,
  fallback: AgentExecutionMode = "supervised",
): AgentExecutionMode {
  if (!raw) return fallback;
  const key = raw.trim().toLowerCase();
  if (!key) return fallback;
  switch (key) {
    case "plan":
    case "read-only":
    case "readonly":
      return "plan";
    case "supervised":
    case "default":
    case "on_request":
    case "strict":
    case "manual":
    case "ask":
    case "approval-required":
      return "supervised";
    case "accept_edits":
    case "acceptedits":
    case "accept-edits":
    case "auto-accept-edits":
    case "workspace-write":
      return "accept_edits";
    case "auto":
    case "workspace_auto":
    case "full-access":
    case "full_access":
    case "full_auto":
    case "yolo":
      return "auto";
    default:
      return fallback;
  }
}

/** 将请求执行模式裁剪到不超过给定上限 `ceiling`（`ceiling` 为空时不限制）。 */
export function clampExecutionModeToCeiling(
  requested: AgentExecutionMode,
  ceiling: AgentExecutionMode | null | undefined,
): AgentExecutionMode {
  if (!ceiling) return requested;
  return executionModeRank(requested) <= executionModeRank(ceiling) ? requested : ceiling;
}

/** 将统一执行模式映射回旧版 `ApprovalPolicy` 字段，保证存量读方与旧测试向后兼容。 */
export function executionModeToLegacyApprovalPolicy(mode: AgentExecutionMode): ApprovalPolicy {
  switch (mode) {
    case "plan":
      return "strict";
    case "supervised":
    case "accept_edits":
      return "on_request";
    case "auto":
      return "workspace_auto";
  }
}

/** 从项目记录解析有效默认执行模式（优先 `defaultExecutionMode`，平滑回落旧 `approvalPolicy`）。 */
export function resolveProjectDefaultExecutionMode(
  project: Pick<ProjectRecord, "defaultExecutionMode" | "approvalPolicy" | "maxExecutionMode"> | null | undefined,
): AgentExecutionMode {
  if (!project) return "supervised";
  const base = project.defaultExecutionMode
    ? normalizeAgentExecutionMode(project.defaultExecutionMode)
    : normalizeAgentExecutionMode(project.approvalPolicy);
  return clampExecutionModeToCeiling(base, project.maxExecutionMode ?? null);
}

/** Phase 2 预留的多 Bot IM 平台标识列表。 */
export const BOT_PLATFORMS = ["feishu", "dingtalk", "wecom"] as const;

/** 支持的外部 IM 平台类型。 */
export type BotPlatform = (typeof BOT_PLATFORMS)[number];

/** Bot 接入通道的传输适配模式（如飞书长连接、钉钉 Stream、企微智能机器人/Webhook）。 */
export type BotAdapterMode =
  | "feishu_ws"
  | "dingtalk_stream"
  | "wecom_aibot_ws"
  | "wecom_app_webhook"
  | (string & {});

/** 触发会话或操作的控制面来源（本地三端 + 外部 IM 通道）。 */
export type SurfaceKind = "tui" | "web" | "desktop" | BotPlatform;

/** 工具权限审批决策来源端（用于审计记录及多端联动回执）。 */
export type DecisionSurface = "tui" | "web" | "desktop_toast" | "bot_card" | "bot_text";

/** 工作台独立用户角色矩阵（桌面单机默认初始化 `owner`）。 */
export type UserRole = "owner" | "admin" | "member" | "viewer";

/**
 * 项目 Git 工作区隔离策略（参见 `docs/03-workspace-and-context-engine.md`）：
 * - `isolated_worktree`：每条会话自动在独立 `git worktree` 与分支中运行，天然避免多会话改代码踩踏；
 * - `shared_in_place`：直接在项目 `repoRootPath` 原地运行（适合非 Git 目录或单工作区直编）。
 */
export type WorktreePolicy = "isolated_worktree" | "shared_in_place";

/**
 * 工具权限审批策略：
 * - `on_request`：按需审批（危险写/执行操作弹出多端审批卡）；
 * - `strict`：严格审批（高风险与越界操作全部阻断等待人工确认）；
 * - `workspace_auto`：工作区内写操作自动放行，越界仍需 Fail-Closed 审批。
 */
export type ApprovalPolicy = "on_request" | "strict" | "workspace_auto";

/**
 * 双模上下文执行模式（参见 `docs/03-workspace-and-context-engine.md`）：
 * - `native_resume`：复用 CLI 原生会话（100% 命中模型 Prompt KV Cache）；
 * - `platform_replay`：由平台按三温区（Cold L1 + Warm L0 + Hot Tail + Footprint）重建上下文。
 */
export type ExecutionMode = "native_resume" | "platform_replay";

/** 轮次终态集合（进入终态后不再接受流式增量或插话纠偏）。 */
export const TERMINAL_TURN_STATES = ["completed", "failed", "cancelled", "discarded"] as const;

/** 轮次终态联合类型。 */
export type TerminalTurnState = (typeof TERMINAL_TURN_STATES)[number];

/** 轮次完整生命周期状态机。 */
export type TurnState =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "awaiting_question"
  | "cooldown_waiting"
  | TerminalTurnState;

/**
 * Queue-Backed Reactor 异步任务队列分类（参见 `docs/02-storage-and-event-engine.md`）：
 * - `agent_run`：按 `thread:<id>` 互斥串行调度 CLI Agent 执行；
 * - `channel_outbound`：外部 IM 通道卡片/消息出站投递；
 * - `git_snapshot`：Worktree 创建、回滚与隐藏引用清理；
 * - `compaction`：后台异步生成 Cold L1 历史摘要检查点；
 * - `title_gen`：首轮提问触发的后台语义自动命名任务。
 */
export type ReactorQueueKind =
  | "agent_run"
  | "channel_outbound"
  | "git_snapshot"
  | "compaction"
  | "title_gen";

/** Reactor 队列任务状态机。 */
export type ReactorJobStatus = "pending" | "leased" | "completed" | "failed" | "cancelled";

/** 全链路结构化领域错误码（同步透传至 WS RPC `RpcErrorPayload`）。 */
export type OllieErrorCode =
  | "invalid_input"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "internal_error";

/**
 * Ollie 统一结构化领域异常。
 *
 * 用于在纯决策器、存储层与 RPC 网关之间传递可判定的业务错误码及是否可重试标记。
 */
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

/**
 * 领域不变式断言辅助函数。
 *
 * 当条件不满足时抛出指定错误码的 {@link OllieError}，并借助 TypeScript `asserts condition`
 * 自动收窄后续控制流类型。
 */
export function requireInvariant(
  condition: unknown,
  code: OllieErrorCode,
  message: string,
): asserts condition {
  if (!condition) {
    throw new OllieError(code, message);
  }
}

/** 工作台独立用户记录（单机桌面模式自动播种 `usr_local_owner`）。 */
export interface UserRecord {
  userId: string;
  handle: string;
  displayName: string;
  role: UserRole;
  status: "active" | "disabled";
  createdAt: string;
}

/** 外部 IM 身份映射记录（1 个工作台用户可绑定多个飞书/钉钉/企微外部账号）。 */
export interface ExternalIdentityRecord {
  identityId: string;
  userId: string;
  platform: BotPlatform;
  /** 区分同一平台不同租户或应用命名空间，例如 `appId:tenantKey` 或 `corpId:agentId`。 */
  botOrTenant: string;
  externalUid: string;
  externalName: string;
  verifiedVia: "oauth" | "bind_code" | "admin_whitelist";
  createdAt: string;
}

/**
 * 三温区上下文压缩策略（Hot Tail / Warm L0 / Cold L1）。
 *
 * 控制何时保留完整原文、何时执行 L0 零成本代码块折叠、以及何时触发后台 L1 摘要检查点。
 */
export interface CompactionPolicy {
  enabled: boolean;
  /** 热尾区完整保留的最近轮次数（默认 4 轮）。 */
  hotTailTurns: number;
  /** 温区 L0 折叠窗口保留轮次数（超出 `hotTailTurns + warmTailTurns` 时触发后台 L1 压缩）。 */
  warmTailTurns?: number;
  /** 上下文极度紧张时允许缩减的最小热尾轮次数（默认 2 轮）。 */
  minHotTailTurns: number;
  /** 后台 L1 异步预热水位比例（默认 `0.60`，即窗口占用 60% 时异步生成检查点）。 */
  asyncThresholdRatio: number;
  /** 前台同步保护水位比例（默认 `0.90`，触发前强制执行强折叠或等待压缩完成）。 */
  syncThresholdRatio: number;
}

/** 默认三温区上下文压缩策略。 */
export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  enabled: true,
  hotTailTurns: 4,
  warmTailTurns: 4,
  minHotTailTurns: 2,
  asyncThresholdRatio: 0.6,
  syncThresholdRatio: 0.9,
};

/** 项目读模型投影记录：绑定宿主机本地代码目录与默认 Agent / Worktree / 审批策略。 */
export interface ProjectRecord {
  projectId: string;
  slug: string;
  name: string;
  repoRootPath: string;
  worktreePolicy: WorktreePolicy;
  defaultAgent: AgentId;
  defaultModel: string;
  /** 兼容旧版审批策略字段（新建/更新项目时由 `defaultExecutionMode` 自动双向同步）。 */
  approvalPolicy: ApprovalPolicy;
  /** 项目级默认统一四档执行模式（新建会话默认继承，缺省时从 `approvalPolicy` 平滑推导）。 */
  defaultExecutionMode?: AgentExecutionMode;
  /** 可选：项目允许的最高执行模式上限（同时约束会话手动切换与子 Agent 委派上限）。 */
  maxExecutionMode?: AgentExecutionMode | null;
  systemPrompt: string;
  compaction: CompactionPolicy;
  /** 可选：用于 Phase 2 外部 IM 值班群自动认领项目的群名正则列表。 */
  autoClaimPatterns: string[];
  /** 乐观并发版本号，每次配置更新递增。 */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Git Worktree 实例池记录（每个隔离会话独占一个物理目录与 `ollie/*` 分支）。 */
export interface WorktreeRecord {
  worktreeId: string;
  projectId: string;
  threadId: string | null;
  path: string;
  branchName: string;
  baseCommitSha: string;
  headCommitSha: string;
  dirtyFiles: number;
  aheadCount?: number;
  behindCount?: number;
  status: "active" | "archived" | "cleaned";
  createdAt: string;
  updatedAt: string;
}

/**
 * 会话线程投影记录：统一承载本地 TUI/Web/Desktop 以及外部 IM 群/话题对话。
 *
 * 允许 `projectId === null`（无项目 Scratch 临时草稿会话），后续可通过 `thread.assign_project` 晋升绑定项目。
 */
export interface ThreadRecord {
  threadId: string;
  projectId: string | null;
  worktreeId: string | null;
  title: string;
  sourceSurface: SurfaceKind;
  /** 当前分支最新的叶节点 Turn ID。 */
  activeTurnId: string | null;
  /** 当前正在执行中的 Turn ID；非空时新输入自动路由为 `turn.steer` 插话纠偏。 */
  runningTurnId: string | null;
  preferredAgent: AgentId;
  preferredModel: string;
  preferredReasoningEffort?: string | null;
  /** 会话级统一四档执行模式（`plan` | `supervised` | `accept_edits` | `auto`；兼容旧字符串归一化）。 */
  preferredAgentMode?: AgentExecutionMode | string | null;
  /** 切入 `plan` 模式前所处的执行档位，用于「Execute Plan」一键恢复执行态。 */
  previousBuildMode?: AgentBuildExecutionMode | null;
  /** 由主会话通过 `ollie_delegate_task` 派生时指向父会话 ID。 */
  parentThreadId?: string | null;
  /** 派生本子会话的父轮次 ID。 */
  delegatedByTurnId?: string | null;
  /** 委派嵌套深度（顶层用户会话为 `0`，受 `maxDelegationDepth = 2` 限制防循环派生）。 */
  delegationDepth?: number;
  /**
   * 历史纪元号（Anti-Ghost Reflow 防幽灵回流核心不变式）：
   * 每当会话发生回滚、历史编辑或删改时递增，立即令旧 `nativeSessionKey` 与旧 L1 检查点失效。
   */
  historyEpoch: number;
  /** 当前绑定的底层 CLI 原生会话句柄（用于 Mode A `native_resume`）。 */
  nativeSessionRef: string | null;
  /** 原生会话亲和签名 `sha256(agentId, accountId, workspaceScope, historyEpoch, policyHash)`。 */
  nativeSessionKey: string | null;
  /** 会话级工具/命令自动审批白名单模式（如 `bash:pnpm test*`、`read:*`）。 */
  approvalAllowlist?: string[];
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 外部群聊环境上下文消息快照（在 `@Bot` 触发前按游标补读的群内旁路消息）。 */
export interface AmbientMessage {
  messageId: string;
  senderUid: string;
  senderName: string;
  contentText: string;
  mediaRefs: { name: string; mime: string; blobSha256: string }[];
  sentAt: string;
}

/** 单轮执行 Token 消耗与耗时遥测（在助手回复卡片底部与上下文浮层中展示）。 */
export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  contextWindow: number | null;
  durationMs: number;
}

/** 随用户输入一并提交的附件引用（实体二进制存放在内容寻址 Blob 库 `/v2/blobs/:sha256`）。 */
export interface TurnAttachmentRef {
  name: string;
  mime: string;
  sizeBytes: number;
  blobSha256: string;
}

/** 单次工具调用进度与输出摘要（支撑实时工具时间线抽屉与刷新后持久化回放）。 */
export interface TurnToolActivity {
  callId: string;
  toolName: string;
  status: "running" | "completed" | "failed";
  summary: string;
  outputPreview?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

/** 对话轮次（Turn）读模型投影记录，包含提示词、思考过程、工具活动、回答与 Git 快照锚点。 */
export interface TurnRecord {
  turnId: string;
  threadId: string;
  parentTurnId: string | null;
  seq: number;
  state: TurnState;
  agentId: AgentId;
  /** 实际调度执行的 BYOS 账号池实例 ID（为空表示使用宿主机默认凭据）。 */
  accountId: string | null;
  modelId: string;
  reasoningEffort?: string | null;
  agentMode?: string | null;
  executionMode: ExecutionMode;
  promptText: string;
  /** 运行中用户追加的受保护纠偏指令列表；在三温区压缩中强制保留，绝不被摘要吞掉。 */
  steering: string[];
  /** 触发本轮前补读的外部群聊环境消息。 */
  ambientMessages: AmbientMessage[];
  /** 本轮用户附带的图片或文件附件引用列表。 */
  attachments?: TurnAttachmentRef[];
  /** 本轮执行期间记录的工具调用活动明细列表。 */
  toolActivities?: TurnToolActivity[];
  /** 本轮实时任务计划清单（归一化 Claude `TodoWrite` / Codex `update_plan` / ACP `plan`）。 */
  planSteps?: TurnPlanStep[];
  /** 当轮次处于 `cooldown_waiting` 时，记录最早预计恢复自动续跑的 ISO 时间戳。 */
  cooldownResetAt?: string | null;
  /** 助手思考与过程记录文本（流式增量经 `turn.thinking_delta` 推送，终态落库）。 */
  thinkingText?: string;
  answerText: string;
  /** 执行前 Git 隐藏引用快照：`refs/ollie/threads/<thId>/turns/<seq>/pre`。 */
  preGitRef: string | null;
  /** 执行后 Git 隐藏引用快照：`refs/ollie/threads/<thId>/turns/<seq>/post`。 */
  postGitRef: string | null;
  usage: TokenUsage | null;
  failureReason: string | null;
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * 轮次文件与命令足迹微摘要（通常仅 80~200 tokens）。
 *
 * 在跨异构 Agent 切换（例如从 Claude Code 切到 Codex）进入平台回放时附带注入，
 * 避免接力 Agent 发生“代码探索失忆”而重复全仓搜索。
 */
export interface TurnArtifactFootprint {
  turnId: string;
  filesRead: string[];
  filesChanged: { path: string; insertions: number; deletions: number }[];
  commandsRun: { command: string; exitCode: number }[];
  summaryLine: string;
}

/** 底层协议透传的可选审批选项元数据（保留原生 `optionId` 以支持精确回传）。 */
export interface ApprovalOption {
  optionId: string;
  label: string;
  kind: "allow_once" | "allow_always" | "deny" | "other";
}

/** 实时任务计划单步条目（供 Composer 上方折叠进度条与 TUI 渲染）。 */
export interface TurnPlanStep {
  id?: string;
  title: string;
  status: "pending" | "in_progress" | "completed" | "skipped";
}

/** 结构化用户追问选项（用于 Claude `AskUserQuestion` / Codex / ACP 交互式提问卡片）。 */
export interface UserQuestionOption {
  label: string;
  description?: string;
}

/** 单条结构化追问条目。 */
export interface UserQuestionItem {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: UserQuestionOption[];
}

/** 挂起或已作答的结构化用户追问记录（跨 Web / Desktop / TUI / IM 同步，短码如 `Q100`）。 */
export interface UserQuestionRecord {
  questionId: string;
  shortCode: string;
  threadId: string;
  turnId: string;
  title?: string;
  questions: UserQuestionItem[];
  status: "pending" | "answered" | "cancelled" | "expired";
  answers?: Record<string, string | string[]> | null;
  answeredBy?: string | null;
  decisionSurface?: DecisionSurface | null;
  expiresAt: string;
  createdAt: string;
  answeredAt?: string | null;
}

/** 用户自定义本地 ACP / Stdio Agent 注册配置（支持 `config.toml` 与 RPC/UI 双入口）。 */
export interface CustomAgentConfig {
  agentId: string;
  displayName: string;
  protocol: AgentProtocolKind;
  command: string[];
  envAllowlist?: string[];
  defaultModel?: string;
  models?: { id: string; displayName: string; contextWindow?: number | null }[];
  source?: "config" | "registered";
}

/** 工具执行权限审批记录（支持 TUI、Web、桌面通知、IM 卡片按钮与短码文本多端联动审批）。 */
export interface ApprovalRecord {
  approvalId: string;
  /** 便于人类手工输入的短码（如 `A104`），供企微/纯文本通道执行 `/approve A104`。 */
  shortCode: string;
  threadId: string;
  turnId: string;
  toolName: string;
  targetSummary: string;
  riskDetail: Record<string, unknown>;
  /** 可选：底层协议上报的原生审批选项列表。 */
  options?: ApprovalOption[];
  status: "pending" | "allowed" | "denied" | "expired";
  decidedBy: string | null;
  decisionSurface: DecisionSurface | null;
  decisionReason: string | null;
  selectedOptionId?: string | null;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

/** Cold L1 历史上下文压缩检查点记录（绑定 `historyEpoch` 以防止历史回滚后幽灵回流）。 */
export interface CompactionCheckpointRecord {
  checkpointId: string;
  threadId: string;
  historyEpoch: number;
  /** 本检查点覆盖到的最后一个已完成轮次 ID。 */
  coveredToTurnId: string;
  coveredTurnCount: number;
  sourceDigest: string;
  summaryMarkdown: string;
  savedTokens: number;
  status: "active" | "disabled" | "superseded";
  createdAt: string;
}

/** 多 Bot 通道实例注册记录（Phase 2 预留：支持同时运行多个飞书/钉钉/企微机器人）。 */
export interface BotInstanceRecord {
  botId: string;
  name: string;
  platform: BotPlatform;
  adapterMode: BotAdapterMode;
  defaultProjectId: string | null;
  config: Record<string, unknown>;
  /** 敏感密钥仅保存指向系统 Keychain 或本地加密凭据库的引用标识，禁止明文落库。 */
  secretRef: string;
  enabled: boolean;
  connectionState: "disconnected" | "connecting" | "connected" | "degraded" | "error";
  statusDetail: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 外部聊天会话绑定与补读游标记录。 */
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

/** BYOS 账号池实例健康与调度状态。 */
export const AGENT_ACCOUNT_STATUSES = ["healthy", "cooldown", "auth_expired", "disabled"] as const;

/** BYOS 账号状态联合类型。 */
export type AgentAccountStatus = (typeof AGENT_ACCOUNT_STATUSES)[number];

/** BYOS（Bring Your Own Subscription）CLI 账号池实例记录，用于隔离 HOME 与 429 冷却轮换。 */
export interface AgentAccountRecord {
  accountId: string;
  agentId: AgentId;
  label: string;
  isolatedHomePath: string;
  status: AgentAccountStatus;
  cooldownUntil: string | null;
  priority: number;
  updatedAt: string;
}

/** BYOS 账号实时鉴权探测结果（`account.probe` 查询返回项）。 */
export interface AccountProbeResult {
  accountId: string;
  agentId: AgentId;
  status: AgentAccountStatus;
  authenticated: boolean;
  detail: string;
  checkedAt: string;
}

/** 跨会话全文搜索命中记录（`search.threads` 查询返回项）。 */
export interface ThreadSearchHit {
  threadId: string;
  projectId: string | null;
  threadTitle: string;
  turnId: string | null;
  turnSeq: number | null;
  snippet: string;
  matchedIn: "title" | "prompt" | "answer" | "footprint";
  updatedAt: string;
}

/** 持久化 Reactor 异步副作用任务记录（事务发件箱 Outbox + 租约防重入）。 */
export interface ReactorJobRecord {
  jobId: string;
  queueKind: ReactorQueueKind;
  /** 并发互斥键，例如 `thread:<id>` 确保同一会话同时仅运行一个 `agent_run`。 */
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

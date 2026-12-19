/**
 * @fileoverview 单写命令契约（Command Envelope、Command 联合类型与幂等回执）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 与 `docs/02-storage-and-event-engine.md`）：
 * - 全系统任何写操作（无论源自 TUI、Web、Desktop 还是内部 Reactor 回写）都必须封装为携带
 *   `idempotencyKey` 的 {@link CommandEnvelope}，交由单写命令协调器通过纯函数 Decider 产出事件，
 *   并在同一个 SQLite `BEGIN IMMEDIATE` 事务中原子写入事件日志、读模型投影与发件箱任务。
 */

import type {
  AgentAccountStatus,
  AgentExecutionMode,
  AgentId,
  AmbientMessage,
  ApprovalOption,
  ApprovalPolicy,
  BotAdapterMode,
  BotPlatform,
  CompactionPolicy,
  CustomAgentConfig,
  DecisionSurface,
  ExecutionMode,
  SurfaceKind,
  TokenUsage,
  TurnArtifactFootprint,
  TurnAttachmentRef,
  TurnPlanStep,
  TurnToolActivity,
  UserQuestionItem,
  WorktreePolicy,
} from "./models.ts";

/**
 * 标准写命令信封。
 *
 * - `idempotencyKey`：全局唯一幂等键，网络重传或回调重复投递时直接命中 `command_receipts` 返回缓存回执；
 * - `expectedVersion`：可选乐观并发锁版本号；
 * - `issuedAt`：命令发起时间戳（由服务端/测试注入以保持 Decider 100% 确定性）。
 */
export interface CommandEnvelope<C extends OllieCommand = OllieCommand> {
  idempotencyKey: string;
  actorUserId: string;
  expectedVersion?: number;
  issuedAt: string;
  command: C;
}

/**
 * Ollie 全部写命令判别联合类型。
 *
 * 涵盖项目 CRUD、会话生命周期与历史回滚、轮次执行与审批状态机、以及 Phase 2 Bot 注册绑定。
 */
export type OllieCommand =
  /** 创建项目并绑定宿主机本地代码目录与默认执行策略。 */
  | {
      type: "project.create";
      projectId: string;
      slug: string;
      name: string;
      repoRootPath: string;
      worktreePolicy: WorktreePolicy;
      defaultAgent: AgentId;
      defaultModel: string;
      approvalPolicy?: ApprovalPolicy;
      defaultExecutionMode?: AgentExecutionMode;
      maxExecutionMode?: AgentExecutionMode | null;
      systemPrompt?: string;
      compaction?: Partial<CompactionPolicy>;
      autoClaimPatterns?: string[];
    }
  /** 更新项目可变配置（名称、默认 Agent/模型、Worktree/统一四档执行策略、系统提示词及压缩策略）。 */
  | {
      type: "project.update";
      projectId: string;
      name?: string;
      defaultAgent?: AgentId;
      defaultModel?: string;
      worktreePolicy?: WorktreePolicy;
      approvalPolicy?: ApprovalPolicy;
      defaultExecutionMode?: AgentExecutionMode;
      maxExecutionMode?: AgentExecutionMode | null;
      systemPrompt?: string;
      compaction?: Partial<CompactionPolicy>;
    }
  /** 删除项目配置；其下已有会话将保留并转为无项目 Scratch 会话（`projectId = null`）。 */
  | {
      type: "project.delete";
      projectId: string;
    }
  /** 创建新会话（可指定绑定项目，或留空创建 Scratch 临时草稿会话）。 */
  | {
      type: "thread.create";
      threadId: string;
      projectId?: string | null;
      title: string;
      sourceSurface: SurfaceKind;
      preferredAgent?: AgentId;
      preferredModel?: string;
      preferredReasoningEffort?: string | null;
      preferredAgentMode?: AgentExecutionMode | string | null;
      worktreeId?: string | null;
      parentThreadId?: string | null;
      delegatedByTurnId?: string | null;
      delegationDepth?: number;
    }
  /** 热切换会话首选 CLI Agent、模型、推理深度或运行模式。 */
  | {
      type: "thread.switch_agent";
      threadId: string;
      agentId: AgentId;
      modelId: string;
      reasoningEffort?: string | null;
      agentMode?: string | null;
    }
  /** 变更会话所属项目（例如将 Scratch 会话晋升绑定至某项目；运行中禁止切换）。 */
  | {
      type: "thread.assign_project";
      threadId: string;
      projectId: string | null;
    }
  /** 重命名会话标题并递增版本号。 */
  | {
      type: "thread.rename";
      threadId: string;
      title: string;
    }
  /** 删除会话及其依赖数据；默认在有轮次运行中时拒绝，传 `force: true` 可由守护进程中止后强制删除。 */
  | {
      type: "thread.delete";
      threadId: string;
      force?: boolean;
    }
  /** 将会话历史回滚到指定轮次（或清空至 `null`），同时递增 `historyEpoch` 防止旧上下文幽灵回流。 */
  | {
      type: "thread.rollback_to_turn";
      threadId: string;
      targetTurnId: string | null;
      reason: string;
    }
  /** 更新会话级工具/命令自动审批白名单模式列表。 */
  | {
      type: "thread.update_approval_allowlist";
      threadId: string;
      patterns: string[];
    }
  /** 将会话隔离 Worktree 内的代码改动以补丁形式应用回主工作区。 */
  | {
      type: "worktree.apply_to_main";
      threadId: string;
    }
  /** 在会话隔离 Worktree 分支上暂存并提交当前代码改动。 */
  | {
      type: "worktree.commit";
      threadId: string;
      message: string;
    }
  /** 将会话隔离 Worktree 分支合并到主分支（支持常规合并或压缩合并）。 */
  | {
      type: "worktree.merge";
      threadId: string;
      strategy?: "merge" | "squash";
    }
  /** 将会话工作区中单个文件回退至指定轮次前状态或基准提交。 */
  | {
      type: "worktree.revert_file";
      threadId: string;
      filePath: string;
      targetTurnSeq?: number;
    }
  /** 提交新对话轮次（允许纯文本或携带 Blob 附件提交），进入排队并派生 `agent_run` Reactor 任务。 */
  | {
      type: "turn.submit";
      turnId: string;
      threadId: string;
      promptText: string;
      agentOverride?: AgentId;
      modelOverride?: string;
      reasoningEffortOverride?: string | null;
      agentModeOverride?: string | null;
      ambientMessages?: AmbientMessage[];
      attachments?: TurnAttachmentRef[];
    }
  /** 向当前运行中的轮次追加受保护的实时插话纠偏指令（Steering）。 */
  | {
      type: "turn.steer";
      threadId: string;
      turnId: string;
      steeringText: string;
    }
  /** 由 `agent_run` Reactor 回写：标记轮次已启动并锁定本轮账号、双模上下文策略与 `pre` Git 快照引用。 */
  | {
      type: "turn.mark_started";
      threadId: string;
      turnId: string;
      accountId: string | null;
      executionMode: ExecutionMode;
      nativeSessionRef: string | null;
      nativeSessionKey: string | null;
      preGitRef: string | null;
    }
  /** 由运行中的 Agent 工具审批钩子发起：挂起轮次并向多端广播审批请求。 */
  | {
      type: "turn.request_approval";
      approvalId: string;
      shortCode: string;
      threadId: string;
      turnId: string;
      toolName: string;
      targetSummary: string;
      riskDetail: Record<string, unknown>;
      options?: ApprovalOption[];
      expiresAt: string;
    }
  /** 人工或超时围栏提交审批裁决（允许使用完整 `approvalId` 或不区分大小写的短码 `shortCode`）。 */
  | {
      type: "approval.decide";
      /** 接受完整 `approvalId` 或短码（如 `A104`）。 */
      approvalRef: string;
      threadId?: string;
      decision: "allowed" | "denied";
      surface: DecisionSurface;
      reason?: string;
      /** 可选：用户显式选择的原生审批选项 ID（如 ACP `optionId`）。 */
      optionId?: string;
      /** 放行时是否在本会话内记住同类工具/命令自动放行规则。 */
      rememberForSession?: boolean;
      /** 可选显式白名单匹配模式（省略时由服务端按工具名与目标摘要安全派生）。 */
      allowPattern?: string;
    }
  /** 由运行中 Agent 发起结构化用户追问（`AskUserQuestion` / ACP question），挂起等待任意端作答。 */
  | {
      type: "turn.request_question";
      questionId: string;
      shortCode: string;
      threadId: string;
      turnId: string;
      title?: string;
      questions: UserQuestionItem[];
      expiresAt: string;
    }
  /** 提交结构化追问答案（或取消/超时退出）。 */
  | {
      type: "question.answer";
      /** 接受完整 `questionId` 或短码（如 `Q100`）。 */
      questionRef: string;
      threadId?: string;
      answers: Record<string, string | string[]>;
      surface: DecisionSurface;
      cancelled?: boolean;
    }
  /** 当目标 Agent 全池账号处于 429 冷却且存在确定恢复时间时，将轮次置为延时自动续跑等待态。 */
  | {
      type: "turn.mark_cooldown_waiting";
      threadId: string;
      turnId: string;
      resetAt: string;
      reason: string;
    }
  /** 由 `agent_run` Reactor 回写：提交轮次最终回复、思考文本、工具活动、计划步骤、足迹与 Token 遥测。 */
  | {
      type: "turn.complete";
      threadId: string;
      turnId: string;
      answerText: string;
      thinkingText?: string;
      postGitRef: string | null;
      usage: TokenUsage | null;
      footprint?: TurnArtifactFootprint;
      toolActivities?: TurnToolActivity[];
      planSteps?: TurnPlanStep[];
    }
  /** 由 `agent_run` Reactor 或重启崩溃自愈围栏回写：标记轮次失败并保留已记录的思考与工具轨迹。 */
  | {
      type: "turn.fail";
      threadId: string;
      turnId: string;
      failureReason: string;
      thinkingText?: string;
      postGitRef?: string | null;
      toolActivities?: TurnToolActivity[];
      planSteps?: TurnPlanStep[];
    }
  /** 主动中止排队或运行中的轮次，释放底层 CLI 子进程与挂起审批。 */
  | {
      type: "turn.cancel";
      threadId: string;
      turnId: string;
      reason: string;
    }
  /** 注册外部 IM Bot 实例（Phase 2 多 Bot 网关预留）。 */
  | {
      type: "bot.register";
      botId: string;
      name: string;
      platform: BotPlatform;
      adapterMode: BotAdapterMode;
      defaultProjectId: string | null;
      config: Record<string, unknown>;
      secretRef: string;
    }
  /** 将外部 IM 群聊/话题/单聊绑定到指定项目及会话（Phase 2 预留）。 */
  | {
      type: "channel.bind_chat";
      bindingId: string;
      botId: string;
      platform: BotPlatform;
      externalChatId: string;
      externalThreadId: string;
      chatKind: "direct" | "group_topic" | "group_shared";
      projectId: string;
      threadId?: string | null;
      autoClaimedRule?: string | null;
    }
  /** 注册 BYOS 多账号池凭据实例（省略 `isolatedHomePath` 时由守护进程自动创建隔离 HOME 目录）。 */
  | {
      type: "account.register";
      accountId: string;
      agentId: AgentId;
      label: string;
      isolatedHomePath?: string;
      priority?: number;
      status?: AgentAccountStatus;
      cooldownUntil?: string | null;
    }
  /** 更新已有 BYOS 账号配置、健康/禁用状态或 429 冷却恢复时间。 */
  | {
      type: "account.update";
      accountId: string;
      label?: string;
      isolatedHomePath?: string;
      priority?: number;
      status?: AgentAccountStatus;
      cooldownUntil?: string | null;
    }
  /** 从 BYOS 账号池移除指定账号记录（不自动删除宿主机磁盘上的凭据目录）。 */
  | {
      type: "account.delete";
      accountId: string;
    }
  /** 注册或更新自定义本地 ACP / Stdio Agent 配置（零代码扩展任意本地 CLI Agent）。 */
  | {
      type: "agent.register_custom";
      agent: CustomAgentConfig;
    }
  /** 移除已注册的自定义 Agent 配置。 */
  | {
      type: "agent.remove_custom";
      agentId: string;
    };

/** 已提交命令的幂等回执（持久化在 `command_receipts` 表中，供重复请求原样返回）。 */
export interface CommandReceipt {
  idempotencyKey: string;
  commandType: OllieCommand["type"];
  actorUserId: string;
  /** 本次命令落盘产生的最后一条事件全局序号（用于客户端确认同步水位）。 */
  lastEventSeq: number;
  createdAt: string;
}

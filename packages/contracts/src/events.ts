/**
 * @fileoverview 领域事件契约（Event Envelope 与 DomainEvent 判别联合类型）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 与 `docs/02-storage-and-event-engine.md`）：
 * - 每条落盘事件都分配全局单调递增的 `seq`（SQLite `events.seq AUTOINCREMENT`），作为
 *   TUI / Web / Desktop 多端 WebSocket 实时推送与断线重连游标补推（`afterSeq`）的唯一事实序号。
 * - 包含两类事件：
 *   1. **决策持久化事件**：由命令协调器通过单写事务写入，驱动 SQLite 投影与客户端 Store 演进；
 *   2. **流式增量事件**（`turn.stream_delta`、`turn.thinking_delta`、`turn.tool_activity`）：
 *      在轮次执行过程中高频追加，实时渲染正文流、思考抽屉与工具时间线。
 */

import type {
  AgentAccountRecord,
  AgentBuildExecutionMode,
  AgentId,
  AmbientMessage,
  ApprovalRecord,
  BotInstanceRecord,
  ChannelBindingRecord,
  CompactionCheckpointRecord,
  CustomAgentConfig,
  DecisionSurface,
  ExecutionMode,
  ProjectRecord,
  ThreadRecord,
  TokenUsage,
  TurnArtifactFootprint,
  TurnAttachmentRef,
  TurnPlanStep,
  TurnToolActivity,
  UserQuestionRecord,
  WorktreeRecord,
} from "./models.ts";

/**
 * 全局有序领域事件信封。
 *
 * `seq` 在整个守护进程事件流内严格单调递增；客户端通过比较 `envelope.seq <= lastSeenSeq`
 * 实现无副作用幂等去重。
 */
export interface EventEnvelope<E extends DomainEvent = DomainEvent> {
  seq: number;
  eventId: string;
  /** 路由作用域标识，例如 `thread:th_1`、`project:prj_1`、`bot:bot_1`。 */
  streamScope: string;
  actorId: string;
  /** 触发本事件的因果键（关联命令的 `idempotencyKey` 或流式任务标识）。 */
  causationKey: string;
  createdAt: string;
  event: E;
}

/** Ollie 领域事件判别联合类型（由服务端事件总线广播并在客户端 Store 归约）。 */
export type DomainEvent =
  /** 项目已创建。 */
  | { type: "project.created"; project: ProjectRecord }
  /** 项目配置已更新。 */
  | { type: "project.updated"; project: ProjectRecord }
  /** 项目已删除（原属该项目的会话自动解绑为无项目 Scratch 会话）。 */
  | { type: "project.deleted"; projectId: string }
  /** 会话已创建。 */
  | { type: "thread.created"; thread: ThreadRecord }
  /** 会话首选 CLI Agent / 模型 / 推理深度 / 模式已切换。 */
  | {
      type: "thread.agent_switched";
      threadId: string;
      agentId: AgentId;
      modelId: string;
      reasoningEffort?: string | null;
      agentMode?: string | null;
      previousBuildMode?: AgentBuildExecutionMode | null;
      version: number;
    }
  /** 会话所属项目绑定关系已变更（同时清空旧 Worktree 引用）。 */
  | {
      type: "thread.project_assigned";
      threadId: string;
      projectId: string | null;
      version: number;
    }
  /** 会话标题已重命名。 */
  | {
      type: "thread.renamed";
      threadId: string;
      title: string;
      version: number;
    }
  /** 会话已删除（连同其轮次、足迹、检查点与待审审批一并清理）。 */
  | {
      type: "thread.deleted";
      threadId: string;
    }
  /** 会话已绑定隔离 Git Worktree。 */
  | {
      type: "thread.worktree_bound";
      threadId: string;
      worktree: WorktreeRecord;
    }
  /** 会话级工具/命令自动审批白名单已更新。 */
  | {
      type: "thread.approval_allowlist_updated";
      threadId: string;
      patterns: string[];
      version: number;
    }
  /** 后台 Cold L1 上下文压缩检查点已生成并激活（同时替代同纪元旧检查点）。 */
  | {
      type: "thread.compaction_created";
      checkpoint: CompactionCheckpointRecord;
    }
  /** 会话历史已回滚到指定轮次，产生新 `newHistoryEpoch` 并废弃其后的轮次与旧检查点。 */
  | {
      type: "thread.history_rolled_back";
      threadId: string;
      targetTurnId: string | null;
      newHistoryEpoch: number;
      discardedTurnIds: string[];
      reason: string;
    }
  /** 新对话轮次已入队（携带用户提示词、群聊环境消息及 Blob 附件引用）。 */
  | {
      type: "turn.queued";
      turnId: string;
      threadId: string;
      parentTurnId: string | null;
      seq: number;
      agentId: AgentId;
      modelId: string;
      reasoningEffort?: string | null;
      agentMode?: string | null;
      promptText: string;
      ambientMessages: AmbientMessage[];
      attachments?: TurnAttachmentRef[];
    }
  /** 轮次已开始运行，已确定执行模式（`native_resume` / `platform_replay`）与 `pre` Git 快照。 */
  | {
      type: "turn.started";
      turnId: string;
      threadId: string;
      accountId: string | null;
      executionMode: ExecutionMode;
      nativeSessionRef: string | null;
      nativeSessionKey: string | null;
      preGitRef: string | null;
    }
  /** 运行中轮次收到用户追加的受保护插话纠偏指令。 */
  | {
      type: "turn.steered";
      turnId: string;
      threadId: string;
      steeringText: string;
    }
  /** 流式增量事件：助手最终回复正文的增量分片。 */
  | {
      type: "turn.stream_delta";
      turnId: string;
      threadId: string;
      deltaText: string;
      revision: number;
    }
  /** 流式增量事件：助手思考与过程记录（`思考与进展` 抽屉）的增量分片。 */
  | {
      type: "turn.thinking_delta";
      threadId: string;
      turnId: string;
      deltaText: string;
    }
  /** 流式增量事件：单次工具调用的实时状态更新（按 `activity.callId` 幂等 Upsert）。 */
  | {
      type: "turn.tool_activity";
      threadId: string;
      turnId: string;
      activity: TurnToolActivity;
    }
  /** 流式增量事件：Shell 命令或工具执行的实时滚动输出增量（经 50ms 合并器节拍下发）。 */
  | {
      type: "turn.tool_output_delta";
      threadId: string;
      turnId: string;
      callId: string;
      deltaText: string;
    }
  /** 实时任务计划清单更新（归一化 TodoWrite / update_plan / ACP plan）。 */
  | {
      type: "turn.plan_updated";
      threadId: string;
      turnId: string;
      steps: TurnPlanStep[];
    }
  /** 轮次进入等待审批态，已创建多端同步审批单。 */
  | {
      type: "turn.approval_requested";
      approval: ApprovalRecord;
    }
  /** 审批单已产生最终裁决（放行或拒绝），轮次恢复继续执行或中止工具调用。 */
  | {
      type: "turn.approval_decided";
      approvalId: string;
      shortCode: string;
      threadId: string;
      turnId: string;
      decision: "allowed" | "denied";
      decidedBy: string;
      surface: DecisionSurface;
      reason: string | null;
      selectedOptionId?: string | null;
    }
  /** 轮次进入等待结构化提问作答态（`AskUserQuestion` / ACP question）。 */
  | {
      type: "turn.question_requested";
      question: UserQuestionRecord;
    }
  /** 结构化追问已作答或被取消，唤醒底层 Agent 继续执行。 */
  | {
      type: "turn.question_answered";
      questionId: string;
      shortCode: string;
      threadId: string;
      turnId: string;
      answers: Record<string, string | string[]> | null;
      cancelled: boolean;
      answeredBy: string;
      surface: DecisionSurface;
    }
  /** 全池账号触发 429 冷却且已知恢复时间，轮次已进入延时自动续跑等待态。 */
  | {
      type: "turn.cooldown_waiting";
      threadId: string;
      turnId: string;
      resetAt: string;
      reason: string;
    }
  /** 轮次执行完成：携带权威终态回复、思考过程、Git `post` 引用、Token 遥测、足迹、工具列表与计划清单。 */
  | {
      type: "turn.completed";
      turnId: string;
      threadId: string;
      answerText: string;
      thinkingText?: string;
      postGitRef: string | null;
      usage: TokenUsage | null;
      footprint: TurnArtifactFootprint | null;
      toolActivities?: TurnToolActivity[];
      planSteps?: TurnPlanStep[];
    }
  /** 轮次执行失败或重启中断：记录失败原因及已产生的思考与工具轨迹，前端可一键重试。 */
  | {
      type: "turn.failed";
      turnId: string;
      threadId: string;
      failureReason: string;
      thinkingText?: string;
      postGitRef: string | null;
      toolActivities?: TurnToolActivity[];
      planSteps?: TurnPlanStep[];
    }
  /** 轮次已被用户或系统主动取消。 */
  | {
      type: "turn.cancelled";
      turnId: string;
      threadId: string;
      reason: string;
    }
  /** 外部 IM Bot 实例已注册（Phase 2）。 */
  | {
      type: "bot.registered";
      bot: BotInstanceRecord;
    }
  /** 外部 IM Bot 连接状态变更（Phase 2）。 */
  | {
      type: "bot.status_changed";
      botId: string;
      connectionState: BotInstanceRecord["connectionState"];
      statusDetail: string | null;
    }
  /** 外部聊天与工作台项目/会话绑定完成（Phase 2）。 */
  | {
      type: "channel.chat_bound";
      binding: ChannelBindingRecord;
    }
  /** BYOS 多账号池实例已注册。 */
  | {
      type: "account.registered";
      account: AgentAccountRecord;
    }
  /** BYOS 多账号池实例配置、启用态或 429 冷却状态已更新。 */
  | {
      type: "account.updated";
      account: AgentAccountRecord;
    }
  /** BYOS 多账号池实例已删除。 */
  | {
      type: "account.deleted";
      accountId: string;
    }
  /** 自定义本地 Agent 已注册或更新。 */
  | {
      type: "agent.custom_registered";
      agent: CustomAgentConfig;
    }
  /** 自定义本地 Agent 已移除。 */
  | {
      type: "agent.custom_removed";
      agentId: string;
    };

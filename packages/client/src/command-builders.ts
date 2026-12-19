/**
 * @fileoverview 同构写命令信封与订阅帧构造器（Isomorphic Command & Frame Builders）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 第 5 节）：
 * - 供 `@ollie/tui`、`@ollie/web` 与 `@ollie/desktop` 三端客户端共享，零 Node 专有 API 依赖；
 * - 封装输入框智能分流（运行中自动构造 `turn.steer`，空闲构造 `turn.submit`）、
 *   轮次中止（`turn.cancel`）、审批裁决（`approval.decide`）及断线游标订阅帧（`sub`）。
 */

import type {
  AgentAccountStatus,
  AgentId,
  CommandEnvelope,
  CustomAgentConfig,
  DecisionSurface,
  OllieCommand,
  RpcClientFrame,
  TurnAttachmentRef,
} from "@ollie/contracts";

/** 构造用户对话输入命令（自动在 `turn.submit` 与 `turn.steer` 之间分流）的参数。 */
export interface BuildInputCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  threadId: string;
  turnIdForNewTurn: string;
  text: string;
  agentOverride?: AgentId;
  modelOverride?: string;
  reasoningEffortOverride?: string | null;
  agentModeOverride?: string | null;
  attachments?: TurnAttachmentRef[];
  now?: string;
}

/** 构造轮次中止命令（`turn.cancel`）的可选元信息。 */
export interface BuildCancelTurnCommandOptions {
  idempotencyKey?: string;
  actorUserId?: string;
  now?: string;
}

/** 构造工具权限审批裁决命令（`approval.decide`）的参数。 */
export interface BuildApprovalDecisionCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  approvalRef: string;
  threadId?: string;
  decision: "allowed" | "denied";
  surface: DecisionSurface;
  reason?: string;
  rememberForSession?: boolean;
  allowPattern?: string;
  optionId?: string;
  now?: string;
}

/** 构造结构化用户追问作答命令（`question.answer`）的参数。 */
export interface BuildAnswerQuestionCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  questionRef: string;
  threadId?: string;
  answers?: Record<string, string | string[]> | null;
  cancelled?: boolean;
  surface: DecisionSurface;
  now?: string;
}

/** 构造注册自定义本地 Agent 命令（`agent.register_custom`）的参数。 */
export interface BuildRegisterCustomAgentCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  agent: CustomAgentConfig;
  now?: string;
}

/** 构造移除自定义本地 Agent 命令（`agent.remove_custom`）的参数。 */
export interface BuildRemoveCustomAgentCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  agentId: string;
  now?: string;
}

/** 构造将 Worktree 补丁应用回主工作区命令（`worktree.apply_to_main`）的参数。 */
export interface BuildWorktreeApplyToMainCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  threadId: string;
  now?: string;
}

/** 构造提交 Worktree 改动命令（`worktree.commit`）的参数。 */
export interface BuildWorktreeCommitCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  threadId: string;
  message: string;
  now?: string;
}

/** 构造合并 Worktree 分支命令（`worktree.merge`）的参数。 */
export interface BuildWorktreeMergeCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  threadId: string;
  strategy?: "merge" | "squash";
  now?: string;
}

/** 构造回退单文件改动命令（`worktree.revert_file`）的参数。 */
export interface BuildWorktreeRevertFileCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  threadId: string;
  filePath: string;
  targetTurnSeq?: number;
  now?: string;
}

/** 构造更新会话级自动审批白名单命令（`thread.update_approval_allowlist`）的参数。 */
export interface BuildUpdateApprovalAllowlistCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  threadId: string;
  patterns: string[];
  now?: string;
}

/** 构造 BYOS 账号注册命令（`account.register`）的参数。 */
export interface BuildRegisterAccountCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  accountId: string;
  agentId: AgentId;
  label: string;
  isolatedHomePath?: string;
  priority?: number;
  status?: AgentAccountStatus;
  cooldownUntil?: string | null;
  now?: string;
}

/** 构造 BYOS 账号更新命令（`account.update`）的参数。 */
export interface BuildUpdateAccountCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  accountId: string;
  label?: string;
  isolatedHomePath?: string;
  priority?: number;
  status?: AgentAccountStatus;
  cooldownUntil?: string | null;
  now?: string;
}

/** 构造 BYOS 账号删除命令（`account.delete`）的参数。 */
export interface BuildDeleteAccountCommandOptions {
  idempotencyKey: string;
  actorUserId?: string;
  accountId: string;
  now?: string;
}

/**
 * 构造 WebSocket 游标订阅握手帧（`sub`），触发服务端补推 `(afterSeq, currentSeq]` 缺失事件。
 */
export function buildSubscribeFrame(
  afterSeq: number,
  requestId: string,
  scopes: string[] = ["workbench"],
): RpcClientFrame {
  return {
    type: "sub",
    requestId,
    afterSeq,
    scopes,
  };
}

/**
 * 根据目标会话当前是否存在运行中轮次（`activeRunningTurnId`）自动构造写命令：
 * - 若有运行中轮次：构造 `turn.steer` 实时插话纠偏，不打断当前推理；
 * - 若会话空闲：构造 `turn.submit` 入队新轮次，并按需附带 Agent/模型覆盖与已上传 Blob 附件。
 */
export function buildInputCommand(
  options: BuildInputCommandOptions,
  activeRunningTurnId: string | null,
): CommandEnvelope<OllieCommand> {
  const issuedAt = options.now ?? new Date().toISOString();
  const actorUserId = options.actorUserId ?? "";

  if (activeRunningTurnId) {
    return {
      idempotencyKey: options.idempotencyKey,
      actorUserId,
      issuedAt,
      command: {
        type: "turn.steer",
        threadId: options.threadId,
        turnId: activeRunningTurnId,
        steeringText: options.text,
      },
    };
  }

  const submitCmd: Extract<OllieCommand, { type: "turn.submit" }> = {
    type: "turn.submit",
    turnId: options.turnIdForNewTurn,
    threadId: options.threadId,
    promptText: options.text,
    ...(options.agentOverride ? { agentOverride: options.agentOverride } : {}),
    ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
    ...(options.reasoningEffortOverride !== undefined
      ? { reasoningEffortOverride: options.reasoningEffortOverride }
      : {}),
    ...(options.agentModeOverride !== undefined
      ? { agentModeOverride: options.agentModeOverride }
      : {}),
    ...(options.attachments && options.attachments.length > 0
      ? { attachments: options.attachments }
      : {}),
  };

  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId,
    issuedAt,
    command: submitCmd,
  };
}

/**
 * 构造中止指定轮次（`turn.cancel`）的标准命令信封。
 */
export function buildCancelTurnCommand(
  threadId: string,
  turnId: string,
  reason = "Cancelled by user",
  options?: BuildCancelTurnCommandOptions,
  fallbackIdempotencyKey?: string,
): CommandEnvelope<Extract<OllieCommand, { type: "turn.cancel" }>> {
  return {
    idempotencyKey: options?.idempotencyKey ?? fallbackIdempotencyKey ?? `cancel_${turnId}_${Date.now()}`,
    actorUserId: options?.actorUserId ?? "",
    issuedAt: options?.now ?? new Date().toISOString(),
    command: {
      type: "turn.cancel",
      threadId,
      turnId,
      reason,
    },
  };
}

/**
 * 构造工具权限审批裁决（`approval.decide`）标准命令信封（支持完整 `approvalId` 或短码）。
 */
export function buildApprovalDecisionCommand(
  options: BuildApprovalDecisionCommandOptions,
): CommandEnvelope<OllieCommand> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "approval.decide",
      approvalRef: options.approvalRef,
      ...(options.threadId ? { threadId: options.threadId } : {}),
      decision: options.decision,
      surface: options.surface,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.rememberForSession !== undefined
        ? { rememberForSession: options.rememberForSession }
        : {}),
      ...(options.allowPattern ? { allowPattern: options.allowPattern } : {}),
      ...(options.optionId ? { optionId: options.optionId } : {}),
    },
  };
}

/** 构造结构化用户追问作答（`question.answer`）标准命令信封。 */
export function buildAnswerQuestionCommand(
  options: BuildAnswerQuestionCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "question.answer" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "question.answer",
      questionRef: options.questionRef,
      ...(options.threadId ? { threadId: options.threadId } : {}),
      answers: options.answers ?? {},
      ...(options.cancelled !== undefined ? { cancelled: options.cancelled } : {}),
      surface: options.surface,
    },
  };
}

/** 构造注册自定义本地 Agent（`agent.register_custom`）标准命令信封。 */
export function buildRegisterCustomAgentCommand(
  options: BuildRegisterCustomAgentCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "agent.register_custom" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "agent.register_custom",
      agent: options.agent,
    },
  };
}

/** 构造移除自定义本地 Agent（`agent.remove_custom`）标准命令信封。 */
export function buildRemoveCustomAgentCommand(
  options: BuildRemoveCustomAgentCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "agent.remove_custom" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "agent.remove_custom",
      agentId: options.agentId,
    },
  };
}

/** 构造将 Worktree 补丁应用回主工作区（`worktree.apply_to_main`）的标准命令信封。 */
export function buildWorktreeApplyToMainCommand(
  options: BuildWorktreeApplyToMainCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "worktree.apply_to_main" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "worktree.apply_to_main",
      threadId: options.threadId,
    },
  };
}

/** 构造提交 Worktree 改动（`worktree.commit`）的标准命令信封。 */
export function buildWorktreeCommitCommand(
  options: BuildWorktreeCommitCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "worktree.commit" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "worktree.commit",
      threadId: options.threadId,
      message: options.message,
    },
  };
}

/** 构造合并 Worktree 分支（`worktree.merge`）的标准命令信封。 */
export function buildWorktreeMergeCommand(
  options: BuildWorktreeMergeCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "worktree.merge" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "worktree.merge",
      threadId: options.threadId,
      ...(options.strategy ? { strategy: options.strategy } : {}),
    },
  };
}

/** 构造回退单个文件改动（`worktree.revert_file`）的标准命令信封。 */
export function buildWorktreeRevertFileCommand(
  options: BuildWorktreeRevertFileCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "worktree.revert_file" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "worktree.revert_file",
      threadId: options.threadId,
      filePath: options.filePath,
      ...(options.targetTurnSeq !== undefined ? { targetTurnSeq: options.targetTurnSeq } : {}),
    },
  };
}

/** 构造更新会话级自动审批白名单（`thread.update_approval_allowlist`）的标准命令信封。 */
export function buildUpdateApprovalAllowlistCommand(
  options: BuildUpdateApprovalAllowlistCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "thread.update_approval_allowlist" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "thread.update_approval_allowlist",
      threadId: options.threadId,
      patterns: [...options.patterns],
    },
  };
}

/**
 * 构造 BYOS 账号注册（`account.register`）标准命令信封。
 */
export function buildRegisterAccountCommand(
  options: BuildRegisterAccountCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "account.register" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "account.register",
      accountId: options.accountId,
      agentId: options.agentId,
      label: options.label,
      ...(options.isolatedHomePath !== undefined
        ? { isolatedHomePath: options.isolatedHomePath }
        : {}),
      ...(options.priority !== undefined ? { priority: options.priority } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.cooldownUntil !== undefined ? { cooldownUntil: options.cooldownUntil } : {}),
    },
  };
}

/**
 * 构造 BYOS 账号更新（`account.update`）标准命令信封。
 */
export function buildUpdateAccountCommand(
  options: BuildUpdateAccountCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "account.update" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "account.update",
      accountId: options.accountId,
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.isolatedHomePath !== undefined
        ? { isolatedHomePath: options.isolatedHomePath }
        : {}),
      ...(options.priority !== undefined ? { priority: options.priority } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.cooldownUntil !== undefined ? { cooldownUntil: options.cooldownUntil } : {}),
    },
  };
}

/**
 * 构造 BYOS 账号删除（`account.delete`）标准命令信封。
 */
export function buildDeleteAccountCommand(
  options: BuildDeleteAccountCommandOptions,
): CommandEnvelope<Extract<OllieCommand, { type: "account.delete" }>> {
  return {
    idempotencyKey: options.idempotencyKey,
    actorUserId: options.actorUserId ?? "",
    issuedAt: options.now ?? new Date().toISOString(),
    command: {
      type: "account.delete",
      accountId: options.accountId,
    },
  };
}

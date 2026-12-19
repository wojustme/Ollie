/**
 * @fileoverview 会话、轮次、历史纪元回滚与多端审批聚合纯决策器（Thread Decider）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 与 `docs/02-storage-and-event-engine.md`）：
 * - 封装单写命令管线中的核心业务状态机与不变式校验，完全独立于 SQLite、文件系统、Git 或子进程：
 *   1. 会话生命周期（`thread.create` / `switch_agent` / `assign_project` / `rename` / `delete`）；
 *   2. 历史回滚与 `historyEpoch` 递增（`thread.rollback_to_turn` 强制废弃后续轮次并令旧检查点与原生会话失效）；
 *   3. 轮次执行状态机（`turn.submit` 含附件支持、`turn.steer` 仅允许纠偏运行中轮次、`mark_started`、`complete`、`fail`、`cancel`）；
 *   4. 多端权限审批裁决（`turn.request_approval` / `approval.decide` 支持完整 ID 与短码 `shortCode` 双索引）。
 */

import {
  OllieError,
  requireInvariant,
  type ApprovalRecord,
  type CommandEnvelope,
  type DomainEvent,
  type OllieCommand,
  type ThreadRecord,
  type TurnRecord,
} from "@ollie/contracts";

/** 会话聚合决策所需的最小内存只读快照。 */
export interface ThreadAggregateState {
  thread: ThreadRecord | null;
  turns: TurnRecord[];
  pendingApprovals: ApprovalRecord[];
}

/**
 * 基于工具名与目标摘要安全派生会话级自动审批白名单模式。
 *
 * 示例：
 * - `("bash", "pnpm test --filter auth")` -> `"bash:pnpm test*"`
 * - `("edit", "src/auth/login.ts")` -> `"edit:src/auth/login.ts"`
 */
export function deriveApprovalAllowPattern(toolName: string, targetSummary: string): string {
  const normTool = toolName.trim().toLowerCase() || "tool";
  const normTarget = targetSummary.trim();
  if (!normTarget) {
    return `${normTool}:*`;
  }
  const tokens = normTarget.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    const prefix = `${tokens[0]} ${tokens[1]}`;
    return `${normTool}:${prefix}*`;
  }
  if (tokens.length === 1) {
    return `${normTool}:${tokens[0]}`;
  }
  return `${normTool}:*`;
}

/** 规范化并去重会话级审批白名单模式列表（拒绝空串或全局无约束 `*`）。 */
export function normalizeApprovalAllowlist(patterns: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "*" || trimmed === "*:*") continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

/** 线性时间通配符匹配（仅支持 `*`，无正则回溯风险）。 */
function matchSimpleGlob(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase();
  const t = text.toLowerCase();
  const parts = p.split("*");
  if (parts.length === 1) return p === t;
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (!seg) continue;
    const idx = t.indexOf(seg, cursor);
    if (idx < 0) return false;
    if (i === 0 && !p.startsWith("*") && idx !== 0) return false;
    cursor = idx + seg.length;
  }
  if (!p.endsWith("*")) {
    const last = parts[parts.length - 1]!;
    if (last && !t.endsWith(last)) return false;
  }
  return true;
}

/** 判断 `(toolName, targetSummary)` 是否命中会话级自动审批白名单。 */
export function matchesApprovalAllowlist(
  allowlist: readonly string[] | undefined,
  toolName: string,
  targetSummary: string,
): string | null {
  if (!allowlist || allowlist.length === 0) return null;
  const normTool = toolName.trim().toLowerCase();
  const normTarget = targetSummary.trim();
  const combined = `${normTool}:${normTarget}`;

  for (const raw of allowlist) {
    const pattern = raw.trim();
    if (!pattern || pattern === "*" || pattern === "*:*") continue;
    const colonIdx = pattern.indexOf(":");
    if (colonIdx > 0) {
      const patTool = pattern.slice(0, colonIdx).trim().toLowerCase();
      const patTarget = pattern.slice(colonIdx + 1).trim();
      if (!patTool || patTool === "*") continue;
      if (patTool === normTool && matchSimpleGlob(patTarget || "*", normTarget)) {
        return pattern;
      }
    } else if (matchSimpleGlob(pattern, combined) || matchSimpleGlob(pattern, normTarget)) {
      return pattern;
    }
  }
  return null;
}

/**
 * 会话与轮次领域命令纯决策器。
 *
 * 给定当前聚合快照 {@link ThreadAggregateState} 与标准写命令信封 {@link CommandEnvelope}，
 * 校验不变式后返回待原子提交的领域事件数组；违反业务规则时抛出带明确错误码的 {@link OllieError}。
 */
export function decideThreadCommand(
  state: ThreadAggregateState,
  envelope: CommandEnvelope<OllieCommand>,
): DomainEvent[] {
  const { command, actorUserId, issuedAt } = envelope;

  switch (command.type) {
    case "thread.create": {
      requireInvariant(!state.thread, "conflict", `Thread ${command.threadId} already exists`);
      const thread: ThreadRecord = {
        threadId: command.threadId,
        projectId: command.projectId ?? null,
        worktreeId: command.worktreeId ?? null,
        title: command.title.trim() || "Untitled Thread",
        sourceSurface: command.sourceSurface,
        activeTurnId: null,
        runningTurnId: null,
        preferredAgent: command.preferredAgent ?? "codex",
        preferredModel: command.preferredModel ?? "default",
        preferredReasoningEffort: command.preferredReasoningEffort ?? null,
        preferredAgentMode: command.preferredAgentMode ?? null,
        historyEpoch: 1,
        nativeSessionRef: null,
        nativeSessionKey: null,
        version: 1,
        createdBy: actorUserId,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      };
      return [{ type: "thread.created", thread }];
    }

    case "thread.switch_agent": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      return [
        {
          type: "thread.agent_switched",
          threadId: state.thread.threadId,
          agentId: command.agentId,
          modelId: command.modelId,
          ...(command.reasoningEffort !== undefined
            ? { reasoningEffort: command.reasoningEffort }
            : {}),
          ...(command.agentMode !== undefined ? { agentMode: command.agentMode } : {}),
          version: state.thread.version + 1,
        },
      ];
    }

    case "thread.assign_project": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      // 运行中禁止变更项目绑定，避免正在执行的 Agent 所在 Worktree 与项目元数据脱节
      requireInvariant(
        !state.thread.runningTurnId,
        "conflict",
        "Cannot change project binding while a turn is running",
      );
      return [
        {
          type: "thread.project_assigned",
          threadId: state.thread.threadId,
          projectId: command.projectId,
          version: state.thread.version + 1,
        },
      ];
    }

    case "thread.rename": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const title = command.title.trim();
      requireInvariant(title.length > 0, "invalid_input", "Thread title cannot be empty");
      return [
        {
          type: "thread.renamed",
          threadId: state.thread.threadId,
          title,
          version: state.thread.version + 1,
        },
      ];
    }

    case "thread.delete": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      // 默认禁止删除运行中会话；当守护进程已准备中止活跃子进程时可显式传入 force: true
      requireInvariant(
        Boolean(command.force) || !state.thread.runningTurnId,
        "conflict",
        "Cannot delete thread while a turn is running",
      );
      return [
        {
          type: "thread.deleted",
          threadId: state.thread.threadId,
        },
      ];
    }

    case "thread.rollback_to_turn": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      requireInvariant(!state.thread.runningTurnId, "conflict", "Cannot rollback while a turn is running");
      let cutSeq = 0;
      if (command.targetTurnId !== null) {
        const target = state.turns.find((t) => t.turnId === command.targetTurnId);
        requireInvariant(target, "not_found", `Target turn ${command.targetTurnId} not found`);
        cutSeq = target.seq;
      }
      // 递增 historyEpoch（防幽灵回流），并标记切点之后的所有轮次为 discarded
      const discardedTurnIds = state.turns.filter((t) => t.seq > cutSeq).map((t) => t.turnId);
      return [
        {
          type: "thread.history_rolled_back",
          threadId: state.thread.threadId,
          targetTurnId: command.targetTurnId,
          newHistoryEpoch: state.thread.historyEpoch + 1,
          discardedTurnIds,
          reason: command.reason,
        },
      ];
    }

    case "turn.submit": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      // 允许纯文本提交，或携带图片/文件附件的无文本提交；两者皆空则拒绝
      requireInvariant(
        command.promptText.trim().length > 0 || (command.attachments?.length ?? 0) > 0,
        "invalid_input",
        "Prompt cannot be empty",
      );
      const nextSeq = state.turns.reduce((max, t) => Math.max(max, t.seq), 0) + 1;
      return [
        {
          type: "turn.queued",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          parentTurnId: state.thread.activeTurnId,
          seq: nextSeq,
          agentId: command.agentOverride ?? state.thread.preferredAgent,
          modelId: command.modelOverride ?? state.thread.preferredModel,
          ...(command.reasoningEffortOverride !== undefined
            ? { reasoningEffort: command.reasoningEffortOverride }
            : state.thread.preferredReasoningEffort !== undefined
              ? { reasoningEffort: state.thread.preferredReasoningEffort }
              : {}),
          ...(command.agentModeOverride !== undefined
            ? { agentMode: command.agentModeOverride }
            : state.thread.preferredAgentMode !== undefined
              ? { agentMode: state.thread.preferredAgentMode }
              : {}),
          promptText: command.promptText,
          ambientMessages: command.ambientMessages ?? [],
          ...(command.attachments && command.attachments.length > 0
            ? { attachments: command.attachments }
            : {}),
        },
      ];
    }

    case "turn.steer": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      requireInvariant(
        state.thread.runningTurnId === command.turnId,
        "conflict",
        "Can only steer the currently running turn",
      );
      return [
        {
          type: "turn.steered",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          steeringText: command.steeringText.trim(),
        },
      ];
    }

    case "turn.mark_started": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.started",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          accountId: command.accountId,
          executionMode: command.executionMode,
          nativeSessionRef: command.nativeSessionRef,
          nativeSessionKey: command.nativeSessionKey,
          preGitRef: command.preGitRef,
        },
      ];
    }

    case "turn.request_approval": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const approval: ApprovalRecord = {
        approvalId: command.approvalId,
        shortCode: command.shortCode,
        threadId: command.threadId,
        turnId: command.turnId,
        toolName: command.toolName,
        targetSummary: command.targetSummary,
        riskDetail: command.riskDetail,
        status: "pending",
        decidedBy: null,
        decisionSurface: null,
        decisionReason: null,
        expiresAt: command.expiresAt,
        createdAt: issuedAt,
        decidedAt: null,
      };
      return [{ type: "turn.approval_requested", approval }];
    }

    case "turn.complete": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.completed",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          answerText: command.answerText,
          ...(command.thinkingText !== undefined ? { thinkingText: command.thinkingText } : {}),
          postGitRef: command.postGitRef,
          usage: command.usage,
          footprint: command.footprint ?? null,
          ...(command.toolActivities !== undefined
            ? { toolActivities: command.toolActivities }
            : {}),
        },
      ];
    }

    case "turn.fail": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.failed",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          failureReason: command.failureReason,
          ...(command.thinkingText !== undefined ? { thinkingText: command.thinkingText } : {}),
          postGitRef: command.postGitRef ?? null,
          ...(command.toolActivities !== undefined
            ? { toolActivities: command.toolActivities }
            : {}),
        },
      ];
    }

    case "turn.cancel": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.cancelled",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          reason: command.reason,
        },
      ];
    }

    case "thread.update_approval_allowlist": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const patterns = normalizeApprovalAllowlist(command.patterns);
      return [
        {
          type: "thread.approval_allowlist_updated",
          threadId: state.thread.threadId,
          patterns,
          version: state.thread.version + 1,
        },
      ];
    }

    case "approval.decide": {
      // 同时支持完整 approvalId 与大小写不敏感短码（如 "a104" / "A104"），兼容纯文本 IM 审批
      const refUpper = command.approvalRef.toUpperCase();
      const pending = state.pendingApprovals.find(
        (a) =>
          a.status === "pending" &&
          (a.approvalId === command.approvalRef || a.shortCode.toUpperCase() === refUpper),
      );
      requireInvariant(pending, "not_found", `Pending approval ${command.approvalRef} not found`);
      const events: DomainEvent[] = [
        {
          type: "turn.approval_decided",
          approvalId: pending.approvalId,
          shortCode: pending.shortCode,
          threadId: pending.threadId,
          turnId: pending.turnId,
          decision: command.decision,
          decidedBy: actorUserId,
          surface: command.surface,
          reason: command.reason ?? null,
        },
      ];

      if (command.decision === "allowed" && command.rememberForSession && state.thread) {
        const candidate =
          command.allowPattern?.trim() ||
          deriveApprovalAllowPattern(pending.toolName, pending.targetSummary);
        const existing = state.thread.approvalAllowlist ?? [];
        const nextPatterns = normalizeApprovalAllowlist([...existing, candidate]);
        if (nextPatterns.length !== existing.length) {
          events.push({
            type: "thread.approval_allowlist_updated",
            threadId: state.thread.threadId,
            patterns: nextPatterns,
            version: state.thread.version + 1,
          });
        }
      }

      return events;
    }

    default:
      throw new OllieError("invalid_input", `Unsupported thread command: ${command.type}`);
  }
}

/**
 * @fileoverview 多端工具权限审批门闸（Approval Gate，Fail-Closed 安全设计）。
 *
 * 架构职责（对应 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md`）：
 * - 当 CLI Agent 触发高危工具调用（如执行 Shell 命令、修改敏感文件）时，通过 `requestApproval`
 *   分配人类易输入的短码（`A100`、`A101`…，兼容纯文本通道与 TUI 单键快捷键），经由标准命令管线
 *   持久化 `turn.approval_requested` 并广播给 Web / TUI / Desktop / Bot 所有端。
 * - **Fail-Closed 铁律**：任何等待超时、回合取消、会话删除或守护进程关停，均强制以 `deny` 解除挂起，
 *   绝不因异常或超时而误放行高危操作。
 */

import { randomUUID } from "node:crypto";
import type { AgentPermissionOutcome, AgentPermissionRequest } from "@ollie/agent-sdk";
import { matchesApprovalAllowlist } from "@ollie/core";
import type { DaemonRuntimeContext } from "./types.ts";

/** 内存中挂起等待用户决策的审批句柄 */
export interface PendingApprovalWaiter {
  readonly threadId: string;
  readonly turnId: string;
  readonly resolve: (outcome: AgentPermissionOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * 多端协同审批门闸：管理挂起审批的 Promise 等待器、超时定时器与短码序号。
 */
export class ApprovalGate {
  private readonly waiters = new Map<string, PendingApprovalWaiter>();
  private nextShortCodeSeq = 100;

  /** 由启动水合阶段调用，将短码序列号推进至已有待审批记录最大值之上 */
  setNextShortCodeSeq(seq: number): void {
    if (Number.isFinite(seq) && seq > this.nextShortCodeSeq) {
      this.nextShortCodeSeq = seq;
    }
  }

  /**
   * 发起一次挂起式权限审批：先通过单写管线广播审批请求，再挂起等待任意端裁决或超时拒绝。
   */
  requestApproval(
    ctx: DaemonRuntimeContext,
    threadId: string,
    turnId: string,
    req: AgentPermissionRequest,
  ): Promise<AgentPermissionOutcome> {
    // 命中当前会话已记住的自动审批白名单规则时直接放行，免打扰用户
    const thread = ctx.state.threads.get(threadId);
    const matchedRule = matchesApprovalAllowlist(
      thread?.approvalAllowlist,
      req.toolName,
      req.targetSummary,
    );
    if (matchedRule) {
      return Promise.resolve({
        decision: "allow",
        reason: `Auto-allowed by session allowlist rule: ${matchedRule}`,
      });
    }

    const approvalId = `apr_${randomUUID().slice(0, 10)}`;
    const shortCode = `A${this.nextShortCodeSeq++}`;
    const timeoutMs = ctx.config.approvalTimeoutMs ?? 5 * 60 * 1000;
    const expiresAt = req.expiresAt ?? new Date(Date.now() + timeoutMs).toISOString();

    ctx.dispatchInternalCommand(
      {
        type: "turn.request_approval",
        approvalId,
        shortCode,
        threadId,
        turnId,
        toolName: req.toolName,
        targetSummary: req.targetSummary,
        riskDetail: req.riskDetail ?? {},
        expiresAt,
      },
      `apr-req-${approvalId}`,
    );

    return new Promise<AgentPermissionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(approvalId);
        ctx.state.pendingApprovals.delete(approvalId);
        resolve({ decision: "deny", reason: "Approval request expired (fail-closed)" });
      }, timeoutMs);
      timer.unref();
      this.waiters.set(approvalId, { threadId, turnId, resolve, timer });
    });
  }

  /**
   * 消费已提交的 `turn.approval_decided` 事件，唤醒对应 CLI Agent 驱动继续或中止执行。
   */
  resolveDecision(
    approvalId: string,
    decision: "allowed" | "denied",
    reason: string,
  ): void {
    const waiter = this.waiters.get(approvalId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(approvalId);
    waiter.resolve({
      decision: decision === "allowed" ? "allow" : "deny",
      reason,
    });
  }

  /**
   * 按条件批量拒绝挂起中的审批等待器（用于 `turn.cancel` 与 `thread.delete` 及时解除子进程阻塞）。
   */
  denyWhere(predicate: (waiter: PendingApprovalWaiter) => boolean, reason: string): void {
    for (const [approvalId, waiter] of this.waiters) {
      if (!predicate(waiter)) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(approvalId);
      waiter.resolve({ decision: "deny", reason });
    }
  }

  /**
   * 守护进程关闭时按 Fail-Closed 原则拒绝全部未决审批，确保不遗留悬挂定时器或 Promise。
   */
  shutdownAll(): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ decision: "deny", reason: "Daemon shutting down (fail-closed)" });
    }
    this.waiters.clear();
  }
}

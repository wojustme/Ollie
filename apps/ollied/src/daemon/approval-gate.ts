/**
 * @fileoverview 多端工具权限审批门闸（Approval Gate，Fail-Closed 安全设计 + 统一 4 档模式兜底）。
 *
 * 架构职责：
 * 1. 双层执行模式强控：依据 `clampExecutionModeToCeiling(effectiveMode, project.maxExecutionMode)`
 *    以及工作区真实路径 (`realpathSync`) 边界校验，在宿主机侧统一执行 4 档安全策略：
 *    - `plan`：自动放行只读工具，对其余一切写入/命令变更立即强拒（无需弹窗）；
 *    - `supervised`：命中会话白名单且在工作区内自动放行，否则挂起弹窗审批；
 *    - `accept_edits`：工作区内（不含 `.git/`）的文件编辑自动放行，Shell 命令与越界写入弹窗审批；
 *    - `auto`：工作区内常规操作自动放行，但越界路径访问、`.git/` 元数据修改及明显高危系统命令仍强拦截弹窗；
 * 2. 分配人类易输入的短码（`A100`、`A101`…），持久化 `turn.approval_requested`（含协议原生 `options`）并多端广播；
 * 3. **Fail-Closed 铁律**：超时、回合取消、会话删除或守护进程关停，一律收敛为 `deny`。
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { AgentPermissionOutcome, AgentPermissionRequest } from "@ollie/agent-sdk";
import {
  clampExecutionModeToCeiling,
  normalizeAgentExecutionMode,
  type AgentExecutionMode,
} from "@ollie/contracts";
import {
  isFileMutationToolName,
  isReadOnlyToolName,
  isShellToolName,
  matchesSessionApprovalAllowlist,
} from "@ollie/core";
import type { DaemonRuntimeContext } from "./types.ts";

/** 内存中挂起等待用户决策的审批句柄 */
export interface PendingApprovalWaiter {
  readonly threadId: string;
  readonly turnId: string;
  readonly resolve: (outcome: AgentPermissionOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function safeCanonicalPath(inputPath: string): string {
  const resolved = resolve(inputPath);
  try {
    return realpathSync(resolved);
  } catch {
    // 若目标文件尚未创建，向上解析最近存在的祖先目录以抵御符号链接逃逸
    let cursor = dirname(resolved);
    const tail: string[] = [resolved.slice(cursor.length).replace(/^[/\\]+/, "")];
    while (cursor !== dirname(cursor)) {
      try {
        const realAncestor = realpathSync(cursor);
        return resolve(realAncestor, ...tail.reverse());
      } catch {
        const parent = dirname(cursor);
        tail.push(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
        cursor = parent;
      }
    }
    return resolved;
  }
}

/** 校验目标路径是否严格位于 `workspaceRoot` 内且不触碰 `.git/` 内部元数据 */
export function isPathConfinedToWorkspace(workspaceRoot: string, candidatePath: string): boolean {
  if (!workspaceRoot || !candidatePath) return false;
  const canonicalRoot = safeCanonicalPath(workspaceRoot);
  const absCandidate = isAbsolute(candidatePath)
    ? candidatePath
    : resolve(workspaceRoot, candidatePath);
  const canonicalTarget = safeCanonicalPath(absCandidate);
  const rel = relative(canonicalRoot, canonicalTarget);
  if (!rel) return true;
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  const segments = rel.split(/[/\\]+/);
  if (segments[0] === ".git") return false;
  return true;
}

function extractTouchedPaths(req: AgentPermissionRequest): string[] {
  const paths = new Set<string>();
  for (const p of req.touchedPaths ?? []) {
    if (p && p.trim()) paths.add(p.trim());
  }
  const detail = req.riskDetail;
  if (detail && typeof detail === "object") {
    const collectObj = (obj: Record<string, unknown>) => {
      for (const key of ["file_path", "filePath", "path", "target_file", "filename"]) {
        const val = obj[key];
        if (typeof val === "string" && val.trim()) {
          paths.add(val.trim());
        }
      }
      if (Array.isArray(obj.changes)) {
        for (const item of obj.changes) {
          if (item && typeof item === "object" && typeof (item as Record<string, unknown>).path === "string") {
            const p = ((item as Record<string, unknown>).path as string).trim();
            if (p) paths.add(p);
          }
        }
      }
      if (Array.isArray(obj.locations)) {
        for (const item of obj.locations) {
          if (item && typeof item === "object" && typeof (item as Record<string, unknown>).path === "string") {
            const p = ((item as Record<string, unknown>).path as string).trim();
            if (p) paths.add(p);
          }
        }
      }
    };
    collectObj(detail);
    if (detail.input && typeof detail.input === "object" && !Array.isArray(detail.input)) {
      collectObj(detail.input as Record<string, unknown>);
    }
  }
  return [...paths];
}

function isHighRiskShellCommand(commandSummary: string): boolean {
  const s = commandSummary.trim();
  if (!s) return false;
  return (
    /(^|\s)sudo(\s|$)/.test(s) ||
    /\brm\s+-[^\s]*r[^\s]*f[^\s]*\s+(\/|~|\$HOME|\.\.)/.test(s) ||
    /\bmkfs\b|\bdd\s+if=|\bshutdown\b|\breboot\b/.test(s) ||
    /\bgit\s+push\s+.*(--force|-f)\b/.test(s)
  );
}

/**
 * 多端协同审批门闸：管理统一 4 档策略裁决、挂起审批的 Promise 等待器、超时定时器与短码序号。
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
   * 依据统一 4 档执行模式、项目上限天花板、工作区真实路径边界与会话白名单进行前置策略判定。
   * 返回 `null` 表示需要向用户发起交互式审批。
   */
  evaluatePolicy(
    ctx: DaemonRuntimeContext,
    threadId: string,
    req: AgentPermissionRequest,
    effectiveModeInput?: string,
    workspaceRoot?: string,
  ): AgentPermissionOutcome | null {
    const thread = ctx.state.threads.get(threadId);
    const project = thread?.projectId ? ctx.state.projects.get(thread.projectId) ?? null : null;
    const rawMode = normalizeAgentExecutionMode(
      effectiveModeInput ?? thread?.preferredAgentMode ?? project?.defaultExecutionMode,
      "supervised",
    );
    const mode: AgentExecutionMode = clampExecutionModeToCeiling(rawMode, project?.maxExecutionMode);

    const root = workspaceRoot ?? req.cwd ?? project?.repoRootPath ?? "";
    const touchedPaths = extractTouchedPaths(req);
    const allPathsConfined =
      !root ||
      touchedPaths.length === 0 ||
      touchedPaths.every((p) => isPathConfinedToWorkspace(root, p));

    // 1. Plan 档：只读自动放行，其余一切变更/命令强拒（不弹窗）
    if (mode === "plan") {
      if (isReadOnlyToolName(req.toolName)) {
        return { decision: "allow", reason: "Auto-allowed read-only tool in Plan mode" };
      }
      return {
        decision: "deny",
        reason:
          "Blocked by Plan (read-only) mode. Summarize your plan and let the user trigger Execute Plan or switch execution mode.",
      };
    }

    // 2. 命中当前会话的显式 Allowlist 且未越界：直接放行
    if (
      allPathsConfined &&
      thread?.approvalAllowlist &&
      thread.approvalAllowlist.length > 0 &&
      matchesSessionApprovalAllowlist(thread.approvalAllowlist, req.toolName, req.targetSummary)
    ) {
      return { decision: "allow", reason: "Auto-allowed by session approval allowlist" };
    }

    // 3. Accept Edits 档：工作区内文件编辑与只读工具自动放行；Shell 命令与越界写入仍需审批
    if (mode === "accept_edits") {
      if (isReadOnlyToolName(req.toolName) && allPathsConfined) {
        return { decision: "allow", reason: "Auto-allowed read-only tool in Accept Edits mode" };
      }
      if (isFileMutationToolName(req.toolName) && !isShellToolName(req.toolName) && allPathsConfined && root) {
        return { decision: "allow", reason: "Auto-allowed workspace file edit in Accept Edits mode" };
      }
      return null;
    }

    // 4. Auto 档：工作区内自动放行，但越界路径与明显高危系统命令仍拦截审批
    if (mode === "auto") {
      if (!allPathsConfined) {
        return null;
      }
      if (isShellToolName(req.toolName) && isHighRiskShellCommand(req.targetSummary)) {
        return null;
      }
      return { decision: "allow", reason: "Auto-allowed within workspace in Auto mode" };
    }

    // 5. Supervised 档：均走交互式审批
    return null;
  }

  /**
   * 发起一次权限检查：先执行 4 档模式策略与会话白名单判定，若需人类确认则挂起审批并广播。
   */
  requestApproval(
    ctx: DaemonRuntimeContext,
    threadId: string,
    turnId: string,
    req: AgentPermissionRequest,
    policyContext?: { effectiveMode?: string; workspaceRoot?: string },
  ): Promise<AgentPermissionOutcome> {
    const immediate = this.evaluatePolicy(
      ctx,
      threadId,
      req,
      policyContext?.effectiveMode,
      policyContext?.workspaceRoot,
    );
    if (immediate) {
      return Promise.resolve(immediate);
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
        ...(req.options && req.options.length > 0 ? { options: [...req.options] } : {}),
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
    optionId?: string | null,
  ): void {
    const waiter = this.waiters.get(approvalId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(approvalId);
    waiter.resolve({
      decision: decision === "allowed" ? "allow" : "deny",
      reason,
      ...(optionId ? { optionId } : {}),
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

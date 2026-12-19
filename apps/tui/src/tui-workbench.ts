/**
 * @fileoverview 状态化 TUI 工作台控制器（`TuiWorkbenchSession`）与本地 CLI 探针。
 *
 * 架构特性：
 * - 通过 `OllieClientSyncStore("tui")` 与 Web/Desktop/Bot 共享同一套事件流与 `afterSeq` 游标；
 * - 支持类 `tmux` 的 `detach()` / `attach()`：脱离期间的后台事件在重新挂载时自动增量追平；
 * - 支持完整会话控制：`/agent`、`/mode`、`/stop`、`/retry`、`/rename`、`/delete`、`/new`、
 *   `/threads`、`/projects`、`/diff [turnSeq]`、`/rollback`、`/apply`、`/commit`、`/merge`、`/allowlist`；
 * - 支持 `[Y]`/`[N]` 单键或 `/approve [--remember]`/`/deny` 响应 Fail-Closed 工具审批，以及本地附件排队提交。
 */
import { randomUUID } from "node:crypto";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import { OllieClientSyncStore } from "@ollie/client";
import {
  normalizeAgentExecutionMode,
  type ApprovalRecord,
  type RpcClientFrame,
  type RpcServerFrame,
  type TurnAttachmentRef,
  type UserQuestionRecord,
} from "@ollie/contracts";
import { parseTuiComposerInput } from "./slash-commands.ts";

/**
 * TUI 会话控制器依赖的最小 RPC 传输抽象，便于生产环境接 WebSocket、测试环境接内存回环。
 */
export interface TuiRpcConnection {
  send(frame: RpcClientFrame): void;
  onFrame(handler: (frame: RpcServerFrame) => void): () => void;
}

/**
 * TUI 主视口模式：对话流（`chat`）或 Git Hidden Refs 差异视图（`diff`）。
 */
export type TuiViewportMode = "chat" | "diff";

/** `submitComposerLine` 的执行回执，便于 Ink 界面向用户展示即时状态提示。 */
export interface TuiComposerResult {
  readonly statusMessage?: string;
  readonly requestAttachFilePath?: string;
}

/**
 * 状态化 TUI 工作台控制器。
 */
export class TuiWorkbenchSession {
  readonly store = new OllieClientSyncStore("tui");
  viewportMode: TuiViewportMode = "chat";
  /** 当前 Diff 视口聚焦的单轮次序号；`null` 表示全会话累计 Diff。 */
  diffTurnSeq: number | null = null;
  showThreadsSidebar = true;
  /** 是否在对话视口展开助手思考流文本（可通过 `Ctrl+R` 切换）。 */
  showThinking = false;
  attached = false;
  /** 通过 `/attach <path>` 预上传、等待随下一条消息提交的附件列表。 */
  pendingAttachments: TurnAttachmentRef[] = [];
  private connection: TuiRpcConnection | null = null;
  private unsubscribe: (() => void) | null = null;

  /**
   * 挂载到 `ollied` RPC 连接并发送基于 `lastSeenSeq` 的增量订阅帧。
   */
  attach(connection: TuiRpcConnection): void {
    this.detach();
    this.connection = connection;
    this.attached = true;
    this.unsubscribe = connection.onFrame((frame) => {
      this.store.applyServerFrame(frame);
    });
    connection.send(this.store.buildSubscribeFrame(`tui-sub-${randomUUID()}`));
  }

  /**
   * 类 `tmux` 干净脱离终端视图：仅取消订阅，不中断后台 `ollied` 及运行中的 Agent 回合。
   */
  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.connection = null;
    this.attached = false;
  }

  /** 将已上传至 `/v2/blobs` 的附件加入待发送队列。 */
  enqueueAttachment(ref: TurnAttachmentRef): void {
    this.pendingAttachments = [...this.pendingAttachments, ref];
  }

  /** 中止当前活跃会话正在运行的回合（发送 `turn.cancel`）。 */
  cancelActiveTurn(reason = "Cancelled by user in TUI", now = new Date().toISOString()): boolean {
    if (!this.connection || !this.attached) return false;
    const activeThreadId = this.store.activeThreadId;
    if (!activeThreadId) return false;
    const activeThread = this.store.threads.get(activeThreadId);
    if (!activeThread?.runningTurnId) return false;
    this.connection.send({
      type: "cmd",
      requestId: `req-${randomUUID()}`,
      envelope: this.store.buildCancelTurnCommand(activeThreadId, activeThread.runningTurnId, reason, {
        now,
      }),
    });
    return true;
  }

  /** 在侧栏会话列表中按偏移量循环切换会话（例如 `-1` 上一个，`+1` 下一个）。 */
  cycleActiveThread(delta: -1 | 1): string | null {
    const list = [...this.store.threads.values()];
    if (list.length === 0) return null;
    const idx = list.findIndex((t) => t.threadId === this.store.activeThreadId);
    const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
    const target = list[nextIdx]!;
    this.store.setActiveThread(target.threadId);
    return target.threadId;
  }

  /**
   * 处理输入栏提交的一行文本。
   */
  submitComposerLine(rawLine: string, now = new Date().toISOString()): TuiComposerResult {
    const action = parseTuiComposerInput(rawLine);
    if (!action) return {};

    if (action.kind === "detach") {
      this.detach();
      return { statusMessage: "Detaching from TUI..." };
    }

    if (action.kind === "toggle_diff") {
      if (action.turnSeq !== null) {
        this.diffTurnSeq = action.turnSeq;
        this.viewportMode = "diff";
        return { statusMessage: `Showing Git diff for Turn #${action.turnSeq}.` };
      }
      this.diffTurnSeq = null;
      this.viewportMode = this.viewportMode === "chat" ? "diff" : "chat";
      return {
        statusMessage: this.viewportMode === "diff" ? "Switched to Git Diff view." : "Switched to Chat view.",
      };
    }

    if (action.kind === "switch_thread") {
      if (action.threadId && this.store.threads.has(action.threadId)) {
        this.store.setActiveThread(action.threadId);
        return { statusMessage: `Switched to thread ${action.threadId}.` };
      }
      this.showThreadsSidebar = !this.showThreadsSidebar;
      return {};
    }

    if (action.kind === "attach_file") {
      return { requestAttachFilePath: action.filePath };
    }

    if (!this.connection || !this.attached) {
      throw new Error("TUI session is currently detached from ollied");
    }

    if (action.kind === "projects") {
      const projects = [...this.store.projects.values()];
      if (!action.projectId) {
        if (projects.length === 0) {
          return { statusMessage: "No projects bound. Start ollie in a Git directory to register one." };
        }
        const summary = projects.map((p) => `${p.projectId} (${p.name})`).join(" · ");
        return { statusMessage: `Projects: ${summary}` };
      }
      const activeThreadId = this.store.activeThreadId;
      if (!activeThreadId) return { statusMessage: "No active thread." };
      const targetProjectId =
        action.projectId === "none" || action.projectId === "scratch" ? null : action.projectId;
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-asg-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.assign_project",
            threadId: activeThreadId,
            projectId: targetProjectId,
          },
        },
      });
      return {
        statusMessage: targetProjectId
          ? `Assigned thread to project ${targetProjectId}.`
          : "Converted thread to Scratch.",
      };
    }

    // `/new [title]`：优先沿用当前激活会话所属项目，其次回落至首个已绑定项目或无项目 Scratch
    if (action.kind === "new_thread") {
      const currentThread = this.store.activeThreadId
        ? this.store.threads.get(this.store.activeThreadId) ?? null
        : null;
      const targetProject =
        (currentThread?.projectId ? this.store.projects.get(currentThread.projectId) ?? null : null) ??
        [...this.store.projects.values()][0] ??
        null;
      const threadId = `th_${randomUUID().slice(0, 8)}`;
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-new-${threadId}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.create",
            threadId,
            projectId: targetProject?.projectId ?? null,
            title: action.title ?? (targetProject ? "New TUI Session" : "Quick Chat"),
            sourceSurface: "tui",
            preferredAgent: targetProject?.defaultAgent ?? "codex",
            preferredModel: targetProject?.defaultModel ?? "default",
          },
        },
      });
      this.store.setActiveThread(threadId);
      return { statusMessage: `Created thread ${threadId}.` };
    }

    const activeThreadId = this.store.activeThreadId;
    if (!activeThreadId) return {};
    const activeThread = this.store.threads.get(activeThreadId);
    if (!activeThread) return {};

    if (action.kind === "cancel_turn") {
      const ok = this.cancelActiveTurn("Cancelled via TUI /stop", now);
      return { statusMessage: ok ? "Cancelling active turn..." : "No active turn is running." };
    }

    if (action.kind === "retry_turn") {
      if (activeThread.runningTurnId) {
        return { statusMessage: "Cannot retry while a turn is running. Use /stop first." };
      }
      const turns = (this.store.turnsByThread.get(activeThreadId) ?? []).filter(
        (t) => t.state !== "discarded",
      );
      const lastTurn = turns[turns.length - 1];
      if (!lastTurn) return { statusMessage: "No previous turn to retry." };
      const turnId = `turn_${randomUUID().slice(0, 8)}`;
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildInputCommand({
          idempotencyKey: `tui-retry-${turnId}`,
          threadId: activeThreadId,
          turnIdForNewTurn: turnId,
          text: lastTurn.promptText,
          agentOverride: lastTurn.agentId,
          modelOverride: lastTurn.modelId,
          ...(lastTurn.reasoningEffort !== undefined
            ? { reasoningEffortOverride: lastTurn.reasoningEffort }
            : {}),
          ...(lastTurn.agentMode !== undefined ? { agentModeOverride: lastTurn.agentMode } : {}),
          ...(lastTurn.attachments && lastTurn.attachments.length > 0
            ? { attachments: lastTurn.attachments }
            : {}),
          now,
        }),
      });
      return { statusMessage: `Retrying Turn #${lastTurn.seq}...` };
    }

    if (action.kind === "rename_thread") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-ren-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.rename",
            threadId: activeThreadId,
            title: action.title,
          },
        },
      });
      return { statusMessage: `Renamed thread to "${action.title}".` };
    }

    if (action.kind === "delete_thread") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-del-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.delete",
            threadId: activeThreadId,
            ...(activeThread.runningTurnId ? { force: true } : {}),
          },
        },
      });
      return { statusMessage: `Deleted thread ${activeThreadId}.` };
    }

    if (action.kind === "switch_mode") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-mode-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.switch_agent",
            threadId: activeThreadId,
            agentId: activeThread.preferredAgent,
            modelId: activeThread.preferredModel,
            ...(activeThread.preferredReasoningEffort !== undefined
              ? { reasoningEffort: activeThread.preferredReasoningEffort }
              : {}),
            agentMode: action.mode,
          },
        },
      });
      return { statusMessage: `Switched agent mode to '${action.mode}'.` };
    }

    if (action.kind === "switch_agent") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-agent-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.switch_agent",
            threadId: activeThreadId,
            agentId: action.agentId,
            modelId: action.modelId ?? activeThread.preferredModel,
            ...(action.reasoningEffort ? { reasoningEffort: action.reasoningEffort } : {}),
          },
        },
      });
      return { statusMessage: `Switched agent to ${action.agentId}.` };
    }

    if (action.kind === "rollback") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-rb-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.rollback_to_turn",
            threadId: activeThreadId,
            targetTurnId: action.targetTurnId,
            reason: "TUI /rollback command",
          },
        },
      });
      return { statusMessage: "Rolling back thread history & worktree..." };
    }

    if (action.kind === "worktree_apply") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildWorktreeApplyToMainCommand({
          idempotencyKey: `tui-wt-apply-${randomUUID()}`,
          threadId: activeThreadId,
          now,
        }),
      });
      return { statusMessage: "Applying worktree patch to main workspace..." };
    }

    if (action.kind === "worktree_commit") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildWorktreeCommitCommand({
          idempotencyKey: `tui-wt-commit-${randomUUID()}`,
          threadId: activeThreadId,
          message: action.message,
          now,
        }),
      });
      return { statusMessage: `Committing worktree changes: "${action.message}"...` };
    }

    if (action.kind === "worktree_merge") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildWorktreeMergeCommand({
          idempotencyKey: `tui-wt-merge-${randomUUID()}`,
          threadId: activeThreadId,
          strategy: action.strategy,
          now,
        }),
      });
      return { statusMessage: `Merging worktree branch (${action.strategy})...` };
    }

    if (action.kind === "allowlist") {
      const existing = activeThread.approvalAllowlist ?? [];
      if (action.op === "list") {
        return {
          statusMessage:
            existing.length > 0
              ? `Session allowlist: ${existing.join(", ")}`
              : "Session allowlist is empty. Use /allowlist add <tool:pattern> or /approve --remember.",
        };
      }
      let nextPatterns = [...existing];
      if (action.op === "clear") {
        nextPatterns = [];
      } else if (action.op === "remove" && action.pattern) {
        nextPatterns = nextPatterns.filter((p) => p !== action.pattern);
      } else if (action.op === "add" && action.pattern) {
        if (!nextPatterns.includes(action.pattern)) nextPatterns.push(action.pattern);
      }
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildUpdateApprovalAllowlistCommand({
          idempotencyKey: `tui-al-${randomUUID()}`,
          threadId: activeThreadId,
          patterns: nextPatterns,
          now,
        }),
      });
      return {
        statusMessage:
          action.op === "clear"
            ? "Cleared session approval allowlist."
            : `Updated session allowlist (${nextPatterns.length} rule(s)).`,
      };
    }

    // `/plan [prompt]`：切入只读 Plan 档；若附带提示词则立即发起规划轮次
    if (action.kind === "plan") {
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-plan-mode-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.switch_agent",
            threadId: activeThreadId,
            agentId: activeThread.preferredAgent,
            modelId: activeThread.preferredModel,
            agentMode: "plan",
          },
        },
      });
      if (action.prompt) {
        const turnId = `turn_${randomUUID().slice(0, 8)}`;
        this.connection.send({
          type: "cmd",
          requestId: `req-${randomUUID()}`,
          envelope: this.store.buildInputCommand({
            idempotencyKey: `tui-plan-in-${turnId}`,
            threadId: activeThreadId,
            turnIdForNewTurn: turnId,
            text: action.prompt,
            agentModeOverride: "plan",
            now,
          }),
        });
      }
      return { statusMessage: "Switched to Plan (read-only) mode." };
    }

    // `/execute`：从 Plan 恢复先前构建模式并立即提交执行指令
    if (action.kind === "execute_plan") {
      const nextMode = normalizeAgentExecutionMode(
        activeThread.previousBuildMode ?? "supervised",
        "supervised",
      );
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: {
          idempotencyKey: `tui-exec-mode-${randomUUID()}`,
          actorUserId: "",
          issuedAt: now,
          command: {
            type: "thread.switch_agent",
            threadId: activeThreadId,
            agentId: activeThread.preferredAgent,
            modelId: activeThread.preferredModel,
            agentMode: nextMode,
          },
        },
      });
      const turnId = `turn_${randomUUID().slice(0, 8)}`;
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildInputCommand({
          idempotencyKey: `tui-exec-in-${turnId}`,
          threadId: activeThreadId,
          turnIdForNewTurn: turnId,
          text: "Proceed and implement the approved plan above.",
          agentModeOverride: nextMode,
          now,
        }),
      });
      return { statusMessage: `Executing plan in '${nextMode}' mode...` };
    }

    // `/worktree commit|merge|apply`
    if (action.kind === "worktree") {
      if (action.action === "commit" && action.message) {
        this.connection.send({
          type: "cmd",
          requestId: `req-${randomUUID()}`,
          envelope: this.store.buildWorktreeCommitCommand({
            idempotencyKey: `tui-wt-cmt-${randomUUID()}`,
            threadId: activeThreadId,
            message: action.message,
            now,
          }),
        });
        return { statusMessage: `Committing worktree changes: "${action.message}"...` };
      }
      if (action.action === "merge") {
        this.connection.send({
          type: "cmd",
          requestId: `req-${randomUUID()}`,
          envelope: this.store.buildWorktreeMergeCommand({
            idempotencyKey: `tui-wt-mrg-${randomUUID()}`,
            threadId: activeThreadId,
            ...(action.strategy ? { strategy: action.strategy } : {}),
            now,
          }),
        });
        return { statusMessage: `Merging worktree branch (${action.strategy ?? "merge"})...` };
      }
      if (action.action === "apply") {
        this.connection.send({
          type: "cmd",
          requestId: `req-${randomUUID()}`,
          envelope: this.store.buildWorktreeApplyToMainCommand({
            idempotencyKey: `tui-wt-apl-${randomUUID()}`,
            threadId: activeThreadId,
            now,
          }),
        });
        return { statusMessage: "Applying worktree patch to main workspace..." };
      }
      return {};
    }

    // `/answer <text>`：回答当前会话挂起的结构化提问
    if (action.kind === "answer_question") {
      const pendingQ = this.getActiveThreadPendingQuestion();
      if (!pendingQ) return { statusMessage: "No pending question found." };
      const firstQ = pendingQ.questions[0];
      if (!firstQ) return {};
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildAnswerQuestionCommand({
          idempotencyKey: `tui-qst-${randomUUID()}`,
          questionRef: pendingQ.shortCode,
          answers: { [firstQ.id]: action.text },
          surface: "tui",
          now,
        }),
      });
      return { statusMessage: `Answered #${pendingQ.shortCode}.` };
    }

    // `/approve` / `/deny`：按短码（或当前会话唯一待审批项）提交审批裁决
    if (action.kind === "approve" || action.kind === "deny") {
      const targetRef = action.shortCode ?? this.getActiveThreadPendingApproval()?.shortCode;
      if (!targetRef) return { statusMessage: "No pending approval found." };
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildApprovalDecisionCommand({
          idempotencyKey: `tui-apr-${randomUUID()}`,
          approvalRef: targetRef,
          threadId: activeThreadId,
          decision: action.kind === "approve" ? "allowed" : "denied",
          surface: "tui",
          ...(action.kind === "approve" && action.rememberForSession
            ? { rememberForSession: true }
            : {}),
          ...(action.kind === "deny" && action.reason ? { reason: action.reason } : {}),
          now,
        }),
      });
      return {
        statusMessage:
          action.kind === "approve"
            ? action.rememberForSession
              ? `Approved #${targetRef} and remembered for session.`
              : `Approved #${targetRef}.`
            : `Denied #${targetRef}.`,
      };
    }

    // 普通文本：由 `buildInputCommand` 自动根据当前会话是否运行中路由为 `turn.submit` 或 `turn.steer`
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    const attachmentsToSend = activeThread.runningTurnId ? [] : [...this.pendingAttachments];
    if (attachmentsToSend.length > 0) {
      this.pendingAttachments = [];
    }
    this.connection.send({
      type: "cmd",
      requestId: `req-${randomUUID()}`,
      envelope: this.store.buildInputCommand({
        idempotencyKey: `tui-in-${turnId}`,
        threadId: activeThreadId,
        turnIdForNewTurn: turnId,
        text: action.text,
        ...(attachmentsToSend.length > 0 ? { attachments: attachmentsToSend } : {}),
        now,
      }),
    });
    return {};
  }

  /**
   * 响应单键 `[Y]`（允许）/`[A]`（允许并记住会话模式）/`[N]`（拒绝）审批热键。
   */
  handleApprovalHotkey(key: "y" | "a" | "n", now = new Date().toISOString()): boolean {
    const pending = this.getActiveThreadPendingApproval();
    if (!pending || !this.connection || !this.attached) return false;
    this.connection.send({
      type: "cmd",
      requestId: `req-${randomUUID()}`,
      envelope: this.store.buildApprovalDecisionCommand({
        idempotencyKey: `tui-key-${randomUUID()}`,
        approvalRef: pending.shortCode,
        threadId: pending.threadId,
        decision: key === "n" ? "denied" : "allowed",
        ...(key === "a" ? { rememberForSession: true } : {}),
        surface: "tui",
        now,
      }),
    });
    return true;
  }

  /** 响应数字键 `1..9` 快速回答当前会话挂起的结构化追问首题选项。 */
  handleQuestionHotkey(optionIndex1Based: number, now = new Date().toISOString()): boolean {
    const pending = this.getActiveThreadPendingQuestion();
    if (!pending || !this.connection || !this.attached) return false;
    const firstQ = pending.questions[0];
    const opt = firstQ?.options[optionIndex1Based - 1];
    if (!firstQ || !opt) return false;
    this.connection.send({
      type: "cmd",
      requestId: `req-${randomUUID()}`,
      envelope: this.store.buildAnswerQuestionCommand({
        idempotencyKey: `tui-qkey-${randomUUID()}`,
        questionRef: pending.shortCode,
        answers: { [firstQ.id]: opt.label },
        surface: "tui",
        now,
      }),
    });
    return true;
  }

  /**
   * 查找当前活跃会话中首条处于 `pending` 状态的待审批记录。
   */
  getActiveThreadPendingApproval(): ApprovalRecord | null {
    const activeThreadId = this.store.activeThreadId;
    if (!activeThreadId) return null;
    for (const apr of this.store.pendingApprovals.values()) {
      if (apr.threadId === activeThreadId && apr.status === "pending") {
        return apr;
      }
    }
    return null;
  }

  /** 查找当前活跃会话中首条待回答的结构化提问记录。 */
  getActiveThreadPendingQuestion(): UserQuestionRecord | null {
    const activeThreadId = this.store.activeThreadId;
    if (!activeThreadId) return null;
    for (const qst of this.store.pendingQuestions.values()) {
      if (qst.threadId === activeThreadId && qst.status === "pending") {
        return qst;
      }
    }
    return null;
  }

  /**
   * 渲染纯文本终端工作台快照（用于非 TTY 降级输出及单元测试断言）。
   */
  renderSnapshot(): string {
    const activeThread = this.store.activeThreadId
      ? this.store.threads.get(this.store.activeThreadId) ?? null
      : null;
    const project = activeThread?.projectId
      ? this.store.projects.get(activeThread.projectId) ?? null
      : null;
    const worktree = activeThread ? this.store.getThreadWorktree(activeThread.threadId) : null;

    const wtTag = worktree ? ` | wt=${worktree.branchName}` : "";
    const execMode = activeThread
      ? normalizeAgentExecutionMode(activeThread.preferredAgentMode, "supervised")
      : "supervised";
    const header = activeThread
      ? `[Ollie TUI] repo=${project?.slug ?? "unbound"}${wtTag} | thread=${activeThread.title} (${activeThread.threadId}) | agent=${activeThread.preferredAgent}/${activeThread.preferredModel}${activeThread.preferredReasoningEffort ? ` (${activeThread.preferredReasoningEffort})` : ""} | exec=${execMode} | mode=${this.viewportMode} | seq=${this.store.lastSeenSeq}`
      : `[Ollie TUI] No active thread | seq=${this.store.lastSeenSeq}`;

    const lines: string[] = [header, "─".repeat(78)];

    if (this.showThreadsSidebar && this.store.threads.size > 0) {
      const threadPills = [...this.store.threads.values()]
        .map((th) => {
          const marker = th.threadId === activeThread?.threadId ? "●" : th.runningTurnId ? "⏳" : "○";
          return `${marker} ${th.title} [${th.preferredAgent}]`;
        })
        .join("  |  ");
      lines.push(`Threads: ${threadPills}`);
      lines.push("─".repeat(78));
    }

    if (activeThread) {
      const turns = this.store.turnsByThread.get(activeThread.threadId) ?? [];
      for (const turn of turns) {
        if (turn.state === "discarded") continue;
        lines.push(`#${turn.seq} User (${turn.agentId}): ${turn.promptText}`);
        for (const steer of turn.steering) {
          lines.push(`   ↳ [Live Steer]: ${steer}`);
        }
        const activities = this.store.toolActivitiesByTurn.get(turn.turnId) ?? turn.toolActivities ?? [];
        for (const act of activities) {
          const badge = act.status === "running" ? "▸" : act.status === "failed" ? "✗" : "✓";
          lines.push(`   ${badge} ${act.toolName}: ${act.summary}`);
        }
        if (turn.thinkingText) {
          const preview = turn.thinkingText.replace(/\s+/g, " ").trim().slice(0, 120);
          lines.push(`   💭 [Thinking]: ${preview}`);
        }
        if (turn.answerText) {
          lines.push(`   Assistant: ${turn.answerText}`);
        } else {
          lines.push(`   [${turn.state}...]`);
        }
      }

      const pending = this.getActiveThreadPendingApproval();
      if (pending) {
        lines.push("─".repeat(78));
        lines.push(
          `⚠️ [待审批 #${pending.shortCode}] ${pending.toolName}: ${pending.targetSummary}  -->  [Y] 允许  [A] 允许并记住  [N] 拒绝`,
        );
      }

      const pendingQ = this.getActiveThreadPendingQuestion();
      if (pendingQ) {
        const q = pendingQ.questions[0];
        lines.push("─".repeat(78));
        lines.push(`❓ [待回答 #${pendingQ.shortCode}] ${q?.question ?? "Agent question"}`);
        q?.options.forEach((opt, idx) => {
          lines.push(`   [${idx + 1}] ${opt.label}${opt.description ? ` — ${opt.description}` : ""}`);
        });
      }
    }

    const composerHint = activeThread?.runningTurnId
      ? "> [运行中可输入插话纠偏 · Esc / /stop 中止 · /diff · /detach]"
      : "> [输入指令，或 /agent · /mode · /new · /diff · /apply · /commit · Ctrl+D 后台挂起]";
    lines.push("─".repeat(78));
    lines.push(composerHint);

    return lines.join("\n");
  }
}

/**
 * 本地 CLI Agent 安装探测结果（供 `ollie doctor` 展示）。
 */
export interface AgentProbeResult {
  readonly agentId: string;
  readonly displayName: string;
  readonly binary: string;
  readonly installedPath: string | null;
}

/**
 * 扫描本地 `PATH` 环境变量，检测全部 5 款内置 CLI Agent 可执行文件是否已安装且具备执行权限。
 */
export async function probeInstalledAgents(
  pathEnv = process.env.PATH ?? "",
): Promise<AgentProbeResult[]> {
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const results: AgentProbeResult[] = [];

  for (const manifest of Object.values(BUILTIN_AGENT_MANIFESTS)) {
    const binary = manifest.command[0]!;
    let foundPath: string | null = null;
    for (const dir of dirs) {
      const candidate = join(dir, binary);
      try {
        await access(candidate, constants.X_OK);
        foundPath = candidate;
        break;
      } catch {
        // 当前 PATH 目录未命中可执行文件，继续探测下一个目录
      }
    }
    results.push({
      agentId: manifest.id,
      displayName: manifest.displayName,
      binary,
      installedPath: foundPath,
    });
  }

  return results;
}

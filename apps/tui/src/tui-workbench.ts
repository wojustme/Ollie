/**
 * @fileoverview 状态化 TUI 工作台控制器（`TuiWorkbenchSession`）与本地 CLI 探针。
 *
 * 架构特性：
 * - 通过 `OllieClientSyncStore("tui")` 与 Web/Desktop/Bot 共享同一套事件流与 `afterSeq` 游标；
 * - 支持类 `tmux` 的 `detach()` / `attach()`：脱离期间的后台事件在重新挂载时自动增量追平；
 * - 支持对话中通过 `/agent` 热切换 5 款 CLI Agent（底层自动触发 Native Resume / Platform Replay）；
 * - 支持 `[Y]`/`[N]` 单键或 `/approve`/`/deny` 斜杠指令响应多端同步的 Fail-Closed 工具审批。
 */
import { randomUUID } from "node:crypto";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import { OllieClientSyncStore } from "@ollie/client";
import type { ApprovalRecord, RpcClientFrame, RpcServerFrame } from "@ollie/contracts";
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

/**
 * 状态化 TUI 工作台控制器。
 *
 * 维护当前连接挂载态、视口切换状态、侧栏显隐与本地游标同步仓库，
 * 将用户输入与热键翻译为标准的 `OllieCommand` RPC 帧发往 `ollied`。
 */
export class TuiWorkbenchSession {
  readonly store = new OllieClientSyncStore("tui");
  viewportMode: TuiViewportMode = "chat";
  showThreadsSidebar = true;
  attached = false;
  private connection: TuiRpcConnection | null = null;
  private unsubscribe: (() => void) | null = null;

  /**
   * 挂载到 `ollied` RPC 连接并发送基于 `lastSeenSeq` 的增量订阅帧。
   * 若先前曾脱离（detach），守护进程将按游标补发期间遗漏的所有事件，实现无损重连。
   */
  attach(connection: TuiRpcConnection): void {
    this.detach();
    this.connection = connection;
    this.attached = true;
    this.unsubscribe = connection.onFrame((frame) => {
      this.store.applyServerFrame(frame);
    });
    // 严格从本地已见游标 `lastSeenSeq` 之后请求增量补发与实时推送
    connection.send(this.store.buildSubscribeFrame(`tui-sub-${randomUUID()}`));
  }

  /**
   * 类 `tmux` 干净脱离终端视图（如 `Ctrl+D` 或 `/detach`）：
   * 仅取消本地订阅并断开前端连接，不会中断 `ollied` 中正在后台执行的 Agent 回合。
   */
  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.connection = null;
    this.attached = false;
  }

  /**
   * 处理输入栏提交的一行文本：
   * 本地视图动作（脱离/切换 Diff/切换侧栏）即时生效；业务指令封装为幂等 RPC 帧发送给 `ollied`。
   */
  submitComposerLine(rawLine: string, now = new Date().toISOString()): void {
    const action = parseTuiComposerInput(rawLine);
    if (!action) return;

    if (action.kind === "detach") {
      this.detach();
      return;
    }

    if (action.kind === "toggle_diff") {
      this.viewportMode = this.viewportMode === "chat" ? "diff" : "chat";
      return;
    }

    if (action.kind === "switch_thread") {
      if (action.threadId && this.store.threads.has(action.threadId)) {
        this.store.activeThreadId = action.threadId;
      } else {
        this.showThreadsSidebar = !this.showThreadsSidebar;
      }
      return;
    }

    if (!this.connection || !this.attached) {
      throw new Error("TUI session is currently detached from ollied");
    }

    // `/new [title]`：在首个绑定项目下（或无项目时作为 Scratch 会话）创建新会话
    if (action.kind === "new_thread") {
      const firstProject = [...this.store.projects.values()][0] ?? null;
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
            projectId: firstProject?.projectId ?? null,
            title: action.title ?? (firstProject ? "New TUI Session" : "Quick Chat"),
            sourceSurface: "tui",
            preferredAgent: firstProject?.defaultAgent ?? "codex",
            preferredModel: firstProject?.defaultModel ?? "default",
          },
        },
      });
      this.store.activeThreadId = threadId;
      return;
    }

    const activeThreadId = this.store.activeThreadId;
    if (!activeThreadId) return;
    const activeThread = this.store.threads.get(activeThreadId);
    if (!activeThread) return;

    // `/agent <id> [model] [effort]`：会话级热切换驱动与模型配置，同步广播至 Web 等其他端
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
      return;
    }

    // `/rollback [turnId]`：触发服务端 Git Hidden Ref 还原与历史 epoch 推进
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
      return;
    }

    // `/approve` / `/deny`：按短码（或当前会话唯一待审批项）提交审批裁决
    if (action.kind === "approve" || action.kind === "deny") {
      const targetRef = action.shortCode ?? this.getActiveThreadPendingApproval()?.shortCode;
      if (!targetRef) return;
      this.connection.send({
        type: "cmd",
        requestId: `req-${randomUUID()}`,
        envelope: this.store.buildApprovalDecisionCommand({
          idempotencyKey: `tui-apr-${randomUUID()}`,
          approvalRef: targetRef,
          decision: action.kind === "approve" ? "allowed" : "denied",
          surface: "tui",
          now,
        }),
      });
      return;
    }

    // 普通文本：由 `buildInputCommand` 自动根据当前会话是否运行中路由为 `turn.submit` 或 `turn.steer`
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    this.connection.send({
      type: "cmd",
      requestId: `req-${randomUUID()}`,
      envelope: this.store.buildInputCommand({
        idempotencyKey: `tui-in-${turnId}`,
        threadId: activeThreadId,
        turnIdForNewTurn: turnId,
        text: action.text,
        now,
      }),
    });
  }

  /**
   * 响应单键 `[Y]`/`[N]` 审批热键：当活跃会话存在待处理审批时立即提交裁决并返回 `true`。
   */
  handleApprovalHotkey(key: "y" | "n", now = new Date().toISOString()): boolean {
    const pending = this.getActiveThreadPendingApproval();
    if (!pending || !this.connection || !this.attached) return false;
    this.connection.send({
      type: "cmd",
      requestId: `req-${randomUUID()}`,
      envelope: this.store.buildApprovalDecisionCommand({
        idempotencyKey: `tui-key-${randomUUID()}`,
        approvalRef: pending.shortCode,
        decision: key === "y" ? "allowed" : "denied",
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

    const header = activeThread
      ? `[Ollie TUI] repo=${project?.slug ?? "unbound"} | thread=${activeThread.title} (${activeThread.threadId}) | agent=${activeThread.preferredAgent}/${activeThread.preferredModel}${activeThread.preferredReasoningEffort ? ` (${activeThread.preferredReasoningEffort})` : ""} | mode=${this.viewportMode} | seq=${this.store.lastSeenSeq}`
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
          `⚠️ [待审批 #${pending.shortCode}] ${pending.toolName}: ${pending.targetSummary}  -->  [Y] 允许  [N] 拒绝`,
        );
      }
    }

    const composerHint = activeThread?.runningTurnId
      ? "> [运行中可随时输入插话纠偏，或 /diff · /detach]"
      : "> [输入指令，或 /agent <id> 切模型 · /new 新建会话 · /diff 看变更 · Ctrl+D 后台挂起]";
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

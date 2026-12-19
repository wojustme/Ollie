import { randomUUID } from "node:crypto";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import { OllieClientSyncStore } from "@ollie/client";
import type { ApprovalRecord, RpcClientFrame, RpcServerFrame } from "@ollie/contracts";
import { parseTuiComposerInput } from "./slash-commands.ts";

export interface TuiRpcConnection {
  send(frame: RpcClientFrame): void;
  onFrame(handler: (frame: RpcServerFrame) => void): () => void;
}

export type TuiViewportMode = "chat" | "diff";

/**
 * Stateful TUI Workbench Controller.
 * Connects to `ollied` over RPC, supports tmux-style `detach()` & `attach()` cursor catch-up,
 * hot-switches across the 5 CLI agents, handles inline `[Y]/[N]` tool approvals,
 * and renders structured terminal frames.
 */
export class TuiWorkbenchSession {
  readonly store = new OllieClientSyncStore("tui");
  viewportMode: TuiViewportMode = "chat";
  showThreadsSidebar = true;
  attached = false;
  private connection: TuiRpcConnection | null = null;
  private unsubscribe: (() => void) | null = null;

  attach(connection: TuiRpcConnection): void {
    this.detach();
    this.connection = connection;
    this.attached = true;
    this.unsubscribe = connection.onFrame((frame) => {
      this.store.applyServerFrame(frame);
    });
    // Request incremental catch-up strictly after `lastSeenSeq`
    connection.send(this.store.buildSubscribeFrame(`tui-sub-${randomUUID()}`));
  }

  /**
   * Detaches the terminal UI cleanly (e.g. `Ctrl+D` or `/detach`) without stopping
   * running background turns inside `ollied`.
   */
  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.connection = null;
    this.attached = false;
  }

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

    if (action.kind === "new_thread") {
      const firstProject = [...this.store.projects.values()][0];
      if (!firstProject) return;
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
            projectId: firstProject.projectId,
            title: action.title ?? "New TUI Session",
            sourceSurface: "tui",
            preferredAgent: firstProject.defaultAgent,
            preferredModel: firstProject.defaultModel,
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

    // Conversational prompt or live mid-run steering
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
   * Renders a clean terminal snapshot of the TUI conversational workbench.
   */
  renderSnapshot(): string {
    const activeThread = this.store.activeThreadId
      ? this.store.threads.get(this.store.activeThreadId) ?? null
      : null;
    const project = activeThread ? this.store.projects.get(activeThread.projectId) ?? null : null;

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

export interface AgentProbeResult {
  readonly agentId: string;
  readonly displayName: string;
  readonly binary: string;
  readonly installedPath: string | null;
}

/**
 * Probes local `PATH` for the built-in CLI Agents (`ollie doctor`).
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
        // continue searching PATH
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

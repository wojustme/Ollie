import type {
  AgentId,
  ApprovalRecord,
  CommandEnvelope,
  DecisionSurface,
  EventEnvelope,
  OllieCommand,
  ProjectRecord,
  RpcClientFrame,
  RpcServerFrame,
  SurfaceKind,
  ThreadRecord,
  TurnRecord,
} from "@ollie/contracts";

/**
 * Isomorphic Client Projection & RPC Sync Store shared 100% across:
 * 1. `@ollie/tui` (Terminal conversational workbench)
 * 2. `@ollie/web` (Local & Team Web workbench)
 * 3. `@ollie/desktop` (Tauri v2 Desktop workbench)
 *
 * Supports tmux-style detach/re-attach via monotonic `afterSeq` cursor catch-up.
 */
export class OllieClientSyncStore {
  private cursorSeq = 0;
  readonly surface: SurfaceKind;
  readonly projects = new Map<string, ProjectRecord>();
  readonly threads = new Map<string, ThreadRecord>();
  readonly turnsByThread = new Map<string, TurnRecord[]>();
  readonly pendingApprovals = new Map<string, ApprovalRecord>();
  activeThreadId: string | null = null;

  constructor(surface: SurfaceKind = "web") {
    this.surface = surface;
  }

  get lastSeenSeq(): number {
    return this.cursorSeq;
  }

  buildSubscribeFrame(requestId: string, scopes: string[] = ["workbench"]): RpcClientFrame {
    return {
      type: "sub",
      requestId,
      afterSeq: this.cursorSeq,
      scopes,
    };
  }

  /**
   * Automatically chooses `turn.steer` if the active thread currently has a running turn,
   * or `turn.submit` to start/enqueue a new turn.
   */
  buildInputCommand(options: {
    idempotencyKey: string;
    actorUserId?: string;
    threadId: string;
    turnIdForNewTurn: string;
    text: string;
    agentOverride?: AgentId;
    modelOverride?: string;
    now?: string;
  }): CommandEnvelope<OllieCommand> {
    const thread = this.threads.get(options.threadId);
    const issuedAt = options.now ?? new Date().toISOString();
    const actorUserId = options.actorUserId ?? "";

    if (thread?.runningTurnId) {
      return {
        idempotencyKey: options.idempotencyKey,
        actorUserId,
        issuedAt,
        command: {
          type: "turn.steer",
          threadId: options.threadId,
          turnId: thread.runningTurnId,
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
    };

    return {
      idempotencyKey: options.idempotencyKey,
      actorUserId,
      issuedAt,
      command: submitCmd,
    };
  }

  buildApprovalDecisionCommand(options: {
    idempotencyKey: string;
    actorUserId?: string;
    approvalRef: string;
    decision: "allowed" | "denied";
    surface: DecisionSurface;
    reason?: string;
    now?: string;
  }): CommandEnvelope<OllieCommand> {
    return {
      idempotencyKey: options.idempotencyKey,
      actorUserId: options.actorUserId ?? "",
      issuedAt: options.now ?? new Date().toISOString(),
      command: {
        type: "approval.decide",
        approvalRef: options.approvalRef,
        decision: options.decision,
        surface: options.surface,
        ...(options.reason ? { reason: options.reason } : {}),
      },
    };
  }

  applyServerFrame(frame: RpcServerFrame): void {
    if (frame.type === "evt") {
      this.applyEvent(frame.envelope);
    } else if (frame.type === "sub_ack") {
      if (frame.currentSeq > this.cursorSeq) {
        this.cursorSeq = frame.currentSeq;
      }
    }
  }

  private applyEvent(envelope: EventEnvelope): void {
    if (envelope.seq <= this.cursorSeq) {
      return;
    }
    this.cursorSeq = envelope.seq;

    const { event, createdAt, actorId } = envelope;
    switch (event.type) {
      case "project.created":
        this.projects.set(event.project.projectId, event.project);
        break;

      case "thread.created":
        this.threads.set(event.thread.threadId, event.thread);
        if (!this.turnsByThread.has(event.thread.threadId)) {
          this.turnsByThread.set(event.thread.threadId, []);
        }
        if (!this.activeThreadId) {
          this.activeThreadId = event.thread.threadId;
        }
        break;

      case "thread.agent_switched": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            preferredAgent: event.agentId,
            preferredModel: event.modelId,
            version: event.version,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "thread.history_rolled_back": {
        const current = this.threads.get(event.threadId);
        if (current) {
          this.threads.set(event.threadId, {
            ...current,
            activeTurnId: event.targetTurnId,
            historyEpoch: event.newHistoryEpoch,
            nativeSessionKey: null,
            nativeSessionRef: null,
            updatedAt: createdAt,
          });
        }
        const turns = this.turnsByThread.get(event.threadId) ?? [];
        const discarded = new Set(event.discardedTurnIds);
        this.turnsByThread.set(
          event.threadId,
          turns.map((t) => (discarded.has(t.turnId) ? { ...t, state: "discarded" } : t)),
        );
        break;
      }

      case "turn.queued": {
        const list = [...(this.turnsByThread.get(event.threadId) ?? [])];
        list.push({
          turnId: event.turnId,
          threadId: event.threadId,
          parentTurnId: event.parentTurnId,
          seq: event.seq,
          state: "queued",
          agentId: event.agentId,
          accountId: null,
          modelId: event.modelId,
          executionMode: "platform_replay",
          promptText: event.promptText,
          steering: [],
          ambientMessages: event.ambientMessages,
          answerText: "",
          preGitRef: null,
          postGitRef: null,
          usage: null,
          failureReason: null,
          createdBy: actorId,
          createdAt,
          startedAt: null,
          completedAt: null,
        });
        this.turnsByThread.set(event.threadId, list);
        const th = this.threads.get(event.threadId);
        if (th) {
          this.threads.set(event.threadId, { ...th, activeTurnId: event.turnId, updatedAt: createdAt });
        }
        break;
      }

      case "turn.started": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "running",
          accountId: event.accountId,
          executionMode: event.executionMode,
          preGitRef: event.preGitRef,
          startedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th) {
          this.threads.set(event.threadId, {
            ...th,
            runningTurnId: event.turnId,
            nativeSessionRef: event.nativeSessionRef,
            nativeSessionKey: event.nativeSessionKey,
            updatedAt: createdAt,
          });
        }
        break;
      }

      case "turn.steered": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          steering: [...turn.steering, event.steeringText],
        }));
        break;
      }

      case "turn.stream_delta": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          answerText: turn.answerText + event.deltaText,
        }));
        break;
      }

      case "turn.approval_requested": {
        this.pendingApprovals.set(event.approval.approvalId, event.approval);
        this.updateTurn(event.approval.threadId, event.approval.turnId, (turn) => ({
          ...turn,
          state: "awaiting_approval",
        }));
        break;
      }

      case "turn.approval_decided": {
        this.pendingApprovals.delete(event.approvalId);
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "running",
        }));
        break;
      }

      case "turn.completed": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "completed",
          answerText: event.answerText,
          postGitRef: event.postGitRef,
          usage: event.usage,
          completedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th && th.runningTurnId === event.turnId) {
          this.threads.set(event.threadId, { ...th, runningTurnId: null, updatedAt: createdAt });
        }
        break;
      }

      case "turn.failed": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "failed",
          failureReason: event.failureReason,
          postGitRef: event.postGitRef,
          completedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th && th.runningTurnId === event.turnId) {
          this.threads.set(event.threadId, { ...th, runningTurnId: null, updatedAt: createdAt });
        }
        break;
      }

      case "turn.cancelled": {
        this.updateTurn(event.threadId, event.turnId, (turn) => ({
          ...turn,
          state: "cancelled",
          failureReason: event.reason,
          completedAt: createdAt,
        }));
        const th = this.threads.get(event.threadId);
        if (th && th.runningTurnId === event.turnId) {
          this.threads.set(event.threadId, { ...th, runningTurnId: null, updatedAt: createdAt });
        }
        break;
      }

      default:
        break;
    }
  }

  private updateTurn(
    threadId: string,
    turnId: string,
    updater: (turn: TurnRecord) => TurnRecord,
  ): void {
    const list = this.turnsByThread.get(threadId);
    if (!list) return;
    this.turnsByThread.set(
      threadId,
      list.map((t) => (t.turnId === turnId ? updater(t) : t)),
    );
  }
}

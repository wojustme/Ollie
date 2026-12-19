import {
  DEFAULT_COMPACTION_POLICY,
  OllieError,
  type ApprovalRecord,
  type EventEnvelope,
  type ProjectRecord,
  type RpcClientFrame,
  type RpcServerFrame,
  type ThreadRecord,
  type TurnRecord,
} from "@ollie/contracts";
import type { ChannelPlugin } from "@ollie/channel-sdk";
import { decideThreadCommand } from "@ollie/core";
import { LOCAL_OWNER_USER_ID, SqliteStateStore } from "@ollie/storage";
import { LocalGitWorkspaceEngine, type WorkspaceEngine } from "@ollie/workspace";
import { BUILTIN_AGENT_MANIFESTS, ByosAccountPool } from "@ollie/agents";

export interface OllieDaemonConfig {
  readonly mode: "local_solo" | "team_server";
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
}

export const DEFAULT_LOCAL_DAEMON_CONFIG: OllieDaemonConfig = {
  mode: "local_solo",
  host: "127.0.0.1",
  port: 3410,
  databasePath: ":memory:",
};

export type EventSubscriber = (envelope: EventEnvelope) => void;

/**
 * Headless `ollied` Daemon Kernel.
 * Simultaneously serves TUI (`apps/tui`), Local Web (`apps/web`), and Desktop (`apps/desktop`)
 * in Phase 1, with pluggable Multi-Bot channels reserved for Phase 2.
 */
export class OllieDaemon {
  readonly config: OllieDaemonConfig;
  readonly store: SqliteStateStore;
  readonly workspace: WorkspaceEngine;
  readonly accountPool: ByosAccountPool;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly turnsByThread = new Map<string, TurnRecord[]>();
  private readonly pendingApprovals = new Map<string, ApprovalRecord>();
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly channelPlugins = new Map<string, ChannelPlugin>();

  constructor(
    config: Partial<OllieDaemonConfig> = {},
    deps?: { workspace?: WorkspaceEngine },
  ) {
    this.config = { ...DEFAULT_LOCAL_DAEMON_CONFIG, ...config };
    this.store = new SqliteStateStore(this.config.databasePath);
    this.workspace = deps?.workspace ?? new LocalGitWorkspaceEngine();
    this.accountPool = new ByosAccountPool();

    if (this.config.mode === "local_solo") {
      this.store.ensureLocalOwner();
    }
  }

  registerChannelPlugin(botId: string, plugin: ChannelPlugin): void {
    this.channelPlugins.set(botId, plugin);
  }

  listSupportedAgents() {
    return Object.values(BUILTIN_AGENT_MANIFESTS);
  }

  subscribe(listener: EventSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  handleRpcFrame(
    frame: RpcClientFrame,
    emitToClient: (serverFrame: RpcServerFrame) => void,
    now = new Date().toISOString(),
  ): void {
    if (frame.type === "ping") {
      emitToClient({ type: "pong", ts: frame.ts });
      return;
    }

    if (frame.type === "sub") {
      const missed = this.store.readEventsAfter(frame.afterSeq);
      for (const envelope of missed) {
        emitToClient({ type: "evt", envelope });
      }
      emitToClient({
        type: "sub_ack",
        requestId: frame.requestId,
        replayedCount: missed.length,
        currentSeq: this.store.getCurrentSeq(),
      });
      return;
    }

    if (frame.type === "qry") {
      if (frame.query.type === "workbench.bootstrap") {
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          lastEventSeq: this.store.getCurrentSeq(),
          data: {
            currentSeq: this.store.getCurrentSeq(),
            projects: [...this.projects.values()],
            recentThreads: [...this.threads.values()],
            pendingApprovals: [...this.pendingApprovals.values()],
            bots: [],
          },
        });
        return;
      }
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: false,
        error: {
          code: "invalid_input",
          message: `Query ${frame.query.type} not yet wired`,
          retryable: false,
        },
      });
      return;
    }

    try {
      const actorUserId = frame.envelope.actorUserId || LOCAL_OWNER_USER_ID;
      const cmd = frame.envelope.command;

      if (cmd.type === "project.create") {
        const project: ProjectRecord = {
          projectId: cmd.projectId,
          slug: cmd.slug,
          name: cmd.name,
          repoRootPath: cmd.repoRootPath,
          worktreePolicy: cmd.worktreePolicy,
          defaultAgent: cmd.defaultAgent,
          defaultModel: cmd.defaultModel,
          approvalPolicy: cmd.approvalPolicy ?? "on_request",
          systemPrompt: cmd.systemPrompt ?? "",
          compaction: { ...DEFAULT_COMPACTION_POLICY, ...cmd.compaction },
          autoClaimPatterns: cmd.autoClaimPatterns ?? [],
          version: 1,
          createdAt: now,
          updatedAt: now,
        };

        const committed = this.store.commitDecision({
          idempotencyKey: frame.envelope.idempotencyKey,
          commandType: cmd.type,
          actorUserId,
          streamScope: `project:${project.projectId}`,
          now,
          events: [{ type: "project.created", project }],
          applyProjections: (db) => {
            db.prepare(
              `INSERT INTO projects (
                project_id, slug, name, repo_root_path, worktree_policy, default_agent, default_model,
                approval_policy, system_prompt, compaction_json, auto_claim_json, version, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              project.projectId,
              project.slug,
              project.name,
              project.repoRootPath,
              project.worktreePolicy,
              project.defaultAgent,
              project.defaultModel,
              project.approvalPolicy,
              project.systemPrompt,
              JSON.stringify(project.compaction),
              JSON.stringify(project.autoClaimPatterns),
              project.version,
              project.createdAt,
              project.updatedAt,
            );
          },
        });

        if (!committed.deduplicated) {
          this.projects.set(project.projectId, project);
          this.broadcast(committed.committedEvents);
        }

        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          data: committed.receipt,
          lastEventSeq: committed.receipt.lastEventSeq,
        });
        return;
      }

      if (
        cmd.type === "thread.create" ||
        cmd.type === "thread.switch_agent" ||
        cmd.type === "thread.rollback_to_turn" ||
        cmd.type === "turn.submit" ||
        cmd.type === "turn.steer" ||
        cmd.type === "approval.decide"
      ) {
        const targetThreadId =
          "threadId" in cmd && cmd.threadId
            ? cmd.threadId
            : [...this.pendingApprovals.values()].find(
                (a) =>
                  cmd.type === "approval.decide" &&
                  (a.approvalId === cmd.approvalRef ||
                    a.shortCode.toUpperCase() === cmd.approvalRef.toUpperCase()),
              )?.threadId ?? "";

        const events = decideThreadCommand(
          {
            thread: this.threads.get(targetThreadId) ?? null,
            turns: this.turnsByThread.get(targetThreadId) ?? [],
            pendingApprovals: [...this.pendingApprovals.values()],
          },
          { ...frame.envelope, actorUserId, issuedAt: now },
        );

        const committed = this.store.commitDecision({
          idempotencyKey: frame.envelope.idempotencyKey,
          commandType: cmd.type,
          actorUserId,
          streamScope: `thread:${targetThreadId}`,
          now,
          events,
          reactorJobs:
            cmd.type === "turn.submit"
              ? [
                  {
                    queueKind: "agent_run",
                    concurrencyKey: `thread:${targetThreadId}`,
                    payload: { threadId: targetThreadId, turnId: cmd.turnId },
                  },
                ]
              : [],
          applyProjections: (db) => {
            if (cmd.type === "thread.create" && events[0]?.type === "thread.created") {
              const { thread } = events[0];
              db.prepare(
                `INSERT INTO threads (
                  thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
                  preferred_agent, preferred_model, history_epoch, native_session_ref, native_session_key,
                  version, created_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                thread.threadId,
                thread.projectId,
                thread.worktreeId,
                thread.title,
                thread.sourceSurface,
                thread.activeTurnId,
                thread.runningTurnId,
                thread.preferredAgent,
                thread.preferredModel,
                thread.historyEpoch,
                thread.nativeSessionRef,
                thread.nativeSessionKey,
                thread.version,
                thread.createdBy,
                thread.createdAt,
                thread.updatedAt,
              );
            }
          },
        });

        if (!committed.deduplicated) {
          this.applyMemoryProjections(events, actorUserId, now);
          this.broadcast(committed.committedEvents);
        }

        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          data: committed.receipt,
          lastEventSeq: committed.receipt.lastEventSeq,
        });
        return;
      }

      if (cmd.type === "turn.request_approval") {
        const approval: ApprovalRecord = {
          approvalId: cmd.approvalId,
          shortCode: cmd.shortCode,
          threadId: cmd.threadId,
          turnId: cmd.turnId,
          toolName: cmd.toolName,
          targetSummary: cmd.targetSummary,
          riskDetail: cmd.riskDetail,
          status: "pending",
          decidedBy: null,
          decisionSurface: null,
          decisionReason: null,
          expiresAt: cmd.expiresAt,
          createdAt: now,
          decidedAt: null,
        };
        const committed = this.store.commitDecision({
          idempotencyKey: frame.envelope.idempotencyKey,
          commandType: cmd.type,
          actorUserId,
          streamScope: `thread:${cmd.threadId}`,
          now,
          events: [{ type: "turn.approval_requested", approval }],
        });
        if (!committed.deduplicated) {
          this.pendingApprovals.set(approval.approvalId, approval);
          this.broadcast(committed.committedEvents);
        }
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          data: committed.receipt,
          lastEventSeq: committed.receipt.lastEventSeq,
        });
        return;
      }

      throw new OllieError("invalid_input", `Command ${cmd.type} handler pending`);
    } catch (err) {
      const ollieErr =
        err instanceof OllieError
          ? err
          : new OllieError("internal_error", err instanceof Error ? err.message : String(err));
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: false,
        error: {
          code: ollieErr.code,
          message: ollieErr.message,
          retryable: ollieErr.retryable,
        },
      });
    }
  }

  private applyMemoryProjections(
    events: readonly EventEnvelope["event"][],
    actorId: string,
    now: string,
  ): void {
    for (const ev of events) {
      switch (ev.type) {
        case "thread.created":
          this.threads.set(ev.thread.threadId, ev.thread);
          this.turnsByThread.set(ev.thread.threadId, []);
          break;
        case "thread.agent_switched": {
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.threads.set(ev.threadId, {
              ...th,
              preferredAgent: ev.agentId,
              preferredModel: ev.modelId,
              version: ev.version,
              updatedAt: now,
            });
          }
          break;
        }
        case "thread.history_rolled_back": {
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.threads.set(ev.threadId, {
              ...th,
              activeTurnId: ev.targetTurnId,
              historyEpoch: ev.newHistoryEpoch,
              nativeSessionKey: null,
              nativeSessionRef: null,
              updatedAt: now,
            });
          }
          break;
        }
        case "turn.queued": {
          const list = [...(this.turnsByThread.get(ev.threadId) ?? [])];
          list.push({
            turnId: ev.turnId,
            threadId: ev.threadId,
            parentTurnId: ev.parentTurnId,
            seq: ev.seq,
            state: "queued",
            agentId: ev.agentId,
            accountId: null,
            modelId: ev.modelId,
            executionMode: "platform_replay",
            promptText: ev.promptText,
            steering: [],
            ambientMessages: ev.ambientMessages,
            answerText: "",
            preGitRef: null,
            postGitRef: null,
            usage: null,
            failureReason: null,
            createdBy: actorId,
            createdAt: now,
            startedAt: null,
            completedAt: null,
          });
          this.turnsByThread.set(ev.threadId, list);
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.threads.set(ev.threadId, { ...th, activeTurnId: ev.turnId, updatedAt: now });
          }
          break;
        }
        case "turn.approval_decided":
          this.pendingApprovals.delete(ev.approvalId);
          break;
        default:
          break;
      }
    }
  }

  private broadcast(envelopes: readonly EventEnvelope[]): void {
    for (const env of envelopes) {
      for (const sub of this.subscribers) sub(env);
    }
  }

  close(): void {
    this.store.close();
  }
}

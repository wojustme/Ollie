import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentDriver,
  AgentPermissionOutcome,
  AgentPermissionRequest,
  AgentRuntimeEvent,
} from "@ollie/agent-sdk";
import {
  BUILTIN_AGENT_MANIFESTS,
  ByosAccountPool,
  createDefaultDriverRegistry,
} from "@ollie/agents";
import type { ChannelPlugin } from "@ollie/channel-sdk";
import {
  DEFAULT_COMPACTION_POLICY,
  OllieError,
  type AgentId,
  type ApprovalRecord,
  type CompactionCheckpointRecord,
  type EventEnvelope,
  type ProjectRecord,
  type ReactorJobRecord,
  type RpcClientFrame,
  type RpcServerFrame,
  type ThreadDetailView,
  type ThreadDiffView,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnRecord,
  type WorktreeRecord,
} from "@ollie/contracts";
import { decideThreadCommand, planTurnContext } from "@ollie/core";
import { LOCAL_OWNER_USER_ID, SqliteStateStore } from "@ollie/storage";
import { LocalGitWorkspaceEngine, type WorkspaceEngine } from "@ollie/workspace";
import { resolveOllieHome } from "./home.ts";

export {
  ensureOllieHomeLayout,
  readContentBlob,
  readRuntimeMeta,
  removeRuntimeMeta,
  resolveOllieHome,
  storeContentBlob,
  writeRuntimeMeta,
  type DaemonRuntimeMeta,
  type OllieHomeLayout,
} from "./home.ts";
export { OllieHttpServer, type OllieHttpServerOptions } from "./server.ts";

export interface OllieDaemonConfig {
  readonly mode: "local_solo" | "team_server";
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly homeDir?: string;
  readonly autoStartReactor?: boolean;
  readonly approvalTimeoutMs?: number;
}

export const DEFAULT_LOCAL_DAEMON_CONFIG: OllieDaemonConfig = {
  mode: "local_solo",
  host: "127.0.0.1",
  port: 3410,
  databasePath: ":memory:",
  autoStartReactor: false,
  approvalTimeoutMs: 5 * 60 * 1000,
};

export type EventSubscriber = (envelope: EventEnvelope) => void;

interface PendingApprovalWaiter {
  resolve: (outcome: AgentPermissionOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnExecution {
  driver: AgentDriver;
  sessionRef: string;
}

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
  readonly drivers: Map<AgentId, AgentDriver>;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly worktrees = new Map<string, WorktreeRecord>();
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly turnsByThread = new Map<string, TurnRecord[]>();
  private readonly footprintsByTurn = new Map<string, TurnArtifactFootprint>();
  private readonly pendingApprovals = new Map<string, ApprovalRecord>();
  private readonly checkpointsByThread = new Map<string, CompactionCheckpointRecord[]>();
  private readonly channelPlugins = new Map<string, ChannelPlugin>();
  private readonly approvalWaiters = new Map<string, PendingApprovalWaiter>();
  private readonly activeTurnExecutions = new Map<string, ActiveTurnExecution>();
  private readonly workerId = `ollied-${randomUUID().slice(0, 8)}`;
  private approvalSeq = 100;
  private reactorRunning = false;
  private reactorTimer: ReturnType<typeof setInterval> | null = null;
  private readonly inflightJobs = new Set<Promise<void>>();

  constructor(
    config: Partial<OllieDaemonConfig> = {},
    deps?: {
      workspace?: WorkspaceEngine;
      drivers?: Map<AgentId, AgentDriver>;
    },
  ) {
    this.config = { ...DEFAULT_LOCAL_DAEMON_CONFIG, ...config };
    this.store = new SqliteStateStore(this.config.databasePath);
    this.workspace = deps?.workspace ?? new LocalGitWorkspaceEngine();
    this.accountPool = new ByosAccountPool();
    this.drivers = deps?.drivers ?? createDefaultDriverRegistry();

    if (this.config.mode === "local_solo") {
      this.store.ensureLocalOwner();
    }

    this.hydrateFromStorage();
    this.recoverInterruptedRuns();

    if (this.config.autoStartReactor) {
      this.startReactor();
    }
  }

  private hydrateFromStorage(): void {
    for (const project of this.store.listProjects()) {
      this.projects.set(project.projectId, project);
    }
    for (const wt of this.store.listWorktrees()) {
      this.worktrees.set(wt.worktreeId, wt);
    }
    for (const thread of this.store.listThreads()) {
      this.threads.set(thread.threadId, thread);
      this.turnsByThread.set(thread.threadId, []);
    }
    for (const turn of this.store.listAllTurns()) {
      const list = this.turnsByThread.get(turn.threadId) ?? [];
      list.push(turn);
      this.turnsByThread.set(turn.threadId, list);
    }
    for (const fp of this.store.listAllFootprints()) {
      this.footprintsByTurn.set(fp.turnId, fp);
    }
    for (const apr of this.store.listPendingApprovals()) {
      this.pendingApprovals.set(apr.approvalId, apr);
      const numeric = Number.parseInt(apr.shortCode.replace(/^A/i, ""), 10);
      if (Number.isFinite(numeric) && numeric >= this.approvalSeq) {
        this.approvalSeq = numeric + 1;
      }
    }
    for (const ckpt of this.store.listActiveCheckpoints()) {
      const list = this.checkpointsByThread.get(ckpt.threadId) ?? [];
      list.push(ckpt);
      this.checkpointsByThread.set(ckpt.threadId, list);
    }
  }

  /**
   * Startup crash fencing: any previously leased reactor jobs or running turns without live
   * child processes are marked failed so queues never deadlock after restart.
   */
  private recoverInterruptedRuns(now = new Date().toISOString()): void {
    this.store.recoverStaleLeasedJobs(now, true);
    for (const thread of this.threads.values()) {
      if (!thread.runningTurnId) continue;
      const turnId = thread.runningTurnId;
      this.dispatchInternalCommand(
        {
          type: "turn.fail",
          threadId: thread.threadId,
          turnId,
          failureReason: "Daemon restarted while turn was executing; retry to resume",
        },
        `recover-${turnId}-${randomUUID().slice(0, 8)}`,
        now,
      );
    }
  }

  registerDriver(driver: AgentDriver): void {
    this.drivers.set(driver.manifest.id, driver);
  }

  registerChannelPlugin(botId: string, plugin: ChannelPlugin): void {
    this.channelPlugins.set(botId, plugin);
  }

  listSupportedAgents() {
    return Object.values(BUILTIN_AGENT_MANIFESTS);
  }

  getHealthSummary() {
    let runningTurns = 0;
    for (const th of this.threads.values()) {
      if (th.runningTurnId) runningTurns += 1;
    }
    return {
      status: "ok" as const,
      mode: this.config.mode,
      currentSeq: this.store.getCurrentSeq(),
      projectsCount: this.projects.size,
      threadsCount: this.threads.size,
      worktreesCount: this.worktrees.size,
      runningTurns,
      pendingApprovals: this.pendingApprovals.size,
      reactorRunning: this.reactorRunning,
      supportedAgents: Object.keys(BUILTIN_AGENT_MANIFESTS),
    };
  }

  subscribe(listener: EventSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  // ---------------------------------------------------------------------------
  // Reactor Worker Loop (Queue-Backed Async Execution)
  // ---------------------------------------------------------------------------

  startReactor(pollIntervalMs = 250): void {
    if (this.reactorRunning) return;
    this.reactorRunning = true;
    this.reactorTimer = setInterval(() => {
      void this.pumpReactor();
    }, pollIntervalMs);
    this.reactorTimer.unref();
    void this.pumpReactor();
  }

  stopReactor(): void {
    this.reactorRunning = false;
    if (this.reactorTimer) {
      clearInterval(this.reactorTimer);
      this.reactorTimer = null;
    }
  }

  /**
   * Claims and runs up to `maxBatch` pending `agent_run` jobs.
   * Useful both for the background loop and deterministic integration tests.
   */
  async pumpReactor(maxBatch = 4): Promise<number> {
    let launched = 0;
    for (let i = 0; i < maxBatch; i++) {
      const job = this.store.leaseNextReactorJob("agent_run", this.workerId, 15_000);
      if (!job) break;
      launched += 1;
      const runPromise = this.executeAgentRunJob(job).finally(() => {
        this.inflightJobs.delete(runPromise);
        if (this.reactorRunning) {
          setImmediate(() => void this.pumpReactor(1));
        }
      });
      this.inflightJobs.add(runPromise);
    }
    return launched;
  }

  async waitForIdle(): Promise<void> {
    while (this.inflightJobs.size > 0) {
      await Promise.allSettled([...this.inflightJobs]);
    }
  }

  private async resolveWorkspacePath(project: ProjectRecord, thread: ThreadRecord): Promise<string> {
    if (thread.worktreeId) {
      const existing = this.worktrees.get(thread.worktreeId);
      if (existing) {
        return existing.path;
      }
    }

    if (project.worktreePolicy === "shared_in_place") {
      return project.repoRootPath;
    }

    const isGit = await this.workspace.isGitRepository(project.repoRootPath);
    if (!isGit) {
      return project.repoRootPath;
    }

    const layout = resolveOllieHome(this.config.homeDir);
    const shortId = thread.threadId.replace(/^th_/, "").slice(0, 12);
    const projectWorktreeParent = join(layout.worktreesDir, project.slug);
    const worktreePath = join(projectWorktreeParent, shortId);
    const branchName = `ollie/${shortId}`;

    try {
      await mkdir(projectWorktreeParent, { recursive: true });
      const { headCommitSha } = await this.workspace.createIsolatedWorktree({
        repoRootPath: project.repoRootPath,
        worktreePath,
        branchName,
      });
      const now = new Date().toISOString();
      const wtRecord: WorktreeRecord = {
        worktreeId: `wt_${shortId}`,
        projectId: project.projectId,
        threadId: thread.threadId,
        path: worktreePath,
        branchName,
        baseCommitSha: headCommitSha,
        headCommitSha,
        dirtyFiles: 0,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      this.worktrees.set(wtRecord.worktreeId, wtRecord);
      this.store.upsertWorktree(wtRecord);
      const updatedThread: ThreadRecord = { ...thread, worktreeId: wtRecord.worktreeId, updatedAt: now };
      this.threads.set(thread.threadId, updatedThread);
      this.store.upsertThread(updatedThread);
      return worktreePath;
    } catch {
      // Fallback to in-place repo root if worktree branch already exists or cannot be created
      return project.repoRootPath;
    }
  }

  private async executeAgentRunJob(job: ReactorJobRecord): Promise<void> {
    const threadId = String(job.payload.threadId ?? "");
    const turnId = String(job.payload.turnId ?? "");
    const thread = this.threads.get(threadId);
    const turns = this.turnsByThread.get(threadId) ?? [];
    const turn = turns.find((t) => t.turnId === turnId);
    const project = thread ? this.projects.get(thread.projectId) : undefined;

    if (!thread || !turn || !project) {
      this.store.failReactorJob(job.jobId, `Missing thread/turn/project for ${threadId}/${turnId}`);
      return;
    }

    if (turn.state !== "queued") {
      this.store.completeReactorJob(job.jobId);
      return;
    }

    const heartbeat = setInterval(() => {
      this.store.renewReactorLease(job.jobId, this.workerId, 15_000);
    }, 5_000);
    heartbeat.unref();

    try {
      const driver = this.drivers.get(turn.agentId);
      if (!driver) {
        this.dispatchInternalCommand(
          {
            type: "turn.fail",
            threadId,
            turnId,
            failureReason: `No registered CLI driver for agent '${turn.agentId}'`,
          },
          `fail-nodriver-${turnId}`,
        );
        this.store.completeReactorJob(job.jobId);
        return;
      }

      const workspacePath = await this.resolveWorkspacePath(project, thread);
      const latestThread = this.threads.get(threadId) ?? thread;
      const isGitRepo = await this.workspace.isGitRepository(workspacePath);
      let preGitRef: string | null = null;
      if (isGitRepo) {
        try {
          const preSnap = await this.workspace.captureHiddenSnapshot({
            workspacePath,
            threadId,
            turnSeq: turn.seq,
            phase: "pre",
          });
          preGitRef = preSnap.refName;
        } catch {
          preGitRef = null;
        }
      }

      // Sticky BYOS account selection (prefers previous turn's account for KV cache hit)
      const previousTurn = [...turns]
        .reverse()
        .find((t) => t.turnId !== turnId && t.state === "completed" && t.agentId === turn.agentId);
      let selectedAccount = this.accountPool.selectAccount(
        turn.agentId,
        previousTurn?.accountId ?? null,
      );

      // Up to 2 attempts if a BYOS account hits 429 rate-limit and another healthy account exists
      for (let attempt = 0; attempt < 2; attempt++) {
        const currentThread = this.threads.get(threadId) ?? latestThread;
        const completedAncestors = (this.turnsByThread.get(threadId) ?? []).filter(
          (t) => t.turnId !== turnId && (t.state === "completed" || t.state === "failed"),
        );
        const footprintsRecord: Record<string, TurnArtifactFootprint> = {};
        for (const anc of completedAncestors) {
          const fp = this.footprintsByTurn.get(anc.turnId);
          if (fp) footprintsRecord[anc.turnId] = fp;
        }
        const activeCheckpoint =
          (this.checkpointsByThread.get(threadId) ?? []).find(
            (c) => c.status === "active" && c.historyEpoch === currentThread.historyEpoch,
          ) ?? null;

        const plan = planTurnContext({
          thread: currentThread,
          agentSupportsResume: driver.manifest.capabilities.resume,
          targetAgentId: turn.agentId,
          targetAccountId: selectedAccount?.accountId ?? null,
          workspaceScope: currentThread.worktreeId ?? workspacePath,
          systemPolicyText: project.systemPrompt,
          compactionPolicy: project.compaction,
          completedAncestors,
          footprints: footprintsRecord,
          activeCheckpoint,
        });

        const sessionRef = await driver.ensureSession(
          plan.mode === "native_resume" ? currentThread.nativeSessionRef : null,
          {
            threadId,
            projectId: project.projectId,
            workspaceRoot: workspacePath,
            ...(selectedAccount ? { account: selectedAccount } : {}),
            modelId: turn.modelId,
            purpose: "coding",
          },
        );

        if (attempt === 0) {
          this.dispatchInternalCommand(
            {
              type: "turn.mark_started",
              threadId,
              turnId,
              accountId: selectedAccount?.accountId ?? null,
              executionMode: plan.mode,
              nativeSessionRef: sessionRef,
              nativeSessionKey: plan.expectedSessionKey,
              preGitRef,
            },
            `start-${turnId}`,
          );
        }

        this.activeTurnExecutions.set(turnId, { driver, sessionRef });

        const filesRead = new Set<string>();
        const commandsRun: { command: string; exitCode: number }[] = [];
        let streamRevision = 0;
        let resolvedSessionRef = sessionRef;

        const outcome = await driver.runTurn(
          sessionRef,
          {
            turnId,
            promptText: turn.promptText,
            modelId: turn.modelId,
            ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
            ...(turn.agentMode ? { agentMode: turn.agentMode } : {}),
          },
          plan.blocks,
          {
            emit: async (ev: AgentRuntimeEvent) => {
              if (ev.type === "session.ready") {
                resolvedSessionRef = ev.nativeSessionRef;
                const th = this.threads.get(threadId);
                if (th) {
                  const updated = { ...th, nativeSessionRef: resolvedSessionRef };
                  this.threads.set(threadId, updated);
                  this.store.upsertThread(updated);
                }
              } else if (ev.type === "text.delta") {
                streamRevision += 1;
                const now = new Date().toISOString();
                const envelope = this.store.appendEphemeralEvent({
                  streamScope: `thread:${threadId}`,
                  actorId: LOCAL_OWNER_USER_ID,
                  causationKey: `stream-${turnId}`,
                  now,
                  event: {
                    type: "turn.stream_delta",
                    turnId,
                    threadId,
                    deltaText: ev.delta,
                    revision: streamRevision,
                  },
                });
                this.applyMemoryProjections([envelope.event], LOCAL_OWNER_USER_ID, now);
                this.broadcast([envelope]);
              } else if (ev.type === "tool.completed") {
                for (const file of ev.filesRead ?? []) {
                  filesRead.add(file);
                }
                if (ev.commandRun) {
                  commandsRun.push(ev.commandRun);
                }
              }
            },
            requestPermission: async (req: AgentPermissionRequest) => {
              return this.requestTurnApproval(threadId, turnId, req);
            },
          },
        );

        this.activeTurnExecutions.delete(turnId);

        if (outcome.status === "rate_limited" && selectedAccount) {
          const resetAt =
            outcome.rateLimitResetAt ?? new Date(Date.now() + 15 * 60 * 1000).toISOString();
          this.accountPool.markRateLimited(selectedAccount.accountId, resetAt);
          const nextAccount = this.accountPool.selectAccount(turn.agentId, null);
          if (nextAccount && nextAccount.accountId !== selectedAccount.accountId && attempt === 0) {
            selectedAccount = nextAccount;
            continue;
          }
        }

        let postGitRef: string | null = null;
        let filesChanged: { path: string; insertions: number; deletions: number }[] = [];
        if (isGitRepo) {
          try {
            const postSnap = await this.workspace.captureHiddenSnapshot({
              workspacePath,
              threadId,
              turnSeq: turn.seq,
              phase: "post",
            });
            postGitRef = postSnap.refName;
            if (preGitRef) {
              const diffs = await this.workspace.diffRefs({
                workspacePath,
                fromRef: preGitRef,
                toRef: postGitRef,
              });
              filesChanged = diffs.map((d) => ({
                path: d.path,
                insertions: d.insertions,
                deletions: d.deletions,
              }));
            }
          } catch {
            postGitRef = null;
          }
        }

        if (outcome.status === "completed") {
          const footprint: TurnArtifactFootprint = {
            turnId,
            filesRead: [...filesRead].slice(0, 16),
            filesChanged,
            commandsRun: commandsRun.slice(0, 8),
            summaryLine: `agent=${turn.agentId} changed=${filesChanged.length} read=${filesRead.size} cmds=${commandsRun.length}`,
          };
          this.dispatchInternalCommand(
            {
              type: "turn.complete",
              threadId,
              turnId,
              answerText: outcome.answerText,
              postGitRef,
              usage: outcome.usage,
              footprint,
            },
            `complete-${turnId}`,
          );
        } else if (outcome.status === "cancelled") {
          this.dispatchInternalCommand(
            {
              type: "turn.cancel",
              threadId,
              turnId,
              reason: outcome.failureReason ?? "Turn cancelled",
            },
            `cancel-${turnId}`,
          );
        } else {
          this.dispatchInternalCommand(
            {
              type: "turn.fail",
              threadId,
              turnId,
              failureReason: outcome.failureReason ?? "Agent execution failed",
              postGitRef,
            },
            `fail-${turnId}`,
          );
        }

        this.store.completeReactorJob(job.jobId);
        return;
      }
    } catch (error) {
      this.activeTurnExecutions.delete(turnId);
      const message = error instanceof Error ? error.message : String(error);
      this.dispatchInternalCommand(
        {
          type: "turn.fail",
          threadId,
          turnId,
          failureReason: message,
        },
        `fail-exc-${turnId}`,
      );
      this.store.failReactorJob(job.jobId, message);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private requestTurnApproval(
    threadId: string,
    turnId: string,
    req: AgentPermissionRequest,
  ): Promise<AgentPermissionOutcome> {
    const approvalId = `apr_${randomUUID().slice(0, 10)}`;
    const shortCode = `A${this.approvalSeq++}`;
    const timeoutMs = this.config.approvalTimeoutMs ?? 5 * 60 * 1000;
    const expiresAt = req.expiresAt ?? new Date(Date.now() + timeoutMs).toISOString();

    this.dispatchInternalCommand(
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
        this.approvalWaiters.delete(approvalId);
        this.pendingApprovals.delete(approvalId);
        resolve({ decision: "deny", reason: "Approval request expired (fail-closed)" });
      }, timeoutMs);
      timer.unref();
      this.approvalWaiters.set(approvalId, { resolve, timer });
    });
  }

  private dispatchInternalCommand(
    command: Parameters<typeof decideThreadCommand>[1]["command"],
    idempotencyKey: string,
    now = new Date().toISOString(),
  ): void {
    this.handleRpcFrame(
      {
        type: "cmd",
        requestId: `internal-${idempotencyKey}`,
        envelope: {
          idempotencyKey,
          actorUserId: LOCAL_OWNER_USER_ID,
          issuedAt: now,
          command,
        },
      },
      () => {},
      now,
    );
  }

  // ---------------------------------------------------------------------------
  // RPC Frame Router (Commands, Queries, Cursor Subscriptions)
  // ---------------------------------------------------------------------------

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
      this.handleQueryFrame(frame, emitToClient);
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
            this.store.upsertProject(project, db);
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
        cmd.type === "turn.mark_started" ||
        cmd.type === "turn.request_approval" ||
        cmd.type === "approval.decide" ||
        cmd.type === "turn.complete" ||
        cmd.type === "turn.fail" ||
        cmd.type === "turn.cancel"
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
            this.persistEventProjections(events, actorUserId, now, db);
          },
        });

        if (!committed.deduplicated) {
          this.applyMemoryProjections(events, actorUserId, now);
          this.broadcast(committed.committedEvents);
          this.triggerPostCommitSideEffects(events);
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

  private handleQueryFrame(
    frame: Extract<RpcClientFrame, { type: "qry" }>,
    emitToClient: (serverFrame: RpcServerFrame) => void,
  ): void {
    const currentSeq = this.store.getCurrentSeq();
    const { query } = frame;

    if (query.type === "workbench.bootstrap") {
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        lastEventSeq: currentSeq,
        data: {
          currentSeq,
          projects: [...this.projects.values()],
          recentThreads: [...this.threads.values()],
          pendingApprovals: [...this.pendingApprovals.values()],
          bots: [],
        },
      });
      return;
    }

    if (query.type === "thread.get") {
      const thread = this.threads.get(query.threadId);
      if (!thread) {
        emitToClient({
          type: "res",
          requestId: frame.requestId,
          ok: false,
          error: { code: "not_found", message: `Thread ${query.threadId} not found`, retryable: false },
        });
        return;
      }
      const turns = this.turnsByThread.get(query.threadId) ?? [];
      const footprints: Record<string, TurnArtifactFootprint> = {};
      for (const t of turns) {
        const fp = this.footprintsByTurn.get(t.turnId);
        if (fp) footprints[t.turnId] = fp;
      }
      const pendingApprovals = [...this.pendingApprovals.values()].filter(
        (a) => a.threadId === query.threadId && a.status === "pending",
      );
      const detail: ThreadDetailView = { thread, turns, footprints, pendingApprovals };
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        lastEventSeq: currentSeq,
        data: detail,
      });
      return;
    }

    if (query.type === "approvals.list_pending") {
      const list = [...this.pendingApprovals.values()].filter((apr) => {
        if (apr.status !== "pending") return false;
        if (!query.projectId) return true;
        return this.threads.get(apr.threadId)?.projectId === query.projectId;
      });
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        lastEventSeq: currentSeq,
        data: list,
      });
      return;
    }

    if (query.type === "bots.list") {
      emitToClient({
        type: "res",
        requestId: frame.requestId,
        ok: true,
        lastEventSeq: currentSeq,
        data: [],
      });
      return;
    }

    if (query.type === "thread.diff") {
      void this.resolveThreadDiffQuery(query.threadId, query.turnSeq)
        .then((diffView) => {
          emitToClient({
            type: "res",
            requestId: frame.requestId,
            ok: true,
            lastEventSeq: this.store.getCurrentSeq(),
            data: diffView,
          });
        })
        .catch((err) => {
          emitToClient({
            type: "res",
            requestId: frame.requestId,
            ok: false,
            error: {
              code: err instanceof OllieError ? err.code : "internal_error",
              message: err instanceof Error ? err.message : String(err),
              retryable: false,
            },
          });
        });
      return;
    }

    emitToClient({
      type: "res",
      requestId: frame.requestId,
      ok: false,
      error: {
        code: "invalid_input",
        message: `Unsupported query type`,
        retryable: false,
      },
    });
  }

  private async resolveThreadDiffQuery(
    threadId: string,
    turnSeq?: number,
  ): Promise<ThreadDiffView> {
    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new OllieError("not_found", `Thread ${threadId} not found`);
    }
    const project = this.projects.get(thread.projectId);
    if (!project) {
      throw new OllieError("not_found", `Project ${thread.projectId} not found`);
    }

    const worktree = thread.worktreeId ? this.worktrees.get(thread.worktreeId) : null;
    const workspacePath = worktree?.path ?? project.repoRootPath;
    const turns = (this.turnsByThread.get(threadId) ?? []).filter((t) => t.state !== "discarded");

    let fromRef: string | null = null;
    let toRef: string | null = null;

    if (turnSeq !== undefined) {
      const target = turns.find((t) => t.seq === turnSeq);
      fromRef = target?.preGitRef ?? null;
      toRef = target?.postGitRef ?? null;
    } else {
      const firstWithPre = turns.find((t) => t.preGitRef);
      const lastWithPost = [...turns].reverse().find((t) => t.postGitRef);
      fromRef = firstWithPre?.preGitRef ?? worktree?.baseCommitSha ?? null;
      toRef = lastWithPost?.postGitRef ?? null;
    }

    if (!fromRef || !toRef) {
      return {
        threadId,
        fromRef: fromRef ?? "",
        toRef: toRef ?? "",
        files: [],
      };
    }

    const files = await this.workspace.diffRefs({ workspacePath, fromRef, toRef });
    return {
      threadId,
      fromRef,
      toRef,
      files: [...files],
    };
  }

  private triggerPostCommitSideEffects(events: readonly EventEnvelope["event"][]): void {
    for (const ev of events) {
      if (ev.type === "turn.queued" && this.reactorRunning) {
        setImmediate(() => void this.pumpReactor());
      } else if (ev.type === "turn.steered") {
        const active = this.activeTurnExecutions.get(ev.turnId);
        if (active && active.driver.manifest.capabilities.steer && active.driver.steer) {
          void active.driver.steer(active.sessionRef, ev.steeringText);
        }
      } else if (ev.type === "turn.cancelled") {
        const active = this.activeTurnExecutions.get(ev.turnId);
        if (active) {
          void active.driver.abort(active.sessionRef);
        }
      } else if (ev.type === "turn.approval_decided") {
        const waiter = this.approvalWaiters.get(ev.approvalId);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.approvalWaiters.delete(ev.approvalId);
          waiter.resolve({
            decision: ev.decision === "allowed" ? "allow" : "deny",
            reason: ev.reason ?? `Decided via ${ev.surface} by ${ev.decidedBy}`,
          });
        }
      } else if (ev.type === "thread.history_rolled_back") {
        // Restore git working tree if target turn (or first discarded turn) had a hidden snapshot ref
        const thread = this.threads.get(ev.threadId);
        const project = thread ? this.projects.get(thread.projectId) : null;
        if (thread && project) {
          const turns = this.turnsByThread.get(ev.threadId) ?? [];
          const targetTurn = ev.targetTurnId
            ? turns.find((t) => t.turnId === ev.targetTurnId)
            : null;
          const firstTurn = turns[0];
          const targetRef = targetTurn?.postGitRef ?? firstTurn?.preGitRef ?? null;
          if (targetRef) {
            const worktree = thread.worktreeId ? this.worktrees.get(thread.worktreeId) : null;
            const workspacePath = worktree?.path ?? project.repoRootPath;
            void this.workspace
              .rollbackToRef({ workspacePath, targetRef })
              .catch(() => {
                // Non-git directory or ref missing — history epoch rollback still succeeded
              });
          }
        }
      }
    }
  }

  private persistEventProjections(
    events: readonly EventEnvelope["event"][],
    actorId: string,
    now: string,
    db: SqliteStateStore["db"],
  ): void {
    for (const ev of events) {
      switch (ev.type) {
        case "thread.created":
          this.store.upsertThread(ev.thread, db);
          break;
        case "thread.agent_switched": {
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.store.upsertThread(
              {
                ...th,
                preferredAgent: ev.agentId,
                preferredModel: ev.modelId,
                ...(ev.reasoningEffort !== undefined
                  ? { preferredReasoningEffort: ev.reasoningEffort }
                  : {}),
                ...(ev.agentMode !== undefined ? { preferredAgentMode: ev.agentMode } : {}),
                version: ev.version,
                updatedAt: now,
              },
              db,
            );
          }
          break;
        }
        case "thread.history_rolled_back": {
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.store.upsertThread(
              {
                ...th,
                activeTurnId: ev.targetTurnId,
                historyEpoch: ev.newHistoryEpoch,
                nativeSessionKey: null,
                nativeSessionRef: null,
                updatedAt: now,
              },
              db,
            );
          }
          const turns = this.turnsByThread.get(ev.threadId) ?? [];
          const discarded = new Set(ev.discardedTurnIds);
          for (const t of turns) {
            if (discarded.has(t.turnId)) {
              this.store.upsertTurn({ ...t, state: "discarded" }, db);
            }
          }
          break;
        }
        case "turn.queued": {
          const newTurn: TurnRecord = {
            turnId: ev.turnId,
            threadId: ev.threadId,
            parentTurnId: ev.parentTurnId,
            seq: ev.seq,
            state: "queued",
            agentId: ev.agentId,
            accountId: null,
            modelId: ev.modelId,
            ...(ev.reasoningEffort !== undefined
              ? { reasoningEffort: ev.reasoningEffort }
              : {}),
            ...(ev.agentMode !== undefined ? { agentMode: ev.agentMode } : {}),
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
          };
          this.store.upsertTurn(newTurn, db);
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.store.upsertThread({ ...th, activeTurnId: ev.turnId, updatedAt: now }, db);
          }
          break;
        }
        case "turn.started": {
          const turn = (this.turnsByThread.get(ev.threadId) ?? []).find((t) => t.turnId === ev.turnId);
          if (turn) {
            this.store.upsertTurn(
              {
                ...turn,
                state: "running",
                accountId: ev.accountId,
                executionMode: ev.executionMode,
                preGitRef: ev.preGitRef,
                startedAt: now,
              },
              db,
            );
          }
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.store.upsertThread(
              {
                ...th,
                runningTurnId: ev.turnId,
                nativeSessionRef: ev.nativeSessionRef,
                nativeSessionKey: ev.nativeSessionKey,
                updatedAt: now,
              },
              db,
            );
          }
          break;
        }
        case "turn.steered": {
          const turn = (this.turnsByThread.get(ev.threadId) ?? []).find((t) => t.turnId === ev.turnId);
          if (turn) {
            this.store.upsertTurn({ ...turn, steering: [...turn.steering, ev.steeringText] }, db);
          }
          break;
        }
        case "turn.approval_requested": {
          this.store.upsertApproval(ev.approval, db);
          const turn = (this.turnsByThread.get(ev.approval.threadId) ?? []).find(
            (t) => t.turnId === ev.approval.turnId,
          );
          if (turn) {
            this.store.upsertTurn({ ...turn, state: "awaiting_approval" }, db);
          }
          break;
        }
        case "turn.approval_decided": {
          const apr = this.pendingApprovals.get(ev.approvalId);
          if (apr) {
            this.store.upsertApproval(
              {
                ...apr,
                status: ev.decision,
                decidedBy: ev.decidedBy,
                decisionSurface: ev.surface,
                decisionReason: ev.reason,
                decidedAt: now,
              },
              db,
            );
          }
          const turn = (this.turnsByThread.get(ev.threadId) ?? []).find((t) => t.turnId === ev.turnId);
          if (turn) {
            this.store.upsertTurn({ ...turn, state: "running" }, db);
          }
          break;
        }
        case "turn.completed": {
          const turn = (this.turnsByThread.get(ev.threadId) ?? []).find((t) => t.turnId === ev.turnId);
          if (turn) {
            this.store.upsertTurn(
              {
                ...turn,
                state: "completed",
                answerText: ev.answerText,
                postGitRef: ev.postGitRef,
                usage: ev.usage,
                completedAt: now,
              },
              db,
            );
          }
          if (ev.footprint) {
            this.store.upsertFootprint(ev.footprint, db);
          }
          const th = this.threads.get(ev.threadId);
          if (th && th.runningTurnId === ev.turnId) {
            this.store.upsertThread({ ...th, runningTurnId: null, updatedAt: now }, db);
          }
          break;
        }
        case "turn.failed": {
          const turn = (this.turnsByThread.get(ev.threadId) ?? []).find((t) => t.turnId === ev.turnId);
          if (turn) {
            this.store.upsertTurn(
              {
                ...turn,
                state: "failed",
                failureReason: ev.failureReason,
                postGitRef: ev.postGitRef,
                completedAt: now,
              },
              db,
            );
          }
          const th = this.threads.get(ev.threadId);
          if (th && th.runningTurnId === ev.turnId) {
            this.store.upsertThread({ ...th, runningTurnId: null, updatedAt: now }, db);
          }
          break;
        }
        case "turn.cancelled": {
          const turn = (this.turnsByThread.get(ev.threadId) ?? []).find((t) => t.turnId === ev.turnId);
          if (turn) {
            this.store.upsertTurn(
              {
                ...turn,
                state: "cancelled",
                failureReason: ev.reason,
                completedAt: now,
              },
              db,
            );
          }
          const th = this.threads.get(ev.threadId);
          if (th && th.runningTurnId === ev.turnId) {
            this.store.upsertThread({ ...th, runningTurnId: null, updatedAt: now }, db);
          }
          break;
        }
        default:
          break;
      }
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
              ...(ev.reasoningEffort !== undefined
                ? { preferredReasoningEffort: ev.reasoningEffort }
                : {}),
              ...(ev.agentMode !== undefined ? { preferredAgentMode: ev.agentMode } : {}),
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
          const turns = this.turnsByThread.get(ev.threadId) ?? [];
          const discarded = new Set(ev.discardedTurnIds);
          this.turnsByThread.set(
            ev.threadId,
            turns.map((t) => (discarded.has(t.turnId) ? { ...t, state: "discarded" } : t)),
          );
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
            ...(ev.reasoningEffort !== undefined
              ? { reasoningEffort: ev.reasoningEffort }
              : {}),
            ...(ev.agentMode !== undefined ? { agentMode: ev.agentMode } : {}),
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
        case "turn.started": {
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            state: "running",
            accountId: ev.accountId,
            executionMode: ev.executionMode,
            preGitRef: ev.preGitRef,
            startedAt: now,
          }));
          const th = this.threads.get(ev.threadId);
          if (th) {
            this.threads.set(ev.threadId, {
              ...th,
              runningTurnId: ev.turnId,
              nativeSessionRef: ev.nativeSessionRef,
              nativeSessionKey: ev.nativeSessionKey,
              updatedAt: now,
            });
          }
          break;
        }
        case "turn.steered": {
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            steering: [...turn.steering, ev.steeringText],
          }));
          break;
        }
        case "turn.stream_delta": {
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            answerText: turn.answerText + ev.deltaText,
          }));
          break;
        }
        case "turn.approval_requested": {
          this.pendingApprovals.set(ev.approval.approvalId, ev.approval);
          this.updateMemoryTurn(ev.approval.threadId, ev.approval.turnId, (turn) => ({
            ...turn,
            state: "awaiting_approval",
          }));
          break;
        }
        case "turn.approval_decided": {
          this.pendingApprovals.delete(ev.approvalId);
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            state: "running",
          }));
          break;
        }
        case "turn.completed": {
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            state: "completed",
            answerText: ev.answerText,
            postGitRef: ev.postGitRef,
            usage: ev.usage,
            completedAt: now,
          }));
          if (ev.footprint) {
            this.footprintsByTurn.set(ev.turnId, ev.footprint);
          }
          const th = this.threads.get(ev.threadId);
          if (th && th.runningTurnId === ev.turnId) {
            this.threads.set(ev.threadId, { ...th, runningTurnId: null, updatedAt: now });
          }
          break;
        }
        case "turn.failed": {
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            state: "failed",
            failureReason: ev.failureReason,
            postGitRef: ev.postGitRef,
            completedAt: now,
          }));
          const th = this.threads.get(ev.threadId);
          if (th && th.runningTurnId === ev.turnId) {
            this.threads.set(ev.threadId, { ...th, runningTurnId: null, updatedAt: now });
          }
          break;
        }
        case "turn.cancelled": {
          this.updateMemoryTurn(ev.threadId, ev.turnId, (turn) => ({
            ...turn,
            state: "cancelled",
            failureReason: ev.reason,
            completedAt: now,
          }));
          const th = this.threads.get(ev.threadId);
          if (th && th.runningTurnId === ev.turnId) {
            this.threads.set(ev.threadId, { ...th, runningTurnId: null, updatedAt: now });
          }
          break;
        }
        default:
          break;
      }
    }
  }

  private updateMemoryTurn(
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

  private broadcast(envelopes: readonly EventEnvelope[]): void {
    for (const env of envelopes) {
      for (const sub of this.subscribers) sub(env);
    }
  }

  close(): void {
    this.stopReactor();
    for (const waiter of this.approvalWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ decision: "deny", reason: "Daemon shutting down (fail-closed)" });
    }
    this.approvalWaiters.clear();
    for (const driver of this.drivers.values()) {
      void driver.shutdown?.();
    }
    this.store.close();
  }
}

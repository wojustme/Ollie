/**
 * @fileoverview `OllieDaemon` 顶层无头守护进程宿主编排器。
 *
 * 架构定位（对应 `docs/01-architecture-overview.md` 宿主机状态唯一归属原则）：
 * - `OllieDaemon` 是宿主机唯一的状态持有者与单写协调器，同时服务于 TUI (`apps/tui`)、
 *   Local Web (`apps/web`)、Tauri v2 Desktop (`apps/desktop`) 及 Phase 2 多 Bot 通道插件。
 * - 本模块负责组合并托管全部子域模块：SQLite 事件存储、Git 工作区引擎、BYOS 账号池、
 *   5 类 CLI 驱动注册表、审批门闸 (`ApprovalGate`)、RPC 路由器 (`rpc-handler`)、
 *   回合执行器 (`agent-runner`) 与 Cold L1 压缩器 (`compaction-worker`)。
 * - 启动阶段强制执行崩溃围栏（`recoverInterruptedRuns`），回收上次进程异常退出时遗留的
 *   已租约 Reactor 任务与孤儿运行中回合，确保重启后队列永不死锁。
 */

import { randomUUID } from "node:crypto";
import type { AgentDriver } from "@ollie/agent-sdk";
import {
  BUILTIN_AGENT_MANIFESTS,
  ByosAccountPool,
  createCustomAgentDriver,
  createDefaultDriverRegistry,
} from "@ollie/agents";
import type { ChannelPlugin } from "@ollie/channel-sdk";
import type {
  AgentId,
  CustomAgentConfig,
  EventEnvelope,
  OllieCommand,
  RpcClientFrame,
  RpcServerFrame,
} from "@ollie/contracts";
import { LOCAL_OWNER_USER_ID, SqliteStateStore } from "@ollie/storage";
import { LocalGitWorkspaceEngine, type WorkspaceEngine } from "@ollie/workspace";
import { resolveOllieHome } from "../home.ts";
import {
  handleMcpJsonRpcRequest,
  McpSessionTokenRegistry,
  type McpSessionScope,
} from "../mcp/mcp-gateway.ts";
import { executeAgentRunJob } from "./agent-runner.ts";
import { ApprovalGate } from "./approval-gate.ts";
import { executeCompactionJob } from "./compaction-worker.ts";
import { enqueueStartupGitGcJobs, executeGitSnapshotJob } from "./git-gc-worker.ts";
import { hydrateStateFromStorage } from "./projections.ts";
import { QuestionGate } from "./question-gate.ts";
import { handleRpcFrame } from "./rpc-handler.ts";
import { executeTitleGenJob } from "./title-worker.ts";
import {
  createEmptyDaemonState,
  DEFAULT_LOCAL_DAEMON_CONFIG,
  type DaemonRuntimeContext,
  type DaemonState,
  type EventSubscriber,
  type OllieDaemonConfig,
} from "./types.ts";

/**
 * Headless `ollied` 守护进程核心宿主类。
 */
export class OllieDaemon {
  readonly config: OllieDaemonConfig;
  readonly blobsDir: string;
  readonly store: SqliteStateStore;
  readonly workspace: WorkspaceEngine;
  readonly accountPool: ByosAccountPool;
  readonly drivers: Map<AgentId, AgentDriver>;

  private readonly subscribers = new Set<EventSubscriber>();
  private readonly state: DaemonState = createEmptyDaemonState();
  private readonly approvalGate = new ApprovalGate();
  private readonly questionGate = new QuestionGate();
  private readonly mcpTokens = new McpSessionTokenRegistry();
  private mcpBaseUrl: string | null = null;
  private readonly workerId = `ollied-${randomUUID().slice(0, 8)}`;
  private readonly inflightJobs = new Set<Promise<void>>();
  private readonly runtimeCtx: DaemonRuntimeContext;
  private reactorRunning = false;
  private reactorTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(
    config: Partial<OllieDaemonConfig> = {},
    deps?: {
      workspace?: WorkspaceEngine;
      drivers?: Map<AgentId, AgentDriver>;
    },
  ) {
    this.config = { ...DEFAULT_LOCAL_DAEMON_CONFIG, ...config };
    this.blobsDir = this.config.blobsDir ?? resolveOllieHome(this.config.homeDir).blobsDir;
    this.store = new SqliteStateStore(this.config.databasePath);
    this.workspace = deps?.workspace ?? new LocalGitWorkspaceEngine();
    this.accountPool = new ByosAccountPool();
    this.drivers =
      deps?.drivers ??
      createDefaultDriverRegistry({
        ...(this.config.poolIdleTimeoutMs !== undefined
          ? { idleTimeoutMs: this.config.poolIdleTimeoutMs }
          : {}),
        ...(this.config.poolSilenceTimeoutMs !== undefined
          ? { silenceTimeoutMs: this.config.poolSilenceTimeoutMs }
          : {}),
      });

    this.runtimeCtx = {
      config: this.config,
      blobsDir: this.blobsDir,
      workerId: this.workerId,
      store: this.store,
      workspace: this.workspace,
      accountPool: this.accountPool,
      drivers: this.drivers,
      state: this.state,
      isClosed: () => this.closed,
      isReactorRunning: () => this.reactorRunning,
      scheduleReactorPump: () => {
        setImmediate(() => void this.pumpReactor());
      },
      broadcast: (envelopes) => this.broadcast(envelopes),
      dispatchInternalCommand: (command, idempotencyKey, now) =>
        this.dispatchInternalCommand(command, idempotencyKey, now),
      abortActiveTurnExecution: (turnId) => this.abortActiveTurnExecution(turnId),
      abortActiveTurnExecutionsForThread: (threadId) =>
        this.abortActiveTurnExecutionsForThread(threadId),
      getMcpBaseUrl: () => this.mcpBaseUrl,
      issueMcpSessionToken: (scope) => this.mcpTokens.issue(scope),
      revokeMcpSessionToken: (token) => this.mcpTokens.revoke(token),
      registerCustomAgentDriver: (cfg) => this.registerCustomAgentDriver(cfg),
      unregisterCustomAgentDriver: (agentId) => this.unregisterCustomAgentDriver(agentId),
    };

    if (this.config.mode === "local_solo") {
      this.store.ensureLocalOwner();
    }

    const hydratedSeqs = hydrateStateFromStorage(
      this.store,
      this.state,
      100,
      this.accountPool,
    );
    this.approvalGate.setNextShortCodeSeq(hydratedSeqs.nextApprovalSeq);
    this.questionGate.setNextShortCodeSeq(hydratedSeqs.nextQuestionSeq);

    // 注册配置文件与 SQLite 中持久化的自定义本地 ACP / Stdio Agent
    for (const cfg of this.config.customAgents ?? []) {
      if (!this.state.customAgents.has(cfg.agentId)) {
        this.state.customAgents.set(cfg.agentId, cfg);
      }
    }
    for (const cfg of this.state.customAgents.values()) {
      this.registerCustomAgentDriver(cfg);
    }

    // 使用上次会话被动学到的模型目录预热各 Agent 驱动缓存
    for (const cached of this.store.listAgentModelCatalogs()) {
      const driver = this.drivers.get(cached.agentId);
      if (driver?.setCachedModels && cached.models.length > 0) {
        driver.setCachedModels(cached.models);
      }
    }

    this.recoverInterruptedRuns();
    enqueueStartupGitGcJobs(this.runtimeCtx);

    if (this.config.autoStartReactor) {
      this.startReactor();
    }
  }

  /**
   * 启动崩溃围栏（Startup Crash Fencing）：
   * 将重启前遗留的已租约任务及失去宿主机子进程的运行中回合统一标记失败，确保重启后用户可一键重试且队列不死锁。
   */
  private recoverInterruptedRuns(now = new Date().toISOString()): void {
    this.store.recoverStaleLeasedJobs(now, true);
    for (const thread of this.state.threads.values()) {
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

  /** 注册或替换指定 Agent ID 对应的 CLI 驱动实现（常用于插件扩展或集成测试注入 Stub） */
  registerDriver(driver: AgentDriver): void {
    this.drivers.set(driver.manifest.id, driver);
  }

  /** 注册 Phase 2 多 Bot 通道插件（飞书 / 钉钉 / 企业微信） */
  registerChannelPlugin(botId: string, plugin: ChannelPlugin): void {
    this.state.channelPlugins.set(botId, plugin);
  }

  /** 设置本机回环 MCP 服务基地址（由 `OllieHttpServer.listen()` 注入） */
  setMcpBaseUrl(baseUrl: string | null): void {
    this.mcpBaseUrl = baseUrl;
  }

  /** 校验短期会话 Bearer 令牌并返回对应 MCP 作用域 */
  verifyMcpToken(token: string | null | undefined): McpSessionScope | null {
    return this.mcpTokens.verify(token);
  }

  /** 处理来自 `POST /v2/mcp` 的单条 MCP JSON-RPC 2.0 请求 */
  async handleMcpRequest(scope: McpSessionScope, body: unknown): Promise<Record<string, unknown> | null> {
    return handleMcpJsonRpcRequest(this.runtimeCtx, scope, body);
  }

  private registerCustomAgentDriver(cfg: CustomAgentConfig): void {
    try {
      const driver = createCustomAgentDriver(cfg, {
        ...(this.config.poolIdleTimeoutMs !== undefined
          ? { idleTimeoutMs: this.config.poolIdleTimeoutMs }
          : {}),
        ...(this.config.poolSilenceTimeoutMs !== undefined
          ? { silenceTimeoutMs: this.config.poolSilenceTimeoutMs }
          : {}),
      });
      if (cfg.models && cfg.models.length > 0) {
        driver.setCachedModels(
          cfg.models.map((m, idx) => ({
            id: m.id,
            displayName: m.displayName,
            contextWindow: m.contextWindow ?? null,
            ...(idx === 0 || m.id === cfg.defaultModel ? { isDefault: true } : {}),
          })),
        );
      }
      this.drivers.set(driver.manifest.id, driver);
    } catch {
      // 忽略无效自定义 Agent 配置，避免影响内置 Agent 启动
    }
  }

  private unregisterCustomAgentDriver(agentId: string): void {
    const driver = this.drivers.get(agentId);
    if (driver?.manifest.custom) {
      void driver.shutdown?.();
      this.drivers.delete(agentId);
    }
  }

  /** 返回当前支持的全部 CLI Agent 清单列表（内置 + 自定义） */
  listSupportedAgents() {
    return [...this.drivers.values()].map((d) => d.manifest);
  }

  /** 返回 `/healthz` 健康检查与全局运行指标快照 */
  getHealthSummary() {
    let runningTurns = 0;
    for (const th of this.state.threads.values()) {
      if (th.runningTurnId) runningTurns += 1;
    }
    return {
      status: "ok" as const,
      mode: this.config.mode,
      currentSeq: this.store.getCurrentSeq(),
      projectsCount: this.state.projects.size,
      threadsCount: this.state.threads.size,
      worktreesCount: this.state.worktrees.size,
      accountsCount: this.state.accounts.size,
      runningTurns,
      pendingApprovals: this.state.pendingApprovals.size,
      pendingQuestions: this.state.pendingQuestions.size,
      customAgentsCount: this.state.customAgents.size,
      reactorRunning: this.reactorRunning,
      supportedAgents: [...this.drivers.keys()],
    };
  }

  /** 订阅守护进程实时事件流，返回取消订阅函数 */
  subscribe(listener: EventSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  // ---------------------------------------------------------------------------
  // Reactor 异步任务循环（Queue-Backed Async Execution）
  // ---------------------------------------------------------------------------

  /** 启动周期性 Reactor 轮询（同时配合提交后事件立即唤醒，兼具低延迟与兜底能力） */
  startReactor(pollIntervalMs = 250): void {
    if (this.reactorRunning) return;
    this.reactorRunning = true;
    this.reactorTimer = setInterval(() => {
      void this.pumpReactor();
    }, pollIntervalMs);
    this.reactorTimer.unref();
    void this.pumpReactor();
  }

  /** 停止周期性 Reactor 轮询（不强制中断已启动的在途任务，直至 `close()`） */
  stopReactor(): void {
    this.reactorRunning = false;
    if (this.reactorTimer) {
      clearInterval(this.reactorTimer);
      this.reactorTimer = null;
    }
  }

  /**
   * 批量租约并派发最多 `maxBatch` 条待执行的 `agent_run`、`title_gen`、`git_snapshot` 或 `compaction` 任务。
   * 优先调度交互响应敏感的 `agent_run` 与首轮语义命名 `title_gen`，空闲时再执行后台 `git_snapshot` 与 `compaction`；同时便于测试确定性驱动。
   */
  async pumpReactor(maxBatch = 4): Promise<number> {
    if (this.closed) return 0;
    let launched = 0;
    for (let i = 0; i < maxBatch; i++) {
      const job =
        this.store.leaseNextReactorJob("agent_run", this.workerId, 15_000) ??
        this.store.leaseNextReactorJob("title_gen", this.workerId, 15_000) ??
        this.store.leaseNextReactorJob("git_snapshot", this.workerId, 15_000) ??
        this.store.leaseNextReactorJob("compaction", this.workerId, 15_000);
      if (!job) break;
      launched += 1;
      const runPromise = (
        job.queueKind === "compaction"
          ? executeCompactionJob(this.runtimeCtx, job)
          : job.queueKind === "title_gen"
            ? executeTitleGenJob(this.runtimeCtx, job)
            : job.queueKind === "git_snapshot"
              ? executeGitSnapshotJob(this.runtimeCtx, job)
              : executeAgentRunJob(this.runtimeCtx, this.approvalGate, this.questionGate, job)
      ).finally(() => {
        this.inflightJobs.delete(runPromise);
        if (this.reactorRunning && !this.closed) {
          setImmediate(() => void this.pumpReactor(1));
        }
      });
      this.inflightJobs.add(runPromise);
    }
    return launched;
  }

  /** 等待当前所有已派发的在途 Reactor 任务执行完毕 */
  async waitForIdle(): Promise<void> {
    while (this.inflightJobs.size > 0) {
      await Promise.allSettled([...this.inflightJobs]);
    }
  }

  /** 处理单条来自客户端的 RPC 帧（命令、查询、游标订阅或心跳） */
  handleRpcFrame(
    frame: RpcClientFrame,
    emitToClient: (serverFrame: RpcServerFrame) => void,
    now = new Date().toISOString(),
  ): void {
    handleRpcFrame(this.runtimeCtx, this.approvalGate, this.questionGate, frame, emitToClient, now);
  }

  private dispatchInternalCommand(
    command: OllieCommand,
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

  private abortActiveTurnExecution(turnId: string): void {
    const active = this.state.activeTurnExecutions.get(turnId);
    if (!active) return;
    this.state.activeTurnExecutions.delete(turnId);
    void active.driver.abort(active.sessionRef).catch(() => {});
  }

  private abortActiveTurnExecutionsForThread(threadId: string): void {
    for (const [turnId, active] of this.state.activeTurnExecutions) {
      if (active.threadId === threadId) {
        this.abortActiveTurnExecution(turnId);
      }
    }
  }

  private broadcast(envelopes: readonly EventEnvelope[]): void {
    for (const env of envelopes) {
      for (const sub of this.subscribers) {
        sub(env);
      }
    }
  }

  /**
   * 优雅关停守护进程：停止 Reactor、按 Fail-Closed 原则拒绝全部挂起审批、释放 CLI 驱动并关闭 SQLite。
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopReactor();
    this.approvalGate.shutdownAll();
    this.questionGate.shutdownAll();
    this.mcpTokens.clear();
    for (const driver of this.drivers.values()) {
      void driver.shutdown?.();
    }
    this.store.close();
  }
}

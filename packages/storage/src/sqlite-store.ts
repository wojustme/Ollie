/**
 * @fileoverview `SqliteStateStore` 聚合门面类（单写事件存储、读模型投影与 Reactor 队列）。
 *
 * 架构定位（参见 `docs/02-storage-and-event-engine.md`）：
 * - 持有唯一的 `node:sqlite` `DatabaseSync` 实例，在构造时立即应用 WAL / 外键 PRAGMA 调优并执行幂等迁移；
 * - 将具体 SQL 读写职责清晰委托给 `repositories/` 下各领域仓储模块，对外保持统一、稳定的门面 API，
 *   所有投影写方法均支持可选 `db` 参数以便无缝参与 `commitDecision` 的单写原子事务。
 */

import { DatabaseSync } from "node:sqlite";
import type {
  AgentAccountRecord,
  AgentAccountStatus,
  AgentId,
  ApprovalRecord,
  CompactionCheckpointRecord,
  CustomAgentConfig,
  DomainEvent,
  EventEnvelope,
  ProjectRecord,
  ReactorJobRecord,
  ReactorJobStatus,
  ReactorQueueKind,
  ThreadRecord,
  ThreadSearchHit,
  TurnArtifactFootprint,
  TurnRecord,
  UserQuestionRecord,
  UserRecord,
  WorktreeRecord,
} from "@ollie/contracts";
import {
  deleteAccount,
  getAccount,
  listAccounts,
  updateAccountStatus,
  upsertAccount,
} from "./repositories/account-repo.ts";
import {
  deleteCustomAgent,
  listAgentModelCatalogs,
  listCustomAgents,
  upsertAgentModelCatalog,
  upsertCustomAgent,
  type CachedModelCatalogRecord,
} from "./repositories/custom-agent-repo.ts";
import {
  appendEphemeralEvent,
  commitDecision,
  ensureLocalOwner,
  getCurrentSeq,
  pruneTurnEphemeralEvents,
  readEventsAfter,
  type AtomicDecisionCommitResult,
  type AtomicDecisionInput,
  type ReactorJobDraft,
} from "./repositories/event-store.ts";
import {
  deleteProject,
  listProjects,
  listWorktrees,
  upsertProject,
  upsertWorktree,
} from "./repositories/project-repo.ts";
import {
  completeReactorJob,
  enqueueReactorJob,
  failReactorJob,
  leaseNextReactorJob,
  listReactorJobs,
  recoverStaleLeasedJobs,
  renewReactorLease,
} from "./repositories/reactor-queue.ts";
import {
  deleteThread,
  listThreads,
  searchThreads,
  upsertThread,
} from "./repositories/thread-repo.ts";
import {
  listActiveCheckpoints,
  listAllFootprints,
  listAllTurns,
  listPendingApprovals,
  listPendingQuestions,
  listTurnsByThread,
  supersedeCheckpoints,
  upsertApproval,
  upsertCheckpoint,
  upsertFootprint,
  upsertQuestion,
  upsertTurn,
} from "./repositories/turn-repo.ts";
import { configureSqlitePragmas } from "./schema/baseline.ts";
import { migrateSqliteSchema } from "./schema/migrations.ts";

/**
 * 基于 Node 26 内置 `node:sqlite`（WAL 模式）的单写事件存储、读模型投影与 Reactor 任务底座。
 */
export class SqliteStateStore {
  /** 底层 SQLite 同步连接实例（供单写事务投影回调与集成测试校验使用）。 */
  readonly db: DatabaseSync;
  private closed = false;

  constructor(databasePath = ":memory:") {
    this.db = new DatabaseSync(databasePath);
    configureSqlitePragmas(this.db);
    migrateSqliteSchema(this.db);
  }

  // ---------------------------------------------------------------------------
  // 身份播种、事件账本与单写原子事务
  // ---------------------------------------------------------------------------

  /** 确保本地单机默认所有者账号存在（免配置开箱即用）。 */
  ensureLocalOwner(now = new Date().toISOString()): UserRecord {
    return ensureLocalOwner(this.db, now);
  }

  /** 获取当前事件日志最大全局单调递增序号。 */
  getCurrentSeq(): number {
    return getCurrentSeq(this.db);
  }

  /** 在单个 `BEGIN IMMEDIATE` 事务中原子提交事件、读模型投影、Reactor 任务与幂等回执。 */
  commitDecision(input: AtomicDecisionInput): AtomicDecisionCommitResult {
    return commitDecision(this.db, input);
  }

  /** 追加高频实时流式事件（不写幂等回执表，但分配有序 `seq` 以参与断线补推）。 */
  appendEphemeralEvent(input: {
    streamScope: string;
    actorId: string;
    causationKey: string;
    now: string;
    event: DomainEvent;
  }): EventEnvelope {
    return appendEphemeralEvent(this.db, input);
  }

  /** 读取 `seq > afterSeq` 的增量事件，支撑 WebSocket 重连零丢失对账。 */
  readEventsAfter(afterSeq: number, limit = 500): EventEnvelope[] {
    return readEventsAfter(this.db, afterSeq, limit);
  }

  /** 清理已完成/失败/取消轮次的临时流式增量事件行，防止撑爆重连窗口。 */
  pruneTurnEphemeralEvents(turnId: string, db: DatabaseSync = this.db): number {
    return pruneTurnEphemeralEvents(db, turnId);
  }

  // ---------------------------------------------------------------------------
  // 项目与 Git Worktree 投影持久化
  // ---------------------------------------------------------------------------

  /** 新增或更新项目投影记录。 */
  upsertProject(project: ProjectRecord, db: DatabaseSync = this.db): void {
    upsertProject(db, project);
  }

  /** `upsertProject` 的语义别名，用于项目配置更新投影。 */
  updateProject(project: ProjectRecord, db: DatabaseSync = this.db): void {
    upsertProject(db, project);
  }

  /** 在 `SAVEPOINT` 保护下安全删除项目（原有会话保留并转为无项目 Scratch 会话）。 */
  deleteProject(projectId: string, db: DatabaseSync = this.db): void {
    deleteProject(db, projectId);
  }

  /** 加载全部项目投影列表。 */
  listProjects(): ProjectRecord[] {
    return listProjects(this.db);
  }

  /** 新增或更新 Git Worktree 实例池记录。 */
  upsertWorktree(worktree: WorktreeRecord, db: DatabaseSync = this.db): void {
    upsertWorktree(db, worktree);
  }

  /** 加载全部 Git Worktree 实例池记录。 */
  listWorktrees(): WorktreeRecord[] {
    return listWorktrees(this.db);
  }

  // ---------------------------------------------------------------------------
  // BYOS 多账号池持久化
  // ---------------------------------------------------------------------------

  /** 新增或更新 BYOS 账号投影记录。 */
  upsertAccount(account: AgentAccountRecord, db: DatabaseSync = this.db): void {
    upsertAccount(db, account);
  }

  /** 按 ID 查询单条 BYOS 账号记录。 */
  getAccount(accountId: string): AgentAccountRecord | null {
    return getAccount(this.db, accountId);
  }

  /** 按优先级升序加载 BYOS 账号列表（可选按 `agentId` 过滤）。 */
  listAccounts(agentId?: AgentId): AgentAccountRecord[] {
    return listAccounts(this.db, agentId);
  }

  /** 持久化 BYOS 账号的健康/限流冷却/禁用状态变更。 */
  updateAccountStatus(
    accountId: string,
    status: AgentAccountStatus,
    cooldownUntil: string | null,
    updatedAt = new Date().toISOString(),
    db: DatabaseSync = this.db,
  ): AgentAccountRecord | null {
    return updateAccountStatus(db, accountId, status, cooldownUntil, updatedAt);
  }

  /** 删除指定 BYOS 账号投影记录。 */
  deleteAccount(accountId: string, db: DatabaseSync = this.db): boolean {
    return deleteAccount(db, accountId);
  }

  // ---------------------------------------------------------------------------
  // 会话、轮次、足迹、审批与 L1 检查点投影持久化
  // ---------------------------------------------------------------------------

  /** 新增或更新会话投影记录。 */
  upsertThread(thread: ThreadRecord, db: DatabaseSync = this.db): void {
    upsertThread(db, thread);
  }

  /** 加载全部会话投影列表（按最近更新时间倒序）。 */
  listThreads(): ThreadRecord[] {
    return listThreads(this.db);
  }

  /** 在 `SAVEPOINT` 保护下按外键逆序安全级联删除会话及其依赖数据。 */
  deleteThread(threadId: string, db: DatabaseSync = this.db): void {
    deleteThread(db, threadId);
  }

  /** 跨会话全文检索（覆盖会话标题、未丢弃轮次 Prompt/Answer 及工具足迹）。 */
  searchThreads(query: string, limit = 25): ThreadSearchHit[] {
    return searchThreads(this.db, query, limit);
  }

  /** 新增或更新轮次投影（完整持久化附件、工具活动与思考过程）。 */
  upsertTurn(turn: TurnRecord, db: DatabaseSync = this.db): void {
    upsertTurn(db, turn);
  }

  /** 加载全库轮次投影（用于启动水合）。 */
  listAllTurns(): TurnRecord[] {
    return listAllTurns(this.db);
  }

  /** 按轮次序号升序查询指定会话下的所有轮次。 */
  listTurnsByThread(threadId: string): TurnRecord[] {
    return listTurnsByThread(this.db, threadId);
  }

  /** 新增或更新单轮文件与命令足迹微摘要。 */
  upsertFootprint(footprint: TurnArtifactFootprint, db: DatabaseSync = this.db): void {
    upsertFootprint(db, footprint);
  }

  /** 加载全库轮次足迹微摘要。 */
  listAllFootprints(): TurnArtifactFootprint[] {
    return listAllFootprints(this.db);
  }

  /** 新增或更新多端工具权限审批单。 */
  upsertApproval(approval: ApprovalRecord, db: DatabaseSync = this.db): void {
    upsertApproval(db, approval);
  }

  /** 加载所有处于待审批态（`pending`）的审批单。 */
  listPendingApprovals(): ApprovalRecord[] {
    return listPendingApprovals(this.db);
  }

  /** 新增或更新结构化用户追问投影记录。 */
  upsertQuestion(question: UserQuestionRecord, db: DatabaseSync = this.db): void {
    upsertQuestion(db, question);
  }

  /** 加载所有待作答的结构化用户追问。 */
  listPendingQuestions(): UserQuestionRecord[] {
    return listPendingQuestions(this.db);
  }

  /** 注册或更新自定义本地 Agent 配置。 */
  upsertCustomAgent(
    agent: CustomAgentConfig,
    updatedAt = new Date().toISOString(),
    db: DatabaseSync = this.db,
  ): void {
    upsertCustomAgent(db, agent, updatedAt);
  }

  /** 列出已持久化的自定义本地 Agent 配置。 */
  listCustomAgents(): CustomAgentConfig[] {
    return listCustomAgents(this.db);
  }

  /** 移除自定义本地 Agent 配置。 */
  deleteCustomAgent(agentId: string, db: DatabaseSync = this.db): boolean {
    return deleteCustomAgent(db, agentId);
  }

  /** 持久化被动式会话学习到的 Agent 模型目录缓存。 */
  upsertAgentModelCatalog(
    agentId: string,
    models: CachedModelCatalogRecord["models"],
    updatedAt = new Date().toISOString(),
    db: DatabaseSync = this.db,
  ): void {
    upsertAgentModelCatalog(db, agentId, models, updatedAt);
  }

  /** 加载已持久化的 Agent 动态模型目录缓存。 */
  listAgentModelCatalogs(): CachedModelCatalogRecord[] {
    return listAgentModelCatalogs(this.db);
  }

  /** 新增或更新 Cold L1 历史摘要检查点。 */
  upsertCheckpoint(checkpoint: CompactionCheckpointRecord, db: DatabaseSync = this.db): void {
    upsertCheckpoint(db, checkpoint);
  }

  /** `upsertCheckpoint` 的语义别名，供压缩 Worker 调用。 */
  upsertCompactionCheckpoint(
    checkpoint: CompactionCheckpointRecord,
    db: DatabaseSync = this.db,
  ): void {
    upsertCheckpoint(db, checkpoint);
  }

  /** 将同会话与历史纪元下原有活跃检查点批量标记为 `superseded`。 */
  supersedeCheckpoints(threadId: string, historyEpoch: number, db: DatabaseSync = this.db): void {
    supersedeCheckpoints(db, threadId, historyEpoch);
  }

  /** 查询活跃态 Cold L1 检查点（可选按 `threadId` 过滤）。 */
  listActiveCheckpoints(threadId?: string): CompactionCheckpointRecord[] {
    return listActiveCheckpoints(this.db, threadId);
  }

  // ---------------------------------------------------------------------------
  // Queue-Backed Reactor 租约调度与崩溃自愈
  // ---------------------------------------------------------------------------

  /** 入队一条独立后台 Reactor 任务（可选按 `(queueKind, concurrencyKey)` 去重）。 */
  enqueueReactorJob(
    job: ReactorJobDraft,
    nowIso = new Date().toISOString(),
    deduplicateActive = false,
  ): string | null {
    return enqueueReactorJob(this.db, job, nowIso, deduplicateActive);
  }

  /** 按 `concurrency_key` 互斥约束原子抢占下一条可执行 Reactor 任务。 */
  leaseNextReactorJob(
    queueKind: ReactorQueueKind,
    leaseOwner: string,
    leaseDurationMs = 15_000,
    nowIso = new Date().toISOString(),
  ): ReactorJobRecord | null {
    return leaseNextReactorJob(this.db, queueKind, leaseOwner, leaseDurationMs, nowIso);
  }

  /** 为运行中任务续期租约心跳。 */
  renewReactorLease(
    jobId: string,
    leaseOwner: string,
    leaseDurationMs = 15_000,
    nowIso = new Date().toISOString(),
  ): boolean {
    return renewReactorLease(this.db, jobId, leaseOwner, leaseDurationMs, nowIso);
  }

  /** 标记任务完成并释放互斥锁。 */
  completeReactorJob(jobId: string, nowIso = new Date().toISOString()): void {
    completeReactorJob(this.db, jobId, nowIso);
  }

  /** 标记任务失败（满足退避重试条件时自动回退为 `pending`）。 */
  failReactorJob(
    jobId: string,
    errorMessage: string,
    retryAfterIso: string | null = null,
    nowIso = new Date().toISOString(),
  ): void {
    failReactorJob(this.db, jobId, errorMessage, retryAfterIso, nowIso);
  }

  /** 启动崩溃自愈围栏：回收过期或重启遗留的孤儿租约任务。 */
  recoverStaleLeasedJobs(
    nowIso = new Date().toISOString(),
    includeAllLeased = false,
  ): ReactorJobRecord[] {
    return recoverStaleLeasedJobs(this.db, nowIso, includeAllLeased);
  }

  /** 列出 Reactor 任务记录（用于状态观测与诊断）。 */
  listReactorJobs(status?: ReactorJobStatus): ReactorJobRecord[] {
    return listReactorJobs(this.db, status);
  }

  /** 幂等关闭底层 SQLite 连接并刷盘释放文件句柄。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

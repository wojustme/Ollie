/**
 * @fileoverview Queue-Backed Reactor 异步任务队列、租约互斥与启动崩溃自愈仓储。
 *
 * 架构定位（参见 `docs/02-storage-and-event-engine.md` 第 5 节）：
 * - 支撑 `agent_run`、`compaction`、`git_snapshot`、`channel_outbound` 四类队列任务；
 * - **租约互斥（Concurrency Mutex + Lease）**：{@link leaseNextReactorJob} 在 `BEGIN IMMEDIATE`
 *   事务中通过 `NOT EXISTS` 校验同 `concurrency_key` 无未过期的 `leased` 任务，保证同一会话
 *   绝不会并发跑出两个 Agent 子进程；
 * - **启动自愈围栏（Crash Fencing）**：进程异常退出重启后，{@link recoverStaleLeasedJobs}
 *   将孤儿或过期租约任务标记为 `failed`，配合守护进程发出中断事件，彻底避免队列永久死锁。
 */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ReactorJobRecord, ReactorJobStatus, ReactorQueueKind } from "@ollie/contracts";
import type { ReactorJobDraft } from "./event-store.ts";

type ReactorJobRow = {
  job_id: string;
  queue_kind: ReactorQueueKind;
  concurrency_key: string;
  status: ReactorJobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_until: string | null;
  run_after: string;
  payload_json: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function mapReactorJobRow(row: ReactorJobRow): ReactorJobRecord {
  return {
    jobId: row.job_id,
    queueKind: row.queue_kind,
    concurrencyKey: row.concurrency_key,
    status: row.status,
    priority: Number(row.priority),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    runAfter: row.run_after,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 向 `reactor_jobs` 入队一条独立后台任务（如守护进程启动时的 `git_snapshot` 维护任务）。
 * 传 `deduplicateActive = true` 时，若同 `(queueKind, concurrencyKey)` 已存在 `pending`/`leased` 任务则跳过入队。
 */
export function enqueueReactorJob(
  db: DatabaseSync,
  job: ReactorJobDraft,
  nowIso = new Date().toISOString(),
  deduplicateActive = false,
): string | null {
  db.exec("SAVEPOINT sp_enqueue_reactor_job");
  try {
    if (deduplicateActive) {
      const existing = db
        .prepare(
          `SELECT 1 FROM reactor_jobs
           WHERE queue_kind = ?
             AND concurrency_key = ?
             AND status IN ('pending', 'leased')
           LIMIT 1`,
        )
        .get(job.queueKind, job.concurrencyKey);
      if (existing) {
        db.exec("RELEASE SAVEPOINT sp_enqueue_reactor_job");
        return null;
      }
    }

    const jobId = `job_${randomUUID()}`;
    db.prepare(
      `INSERT INTO reactor_jobs (
        job_id, queue_kind, concurrency_key, status, priority, max_attempts, run_after, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    ).run(
      jobId,
      job.queueKind,
      job.concurrencyKey,
      job.priority ?? 100,
      job.maxAttempts ?? 3,
      job.runAfter ?? nowIso,
      JSON.stringify(job.payload),
      nowIso,
      nowIso,
    );
    db.exec("RELEASE SAVEPOINT sp_enqueue_reactor_job");
    return jobId;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT sp_enqueue_reactor_job");
    db.exec("RELEASE SAVEPOINT sp_enqueue_reactor_job");
    throw error;
  }
}

/**
 * 原子抢占一条符合调度条件且满足 `concurrency_key` 互斥约束的待执行任务。
 *
 * 按 `priority ASC, julianday(created_at) ASC, rowid ASC` 选择最高优先级且到达 `run_after` 时间的任务，
 * 在 `BEGIN IMMEDIATE` 写锁保护下校验所有同 `concurrency_key` 的活跃 `leased` 任务均已释放，
 * 随后置为 `leased`、递增 `attempts` 并签发租约截止时间 `leaseUntil`。
 */
export function leaseNextReactorJob(
  db: DatabaseSync,
  queueKind: ReactorQueueKind,
  leaseOwner: string,
  leaseDurationMs = 15_000,
  nowIso = new Date().toISOString(),
): ReactorJobRecord | null {
  const leaseUntilIso = new Date(Date.parse(nowIso) + leaseDurationMs).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const candidate = db
      .prepare(
        `SELECT * FROM reactor_jobs j
         WHERE j.status = 'pending'
           AND j.queue_kind = ?
           AND julianday(j.run_after) <= julianday(?)
           AND NOT EXISTS (
             SELECT 1 FROM reactor_jobs active
             WHERE active.concurrency_key = j.concurrency_key
               AND active.status = 'leased'
               AND (active.lease_until IS NULL OR julianday(active.lease_until) > julianday(?))
           )
         ORDER BY j.priority ASC, julianday(j.created_at) ASC, j.rowid ASC
         LIMIT 1`,
      )
      .get(queueKind, nowIso, nowIso) as ReactorJobRow | undefined;

    if (!candidate) {
      db.exec("COMMIT");
      return null;
    }

    const updatedInfo = db
      .prepare(
        `UPDATE reactor_jobs
         SET status = 'leased',
             attempts = attempts + 1,
             lease_owner = ?,
             lease_until = ?,
             updated_at = ?
         WHERE job_id = ? AND status = 'pending'`,
      )
      .run(leaseOwner, leaseUntilIso, nowIso, candidate.job_id);

    if (Number(updatedInfo.changes) === 0) {
      db.exec("COMMIT");
      return null;
    }

    const updated = db
      .prepare("SELECT * FROM reactor_jobs WHERE job_id = ?")
      .get(candidate.job_id) as ReactorJobRow;

    db.exec("COMMIT");
    return mapReactorJobRow(updated);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 延长当前持有者（`leaseOwner`）对运行中任务的租约有效期（心跳续期，防止长任务被误判超时）。 */
export function renewReactorLease(
  db: DatabaseSync,
  jobId: string,
  leaseOwner: string,
  leaseDurationMs = 15_000,
  nowIso = new Date().toISOString(),
): boolean {
  const leaseUntilIso = new Date(Date.parse(nowIso) + leaseDurationMs).toISOString();
  const info = db
    .prepare(
      `UPDATE reactor_jobs
       SET lease_until = ?, updated_at = ?
       WHERE job_id = ? AND lease_owner = ? AND status = 'leased'`,
    )
    .run(leaseUntilIso, nowIso, jobId, leaseOwner);
  return Number(info.changes) > 0;
}

/** 将指定任务标记为 `completed` 并清空租约持有者，解除同 `concurrency_key` 后续任务阻塞。 */
export function completeReactorJob(
  db: DatabaseSync,
  jobId: string,
  nowIso = new Date().toISOString(),
): void {
  db.prepare(
    `UPDATE reactor_jobs
     SET status = 'completed', lease_owner = NULL, lease_until = NULL, updated_at = ?
     WHERE job_id = ?`,
  ).run(nowIso, jobId);
}

/**
 * 标记任务执行失败；若指定 `retryAfterIso` 且尚未耗尽 `max_attempts`，自动回退为 `pending` 等待退避重试。
 */
export function failReactorJob(
  db: DatabaseSync,
  jobId: string,
  errorMessage: string,
  retryAfterIso: string | null = null,
  nowIso = new Date().toISOString(),
): void {
  const row = db
    .prepare("SELECT attempts, max_attempts FROM reactor_jobs WHERE job_id = ?")
    .get(jobId) as { attempts: number; max_attempts: number } | undefined;
  if (!row) return;

  const shouldRetry = retryAfterIso !== null && Number(row.attempts) < Number(row.max_attempts);
  db.prepare(
    `UPDATE reactor_jobs
     SET status = ?,
         lease_owner = NULL,
         lease_until = NULL,
         run_after = COALESCE(?, run_after),
         last_error = ?,
         updated_at = ?
     WHERE job_id = ?`,
  ).run(shouldRetry ? "pending" : "failed", retryAfterIso, errorMessage, nowIso, jobId);
}

/**
 * 启动崩溃自愈围栏（Crash Fencing）：
 * 扫描所有已过期的 `leased` 任务（或在进程刚启动时传 `includeAllLeased = true` 清理全部孤儿租约），
 * 统一置为 `failed` 并释放锁，由上层守护进程补发 `turn.fail` 解除队列阻塞。
 */
export function recoverStaleLeasedJobs(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
  includeAllLeased = false,
): ReactorJobRecord[] {
  db.exec("BEGIN IMMEDIATE");
  try {
    const staleRows = (
      includeAllLeased
        ? db.prepare("SELECT * FROM reactor_jobs WHERE status = 'leased'").all()
        : db
            .prepare(
              "SELECT * FROM reactor_jobs WHERE status = 'leased' AND (lease_until IS NULL OR julianday(lease_until) <= julianday(?))",
            )
            .all(nowIso)
    ) as ReactorJobRow[];

    for (const row of staleRows) {
      db.prepare(
        `UPDATE reactor_jobs
         SET status = 'failed',
             lease_owner = NULL,
             lease_until = NULL,
             last_error = 'Daemon restarted while job was leased',
             updated_at = ?
         WHERE job_id = ?`,
      ).run(nowIso, row.job_id);
    }
    db.exec("COMMIT");
    return staleRows.map(mapReactorJobRow);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 列出 Reactor 任务队列（传 `status` 时按优先级与创建时间筛选，否则返回最近 100 条用于排障）。 */
export function listReactorJobs(db: DatabaseSync, status?: ReactorJobStatus): ReactorJobRecord[] {
  const rows = (
    status
      ? db
          .prepare("SELECT * FROM reactor_jobs WHERE status = ? ORDER BY priority ASC, created_at ASC")
          .all(status)
      : db.prepare("SELECT * FROM reactor_jobs ORDER BY created_at DESC LIMIT 100").all()
  ) as ReactorJobRow[];
  return rows.map(mapReactorJobRow);
}

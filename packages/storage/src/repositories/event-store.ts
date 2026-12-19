/**
 * @fileoverview 事件溯源主账本、幂等命令回执与本地用户播种仓储（Event Store Repository）。
 *
 * 架构定位（参见 `docs/02-storage-and-event-engine.md` 第 3 节）：
 * - 实现单写管线的核心原子事务 {@link commitDecision}：在单个 `BEGIN IMMEDIATE` SQLite 事务中
 *   同步完成四步落盘——写 `events`、应用 `applyProjections` 读投影变更、写 `reactor_jobs`
 *   事务发件箱、以及记录 `command_receipts` 幂等回执。
 * - 提供高频流式增量追加 {@link appendEphemeralEvent} 与断线重连游标补推 {@link readEventsAfter}。
 */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  CommandReceipt,
  DomainEvent,
  EventEnvelope,
  OllieCommand,
  ReactorQueueKind,
  UserRecord,
} from "@ollie/contracts";
import { LOCAL_OWNER_USER_ID } from "../schema/baseline.ts";

/** 待与领域事件在同一事务内原子写入发件箱的异步 Reactor 任务草稿。 */
export interface ReactorJobDraft {
  queueKind: ReactorQueueKind;
  /** 并发互斥键（如 `thread:<id>`），保证同一作用域任务不会并发重入。 */
  concurrencyKey: string;
  priority?: number;
  maxAttempts?: number;
  runAfter?: string;
  payload: Record<string, unknown>;
}

/** 单次原子命令提交输入载荷。 */
export interface AtomicDecisionInput {
  /** 全局幂等键；若已存在于 `command_receipts` 则直接短路返回而不重复落盘。 */
  idempotencyKey: string;
  commandType: OllieCommand["type"];
  actorUserId: string;
  streamScope: string;
  now: string;
  events: readonly DomainEvent[];
  reactorJobs?: readonly ReactorJobDraft[];
  /** 在同一 `BEGIN IMMEDIATE` 事务中执行的 SQLite 读模型投影回调。 */
  applyProjections?: (db: DatabaseSync) => void;
}

/** 原子命令提交结果。 */
export interface AtomicDecisionCommitResult {
  /** 为 `true` 表示命中幂等回执短路返回，本次未产生任何新事件或副作用。 */
  deduplicated: boolean;
  receipt: CommandReceipt;
  committedEvents: EventEnvelope[];
}

/**
 * 确保默认本地所有者账号（`usr_local_owner`）存在，使 Local TUI / Web / Desktop 零配置开箱即用。
 */
export function ensureLocalOwner(db: DatabaseSync, now = new Date().toISOString()): UserRecord {
  const existing = db
    .prepare("SELECT user_id, handle, display_name, role, status, created_at FROM users WHERE user_id = ?")
    .get(LOCAL_OWNER_USER_ID) as
    | {
        user_id: string;
        handle: string;
        display_name: string;
        role: UserRecord["role"];
        status: UserRecord["status"];
        created_at: string;
      }
    | undefined;

  if (existing) {
    return {
      userId: existing.user_id,
      handle: existing.handle,
      displayName: existing.display_name,
      role: existing.role,
      status: existing.status,
      createdAt: existing.created_at,
    };
  }

  db.prepare(
    "INSERT INTO users (user_id, handle, display_name, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(LOCAL_OWNER_USER_ID, "local", "Local Owner", "owner", "active", now);

  return {
    userId: LOCAL_OWNER_USER_ID,
    handle: "local",
    displayName: "Local Owner",
    role: "owner",
    status: "active",
    createdAt: now,
  };
}

/** 查询事件账本当前全局最大单调递增序号（空库返回 `0`）。 */
export function getCurrentSeq(db: DatabaseSync): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events").get() as {
    max_seq: number;
  };
  return Number(row.max_seq);
}

/**
 * 原子提交领域事件、SQLite 读模型投影、Reactor 异步发件箱任务与幂等回执。
 *
 * 崩溃一致性保证：
 * - 先检查 `command_receipts`，重复请求零副作用直接返回缓存回执；
 * - 首次执行时以 `BEGIN IMMEDIATE` 获取写锁，四类写入要么全部提交成功，要么异常时整体 `ROLLBACK`，
 *   杜绝“状态已变更但未入队执行”或“事件重复落盘”的半成品状态。
 */
export function commitDecision(
  db: DatabaseSync,
  input: AtomicDecisionInput,
): AtomicDecisionCommitResult {
  const cached = db
    .prepare(
      "SELECT idempotency_key, command_type, actor_user_id, last_event_seq, created_at FROM command_receipts WHERE idempotency_key = ?",
    )
    .get(input.idempotencyKey) as
    | {
        idempotency_key: string;
        command_type: OllieCommand["type"];
        actor_user_id: string;
        last_event_seq: number;
        created_at: string;
      }
    | undefined;

  if (cached) {
    return {
      deduplicated: true,
      receipt: {
        idempotencyKey: cached.idempotency_key,
        commandType: cached.command_type,
        actorUserId: cached.actor_user_id,
        lastEventSeq: Number(cached.last_event_seq),
        createdAt: cached.created_at,
      },
      committedEvents: [],
    };
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const insertEvent = db.prepare(`
      INSERT INTO events (event_id, stream_scope, event_type, actor_id, causation_key, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertJob = db.prepare(`
      INSERT INTO reactor_jobs (
        job_id, queue_kind, concurrency_key, status, priority, max_attempts, run_after, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
    `);

    const committedEvents: EventEnvelope[] = [];
    let lastEventSeq = getCurrentSeq(db);

    for (const domainEvent of input.events) {
      const eventId = `evt_${randomUUID()}`;
      const info = insertEvent.run(
        eventId,
        input.streamScope,
        domainEvent.type,
        input.actorUserId,
        input.idempotencyKey,
        JSON.stringify(domainEvent),
        input.now,
      );
      lastEventSeq = Number(info.lastInsertRowid);
      committedEvents.push({
        seq: lastEventSeq,
        eventId,
        streamScope: input.streamScope,
        actorId: input.actorUserId,
        causationKey: input.idempotencyKey,
        createdAt: input.now,
        event: domainEvent,
      });
    }

    // 在同一事务内更新 SQLite 读模型投影（如 deleteThread / deleteProject 内部使用 SAVEPOINT 嵌套安全执行）
    input.applyProjections?.(db);

    for (const job of input.reactorJobs ?? []) {
      insertJob.run(
        `job_${randomUUID()}`,
        job.queueKind,
        job.concurrencyKey,
        job.priority ?? 100,
        job.maxAttempts ?? 3,
        job.runAfter ?? input.now,
        JSON.stringify(job.payload),
        input.now,
        input.now,
      );
    }

    const receipt: CommandReceipt = {
      idempotencyKey: input.idempotencyKey,
      commandType: input.commandType,
      actorUserId: input.actorUserId,
      lastEventSeq,
      createdAt: input.now,
    };

    db.prepare(
      "INSERT INTO command_receipts (idempotency_key, command_type, actor_user_id, last_event_seq, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      receipt.idempotencyKey,
      receipt.commandType,
      receipt.actorUserId,
      receipt.lastEventSeq,
      receipt.createdAt,
    );

    db.exec("COMMIT");
    return { deduplicated: false, receipt, committedEvents };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 追加单条高频实时流式事件（如 `turn.stream_delta`、`turn.thinking_delta`、`turn.tool_activity`）。
 *
 * 分配单调递增 `seq` 以参与断线游标重放，但不写入 `command_receipts` 表。
 */
export function appendEphemeralEvent(
  db: DatabaseSync,
  input: {
    streamScope: string;
    actorId: string;
    causationKey: string;
    now: string;
    event: DomainEvent;
  },
): EventEnvelope {
  const eventId = `evt_${randomUUID()}`;
  const info = db
    .prepare(
      `INSERT INTO events (event_id, stream_scope, event_type, actor_id, causation_key, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      eventId,
      input.streamScope,
      input.event.type,
      input.actorId,
      input.causationKey,
      JSON.stringify(input.event),
      input.now,
    );
  return {
    seq: Number(info.lastInsertRowid),
    eventId,
    streamScope: input.streamScope,
    actorId: input.actorId,
    causationKey: input.causationKey,
    createdAt: input.now,
    event: input.event,
  };
}

/**
 * 清理已完成/失败/取消轮次的瞬态流式增量事件行（`turn.stream_delta`、`turn.thinking_delta`、
 * `turn.tool_output_delta`），防止单轮数千条增量撑爆断线重连游标窗口与 SQLite 体积。
 */
export function pruneTurnEphemeralEvents(db: DatabaseSync, turnId: string): number {
  const result = db
    .prepare(
      `DELETE FROM events
       WHERE event_type IN ('turn.stream_delta', 'turn.thinking_delta', 'turn.tool_output_delta')
         AND causation_key IN (?, ?, ?)`,
    )
    .run(`stream-${turnId}`, `thinking-${turnId}`, `tool-out-${turnId}`);
  return Number(result.changes ?? 0);
}

/**
 * 读取严格大于 `afterSeq` 的后续有序事件切片，用于 WebSocket 客户端重连对账（Cursor Catch-up）。
 */
export function readEventsAfter(db: DatabaseSync, afterSeq: number, limit = 500): EventEnvelope[] {
  const rows = db
    .prepare(
      "SELECT seq, event_id, stream_scope, actor_id, causation_key, payload_json, created_at FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
    )
    .all(afterSeq, limit) as {
    seq: number;
    event_id: string;
    stream_scope: string;
    actor_id: string;
    causation_key: string;
    payload_json: string;
    created_at: string;
  }[];

  return rows.map((row) => ({
    seq: Number(row.seq),
    eventId: row.event_id,
    streamScope: row.stream_scope,
    actorId: row.actor_id,
    causationKey: row.causation_key,
    createdAt: row.created_at,
    event: JSON.parse(row.payload_json) as DomainEvent,
  }));
}

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  CommandReceipt,
  DomainEvent,
  EventEnvelope,
  OllieCommand,
  ReactorQueueKind,
  UserRecord,
} from "@ollie/contracts";

export const LOCAL_OWNER_USER_ID = "usr_local_owner";

const BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS command_receipts (
  idempotency_key TEXT PRIMARY KEY,
  command_type    TEXT NOT NULL,
  actor_user_id   TEXT NOT NULL,
  last_event_seq  INTEGER NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,
  stream_scope    TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  actor_id        TEXT NOT NULL,
  causation_key   TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_scope_seq ON events(stream_scope, seq);

CREATE TABLE IF NOT EXISTS reactor_jobs (
  job_id          TEXT PRIMARY KEY,
  queue_kind      TEXT NOT NULL,
  concurrency_key TEXT NOT NULL,
  status          TEXT NOT NULL,
  priority        INTEGER NOT NULL DEFAULT 100,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  lease_owner     TEXT,
  lease_until     TEXT,
  run_after       TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reactor_poll ON reactor_jobs(status, queue_kind, run_after, priority);
CREATE INDEX IF NOT EXISTS idx_reactor_mutex ON reactor_jobs(concurrency_key, status);

CREATE TABLE IF NOT EXISTS users (
  user_id         TEXT PRIMARY KEY,
  handle          TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  role            TEXT NOT NULL,
  status          TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id      TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  repo_root_path  TEXT NOT NULL,
  worktree_policy TEXT NOT NULL,
  default_agent   TEXT NOT NULL,
  default_model   TEXT NOT NULL,
  approval_policy TEXT NOT NULL,
  system_prompt   TEXT NOT NULL DEFAULT '',
  compaction_json TEXT NOT NULL,
  auto_claim_json TEXT NOT NULL DEFAULT '[]',
  version         INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  thread_id          TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(project_id),
  worktree_id        TEXT,
  title              TEXT NOT NULL,
  source_surface     TEXT NOT NULL,
  active_turn_id     TEXT,
  running_turn_id    TEXT,
  preferred_agent    TEXT NOT NULL,
  preferred_model    TEXT NOT NULL,
  history_epoch      INTEGER NOT NULL DEFAULT 1,
  native_session_ref TEXT,
  native_session_key TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_by         TEXT NOT NULL REFERENCES users(user_id),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
`;

export interface ReactorJobDraft {
  queueKind: ReactorQueueKind;
  concurrencyKey: string;
  priority?: number;
  runAfter?: string;
  payload: Record<string, unknown>;
}

export interface AtomicDecisionInput {
  idempotencyKey: string;
  commandType: OllieCommand["type"];
  actorUserId: string;
  streamScope: string;
  now: string;
  events: readonly DomainEvent[];
  reactorJobs?: readonly ReactorJobDraft[];
  applyProjections?: (db: DatabaseSync) => void;
}

export interface AtomicDecisionCommitResult {
  deduplicated: boolean;
  receipt: CommandReceipt;
  committedEvents: EventEnvelope[];
}

/**
 * Single-writer SQLite (WAL) Event Store & Projection Coordinator powered by Node 26 `node:sqlite`.
 */
export class SqliteStateStore {
  readonly db: DatabaseSync;

  constructor(databasePath = ":memory:") {
    this.db = new DatabaseSync(databasePath);
    this.configurePragmas();
    this.migrateSchema();
  }

  private configurePragmas(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -32768;
      PRAGMA temp_store = MEMORY;
    `);
  }

  private migrateSchema(): void {
    this.db.exec(BASELINE_SCHEMA_SQL);
  }

  /**
   * Ensures a default local owner user exists so Local Web & Desktop work out-of-the-box without OAuth.
   */
  ensureLocalOwner(now = new Date().toISOString()): UserRecord {
    const existing = this.db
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

    this.db
      .prepare(
        "INSERT INTO users (user_id, handle, display_name, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(LOCAL_OWNER_USER_ID, "local", "Local Owner", "owner", "active", now);

    return {
      userId: LOCAL_OWNER_USER_ID,
      handle: "local",
      displayName: "Local Owner",
      role: "owner",
      status: "active",
      createdAt: now,
    };
  }

  getCurrentSeq(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events").get() as {
      max_seq: number;
    };
    return Number(row.max_seq);
  }

  /**
   * Atomically persists domain events, read-model projections, reactor outbox jobs, and command receipt.
   */
  commitDecision(input: AtomicDecisionInput): AtomicDecisionCommitResult {
    const cached = this.db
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

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insertEvent = this.db.prepare(`
        INSERT INTO events (event_id, stream_scope, event_type, actor_id, causation_key, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const insertJob = this.db.prepare(`
        INSERT INTO reactor_jobs (
          job_id, queue_kind, concurrency_key, status, priority, run_after, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)
      `);

      const committedEvents: EventEnvelope[] = [];
      let lastEventSeq = this.getCurrentSeq();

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

      input.applyProjections?.(this.db);

      for (const job of input.reactorJobs ?? []) {
        insertJob.run(
          `job_${randomUUID()}`,
          job.queueKind,
          job.concurrencyKey,
          job.priority ?? 100,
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

      this.db
        .prepare(
          "INSERT INTO command_receipts (idempotency_key, command_type, actor_user_id, last_event_seq, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          receipt.idempotencyKey,
          receipt.commandType,
          receipt.actorUserId,
          receipt.lastEventSeq,
          receipt.createdAt,
        );

      this.db.exec("COMMIT");
      return { deduplicated: false, receipt, committedEvents };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Streams events strictly after `afterSeq` for WebSocket client reconnect catch-up.
   */
  readEventsAfter(afterSeq: number, limit = 500): EventEnvelope[] {
    const rows = this.db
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

  close(): void {
    this.db.close();
  }
}

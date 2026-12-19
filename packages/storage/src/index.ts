import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  AmbientMessage,
  ApprovalRecord,
  CommandReceipt,
  CompactionCheckpointRecord,
  CompactionPolicy,
  DomainEvent,
  EventEnvelope,
  OllieCommand,
  ProjectRecord,
  ReactorJobRecord,
  ReactorJobStatus,
  ReactorQueueKind,
  ThreadRecord,
  TokenUsage,
  TurnArtifactFootprint,
  TurnRecord,
  UserRecord,
  WorktreeRecord,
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

CREATE TABLE IF NOT EXISTS worktrees (
  worktree_id     TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(project_id),
  thread_id       TEXT UNIQUE,
  path            TEXT NOT NULL,
  branch_name     TEXT NOT NULL,
  base_commit_sha TEXT NOT NULL,
  head_commit_sha TEXT NOT NULL,
  dirty_files     INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL,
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
  preferred_reasoning_effort TEXT,
  preferred_agent_mode       TEXT,
  history_epoch      INTEGER NOT NULL DEFAULT 1,
  native_session_ref TEXT,
  native_session_key TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_by         TEXT NOT NULL REFERENCES users(user_id),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  turn_id            TEXT PRIMARY KEY,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  parent_turn_id     TEXT,
  seq                INTEGER NOT NULL,
  state              TEXT NOT NULL,
  agent_id           TEXT NOT NULL,
  account_id         TEXT,
  model_id           TEXT NOT NULL,
  reasoning_effort   TEXT,
  agent_mode         TEXT,
  execution_mode     TEXT NOT NULL,
  prompt_text        TEXT NOT NULL,
  steering_json      TEXT NOT NULL DEFAULT '[]',
  ambient_json       TEXT NOT NULL DEFAULT '[]',
  answer_text        TEXT NOT NULL DEFAULT '',
  pre_git_ref        TEXT,
  post_git_ref       TEXT,
  usage_json         TEXT,
  failure_reason     TEXT,
  created_by         TEXT NOT NULL REFERENCES users(user_id),
  created_at         TEXT NOT NULL,
  started_at         TEXT,
  completed_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_turns_thread_seq ON turns(thread_id, seq);

CREATE TABLE IF NOT EXISTS turn_footprints (
  turn_id            TEXT PRIMARY KEY REFERENCES turns(turn_id),
  files_read_json    TEXT NOT NULL,
  files_changed_json TEXT NOT NULL,
  commands_run_json  TEXT NOT NULL,
  summary_line       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id        TEXT PRIMARY KEY,
  short_code         TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  turn_id            TEXT NOT NULL REFERENCES turns(turn_id),
  tool_name          TEXT NOT NULL,
  target_summary     TEXT NOT NULL,
  risk_detail_json   TEXT NOT NULL,
  status             TEXT NOT NULL,
  decided_by         TEXT REFERENCES users(user_id),
  decision_surface   TEXT,
  decision_reason    TEXT,
  expires_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  decided_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, thread_id);

CREATE TABLE IF NOT EXISTS compaction_checkpoints (
  checkpoint_id      TEXT PRIMARY KEY,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  history_epoch      INTEGER NOT NULL,
  covered_to_turn_id TEXT NOT NULL REFERENCES turns(turn_id),
  covered_turn_count INTEGER NOT NULL,
  source_digest      TEXT NOT NULL,
  summary_markdown   TEXT NOT NULL,
  saved_tokens       INTEGER NOT NULL,
  status             TEXT NOT NULL,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compaction_thread ON compaction_checkpoints(thread_id, history_epoch, status);

CREATE TABLE IF NOT EXISTS bot_instances (
  bot_id             TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  platform           TEXT NOT NULL,
  adapter_mode       TEXT NOT NULL,
  default_project_id TEXT REFERENCES projects(project_id),
  config_json        TEXT NOT NULL,
  secret_ref         TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1,
  connection_state   TEXT NOT NULL DEFAULT 'disconnected',
  status_detail      TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_bindings (
  binding_id         TEXT PRIMARY KEY,
  bot_id             TEXT NOT NULL REFERENCES bot_instances(bot_id),
  platform           TEXT NOT NULL,
  external_chat_id   TEXT NOT NULL,
  external_thread_id TEXT NOT NULL DEFAULT '',
  chat_kind          TEXT NOT NULL,
  project_id         TEXT NOT NULL REFERENCES projects(project_id),
  thread_id          TEXT REFERENCES threads(thread_id),
  last_read_cursor   TEXT,
  auto_claimed_rule  TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE(bot_id, external_chat_id, external_thread_id)
);

CREATE TABLE IF NOT EXISTS ambient_messages (
  bot_id             TEXT NOT NULL,
  external_chat_id   TEXT NOT NULL,
  external_thread_id TEXT NOT NULL DEFAULT '',
  message_id         TEXT NOT NULL,
  sender_uid         TEXT NOT NULL,
  sender_name        TEXT NOT NULL,
  content_text       TEXT NOT NULL,
  media_refs_json    TEXT NOT NULL DEFAULT '[]',
  sent_at            TEXT NOT NULL,
  PRIMARY KEY (bot_id, external_chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_ambient_window ON ambient_messages(bot_id, external_chat_id, external_thread_id, sent_at);
`;

export interface ReactorJobDraft {
  queueKind: ReactorQueueKind;
  concurrencyKey: string;
  priority?: number;
  maxAttempts?: number;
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
};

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
 * Single-writer SQLite (WAL) Event Store, Projection Persistence & Reactor Queue
 * powered by Node 26 `node:sqlite`.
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
    // Safe additive column migrations for existing local SQLite databases
    const safeAddColumn = (table: string, column: string, ddl: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      }
    };
    safeAddColumn("threads", "preferred_reasoning_effort", "TEXT");
    safeAddColumn("threads", "preferred_agent_mode", "TEXT");
    safeAddColumn("turns", "reasoning_effort", "TEXT");
    safeAddColumn("turns", "agent_mode", "TEXT");
  }

  /**
   * Ensures a default local owner user exists so Local TUI, Web & Desktop work out-of-the-box without OAuth.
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
          job_id, queue_kind, concurrency_key, status, priority, max_attempts, run_after, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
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
   * Appends a single live streaming event (such as `turn.stream_delta`) without creating a command receipt.
   */
  appendEphemeralEvent(input: {
    streamScope: string;
    actorId: string;
    causationKey: string;
    now: string;
    event: DomainEvent;
  }): EventEnvelope {
    const eventId = `evt_${randomUUID()}`;
    const info = this.db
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

  // ---------------------------------------------------------------------------
  // Read-Model Projection Persistence & Startup Hydration
  // ---------------------------------------------------------------------------

  upsertProject(project: ProjectRecord, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO projects (
        project_id, slug, name, repo_root_path, worktree_policy, default_agent, default_model,
        approval_policy, system_prompt, compaction_json, auto_claim_json, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        slug = excluded.slug,
        name = excluded.name,
        repo_root_path = excluded.repo_root_path,
        worktree_policy = excluded.worktree_policy,
        default_agent = excluded.default_agent,
        default_model = excluded.default_model,
        approval_policy = excluded.approval_policy,
        system_prompt = excluded.system_prompt,
        compaction_json = excluded.compaction_json,
        auto_claim_json = excluded.auto_claim_json,
        version = excluded.version,
        updated_at = excluded.updated_at`,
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
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare(
        `SELECT project_id, slug, name, repo_root_path, worktree_policy, default_agent, default_model,
                approval_policy, system_prompt, compaction_json, auto_claim_json, version, created_at, updated_at
         FROM projects ORDER BY created_at ASC`,
      )
      .all() as {
      project_id: string;
      slug: string;
      name: string;
      repo_root_path: string;
      worktree_policy: ProjectRecord["worktreePolicy"];
      default_agent: string;
      default_model: string;
      approval_policy: ProjectRecord["approvalPolicy"];
      system_prompt: string;
      compaction_json: string;
      auto_claim_json: string;
      version: number;
      created_at: string;
      updated_at: string;
    }[];

    return rows.map((r) => ({
      projectId: r.project_id,
      slug: r.slug,
      name: r.name,
      repoRootPath: r.repo_root_path,
      worktreePolicy: r.worktree_policy,
      defaultAgent: r.default_agent,
      defaultModel: r.default_model,
      approvalPolicy: r.approval_policy,
      systemPrompt: r.system_prompt,
      compaction: JSON.parse(r.compaction_json) as CompactionPolicy,
      autoClaimPatterns: JSON.parse(r.auto_claim_json) as string[],
      version: Number(r.version),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  upsertWorktree(worktree: WorktreeRecord, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO worktrees (
        worktree_id, project_id, thread_id, path, branch_name, base_commit_sha, head_commit_sha,
        dirty_files, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worktree_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        path = excluded.path,
        branch_name = excluded.branch_name,
        head_commit_sha = excluded.head_commit_sha,
        dirty_files = excluded.dirty_files,
        status = excluded.status,
        updated_at = excluded.updated_at`,
    ).run(
      worktree.worktreeId,
      worktree.projectId,
      worktree.threadId,
      worktree.path,
      worktree.branchName,
      worktree.baseCommitSha,
      worktree.headCommitSha,
      worktree.dirtyFiles,
      worktree.status,
      worktree.createdAt,
      worktree.updatedAt,
    );
  }

  listWorktrees(): WorktreeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT worktree_id, project_id, thread_id, path, branch_name, base_commit_sha, head_commit_sha,
                dirty_files, status, created_at, updated_at
         FROM worktrees ORDER BY created_at ASC`,
      )
      .all() as {
      worktree_id: string;
      project_id: string;
      thread_id: string | null;
      path: string;
      branch_name: string;
      base_commit_sha: string;
      head_commit_sha: string;
      dirty_files: number;
      status: WorktreeRecord["status"];
      created_at: string;
      updated_at: string;
    }[];

    return rows.map((r) => ({
      worktreeId: r.worktree_id,
      projectId: r.project_id,
      threadId: r.thread_id,
      path: r.path,
      branchName: r.branch_name,
      baseCommitSha: r.base_commit_sha,
      headCommitSha: r.head_commit_sha,
      dirtyFiles: Number(r.dirty_files),
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  upsertThread(thread: ThreadRecord, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO threads (
        thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
        preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
        history_epoch, native_session_ref, native_session_key,
        version, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        worktree_id = excluded.worktree_id,
        title = excluded.title,
        active_turn_id = excluded.active_turn_id,
        running_turn_id = excluded.running_turn_id,
        preferred_agent = excluded.preferred_agent,
        preferred_model = excluded.preferred_model,
        preferred_reasoning_effort = excluded.preferred_reasoning_effort,
        preferred_agent_mode = excluded.preferred_agent_mode,
        history_epoch = excluded.history_epoch,
        native_session_ref = excluded.native_session_ref,
        native_session_key = excluded.native_session_key,
        version = excluded.version,
        updated_at = excluded.updated_at`,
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
      thread.preferredReasoningEffort ?? null,
      thread.preferredAgentMode ?? null,
      thread.historyEpoch,
      thread.nativeSessionRef,
      thread.nativeSessionKey,
      thread.version,
      thread.createdBy,
      thread.createdAt,
      thread.updatedAt,
    );
  }

  listThreads(): ThreadRecord[] {
    const rows = this.db
      .prepare(
        `SELECT thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
                preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
                history_epoch, native_session_ref, native_session_key,
                version, created_by, created_at, updated_at
         FROM threads ORDER BY updated_at DESC`,
      )
      .all() as {
      thread_id: string;
      project_id: string;
      worktree_id: string | null;
      title: string;
      source_surface: ThreadRecord["sourceSurface"];
      active_turn_id: string | null;
      running_turn_id: string | null;
      preferred_agent: string;
      preferred_model: string;
      preferred_reasoning_effort: string | null;
      preferred_agent_mode: string | null;
      history_epoch: number;
      native_session_ref: string | null;
      native_session_key: string | null;
      version: number;
      created_by: string;
      created_at: string;
      updated_at: string;
    }[];

    return rows.map((r) => ({
      threadId: r.thread_id,
      projectId: r.project_id,
      worktreeId: r.worktree_id,
      title: r.title,
      sourceSurface: r.source_surface,
      activeTurnId: r.active_turn_id,
      runningTurnId: r.running_turn_id,
      preferredAgent: r.preferred_agent,
      preferredModel: r.preferred_model,
      preferredReasoningEffort: r.preferred_reasoning_effort,
      preferredAgentMode: r.preferred_agent_mode,
      historyEpoch: Number(r.history_epoch),
      nativeSessionRef: r.native_session_ref,
      nativeSessionKey: r.native_session_key,
      version: Number(r.version),
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  upsertTurn(turn: TurnRecord, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO turns (
        turn_id, thread_id, parent_turn_id, seq, state, agent_id, account_id, model_id,
        reasoning_effort, agent_mode,
        execution_mode, prompt_text, steering_json, ambient_json, answer_text,
        pre_git_ref, post_git_ref, usage_json, failure_reason, created_by, created_at, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET
        state = excluded.state,
        account_id = excluded.account_id,
        reasoning_effort = excluded.reasoning_effort,
        agent_mode = excluded.agent_mode,
        execution_mode = excluded.execution_mode,
        steering_json = excluded.steering_json,
        answer_text = excluded.answer_text,
        pre_git_ref = excluded.pre_git_ref,
        post_git_ref = excluded.post_git_ref,
        usage_json = excluded.usage_json,
        failure_reason = excluded.failure_reason,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at`,
    ).run(
      turn.turnId,
      turn.threadId,
      turn.parentTurnId,
      turn.seq,
      turn.state,
      turn.agentId,
      turn.accountId,
      turn.modelId,
      turn.reasoningEffort ?? null,
      turn.agentMode ?? null,
      turn.executionMode,
      turn.promptText,
      JSON.stringify(turn.steering),
      JSON.stringify(turn.ambientMessages),
      turn.answerText,
      turn.preGitRef,
      turn.postGitRef,
      turn.usage ? JSON.stringify(turn.usage) : null,
      turn.failureReason,
      turn.createdBy,
      turn.createdAt,
      turn.startedAt,
      turn.completedAt,
    );
  }

  listAllTurns(): TurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT turn_id, thread_id, parent_turn_id, seq, state, agent_id, account_id, model_id,
                reasoning_effort, agent_mode,
                execution_mode, prompt_text, steering_json, ambient_json, answer_text,
                pre_git_ref, post_git_ref, usage_json, failure_reason, created_by, created_at, started_at, completed_at
         FROM turns ORDER BY thread_id ASC, seq ASC`,
      )
      .all() as {
      turn_id: string;
      thread_id: string;
      parent_turn_id: string | null;
      seq: number;
      state: TurnRecord["state"];
      agent_id: string;
      account_id: string | null;
      model_id: string;
      reasoning_effort: string | null;
      agent_mode: string | null;
      execution_mode: TurnRecord["executionMode"];
      prompt_text: string;
      steering_json: string;
      ambient_json: string;
      answer_text: string;
      pre_git_ref: string | null;
      post_git_ref: string | null;
      usage_json: string | null;
      failure_reason: string | null;
      created_by: string;
      created_at: string;
      started_at: string | null;
      completed_at: string | null;
    }[];

    return rows.map((r) => ({
      turnId: r.turn_id,
      threadId: r.thread_id,
      parentTurnId: r.parent_turn_id,
      seq: Number(r.seq),
      state: r.state,
      agentId: r.agent_id,
      accountId: r.account_id,
      modelId: r.model_id,
      reasoningEffort: r.reasoning_effort,
      agentMode: r.agent_mode,
      executionMode: r.execution_mode,
      promptText: r.prompt_text,
      steering: JSON.parse(r.steering_json) as string[],
      ambientMessages: JSON.parse(r.ambient_json) as AmbientMessage[],
      answerText: r.answer_text,
      preGitRef: r.pre_git_ref,
      postGitRef: r.post_git_ref,
      usage: r.usage_json ? (JSON.parse(r.usage_json) as TokenUsage) : null,
      failureReason: r.failure_reason,
      createdBy: r.created_by,
      createdAt: r.created_at,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    }));
  }

  upsertFootprint(footprint: TurnArtifactFootprint, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO turn_footprints (
        turn_id, files_read_json, files_changed_json, commands_run_json, summary_line
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(turn_id) DO UPDATE SET
        files_read_json = excluded.files_read_json,
        files_changed_json = excluded.files_changed_json,
        commands_run_json = excluded.commands_run_json,
        summary_line = excluded.summary_line`,
    ).run(
      footprint.turnId,
      JSON.stringify(footprint.filesRead),
      JSON.stringify(footprint.filesChanged),
      JSON.stringify(footprint.commandsRun),
      footprint.summaryLine,
    );
  }

  listAllFootprints(): TurnArtifactFootprint[] {
    const rows = this.db
      .prepare(
        "SELECT turn_id, files_read_json, files_changed_json, commands_run_json, summary_line FROM turn_footprints",
      )
      .all() as {
      turn_id: string;
      files_read_json: string;
      files_changed_json: string;
      commands_run_json: string;
      summary_line: string;
    }[];

    return rows.map((r) => ({
      turnId: r.turn_id,
      filesRead: JSON.parse(r.files_read_json) as string[],
      filesChanged: JSON.parse(r.files_changed_json) as TurnArtifactFootprint["filesChanged"],
      commandsRun: JSON.parse(r.commands_run_json) as TurnArtifactFootprint["commandsRun"],
      summaryLine: r.summary_line,
    }));
  }

  upsertApproval(approval: ApprovalRecord, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO approvals (
        approval_id, short_code, thread_id, turn_id, tool_name, target_summary, risk_detail_json,
        status, decided_by, decision_surface, decision_reason, expires_at, created_at, decided_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(approval_id) DO UPDATE SET
        status = excluded.status,
        decided_by = excluded.decided_by,
        decision_surface = excluded.decision_surface,
        decision_reason = excluded.decision_reason,
        decided_at = excluded.decided_at`,
    ).run(
      approval.approvalId,
      approval.shortCode,
      approval.threadId,
      approval.turnId,
      approval.toolName,
      approval.targetSummary,
      JSON.stringify(approval.riskDetail),
      approval.status,
      approval.decidedBy,
      approval.decisionSurface,
      approval.decisionReason,
      approval.expiresAt,
      approval.createdAt,
      approval.decidedAt,
    );
  }

  listPendingApprovals(): ApprovalRecord[] {
    const rows = this.db
      .prepare(
        `SELECT approval_id, short_code, thread_id, turn_id, tool_name, target_summary, risk_detail_json,
                status, decided_by, decision_surface, decision_reason, expires_at, created_at, decided_at
         FROM approvals WHERE status = 'pending' ORDER BY created_at ASC`,
      )
      .all() as {
      approval_id: string;
      short_code: string;
      thread_id: string;
      turn_id: string;
      tool_name: string;
      target_summary: string;
      risk_detail_json: string;
      status: ApprovalRecord["status"];
      decided_by: string | null;
      decision_surface: ApprovalRecord["decisionSurface"];
      decision_reason: string | null;
      expires_at: string;
      created_at: string;
      decided_at: string | null;
    }[];

    return rows.map((r) => ({
      approvalId: r.approval_id,
      shortCode: r.short_code,
      threadId: r.thread_id,
      turnId: r.turn_id,
      toolName: r.tool_name,
      targetSummary: r.target_summary,
      riskDetail: JSON.parse(r.risk_detail_json) as Record<string, unknown>,
      status: r.status,
      decidedBy: r.decided_by,
      decisionSurface: r.decision_surface,
      decisionReason: r.decision_reason,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
    }));
  }

  upsertCheckpoint(checkpoint: CompactionCheckpointRecord, db: DatabaseSync = this.db): void {
    db.prepare(
      `INSERT INTO compaction_checkpoints (
        checkpoint_id, thread_id, history_epoch, covered_to_turn_id, covered_turn_count,
        source_digest, summary_markdown, saved_tokens, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(checkpoint_id) DO UPDATE SET
        status = excluded.status,
        summary_markdown = excluded.summary_markdown,
        saved_tokens = excluded.saved_tokens`,
    ).run(
      checkpoint.checkpointId,
      checkpoint.threadId,
      checkpoint.historyEpoch,
      checkpoint.coveredToTurnId,
      checkpoint.coveredTurnCount,
      checkpoint.sourceDigest,
      checkpoint.summaryMarkdown,
      checkpoint.savedTokens,
      checkpoint.status,
      checkpoint.createdAt,
    );
  }

  listActiveCheckpoints(): CompactionCheckpointRecord[] {
    const rows = this.db
      .prepare(
        `SELECT checkpoint_id, thread_id, history_epoch, covered_to_turn_id, covered_turn_count,
                source_digest, summary_markdown, saved_tokens, status, created_at
         FROM compaction_checkpoints WHERE status = 'active' ORDER BY created_at DESC`,
      )
      .all() as {
      checkpoint_id: string;
      thread_id: string;
      history_epoch: number;
      covered_to_turn_id: string;
      covered_turn_count: number;
      source_digest: string;
      summary_markdown: string;
      saved_tokens: number;
      status: CompactionCheckpointRecord["status"];
      created_at: string;
    }[];

    return rows.map((r) => ({
      checkpointId: r.checkpoint_id,
      threadId: r.thread_id,
      historyEpoch: Number(r.history_epoch),
      coveredToTurnId: r.covered_to_turn_id,
      coveredTurnCount: Number(r.covered_turn_count),
      sourceDigest: r.source_digest,
      summaryMarkdown: r.summary_markdown,
      savedTokens: Number(r.saved_tokens),
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Queue-Backed Reactor Job Lease & Crash Recovery
  // ---------------------------------------------------------------------------

  leaseNextReactorJob(
    queueKind: ReactorQueueKind,
    leaseOwner: string,
    leaseDurationMs = 15_000,
    nowIso = new Date().toISOString(),
  ): ReactorJobRecord | null {
    const leaseUntilIso = new Date(Date.parse(nowIso) + leaseDurationMs).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const candidate = this.db
        .prepare(
          `SELECT * FROM reactor_jobs j
           WHERE j.status = 'pending'
             AND j.queue_kind = ?
             AND j.run_after <= ?
             AND NOT EXISTS (
               SELECT 1 FROM reactor_jobs active
               WHERE active.concurrency_key = j.concurrency_key
                 AND active.status = 'leased'
                 AND active.lease_until > ?
             )
           ORDER BY j.priority ASC, j.created_at ASC
           LIMIT 1`,
        )
        .get(queueKind, nowIso, nowIso) as ReactorJobRow | undefined;

      if (!candidate) {
        this.db.exec("COMMIT");
        return null;
      }

      this.db
        .prepare(
          `UPDATE reactor_jobs
           SET status = 'leased',
               attempts = attempts + 1,
               lease_owner = ?,
               lease_until = ?,
               updated_at = ?
           WHERE job_id = ?`,
        )
        .run(leaseOwner, leaseUntilIso, nowIso, candidate.job_id);

      const updated = this.db
        .prepare("SELECT * FROM reactor_jobs WHERE job_id = ?")
        .get(candidate.job_id) as ReactorJobRow;

      this.db.exec("COMMIT");
      return mapReactorJobRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  renewReactorLease(
    jobId: string,
    leaseOwner: string,
    leaseDurationMs = 15_000,
    nowIso = new Date().toISOString(),
  ): boolean {
    const leaseUntilIso = new Date(Date.parse(nowIso) + leaseDurationMs).toISOString();
    const info = this.db
      .prepare(
        `UPDATE reactor_jobs
         SET lease_until = ?, updated_at = ?
         WHERE job_id = ? AND lease_owner = ? AND status = 'leased'`,
      )
      .run(leaseUntilIso, nowIso, jobId, leaseOwner);
    return Number(info.changes) > 0;
  }

  completeReactorJob(jobId: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare(
        `UPDATE reactor_jobs
         SET status = 'completed', lease_owner = NULL, lease_until = NULL, updated_at = ?
         WHERE job_id = ?`,
      )
      .run(nowIso, jobId);
  }

  failReactorJob(
    jobId: string,
    errorMessage: string,
    retryAfterIso: string | null = null,
    nowIso = new Date().toISOString(),
  ): void {
    const row = this.db
      .prepare("SELECT attempts, max_attempts FROM reactor_jobs WHERE job_id = ?")
      .get(jobId) as { attempts: number; max_attempts: number } | undefined;
    if (!row) return;

    const shouldRetry = retryAfterIso !== null && Number(row.attempts) < Number(row.max_attempts);
    this.db
      .prepare(
        `UPDATE reactor_jobs
         SET status = ?,
             lease_owner = NULL,
             lease_until = NULL,
             run_after = COALESCE(?, run_after),
             last_error = ?,
             updated_at = ?
         WHERE job_id = ?`,
      )
      .run(shouldRetry ? "pending" : "failed", retryAfterIso, errorMessage, nowIso, jobId);
  }

  /**
   * Startup crash fencing: marks any expired or orphaned leased jobs as failed so
   * the daemon can cleanly emit `turn.failed` (interrupted) and unblock the queue.
   */
  recoverStaleLeasedJobs(nowIso = new Date().toISOString(), includeAllLeased = false): ReactorJobRecord[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const staleRows = (
        includeAllLeased
          ? this.db.prepare("SELECT * FROM reactor_jobs WHERE status = 'leased'").all()
          : this.db
              .prepare("SELECT * FROM reactor_jobs WHERE status = 'leased' AND (lease_until IS NULL OR lease_until <= ?)")
              .all(nowIso)
      ) as ReactorJobRow[];

      for (const row of staleRows) {
        this.db
          .prepare(
            `UPDATE reactor_jobs
             SET status = 'failed',
                 lease_owner = NULL,
                 lease_until = NULL,
                 last_error = 'Daemon restarted while job was leased',
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(nowIso, row.job_id);
      }
      this.db.exec("COMMIT");
      return staleRows.map(mapReactorJobRow);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listReactorJobs(status?: ReactorJobStatus): ReactorJobRecord[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM reactor_jobs WHERE status = ? ORDER BY priority ASC, created_at ASC")
            .all(status)
        : this.db.prepare("SELECT * FROM reactor_jobs ORDER BY created_at DESC LIMIT 100").all()
    ) as ReactorJobRow[];
    return rows.map(mapReactorJobRow);
  }

  private closed = false;

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

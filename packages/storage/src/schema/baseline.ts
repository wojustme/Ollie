/**
 * @fileoverview SQLite 基线 Schema 定义与运行时 WAL 调优参数。
 *
 * 架构定位（参见 `docs/02-storage-and-event-engine.md` 第 1~4 节）：
 * - 基于 Node 26 内置 `node:sqlite`（`DatabaseSync`）实现零外部依赖的单文件状态底座；
 * - 全库采用 WAL 日志模式 + 单写串行事务管线（`BEGIN IMMEDIATE`），兼顾微秒级原子落盘与高并发无锁快照读；
 * - 统一承载事件溯源表（`events` / `command_receipts`）、异步发件箱表（`reactor_jobs`）、
 *   读模型投影表（`projects` / `worktrees` / `threads` / `turns` / `turn_footprints` / `approvals` /
 *   `compaction_checkpoints`）以及 Phase 2 多 Bot 通道表（`bot_instances` / `channel_bindings` / `ambient_messages`）。
 */

import type { DatabaseSync } from "node:sqlite";

/** 单机桌面 / Local Solo 模式默认自动播种的本地所有者账号 ID。 */
export const LOCAL_OWNER_USER_ID = "usr_local_owner";

/**
 * Phase 1 全量基线建表 DDL（所有语句均幂等使用 `IF NOT EXISTS`）。
 *
 * 注意：对存量旧库的新增列或表结构演进由 `./migrations.ts` 负责平滑迁移，
 * 此处始终代表最新基线 Schema，确保新建数据库一次建表即具备完整列定义。
 */
export const BASELINE_SCHEMA_SQL = `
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
  default_execution_mode TEXT,
  max_execution_mode     TEXT,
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
  project_id         TEXT REFERENCES projects(project_id),
  worktree_id        TEXT,
  title              TEXT NOT NULL,
  source_surface     TEXT NOT NULL,
  active_turn_id     TEXT,
  running_turn_id    TEXT,
  preferred_agent    TEXT NOT NULL,
  preferred_model    TEXT NOT NULL,
  preferred_reasoning_effort TEXT,
  preferred_agent_mode       TEXT,
  previous_build_mode        TEXT,
  approval_allowlist_json    TEXT NOT NULL DEFAULT '[]',
  parent_thread_id           TEXT,
  delegated_by_turn_id       TEXT,
  delegation_depth           INTEGER NOT NULL DEFAULT 0,
  history_epoch      INTEGER NOT NULL DEFAULT 1,
  native_session_ref TEXT,
  native_session_key TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  created_by         TEXT NOT NULL REFERENCES users(user_id),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  turn_id              TEXT PRIMARY KEY,
  thread_id            TEXT NOT NULL REFERENCES threads(thread_id),
  parent_turn_id       TEXT,
  seq                  INTEGER NOT NULL,
  state                TEXT NOT NULL,
  agent_id             TEXT NOT NULL,
  account_id           TEXT,
  model_id             TEXT NOT NULL,
  reasoning_effort     TEXT,
  agent_mode           TEXT,
  execution_mode       TEXT NOT NULL,
  prompt_text          TEXT NOT NULL,
  steering_json        TEXT NOT NULL DEFAULT '[]',
  ambient_json         TEXT NOT NULL DEFAULT '[]',
  attachments_json     TEXT NOT NULL DEFAULT '[]',
  tool_activities_json TEXT NOT NULL DEFAULT '[]',
  plan_steps_json      TEXT NOT NULL DEFAULT '[]',
  cooldown_reset_at    TEXT,
  thinking_text        TEXT NOT NULL DEFAULT '',
  answer_text          TEXT NOT NULL DEFAULT '',
  pre_git_ref          TEXT,
  post_git_ref         TEXT,
  usage_json           TEXT,
  failure_reason       TEXT,
  created_by           TEXT NOT NULL REFERENCES users(user_id),
  created_at           TEXT NOT NULL,
  started_at           TEXT,
  completed_at         TEXT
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
  options_json       TEXT NOT NULL DEFAULT '[]',
  status             TEXT NOT NULL,
  decided_by         TEXT REFERENCES users(user_id),
  decision_surface   TEXT,
  decision_reason    TEXT,
  selected_option_id TEXT,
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

CREATE TABLE IF NOT EXISTS agent_accounts (
  account_id         TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL,
  label              TEXT NOT NULL,
  isolated_home_path TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'healthy',
  cooldown_until     TEXT,
  priority           INTEGER NOT NULL DEFAULT 100,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_accounts_agent_priority
  ON agent_accounts(agent_id, priority, account_id);

CREATE TABLE IF NOT EXISTS questions (
  question_id        TEXT PRIMARY KEY,
  short_code         TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES threads(thread_id),
  turn_id            TEXT NOT NULL REFERENCES turns(turn_id),
  title              TEXT,
  questions_json     TEXT NOT NULL,
  status             TEXT NOT NULL,
  answers_json       TEXT,
  answered_by        TEXT REFERENCES users(user_id),
  decision_surface   TEXT,
  expires_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  answered_at        TEXT
);
CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status, thread_id);

CREATE TABLE IF NOT EXISTS custom_agents (
  agent_id           TEXT PRIMARY KEY,
  config_json        TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_model_catalogs (
  agent_id           TEXT PRIMARY KEY,
  models_json        TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
`;

/**
 * 配置 SQLite 运行时性能与一致性 PRAGMA（参见 `docs/02-storage-and-event-engine.md` 第 2 节）：
 * - `journal_mode = WAL` + `synchronous = NORMAL`：读写并发无互斥阻塞，兼顾高吞吐与掉电安全；
 * - `foreign_keys = ON`：强制开启外键约束，防止孤儿轮次/审批/检查点；
 * - `busy_timeout = 5000`：多进程并发短暂争用时等待最多 5 秒；
 * - `cache_size = -32768` + `temp_store = MEMORY`：分配 32 MiB 内存页缓存并将临时排序表常驻内存。
 */
export function configureSqlitePragmas(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA cache_size = -32768;
    PRAGMA temp_store = MEMORY;
  `);
}

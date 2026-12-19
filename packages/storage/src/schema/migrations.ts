/**
 * @fileoverview SQLite 幂等建表与存量本地库平滑迁移器。
 *
 * 架构定位：
 * - 守护进程 `ollied` 每次启动打开本地 `~/.ollie/state/ollie.db` 时调用 {@link migrateSqliteSchema}；
 * - 所有迁移均保证幂等、无损且原子化：
 *   1. 先执行基线建表 DDL；
 *   2. 通过 `PRAGMA table_info(...)` 检测存量表缺失的新增列，安全追加 `ALTER TABLE ADD COLUMN`；
 *   3. 若检测到早期旧库的 `threads.project_id` 仍为 `NOT NULL`，临时关闭外键并在 `BEGIN IMMEDIATE`
 *      事务内重建 `threads` 表放宽为可空，使存量库无缝支持无项目 Scratch 会话。
 */

import type { DatabaseSync } from "node:sqlite";
import { BASELINE_SCHEMA_SQL } from "./baseline.ts";

/**
 * 安全增量加列辅助函数：仅当指定列尚未存在于表中时才执行 `ALTER TABLE ADD COLUMN`。
 */
function safeAddColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * 执行基线建表与全部存量本地 SQLite 增量迁移。
 */
export function migrateSqliteSchema(db: DatabaseSync): void {
  db.exec(BASELINE_SCHEMA_SQL);

  // Phase 1 & v2 增量列迁移：兼容早期创建的本地 SQLite 文件，全部携带向后兼容默认值
  safeAddColumn(db, "projects", "default_execution_mode", "TEXT");
  safeAddColumn(db, "projects", "max_execution_mode", "TEXT");
  safeAddColumn(db, "threads", "preferred_reasoning_effort", "TEXT");
  safeAddColumn(db, "threads", "preferred_agent_mode", "TEXT");
  safeAddColumn(db, "threads", "previous_build_mode", "TEXT");
  safeAddColumn(db, "threads", "approval_allowlist_json", "TEXT NOT NULL DEFAULT '[]'");
  safeAddColumn(db, "threads", "parent_thread_id", "TEXT");
  safeAddColumn(db, "threads", "delegated_by_turn_id", "TEXT");
  safeAddColumn(db, "threads", "delegation_depth", "INTEGER NOT NULL DEFAULT 0");
  safeAddColumn(db, "turns", "reasoning_effort", "TEXT");
  safeAddColumn(db, "turns", "agent_mode", "TEXT");
  safeAddColumn(db, "turns", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
  safeAddColumn(db, "turns", "tool_activities_json", "TEXT NOT NULL DEFAULT '[]'");
  safeAddColumn(db, "turns", "plan_steps_json", "TEXT NOT NULL DEFAULT '[]'");
  safeAddColumn(db, "turns", "cooldown_reset_at", "TEXT");
  safeAddColumn(db, "turns", "thinking_text", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "approvals", "options_json", "TEXT NOT NULL DEFAULT '[]'");
  safeAddColumn(db, "approvals", "selected_option_id", "TEXT");

  db.exec(`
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
  `);

  // Phase 1 BYOS 多账号池持久化表幂等迁移（兼容存量未建该表的旧库与缺列旧表）
  db.exec(`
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
  `);
  safeAddColumn(db, "agent_accounts", "status", "TEXT NOT NULL DEFAULT 'healthy'");
  safeAddColumn(db, "agent_accounts", "cooldown_until", "TEXT");
  safeAddColumn(db, "agent_accounts", "priority", "INTEGER NOT NULL DEFAULT 100");
  safeAddColumn(db, "agent_accounts", "updated_at", "TEXT NOT NULL DEFAULT ''");

  // 放宽早期旧库 `threads.project_id` 的 NOT NULL 约束以支持无项目 Scratch 会话
  const threadCols = db.prepare("PRAGMA table_info(threads)").all() as {
    name: string;
    notnull: number;
  }[];
  const projectIdCol = threadCols.find((c) => c.name === "project_id");
  if (projectIdCol && projectIdCol.notnull === 1) {
    // 重建被外键引用的主表前需临时关闭 foreign_keys，并在 finally 中无条件恢复
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE threads_new (
          thread_id                  TEXT PRIMARY KEY,
          project_id                 TEXT REFERENCES projects(project_id),
          worktree_id                TEXT,
          title                      TEXT NOT NULL,
          source_surface             TEXT NOT NULL,
          active_turn_id             TEXT,
          running_turn_id            TEXT,
          preferred_agent            TEXT NOT NULL,
          preferred_model            TEXT NOT NULL,
          preferred_reasoning_effort TEXT,
          preferred_agent_mode       TEXT,
          previous_build_mode        TEXT,
          approval_allowlist_json    TEXT NOT NULL DEFAULT '[]',
          parent_thread_id           TEXT,
          delegated_by_turn_id       TEXT,
          delegation_depth           INTEGER NOT NULL DEFAULT 0,
          history_epoch              INTEGER NOT NULL DEFAULT 1,
          native_session_ref         TEXT,
          native_session_key         TEXT,
          version                    INTEGER NOT NULL DEFAULT 1,
          created_by                 TEXT NOT NULL REFERENCES users(user_id),
          created_at                 TEXT NOT NULL,
          updated_at                 TEXT NOT NULL
        );
        INSERT INTO threads_new (
          thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
          preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
          previous_build_mode, approval_allowlist_json, parent_thread_id, delegated_by_turn_id, delegation_depth,
          history_epoch, native_session_ref, native_session_key,
          version, created_by, created_at, updated_at
        )
        SELECT
          thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
          preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
          previous_build_mode, approval_allowlist_json, parent_thread_id, delegated_by_turn_id, delegation_depth,
          history_epoch, native_session_ref, native_session_key,
          version, created_by, created_at, updated_at
        FROM threads;
        DROP TABLE threads;
        ALTER TABLE threads_new RENAME TO threads;
        COMMIT;
      `);
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // 忽略事务已自动回滚时的二次异常
      }
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
}

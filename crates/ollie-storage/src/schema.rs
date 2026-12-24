//! Idempotent SQLite WAL pragmas, schema DDL, and migration runner for Ollie Desktop.

use ollie_core::{now_rfc3339, OllieError, OllieResult};
use rusqlite::{params, Connection};
use tracing::debug;

const SCHEMA_V1_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    repo_root_path TEXT NOT NULL,
    is_git_repo INTEGER NOT NULL DEFAULT 0,
    default_branch TEXT,
    default_agent_id TEXT NOT NULL,
    default_model_id TEXT,
    default_execution_mode TEXT NOT NULL,
    max_execution_mode TEXT,
    worktree_policy TEXT NOT NULL,
    system_prompt TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_updated_at ON projects(updated_at DESC);

CREATE TABLE IF NOT EXISTS threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    active_agent_id TEXT NOT NULL,
    active_model_id TEXT,
    reasoning_effort TEXT,
    execution_mode TEXT NOT NULL,
    native_session_id TEXT,
    native_session_agent_id TEXT,
    history_epoch INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    worktree_path TEXT,
    worktree_branch TEXT,
    total_input_tokens INTEGER NOT NULL DEFAULT 0,
    total_output_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_project_updated
    ON threads(project_id, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS turns (
    turn_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    model_id TEXT,
    reasoning_effort TEXT,
    execution_mode TEXT NOT NULL,
    prompt TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    steering_notes_json TEXT NOT NULL DEFAULT '[]',
    assistant_text TEXT NOT NULL DEFAULT '',
    reasoning_text TEXT NOT NULL DEFAULT '',
    tool_calls_json TEXT NOT NULL DEFAULT '[]',
    plan_items_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    error_message TEXT,
    pre_snapshot_ref TEXT,
    post_snapshot_ref TEXT,
    footprint_json TEXT,
    usage_json TEXT,
    context_mode TEXT NOT NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_turns_thread_seq ON turns(thread_id, seq ASC);

CREATE TABLE IF NOT EXISTS approvals (
    approval_id TEXT PRIMARY KEY,
    short_code TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    target_summary TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    status TEXT NOT NULL,
    decision TEXT,
    reason TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approvals(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_approvals_thread_status ON approvals(thread_id, status);

CREATE TABLE IF NOT EXISTS questions (
    question_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '[]',
    allow_multiple INTEGER NOT NULL DEFAULT 0,
    allow_free_text INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    answer TEXT,
    created_at TEXT NOT NULL,
    answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_questions_status_created ON questions(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_questions_thread_status ON questions(thread_id, status);

CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    label TEXT NOT NULL,
    home_dir TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    cooldown_until TEXT,
    last_error TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_accounts_agent_priority ON accounts(agent_id, priority ASC);

CREATE TABLE IF NOT EXISTS custom_agents (
    agent_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    command_json TEXT NOT NULL,
    protocol TEXT NOT NULL,
    env_allowlist_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    through_seq INTEGER NOT NULL,
    summary_markdown TEXT NOT NULL,
    token_estimate INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_thread_seq
    ON context_checkpoints(thread_id, through_seq DESC);

CREATE TABLE IF NOT EXISTS attachments (
    attachment_id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_sha256 ON attachments(sha256);

CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
    thread_id UNINDEXED,
    turn_id UNINDEXED,
    project_id UNINDEXED,
    title,
    body,
    tokenize = 'unicode61 remove_diacritics 2'
);
"#;

/// Configure recommended high-throughput desktop SQLite WAL pragmas on a connection.
pub fn apply_pragmas(conn: &Connection) -> OllieResult<()> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        ",
    )
    .map_err(|e| OllieError::Storage(format!("failed to apply SQLite pragmas: {e}")))
}

/// Detect a pre-v1.0 incompatible database file (e.g., an existing DB that already has
/// domain tables like `threads`/`projects`/`events` without our v1.0 `schema_migrations` marker).
pub fn is_incompatible_legacy_db(conn: &Connection) -> OllieResult<bool> {
    let user_table_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| OllieError::Storage(format!("failed to inspect sqlite_master: {e}")))?;

    if user_table_count == 0 {
        return Ok(false);
    }

    let has_migrations_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| OllieError::Storage(format!("failed to inspect schema_migrations: {e}")))?
        != 0;

    if !has_migrations_table {
        return Ok(true);
    }

    // Legacy databases may have a `schema_migrations` table with a different schema or without v1 `initial_schema`.
    let has_v1_marker: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 1 AND name = 'initial_schema')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0)
        != 0;

    Ok(!has_v1_marker)
}

const SCHEMA_V2_SQL: &str = r#"
ALTER TABLE projects ADD COLUMN default_reasoning_effort TEXT;
ALTER TABLE projects ADD COLUMN default_inference_speed TEXT;
ALTER TABLE threads ADD COLUMN inference_speed TEXT;
ALTER TABLE turns ADD COLUMN inference_speed TEXT;
"#;

/// Apply all pending schema migrations idempotently.
pub fn run_migrations(conn: &mut Connection) -> OllieResult<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );
        ",
    )
    .map_err(|e| OllieError::Storage(format!("failed to create schema_migrations table: {e}")))?;

    let migrations: &[(i64, &str, &str)] = &[
        (1, "initial_schema", SCHEMA_V1_SQL),
        (2, "add_effort_and_speed_columns", SCHEMA_V2_SQL),
    ];

    for &(version, name, sql) in migrations {
        let already_applied: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
                params![version],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| OllieError::Storage(format!("failed to check migration v{version}: {e}")))?
            != 0;

        if already_applied {
            continue;
        }

        debug!(version, name, "applying Ollie SQLite migration");
        let tx = conn
            .transaction()
            .map_err(|e| OllieError::Storage(format!("failed to start migration tx: {e}")))?;
        tx.execute_batch(sql)
            .map_err(|e| OllieError::Storage(format!("migration v{version} ({name}) failed: {e}")))?;
        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            params![version, name, now_rfc3339()],
        )
        .map_err(|e| OllieError::Storage(format!("failed to record migration v{version}: {e}")))?;
        tx.commit()
            .map_err(|e| OllieError::Storage(format!("failed to commit migration v{version}: {e}")))?;
    }

    Ok(())
}

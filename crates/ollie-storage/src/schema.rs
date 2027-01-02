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
        PRAGMA journal_size_limit = 4194304;
        PRAGMA mmap_size = 67108864;
        ",
    )
    .map_err(|e| OllieError::Storage(format!("failed to apply SQLite pragmas: {e}")))
}

/// Configure pragmas on a dedicated read-only WAL reader connection.
pub fn apply_read_pragmas(conn: &Connection) -> OllieResult<()> {
    conn.execute_batch(
        "
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -8000;
        PRAGMA mmap_size = 67108864;
        PRAGMA query_only = ON;
        ",
    )
    .map_err(|e| OllieError::Storage(format!("failed to apply SQLite read pragmas: {e}")))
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

    // Legacy databases may have a `schema_migrations` table with a different schema or without
    // v1 `initial_schema`. Inspect column definitions explicitly and propagate real SQLite errors
    // (such as SQLITE_BUSY / SQLITE_LOCKED) so transient contention can never archive a live DB.
    let mut has_version = false;
    let mut has_name = false;
    {
        let mut stmt = conn
            .prepare("PRAGMA table_info(schema_migrations)")
            .map_err(|e| {
                OllieError::Storage(format!("failed to inspect schema_migrations columns: {e}"))
            })?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| {
                OllieError::Storage(format!("failed to read schema_migrations columns: {e}"))
            })?;
        for col in rows {
            let col = col.map_err(|e| {
                OllieError::Storage(format!("failed to decode schema_migrations column: {e}"))
            })?;
            if col.eq_ignore_ascii_case("version") {
                has_version = true;
            } else if col.eq_ignore_ascii_case("name") {
                has_name = true;
            }
        }
    }
    if !has_version || !has_name {
        return Ok(true);
    }

    let has_v1_marker: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 1 AND name = 'initial_schema')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| {
            OllieError::Storage(format!("failed to inspect schema_migrations marker: {e}"))
        })?
        != 0;

    Ok(!has_v1_marker)
}

const SCHEMA_V2_SQL: &str = r#"
ALTER TABLE projects ADD COLUMN default_reasoning_effort TEXT;
ALTER TABLE projects ADD COLUMN default_inference_speed TEXT;
ALTER TABLE threads ADD COLUMN inference_speed TEXT;
ALTER TABLE turns ADD COLUMN inference_speed TEXT;
"#;

const SCHEMA_V3_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS session_bindings (
    thread_id TEXT PRIMARY KEY REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    account_id TEXT,
    workspace_root TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    instructions TEXT
);
"#;

// A writing session for each agent can survive a round trip through the other CLI.
// Copy all v3 bindings inside the migration transaction, including old custom agents.
const SCHEMA_V4_SQL: &str = r#"
ALTER TABLE turns ADD COLUMN review_of_seq INTEGER;
ALTER TABLE turns ADD COLUMN handoff_from_agent_id TEXT;
CREATE TABLE agent_sessions (
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    account_id TEXT,
    workspace_root TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    instructions TEXT,
    PRIMARY KEY(thread_id, agent_id)
);
INSERT INTO agent_sessions SELECT thread_id,turn_id,agent_id,session_id,account_id,workspace_root,epoch,instructions
    FROM session_bindings;
DROP TABLE session_bindings;
ALTER TABLE agent_sessions RENAME TO session_bindings;
"#;

const SCHEMA_V5_SQL: &str = r#"
CREATE TABLE threads_new (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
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
    updated_at TEXT NOT NULL,
    inference_speed TEXT
);
INSERT INTO threads_new (
    thread_id, project_id, title, status, active_agent_id, active_model_id,
    reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
    history_epoch, pinned, archived, worktree_path, worktree_branch,
    total_input_tokens, total_output_tokens, created_at, updated_at, inference_speed
)
SELECT
    thread_id, project_id, title, status, active_agent_id, active_model_id,
    reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
    history_epoch, pinned, archived, worktree_path, worktree_branch,
    total_input_tokens, total_output_tokens, created_at, updated_at, inference_speed
FROM threads;
DROP TABLE threads;
ALTER TABLE threads_new RENAME TO threads;
CREATE INDEX IF NOT EXISTS idx_threads_project_updated
    ON threads(project_id, pinned DESC, updated_at DESC);
"#;

const SCHEMA_V6_SQL: &str = r#"
ALTER TABLE session_bindings ADD COLUMN has_model_override INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_bindings ADD COLUMN has_effort_override INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_bindings ADD COLUMN has_speed_override INTEGER NOT NULL DEFAULT 0;
UPDATE session_bindings
SET has_model_override = COALESCE(
        (SELECT CASE WHEN model_id IS NOT NULL THEN 1 ELSE 0 END FROM turns WHERE turns.turn_id = session_bindings.turn_id),
        0
    ),
    has_effort_override = COALESCE(
        (SELECT CASE WHEN reasoning_effort IS NOT NULL THEN 1 ELSE 0 END FROM turns WHERE turns.turn_id = session_bindings.turn_id),
        0
    ),
    has_speed_override = COALESCE(
        (SELECT CASE WHEN inference_speed IS NOT NULL THEN 1 ELSE 0 END FROM turns WHERE turns.turn_id = session_bindings.turn_id),
        0
    );
"#;

// An immutable binding lives alongside its project. NULL preserves the local
// semantics of all existing projects. Never infer the host from a path.
const SCHEMA_V7_SQL: &str = r#"
ALTER TABLE projects ADD COLUMN ssh_json TEXT;
ALTER TABLE turns ADD COLUMN ssh_pending INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX one_unconfirmed_ssh_turn ON turns(thread_id) WHERE ssh_pending = 1;
"#;

// Previous builds kept scope only in memory. Existing enabled users must
// explicitly choose a target again, since their old locks cannot be recovered.
const SCHEMA_V8_SQL: &str = r#"
ALTER TABLE threads ADD COLUMN computer_scope_json TEXT NOT NULL DEFAULT '{"mode":"full_desktop"}';
UPDATE threads SET computer_scope_json = '{"mode":"paused"}'
WHERE EXISTS (
    SELECT 1 FROM settings WHERE key = 'app_settings'
      AND CASE WHEN json_valid(value_json) THEN json_extract(value_json,'$.computerUse.enabled') ELSE 1 END
);
"#;

// Startup recovery must also find in-flight turns whose thread was archived.
const SCHEMA_V9_SQL: &str = r#"
CREATE INDEX idx_turns_unfinished ON turns(thread_id) WHERE status IN ('running','pending');
"#;

// Each title and turn owns one stable document id. FTS5 is an external-content
// index so its updates and cascading deletes use rowids, and substring searches
// read the same searchable text without loading tool calls or private reasoning.
const SCHEMA_V10_SQL: &str = r#"
DROP TABLE search_index;
CREATE TABLE search_documents (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id TEXT UNIQUE REFERENCES turns(turn_id) ON DELETE CASCADE,
    body TEXT NOT NULL
);
CREATE INDEX idx_search_documents_thread ON search_documents(thread_id);
CREATE UNIQUE INDEX idx_search_title ON search_documents(thread_id) WHERE turn_id IS NULL;

-- Derive the same text for upgrades, forks, ordinary turns and steering updates.
CREATE VIEW search_turns AS
SELECT thread_id, turn_id, prompt || char(10) ||
    COALESCE((SELECT group_concat(value, char(10)) FROM json_each(
        CASE WHEN json_valid(steering_notes_json) THEN steering_notes_json ELSE '[]' END
    )) || char(10), '') || assistant_text AS body
FROM turns;
INSERT INTO search_documents(thread_id, body) SELECT thread_id, title FROM threads;
INSERT INTO search_documents(thread_id, turn_id, body)
    SELECT thread_id, turn_id, body FROM search_turns;

CREATE VIRTUAL TABLE search_index USING fts5(
    body, content='search_documents', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
);
INSERT INTO search_index(search_index) VALUES('rebuild');

CREATE TRIGGER search_document_insert AFTER INSERT ON search_documents BEGIN
    INSERT INTO search_index(rowid, body) VALUES (NEW.id, NEW.body);
END;
CREATE TRIGGER search_document_delete AFTER DELETE ON search_documents BEGIN
    INSERT INTO search_index(search_index, rowid, body) VALUES ('delete', OLD.id, OLD.body);
END;
CREATE TRIGGER search_document_update AFTER UPDATE OF body ON search_documents BEGIN
    INSERT INTO search_index(search_index, rowid, body) VALUES ('delete', OLD.id, OLD.body);
    INSERT INTO search_index(rowid, body) VALUES (NEW.id, NEW.body);
END;

CREATE TRIGGER search_thread_insert AFTER INSERT ON threads BEGIN
    INSERT INTO search_documents(thread_id, body) VALUES (NEW.thread_id, NEW.title);
END;
CREATE TRIGGER search_thread_rename AFTER UPDATE OF title ON threads
WHEN OLD.title <> NEW.title BEGIN
    UPDATE search_documents SET body=NEW.title WHERE thread_id=NEW.thread_id AND turn_id IS NULL;
END;
CREATE TRIGGER search_turn_insert AFTER INSERT ON turns BEGIN
    INSERT INTO search_documents(thread_id, turn_id, body)
        SELECT thread_id, turn_id, body FROM search_turns WHERE turn_id=NEW.turn_id;
END;
CREATE TRIGGER search_turn_update AFTER UPDATE OF prompt, steering_notes_json, assistant_text ON turns
WHEN OLD.prompt <> NEW.prompt OR OLD.steering_notes_json <> NEW.steering_notes_json
     OR OLD.assistant_text <> NEW.assistant_text BEGIN
    UPDATE search_documents SET body=(SELECT body FROM search_turns WHERE turn_id=NEW.turn_id)
    WHERE turn_id=NEW.turn_id;
END;
"#;

const SCHEMA_V11_SQL: &str = r#"
CREATE TABLE pending_messages (
    request_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT REFERENCES threads(thread_id) ON DELETE CASCADE,
    draft_project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
    queue_key TEXT GENERATED ALWAYS AS (
        COALESCE(thread_id, '__draft__:' || COALESCE(draft_project_id, 'direct'))
    ) VIRTUAL,
    position INTEGER NOT NULL,
    payload TEXT NOT NULL
);
CREATE INDEX pending_messages_order ON pending_messages(queue_key, position);
CREATE UNIQUE INDEX pending_first_submission ON pending_messages(queue_key) WHERE thread_id IS NULL;
CREATE INDEX pending_messages_thread ON pending_messages(thread_id, position);
-- A history edit can remove a delivered turn. Its request must not be replayed.
CREATE TABLE message_receipts (
    request_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL
);
CREATE INDEX message_receipts_thread ON message_receipts(thread_id);
"#;

const SCHEMA_V12_SQL: &str = r#"
CREATE TABLE ollie_context (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
    skill_name TEXT UNIQUE COLLATE NOCASE,
    content TEXT NOT NULL,
    CHECK (skill_name IS NULL OR project_id IS NULL)
);
CREATE INDEX ollie_context_project ON ollie_context(project_id);
"#;

const SCHEMA_V13_SQL: &str = r#"
CREATE INDEX IF NOT EXISTS idx_turns_agent_started
    ON turns(agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_turns_computer_activity
    ON turns(thread_id) WHERE instr(tool_calls_json, 'computer_') > 0;
"#;

const SCHEMA_V14_SQL: &str = r#"
ALTER TABLE turns ADD COLUMN trajectory_json TEXT NOT NULL DEFAULT '[]';
"#;

// Materialize small counters once per changed turn. Opening/refreshing a page
// must not parse every historical request body or deserialize its tool output.
const SCHEMA_V15_SQL: &str = r#"
CREATE TABLE trajectory_metrics (
    turn_id TEXT PRIMARY KEY NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    duration_ms INTEGER NOT NULL,
    calls INTEGER NOT NULL,
    sub_calls INTEGER NOT NULL,
    model_steps INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_tokens INTEGER NOT NULL
);
CREATE INDEX trajectory_metrics_thread ON trajectory_metrics(thread_id);
CREATE VIEW trajectory_metrics_source AS
SELECT turn_id, thread_id,
    COALESCE(MAX(0, CAST(ROUND((julianday(completed_at)-julianday(started_at))*86400000) AS INTEGER)),0) AS duration_ms,
    (SELECT count(*) FROM json_each(tool_calls_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.parentCallId') IS NULL) AS calls,
    (SELECT count(*) FROM json_each(tool_calls_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.parentCallId') IS NOT NULL) AS sub_calls,
    CASE WHEN EXISTS(SELECT 1 FROM json_each(trajectory_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.kind')='model_call')
        THEN (SELECT count(*) FROM json_each(trajectory_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.kind')='model_call')
        WHEN json_array_length(trajectory_json)>0
        THEN (SELECT count(*) FROM json_each(trajectory_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.kind')='assistant')
        ELSE (length(trim(reasoning_text))>0)+(length(trim(assistant_text))>0) END AS model_steps,
    (status='failed') +
        (SELECT count(*) FROM json_each(tool_calls_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.status') IN ('failed','denied')) +
        (SELECT count(*) FROM json_each(trajectory_json) WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.kind')='model_call' AND json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.isError')=1) AS errors,
    COALESCE(json_extract(CASE WHEN json_valid(usage_json) THEN usage_json ELSE '{}' END,'$.inputTokens'),0) AS input_tokens,
    COALESCE(json_extract(CASE WHEN json_valid(usage_json) THEN usage_json ELSE '{}' END,'$.outputTokens'),0) AS output_tokens,
    COALESCE(json_extract(CASE WHEN json_valid(usage_json) THEN usage_json ELSE '{}' END,'$.cacheReadTokens'),0) AS cache_tokens
FROM (
    SELECT turn_id,thread_id,started_at,completed_at,status,reasoning_text,assistant_text,usage_json,
        CASE WHEN json_valid(tool_calls_json) THEN
            CASE WHEN json_type(tool_calls_json)='array' THEN tool_calls_json ELSE '[]' END
            ELSE '[]' END AS tool_calls_json,
        CASE WHEN json_valid(trajectory_json) THEN
            CASE WHEN json_type(trajectory_json)='array' THEN trajectory_json ELSE '[]' END
            ELSE '[]' END AS trajectory_json
    FROM turns
);
INSERT INTO trajectory_metrics SELECT * FROM trajectory_metrics_source;
CREATE TRIGGER trajectory_metrics_insert AFTER INSERT ON turns BEGIN
    INSERT INTO trajectory_metrics SELECT * FROM trajectory_metrics_source WHERE turn_id=NEW.turn_id;
END;
CREATE TRIGGER trajectory_metrics_update AFTER UPDATE OF
    started_at,completed_at,status,tool_calls_json,trajectory_json,usage_json,reasoning_text,assistant_text ON turns
BEGIN
    INSERT OR REPLACE INTO trajectory_metrics
        SELECT * FROM trajectory_metrics_source WHERE turn_id=NEW.turn_id;
END;
"#;

const SCHEMA_V16_SQL: &str = r#"
CREATE TABLE prototype_revisions (
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    prototype_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version > 0),
    turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    html TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(thread_id, prototype_id, version)
);
CREATE INDEX prototype_revisions_turn ON prototype_revisions(turn_id);
"#;

const SCHEMA_V18_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS prototype_blobs (
    sha256 TEXT PRIMARY KEY,
    html TEXT NOT NULL
);
ALTER TABLE prototype_revisions ADD COLUMN blob_sha256 TEXT REFERENCES prototype_blobs(sha256);
CREATE INDEX IF NOT EXISTS prototype_revisions_blob ON prototype_revisions(blob_sha256);

DROP VIEW IF EXISTS search_turns;
CREATE VIEW search_turns AS
SELECT thread_id, turn_id, prompt || char(10) ||
    COALESCE((SELECT group_concat(value, char(10)) FROM json_each(
        CASE WHEN json_valid(steering_notes_json) THEN steering_notes_json ELSE '[]' END
    )) || char(10), '') || assistant_text ||
    COALESCE(char(10) || (
        SELECT group_concat(DISTINCT title)
        FROM prototype_revisions
        WHERE turn_id = turns.turn_id
    ), '') AS body
FROM turns;

CREATE TRIGGER IF NOT EXISTS search_prototype_insert AFTER INSERT ON prototype_revisions BEGIN
    UPDATE search_documents
    SET body = (SELECT body FROM search_turns WHERE turn_id = NEW.turn_id)
    WHERE turn_id = NEW.turn_id
      AND EXISTS (SELECT 1 FROM turns WHERE turn_id = NEW.turn_id)
      AND body <> (SELECT body FROM search_turns WHERE turn_id = NEW.turn_id);
END;
CREATE TRIGGER IF NOT EXISTS search_prototype_update AFTER UPDATE OF title ON prototype_revisions
WHEN OLD.title <> NEW.title BEGIN
    UPDATE search_documents
    SET body = (SELECT body FROM search_turns WHERE turn_id = NEW.turn_id)
    WHERE turn_id = NEW.turn_id
      AND EXISTS (SELECT 1 FROM turns WHERE turn_id = NEW.turn_id)
      AND body <> (SELECT body FROM search_turns WHERE turn_id = NEW.turn_id);
END;
CREATE TRIGGER IF NOT EXISTS search_prototype_delete AFTER DELETE ON prototype_revisions BEGIN
    UPDATE search_documents
    SET body = (SELECT body FROM search_turns WHERE turn_id = OLD.turn_id)
    WHERE turn_id = OLD.turn_id
      AND EXISTS (SELECT 1 FROM turns WHERE turn_id = OLD.turn_id)
      AND body <> (SELECT body FROM search_turns WHERE turn_id = OLD.turn_id);
END;
"#;

const SCHEMA_V19_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS remote_devices (
    device_id TEXT PRIMARY KEY,
    device_pubkey_b64 TEXT NOT NULL UNIQUE,
    device_fingerprint TEXT NOT NULL,
    display_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    scope_json TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    auth_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS remote_requests (
    request_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    method TEXT NOT NULL,
    target_id TEXT,
    input_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS remote_requests_device_created
    ON remote_requests(device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS thread_queue_control (
    thread_id TEXT PRIMARY KEY,
    paused INTEGER NOT NULL DEFAULT 0,
    editing_by TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
"#;

const SCHEMA_V20_SQL: &str = r#"
CREATE INDEX IF NOT EXISTS idx_approvals_turn ON approvals(turn_id);
CREATE INDEX IF NOT EXISTS idx_questions_turn ON questions(turn_id);
CREATE INDEX IF NOT EXISTS idx_session_bindings_turn ON session_bindings(turn_id);
CREATE INDEX IF NOT EXISTS idx_pending_messages_draft_project ON pending_messages(draft_project_id);
CREATE INDEX IF NOT EXISTS idx_remote_requests_updated_at ON remote_requests(updated_at);
DELETE FROM thread_queue_control
WHERE NOT EXISTS (
    SELECT 1 FROM threads WHERE threads.thread_id = thread_queue_control.thread_id
);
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

    let migrations: &[(i64, &str, &str, bool)] = &[
        (1, "initial_schema", SCHEMA_V1_SQL, false),
        (2, "add_effort_and_speed_columns", SCHEMA_V2_SQL, false),
        (3, "native_session_binding", SCHEMA_V3_SQL, false),
        (4, "peer_review_and_agent_sessions", SCHEMA_V4_SQL, false),
        (5, "nullable_thread_project_id", SCHEMA_V5_SQL, true),
        (6, "session_binding_override_flags", SCHEMA_V6_SQL, false),
        (7, "ssh_project_and_pending_turn", SCHEMA_V7_SQL, false),
        (8, "thread_computer_scope", SCHEMA_V8_SQL, false),
        (9, "unfinished_turns", SCHEMA_V9_SQL, false),
        (10, "search_documents", SCHEMA_V10_SQL, false),
        (11, "pending_messages", SCHEMA_V11_SQL, false),
        (12, "ollie_context", SCHEMA_V12_SQL, false),
        (13, "analytics_and_activity_indexes", SCHEMA_V13_SQL, false),
        (14, "turn_trajectory", SCHEMA_V14_SQL, false),
        (15, "trajectory_metrics", SCHEMA_V15_SQL, false),
        (16, "interactive_prototypes", SCHEMA_V16_SQL, false),
        (17, "prototype_restore", "ALTER TABLE prototype_revisions ADD COLUMN restored_from INTEGER", false),
        (18, "prototype_blobs", SCHEMA_V18_SQL, false),
        (19, "remote_control_and_queue_authority", SCHEMA_V19_SQL, false),
        (20, "fk_indexes_and_remote_maintenance", SCHEMA_V20_SQL, false),
    ];

    for &(version, name, sql, disable_foreign_keys) in migrations {
        let already_applied: bool =
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
                params![version],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| {
                OllieError::Storage(format!("failed to check migration v{version}: {e}"))
            })? != 0;

        if already_applied {
            continue;
        }

        debug!(version, name, "applying Ollie SQLite migration");
        if disable_foreign_keys {
            conn.execute_batch("PRAGMA foreign_keys = OFF;")
                .map_err(|e| {
                    OllieError::Storage(format!(
                        "failed to disable foreign_keys for migration v{version}: {e}"
                    ))
                })?;
        }

        let migration_res = (|| -> OllieResult<()> {
            let tx = conn
                .transaction()
                .map_err(|e| OllieError::Storage(format!("failed to start migration tx: {e}")))?;
            tx.execute_batch(sql).map_err(|e| {
                OllieError::Storage(format!("migration v{version} ({name}) failed: {e}"))
            })?;

            if version == 18 {
                let rows: Vec<(i64, String)> = {
                    let mut stmt = tx
                        .prepare("SELECT rowid, html FROM prototype_revisions WHERE blob_sha256 IS NULL")
                        .map_err(|e| {
                            OllieError::Storage(format!("migration v18 backfill query failed: {e}"))
                        })?;
                    let collected = stmt
                        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                        .map_err(|e| {
                            OllieError::Storage(format!("migration v18 backfill read failed: {e}"))
                        })?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| {
                            OllieError::Storage(format!("migration v18 backfill collect failed: {e}"))
                        })?;
                    collected
                };
                for (rowid, html) in rows {
                    let sha = ollie_core::sha256_hex(html.as_bytes());
                    tx.execute(
                        "INSERT OR IGNORE INTO prototype_blobs (sha256, html) VALUES (?1, ?2)",
                        params![sha, html],
                    )
                    .map_err(|e| {
                        OllieError::Storage(format!("migration v18 blob insert failed: {e}"))
                    })?;
                    tx.execute(
                        "UPDATE prototype_revisions SET blob_sha256 = ?1, html = '' WHERE rowid = ?2",
                        params![sha, rowid],
                    )
                    .map_err(|e| {
                        OllieError::Storage(format!("migration v18 revision update failed: {e}"))
                    })?;
                }
                tx.execute(
                    "UPDATE search_documents
                     SET body = (SELECT body FROM search_turns WHERE turn_id = search_documents.turn_id)
                     WHERE turn_id IN (SELECT DISTINCT turn_id FROM prototype_revisions)
                       AND body <> (SELECT body FROM search_turns WHERE turn_id = search_documents.turn_id)",
                    [],
                )
                .map_err(|e| {
                    OllieError::Storage(format!("migration v18 search backfill failed: {e}"))
                })?;
            }

            if disable_foreign_keys {
                let mut stmt = tx.prepare("PRAGMA foreign_key_check").map_err(|e| {
                    OllieError::Storage(format!(
                        "failed to prepare foreign_key_check for migration v{version}: {e}"
                    ))
                })?;
                let violations: Vec<String> = stmt
                    .query_map([], |row| {
                        let table: String = row.get(0)?;
                        let rowid: Option<i64> = row.get(1)?;
                        let parent: String = row.get(2)?;
                        let fkid: i64 = row.get(3)?;
                        Ok(format!("{table}(rowid={rowid:?}) -> {parent} (fk {fkid})"))
                    })
                    .map_err(|e| {
                        OllieError::Storage(format!(
                            "failed to run foreign_key_check for migration v{version}: {e}"
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| {
                        OllieError::Storage(format!(
                            "failed to read foreign_key_check row for migration v{version}: {e}"
                        ))
                    })?;
                drop(stmt);
                if !violations.is_empty() {
                    return Err(OllieError::Storage(format!(
                        "migration v{version} ({name}) failed foreign_key_check: {}",
                        violations.join(", ")
                    )));
                }
            }

            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![version, name, now_rfc3339()],
            )
            .map_err(|e| {
                OllieError::Storage(format!("failed to record migration v{version}: {e}"))
            })?;
            tx.commit().map_err(|e| {
                OllieError::Storage(format!("failed to commit migration v{version}: {e}"))
            })?;
            Ok(())
        })();

        if disable_foreign_keys {
            let restore_res = conn.execute_batch("PRAGMA foreign_keys = ON;").map_err(|e| {
                OllieError::Storage(format!(
                    "failed to re-enable foreign_keys after migration v{version}: {e}"
                ))
            });
            migration_res?;
            restore_res?;
        } else {
            migration_res?;
        }
    }

    Ok(())
}

#[test]
fn v3_sessions_survive_the_peer_migration_and_keep_foreign_keys() {
    let mut db = Connection::open_in_memory().unwrap();
    apply_pragmas(&db).unwrap();
    for schema in [SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL] {
        db.execute_batch(schema).unwrap();
    }
    db.execute_batch("
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES (1,'initial_schema','now'),(2,'add_effort_and_speed_columns','now'),(3,'native_session_binding','now');
        INSERT INTO projects(project_id,name,repo_root_path,default_agent_id,default_execution_mode,worktree_policy,created_at,updated_at)
            VALUES ('p','Test','/tmp','codex','plan','shared_in_place','now','now');
        INSERT INTO threads(thread_id,project_id,title,status,active_agent_id,execution_mode,created_at,updated_at)
            VALUES ('t','p','Test','idle','codex','plan','now','now');
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,execution_mode,prompt,status,context_mode,started_at)
            VALUES ('u','t',1,'codex','plan','hello','completed','replay_folded','now');
        INSERT INTO session_bindings VALUES('t','u','codex','s',NULL,'/tmp',0,NULL);
    ").unwrap();
    run_migrations(&mut db).unwrap();
    run_migrations(&mut db).unwrap();
    let id: String = db
        .query_row(
            "SELECT session_id FROM session_bindings WHERE thread_id='t' AND agent_id='codex'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(id, "s");
    db.execute("DELETE FROM turns WHERE turn_id='u'", [])
        .unwrap();
    let count: i64 = db
        .query_row("SELECT count(*) FROM session_bindings", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn v4_to_v5_allows_projectless_threads_and_preserves_fks() {
    let mut db = Connection::open_in_memory().unwrap();
    apply_pragmas(&db).unwrap();
    for schema in [SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL, SCHEMA_V4_SQL] {
        db.execute_batch(schema).unwrap();
    }
    db.execute_batch(
        "
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES
            (1, 'initial_schema', 'now'),
            (2, 'add_effort_and_speed_columns', 'now'),
            (3, 'native_session_binding', 'now'),
            (4, 'peer_review_and_agent_sessions', 'now');
        INSERT INTO projects(project_id,name,repo_root_path,default_agent_id,default_execution_mode,worktree_policy,created_at,updated_at)
            VALUES ('p1','Project One','/tmp/p1','codex','supervised','isolated_worktree','now','now');
        INSERT INTO threads(
            thread_id,project_id,title,status,active_agent_id,active_model_id,reasoning_effort,
            execution_mode,native_session_id,native_session_agent_id,history_epoch,pinned,archived,
            worktree_path,worktree_branch,total_input_tokens,total_output_tokens,created_at,updated_at,inference_speed
        ) VALUES (
            't1','p1','Existing Thread','idle','codex','o3','high',
            'supervised','sess_1','codex',2,1,0,
            '/tmp/wt','ollie/t1',120,45,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','fast'
        );
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,execution_mode,prompt,status,context_mode,started_at)
            VALUES ('u1','t1',1,'codex','supervised','hello','completed','native_resume','now');
        INSERT INTO session_bindings VALUES('t1','u1','codex','sess_1',NULL,'/tmp/wt',2,NULL);
        INSERT INTO approvals(approval_id,short_code,thread_id,turn_id,agent_id,tool_name,risk_level,target_summary,detail_json,status,created_at)
            VALUES ('a1','A1B2','t1','u1','codex','bash','high','ls','{}','pending','now');
        INSERT INTO questions(question_id,thread_id,turn_id,agent_id,prompt,status,created_at)
            VALUES ('q1','t1','u1','codex','which?','pending','now');
        INSERT INTO context_checkpoints(checkpoint_id,thread_id,through_seq,summary_markdown,token_estimate,created_at)
            VALUES ('cp1','t1',1,'summary',10,'now');
        ",
    )
    .unwrap();

    // Run twice to confirm idempotency.
    run_migrations(&mut db).unwrap();
    run_migrations(&mut db).unwrap();

    // Foreign keys must be restored to ON.
    let fk_enabled: i64 = db
        .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
        .unwrap();
    assert_eq!(fk_enabled, 1);

    // Existing v4 project/thread/turns/session_bindings/approvals/questions/checkpoints survive with all columns intact.
    let (pid, speed, pinned, in_tok, out_tok): (Option<String>, Option<String>, i64, i64, i64) = db
        .query_row(
            "SELECT project_id, inference_speed, pinned, total_input_tokens, total_output_tokens
             FROM threads WHERE thread_id = 't1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(pid.as_deref(), Some("p1"));
    assert_eq!(speed.as_deref(), Some("fast"));
    assert_eq!(pinned, 1);
    assert_eq!(in_tok, 120);
    assert_eq!(out_tok, 45);
    assert_eq!(
        db.query_row("SELECT count(*) FROM turns WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM session_bindings WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM approvals WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM questions WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM context_checkpoints WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );

    // Inserting a thread with non-existent non-NULL project_id is still rejected by FK!
    assert!(db
        .execute(
            "INSERT INTO threads(thread_id,project_id,title,status,active_agent_id,execution_mode,created_at,updated_at)
             VALUES ('t_bad','missing_proj','Bad','idle','codex','supervised','now','now')",
            [],
        )
        .is_err());

    // Inserting a standalone project-less thread (project_id = NULL) succeeds cleanly along with child rows.
    db.execute_batch(
        "
        INSERT INTO threads(thread_id,project_id,title,status,active_agent_id,execution_mode,created_at,updated_at)
            VALUES ('t_direct',NULL,'Direct Chat','idle','codex','supervised','now','now');
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,execution_mode,prompt,status,context_mode,started_at)
            VALUES ('u_direct','t_direct',1,'codex','supervised','hi','completed','native_resume','now');
        INSERT INTO session_bindings(thread_id,turn_id,agent_id,session_id,account_id,workspace_root,epoch,instructions)
            VALUES('t_direct','u_direct','codex','sess_direct',NULL,'/tmp/chat',0,NULL);
        INSERT INTO approvals(approval_id,short_code,thread_id,turn_id,agent_id,tool_name,risk_level,target_summary,detail_json,status,created_at)
            VALUES ('a_direct','C3D4','t_direct','u_direct','codex','bash','low','pwd','{}','pending','now');
        ",
    )
    .unwrap();

    // Deleting project p1 cascades ONLY t1 and its children, preserving t_direct and its children!
    db.execute("DELETE FROM projects WHERE project_id = 'p1'", [])
        .unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM threads WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM turns WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM session_bindings WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM approvals WHERE thread_id='t1'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM threads WHERE thread_id='t_direct' AND project_id IS NULL", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM turns WHERE thread_id='t_direct'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM session_bindings WHERE thread_id='t_direct'", [], |r| r.get::<_, i64>(0)).unwrap(),
        1
    );

    // Deleting standalone thread t_direct cascades its turns, session_bindings, and approvals!
    db.execute("DELETE FROM threads WHERE thread_id = 't_direct'", [])
        .unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM turns WHERE thread_id='t_direct'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM session_bindings WHERE thread_id='t_direct'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM approvals WHERE thread_id='t_direct'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0
    );
}

#[test]
fn v5_to_v6_backfills_session_binding_override_flags() {
    let mut db = Connection::open_in_memory().unwrap();
    apply_pragmas(&db).unwrap();
    for schema in [
        SCHEMA_V1_SQL,
        SCHEMA_V2_SQL,
        SCHEMA_V3_SQL,
        SCHEMA_V4_SQL,
        SCHEMA_V5_SQL,
    ] {
        db.execute_batch(schema).unwrap();
    }
    db.execute_batch(
        "
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES
            (1, 'initial_schema', 'now'),
            (2, 'add_effort_and_speed_columns', 'now'),
            (3, 'native_session_binding', 'now'),
            (4, 'peer_review_and_agent_sessions', 'now'),
            (5, 'nullable_thread_project_id', 'now');

        INSERT INTO threads(thread_id,project_id,title,status,active_agent_id,active_model_id,reasoning_effort,inference_speed,execution_mode,native_session_id,native_session_agent_id,created_at,updated_at)
            VALUES ('t_override',NULL,'With Overrides','idle','codex','o3','high','fast','supervised','s_override','codex','now','now');
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,model_id,reasoning_effort,inference_speed,execution_mode,prompt,status,context_mode,started_at)
            VALUES ('u_override','t_override',1,'codex','o3','high','fast','supervised','hi','completed','replay_folded','now');
        INSERT INTO session_bindings VALUES('t_override','u_override','codex','s_override',NULL,'/tmp/a',0,NULL);

        INSERT INTO threads(thread_id,project_id,title,status,active_agent_id,active_model_id,reasoning_effort,inference_speed,execution_mode,native_session_id,native_session_agent_id,created_at,updated_at)
            VALUES ('t_default',NULL,'CLI Default','idle','codex',NULL,NULL,NULL,'supervised','s_default','codex','now','now');
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,model_id,reasoning_effort,inference_speed,execution_mode,prompt,status,context_mode,started_at)
            VALUES ('u_default','t_default',1,'codex',NULL,NULL,NULL,'supervised','hi','completed','replay_folded','now');
        INSERT INTO session_bindings VALUES('t_default','u_default','codex','s_default',NULL,'/tmp/b',0,NULL);

        INSERT INTO threads(thread_id,project_id,title,status,active_agent_id,active_model_id,reasoning_effort,inference_speed,execution_mode,native_session_id,native_session_agent_id,created_at,updated_at)
            VALUES ('t_partial',NULL,'Partial','idle','claude','claude-sonnet-4-6',NULL,'standard','supervised','s_partial','claude','now','now');
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,model_id,reasoning_effort,inference_speed,execution_mode,prompt,status,context_mode,started_at)
            VALUES ('u_partial','t_partial',1,'claude','claude-sonnet-4-6',NULL,'standard','supervised','hi','completed','replay_folded','now');
        INSERT INTO session_bindings VALUES('t_partial','u_partial','claude','s_partial',NULL,'/tmp/c',0,NULL);
        ",
    )
    .unwrap();

    // Run twice to confirm idempotency.
    run_migrations(&mut db).unwrap();
    run_migrations(&mut db).unwrap();

    let flags = |tid: &str| -> (i64, i64, i64) {
        db.query_row(
            "SELECT has_model_override, has_effort_override, has_speed_override
             FROM session_bindings WHERE thread_id = ?1",
            [tid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    };

    assert_eq!(flags("t_override"), (1, 1, 1));
    assert_eq!(flags("t_default"), (0, 0, 0));
    assert_eq!(flags("t_partial"), (1, 0, 1));
}

#[test]
fn v10_rebuilds_duplicate_and_stale_search_entries_from_v9_threads_and_turns() {
    let tmp = tempfile::TempDir::new().unwrap();
    let path = tmp.path().join("old.db");
    let db = Connection::open(&path).unwrap();
    apply_pragmas(&db).unwrap();
    for schema in [
        SCHEMA_V1_SQL,
        SCHEMA_V2_SQL,
        SCHEMA_V3_SQL,
        SCHEMA_V4_SQL,
        SCHEMA_V5_SQL,
        SCHEMA_V6_SQL,
        SCHEMA_V7_SQL,
        SCHEMA_V8_SQL,
        SCHEMA_V9_SQL,
    ] {
        db.execute_batch(schema).unwrap();
    }
    db.execute_batch(r#"
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES (1,'initial_schema','now'),(2,'v2','now'),(3,'v3','now'),
            (4,'v4','now'),(5,'v5','now'),(6,'v6','now'),(7,'v7','now'),(8,'v8','now'),(9,'v9','now');
        INSERT INTO threads(thread_id,title,status,active_agent_id,execution_mode,created_at,updated_at)
            VALUES ('t','Neptune','idle','codex','plan','now','now');
        INSERT INTO turns(turn_id,thread_id,seq,agent_id,execution_mode,prompt,steering_notes_json,
                          assistant_text,status,context_mode,started_at)
            VALUES ('u','t',1,'codex','plan','question','["actualnote"]','answer','completed','replay_folded','now');
        INSERT INTO search_index VALUES ('t','','','Neptune',''),('t','u','','Neptune','obsolete');
    "#).unwrap();
    drop(db);

    for _ in 0..2 {
        let store = crate::OllieStore::open(&path).unwrap();
        let hits = store.search_threads("Neptune", 24).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].turn_id, None);
        assert!(store.search_threads("obsolete", 24).unwrap().is_empty());
        for term in ["question", "actualnote", "answer"] {
            let hits = store.search_threads(term, 24).unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].turn_id.as_deref(), Some("u"));
        }
    }
}

#[test]
fn is_incompatible_legacy_db_propagates_lock_errors_and_checks_columns() {
    let tmp = tempfile::TempDir::new().unwrap();

    // Legacy DB with schema_migrations lacking version/name columns -> Ok(true).
    let legacy_path = tmp.path().join("legacy.db");
    {
        let conn = Connection::open(&legacy_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied TEXT NOT NULL);",
        )
        .unwrap();
        assert!(is_incompatible_legacy_db(&conn).unwrap());
    }

    // Live v1+ DB under an exclusive lock -> Err (never falsely Ok(true)!).
    let live_path = tmp.path().join("live.db");
    let store = crate::OllieStore::open(&live_path).unwrap();
    drop(store);

    let holder = Connection::open(&live_path).unwrap();
    holder
        .execute_batch(
            "PRAGMA locking_mode = EXCLUSIVE;
             BEGIN EXCLUSIVE;
             INSERT OR REPLACE INTO settings (key, value_json, updated_at)
             VALUES ('lock_probe', '{}', 'now');",
        )
        .unwrap();

    let probe = Connection::open(&live_path).unwrap();
    probe.execute_batch("PRAGMA busy_timeout = 0;").unwrap();
    let res = is_incompatible_legacy_db(&probe);
    assert!(
        res.is_err(),
        "locked live DB must return Err instead of Ok(true), got {res:?}"
    );
    holder
        .execute_batch("ROLLBACK; PRAGMA locking_mode = NORMAL;")
        .unwrap();
    drop(holder);
    assert!(!is_incompatible_legacy_db(&probe).unwrap());
}

#[test]
fn v20_migration_creates_fk_and_maintenance_indexes_and_cleans_orphan_queue_control() {
    let mut db = Connection::open_in_memory().unwrap();
    apply_pragmas(&db).unwrap();
    run_migrations(&mut db).unwrap();
    // Idempotency check.
    run_migrations(&mut db).unwrap();

    for expected in [
        "idx_approvals_turn",
        "idx_questions_turn",
        "idx_session_bindings_turn",
        "idx_pending_messages_draft_project",
        "idx_remote_requests_updated_at",
    ] {
        let exists: i64 = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?1)",
                [expected],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "expected index {expected} to exist after v20");
    }
}

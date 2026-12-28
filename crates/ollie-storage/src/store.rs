//! Thread-safe embedded SQLite store (`OllieStore`) with WAL mode, transactional CRUD,
//! FTS5 full-text search with safe query sanitization + LIKE fallback, and SHA-256 attachment staging.

use crate::schema::{
    apply_pragmas, apply_read_pragmas, is_incompatible_legacy_db, run_migrations,
};
use ollie_core::{
    new_id, now_rfc3339, AgentExecutionMode, AgentProtocolKind, AppSettings,
    ApprovalDecision, ApprovalRequest, ApprovalStatus, AttachmentRef, ByosAccount,
    ContextCheckpoint, ContextExecutionMode, CreateAccountInput, CreateProjectInput,
    CreateThreadInput, CustomAgentConfig, OllieError, OllieResult, PlanItem, ProjectRecord,
    QuestionOption, QuestionRequest, QuestionStatus, RiskLevel, SearchHit, ThreadRecord,
    ThreadComputerScope, ThreadStatus, TokenUsage, ToolCallRecord, TurnArtifactFootprint, TurnRecord, TurnStatus,
    UpdateProjectInput, UpdateThreadInput, WorktreePolicy,
};
use parking_lot::{Mutex, MutexGuard};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row, Transaction};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::{debug, warn};

#[path = "attachments.rs"]
mod attachments;
#[path = "history.rs"]
mod history;
pub use history::{SessionBinding, SnapshotRecord};

const SETTINGS_KEY: &str = "app_settings";

/// Atomic runtime state update for an existing thread.
#[derive(Debug, Clone, Default)]
pub struct ThreadRuntimeUpdate {
    pub status: Option<ThreadStatus>,
    pub native_session_id: Option<Option<String>>,
    pub native_session_agent_id: Option<Option<String>>,
    pub worktree_path: Option<Option<String>>,
    pub worktree_branch: Option<Option<String>>,
    pub add_input_tokens: i64,
    pub add_output_tokens: i64,
    pub title: Option<String>,
}

/// Thread-safe embedded SQLite storage engine backed by a single-writer `parking_lot::Mutex`
/// and, for file-backed databases, a dedicated read-only WAL reader connection.
pub struct OllieStore {
    // Declared before `conn` so the read-only handle closes first on drop,
    // allowing the writer connection to checkpoint and clean up WAL sidecars.
    read_conn: Option<Mutex<Connection>>,
    conn: Mutex<Connection>,
}

impl OllieStore {
    /// Open (or create) the persistent SQLite database at `path`, applying WAL pragmas and migrations.
    ///
    /// If an incompatible legacy database file already exists at `path`, it is safely rotated to a
    /// `.legacy-<timestamp>.bak` sibling before initializing the fresh v1.0 schema.
    pub fn open(path: &Path) -> OllieResult<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut conn = Connection::open(path)
            .map_err(|e| OllieError::Storage(format!("failed to open database {:?}: {e}", path)))?;
        if is_incompatible_legacy_db(&conn)? {
            drop(conn);
            let backup_path = archive_legacy_db_files(path)?;
            warn!(
                ?path,
                ?backup_path,
                "archived incompatible legacy Ollie database and initialized fresh v1.0 schema"
            );
            conn = Connection::open(path).map_err(|e| {
                OllieError::Storage(format!("failed to open fresh database {:?}: {e}", path))
            })?;
        }
        apply_pragmas(&conn)?;
        run_migrations(&mut conn)?;
        let read_conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| {
            OllieError::Storage(format!(
                "failed to open read-only database {:?}: {e}",
                path
            ))
        })?;
        apply_read_pragmas(&read_conn)?;
        debug!(?path, "opened OllieStore SQLite database");
        Ok(Self {
            read_conn: Some(Mutex::new(read_conn)),
            conn: Mutex::new(conn),
        })
    }

    /// Open an isolated in-memory SQLite database (ideal for fast unit and integration tests).
    pub fn open_in_memory() -> OllieResult<Self> {
        let mut conn = Connection::open_in_memory()
            .map_err(|e| OllieError::Storage(format!("failed to open in-memory database: {e}")))?;
        apply_pragmas(&conn)?;
        run_migrations(&mut conn)?;
        Ok(Self {
            read_conn: None,
            conn: Mutex::new(conn),
        })
    }

    /// Acquire the dedicated read-only WAL connection when available (file-backed DBs),
    /// falling back to the primary connection for in-memory databases.
    pub(crate) fn read_conn(&self) -> MutexGuard<'_, Connection> {
        self.read_conn.as_ref().unwrap_or(&self.conn).lock()
    }

    // -------------------------------------------------------------------------
    // Settings
    // -------------------------------------------------------------------------

    pub fn get_settings(&self) -> OllieResult<AppSettings> {
        let conn = self.conn.lock();
        get_settings_tx(&conn)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> OllieResult<AppSettings> {
        let conn = self.conn.lock();
        let json = serde_json::to_string(settings)?;
        let now = now_rfc3339();
        conn.execute(
            "INSERT INTO settings (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![SETTINGS_KEY, json, now],
        )
        .map_err(storage_err)?;
        Ok(settings.clone())
    }

    // -------------------------------------------------------------------------
    // Projects
    // -------------------------------------------------------------------------

    pub fn create_project(
        &self,
        input: CreateProjectInput,
        is_git_repo: bool,
        default_branch: Option<String>,
    ) -> OllieResult<ProjectRecord> {
        let name = input.name.trim().to_string();
        let repo_root_path = input.repo_root_path.trim().to_string();
        if name.is_empty() {
            return Err(OllieError::InvalidInput(
                "project name cannot be empty".to_string(),
            ));
        }
        if repo_root_path.is_empty() {
            return Err(OllieError::InvalidInput(
                "project repo_root_path cannot be empty".to_string(),
            ));
        }

        let now = now_rfc3339();
        let max_mode = input.max_execution_mode;
        let default_mode = input
            .default_execution_mode
            .unwrap_or(AgentExecutionMode::Supervised)
            .clamp_to_ceiling(max_mode);

        let record = ProjectRecord {
            ssh: input.ssh,
            project_id: new_id("proj"),
            name,
            repo_root_path,
            is_git_repo,
            default_branch,
            default_agent_id: input
                .default_agent_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "codex".to_string()),
            default_model_id: clean_opt_string(input.default_model_id),
            default_reasoning_effort: clean_opt_string(input.default_reasoning_effort),
            default_inference_speed: clean_opt_string(input.default_inference_speed),
            default_execution_mode: default_mode,
            max_execution_mode: max_mode,
            worktree_policy: input.worktree_policy.unwrap_or_default(),
            system_prompt: clean_opt_string(input.system_prompt),
            created_at: now.clone(),
            updated_at: now,
        };

        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO projects (
                project_id, name, repo_root_path, is_git_repo, default_branch,
                default_agent_id, default_model_id, default_reasoning_effort, default_inference_speed,
                default_execution_mode, max_execution_mode,
                worktree_policy, system_prompt, created_at, updated_at, ssh_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                record.project_id,
                record.name,
                record.repo_root_path,
                bool_to_int(record.is_git_repo),
                record.default_branch,
                record.default_agent_id,
                record.default_model_id,
                record.default_reasoning_effort,
                record.default_inference_speed,
                record.default_execution_mode.as_str(),
                record.max_execution_mode.map(|m| m.as_str()),
                worktree_policy_to_str(record.worktree_policy),
                record.system_prompt,
                record.created_at,
                record.updated_at,
                record.ssh.as_ref().map(serde_json::to_string).transpose()?,
            ],
        )
        .map_err(storage_err)?;

        Ok(record)
    }

    pub fn get_project(&self, project_id: &str) -> OllieResult<ProjectRecord> {
        let conn = self.conn.lock();
        get_project_tx(&conn, project_id)
    }

    pub fn list_projects(&self) -> OllieResult<Vec<ProjectRecord>> {
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(
                "SELECT project_id, name, repo_root_path, is_git_repo, default_branch,
                        default_agent_id, default_model_id, default_execution_mode, max_execution_mode,
                        worktree_policy, system_prompt, created_at, updated_at,
                        default_reasoning_effort, default_inference_speed, ssh_json
                 FROM projects
                 ORDER BY updated_at DESC, created_at DESC",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map([], map_project_row)
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        Ok(rows)
    }

    pub fn update_project(&self, input: UpdateProjectInput) -> OllieResult<ProjectRecord> {
        let conn = self.conn.lock();
        let mut project = get_project_tx(&conn, &input.project_id)?;

        if let Some(servers) = input.ssh_mcp_servers {
            let ssh = project.ssh.as_mut().ok_or_else(|| {
                OllieError::InvalidInput("Remote MCP settings require an SSH project".into())
            })?;
            ssh.mcp_servers = servers;
        }
        if let Some(proxy) = input.ssh_proxy {
            let ssh = project.ssh.as_mut().ok_or_else(|| {
                OllieError::InvalidInput("Proxy settings require an SSH project".into())
            })?;
            ssh.proxy = proxy;
        }
        if let Some(name) = input.name {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(OllieError::InvalidInput(
                    "project name cannot be empty".to_string(),
                ));
            }
            project.name = trimmed.to_string();
        }
        if let Some(agent_id) = input.default_agent_id {
            let trimmed = agent_id.trim();
            if !trimmed.is_empty() {
                project.default_agent_id = trimmed.to_string();
            }
        }
        if let Some(model_opt) = input.default_model_id {
            project.default_model_id = clean_opt_string(model_opt);
        }
        if let Some(effort_opt) = input.default_reasoning_effort {
            project.default_reasoning_effort = clean_opt_string(effort_opt);
        }
        if let Some(speed_opt) = input.default_inference_speed {
            project.default_inference_speed = clean_opt_string(speed_opt);
        }
        if let Some(max_mode_opt) = input.max_execution_mode {
            project.max_execution_mode = max_mode_opt;
        }
        if let Some(default_mode) = input.default_execution_mode {
            project.default_execution_mode = default_mode;
        }
        project.default_execution_mode = project
            .default_execution_mode
            .clamp_to_ceiling(project.max_execution_mode);
        if let Some(policy) = input.worktree_policy {
            project.worktree_policy = policy;
        }
        if let Some(prompt_opt) = input.system_prompt {
            project.system_prompt = clean_opt_string(prompt_opt);
        }
        project.updated_at = now_rfc3339();

        conn.execute(
            "UPDATE projects SET
                name = ?2,
                default_agent_id = ?3,
                default_model_id = ?4,
                default_reasoning_effort = ?5,
                default_inference_speed = ?6,
                default_execution_mode = ?7,
                max_execution_mode = ?8,
                worktree_policy = ?9,
                system_prompt = ?10,
                updated_at = ?11,
                ssh_json = ?12
             WHERE project_id = ?1",
            params![
                project.project_id,
                project.name,
                project.default_agent_id,
                project.default_model_id,
                project.default_reasoning_effort,
                project.default_inference_speed,
                project.default_execution_mode.as_str(),
                project.max_execution_mode.map(|m| m.as_str()),
                worktree_policy_to_str(project.worktree_policy),
                project.system_prompt,
                project.updated_at,
                project.ssh.as_ref().map(serde_json::to_string).transpose()?,
            ],
        )
        .map_err(storage_err)?;

        Ok(project)
    }

    pub fn delete_project(&self, project_id: &str) -> OllieResult<()> {
        self.delete_project_checked(project_id, None)
    }

    /// Ensure the cascading delete cannot remove a conversation created during
    /// filesystem checks, even through another connection to the database.
    pub fn delete_project_checked(
        &self,
        project_id: &str,
        expected_threads: Option<&HashSet<String>>,
    ) -> OllieResult<()> {
        if project_id.trim().is_empty() {
            return Err(OllieError::NotFound(format!("project {project_id}")));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        if let Some(expected) = expected_threads {
            let mut stmt = tx
                .prepare("SELECT thread_id FROM threads WHERE project_id = ?1")
                .map_err(storage_err)?;
            let current = stmt
                .query_map([project_id], |row| row.get::<_, String>(0))
                .map_err(storage_err)?
                .collect::<Result<HashSet<_>, _>>()
                .map_err(storage_err)?;
            if &current != expected {
                return Err(OllieError::InvalidInput(
                    "Project conversations changed. Review the deletion again.".into(),
                ));
            }
        }
        tx.execute(
            "DELETE FROM search_index WHERE project_id = ?1 AND project_id != ''",
            params![project_id],
        )
        .map_err(storage_err)?;
        let affected = tx
            .execute(
                "DELETE FROM projects WHERE project_id = ?1",
                params![project_id],
            )
            .map_err(storage_err)?;
        if affected == 0 {
            return Err(OllieError::NotFound(format!("project {project_id}")));
        }
        tx.commit().map_err(storage_err)?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Threads
    // -------------------------------------------------------------------------

    pub fn create_thread(&self, input: CreateThreadInput) -> OllieResult<ThreadRecord> {
        self.create_thread_with_scope(input, &ThreadComputerScope::FullDesktop)
    }

    /// Materialize the draft and its desktop restriction in one transaction.
    pub fn create_thread_with_scope(
        &self,
        input: CreateThreadInput,
        scope: &ThreadComputerScope,
    ) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let normalized_project_id = clean_opt_string(input.project_id);
        let now = now_rfc3339();

        let record = if let Some(pid) = normalized_project_id {
            let project = get_project_tx(&tx, &pid)?;
            let execution_mode = input
                .execution_mode
                .unwrap_or(project.default_execution_mode)
                .clamp_to_ceiling(project.max_execution_mode);

            let use_defaults = input.agent_id.as_deref().is_none_or(|id| {
                id.trim().is_empty() || id.trim() == project.default_agent_id
            });
            ThreadRecord {
                thread_id: new_id("thr"),
                project_id: Some(project.project_id.clone()),
                title: input
                    .title
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "New Thread".to_string()),
                status: ThreadStatus::Idle,
                active_agent_id: input
                    .agent_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| project.default_agent_id.clone()),
                active_model_id: clean_opt_string(input.model_id)
                    .or_else(|| project.default_model_id.clone().filter(|_| use_defaults)),
                reasoning_effort: clean_opt_string(input.reasoning_effort).or_else(|| {
                    project
                        .default_reasoning_effort
                        .clone()
                        .filter(|_| use_defaults)
                }),
                inference_speed: clean_opt_string(input.inference_speed).or_else(|| {
                    project
                        .default_inference_speed
                        .clone()
                        .filter(|_| use_defaults)
                }),
                execution_mode,
                native_session_id: None,
                native_session_agent_id: None,
                history_epoch: 0,
                pinned: false,
                archived: false,
                worktree_path: None,
                worktree_branch: None,
                total_input_tokens: 0,
                total_output_tokens: 0,
                created_at: now.clone(),
                updated_at: now,
            }
        } else {
            let settings = get_settings_tx(&tx)?;
            let fallback_agent = clean_opt_string(Some(settings.default_agent_id))
                .unwrap_or_else(|| "codex".to_string());
            ThreadRecord {
                thread_id: new_id("thr"),
                project_id: None,
                title: input
                    .title
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "New Chat".to_string()),
                status: ThreadStatus::Idle,
                active_agent_id: input
                    .agent_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(fallback_agent),
                active_model_id: clean_opt_string(input.model_id),
                reasoning_effort: clean_opt_string(input.reasoning_effort),
                inference_speed: clean_opt_string(input.inference_speed),
                execution_mode: input
                    .execution_mode
                    .unwrap_or(AgentExecutionMode::Supervised),
                native_session_id: None,
                native_session_agent_id: None,
                history_epoch: 0,
                pinned: false,
                archived: false,
                worktree_path: None,
                worktree_branch: None,
                total_input_tokens: 0,
                total_output_tokens: 0,
                created_at: now.clone(),
                updated_at: now,
            }
        };

        insert_thread_tx(&tx, &record)?;
        if *scope != ThreadComputerScope::FullDesktop {
            save_computer_scope_tx(&tx, &record.thread_id, scope)?;
        }
        upsert_thread_search_index(&tx, &record)?;
        tx.commit().map_err(storage_err)?;
        Ok(record)
    }

    pub fn thread_computer_scope(&self, thread_id: &str) -> OllieResult<ThreadComputerScope> {
        let raw: String = self.read_conn().query_row(
            "SELECT computer_scope_json FROM threads WHERE thread_id = ?1",
            [thread_id],
            |r| r.get(0),
        ).map_err(storage_err)?;
        let scope = serde_json::from_str(&raw)?;
        Ok(match scope {
            ThreadComputerScope::LockedWindow { .. } => ThreadComputerScope::Paused,
            other => other,
        })
    }

    pub fn save_thread_computer_scope(
        &self,
        thread_id: &str,
        scope: &ThreadComputerScope,
    ) -> OllieResult<()> {
        save_computer_scope_tx(&self.conn.lock(), thread_id, scope)
    }

    pub fn get_thread(&self, thread_id: &str) -> OllieResult<ThreadRecord> {
        let conn = self.conn.lock();
        get_thread_tx(&conn, thread_id)
    }

    pub fn list_threads(
        &self,
        project_id: Option<&str>,
        include_archived: bool,
    ) -> OllieResult<Vec<ThreadRecord>> {
        let conn = self.read_conn();
        let sql = match (project_id.is_some(), include_archived) {
            (true, true) => {
                "SELECT thread_id, project_id, title, status, active_agent_id, active_model_id,
                        reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
                        history_epoch, pinned, archived, worktree_path, worktree_branch,
                        total_input_tokens, total_output_tokens, created_at, updated_at,
                        inference_speed
                 FROM threads
                 WHERE project_id = ?1
                 ORDER BY pinned DESC, updated_at DESC, created_at DESC"
            }
            (true, false) => {
                "SELECT thread_id, project_id, title, status, active_agent_id, active_model_id,
                        reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
                        history_epoch, pinned, archived, worktree_path, worktree_branch,
                        total_input_tokens, total_output_tokens, created_at, updated_at,
                        inference_speed
                 FROM threads
                 WHERE project_id = ?1 AND archived = 0
                 ORDER BY pinned DESC, updated_at DESC, created_at DESC"
            }
            (false, true) => {
                "SELECT thread_id, project_id, title, status, active_agent_id, active_model_id,
                        reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
                        history_epoch, pinned, archived, worktree_path, worktree_branch,
                        total_input_tokens, total_output_tokens, created_at, updated_at,
                        inference_speed
                 FROM threads
                 ORDER BY pinned DESC, updated_at DESC, created_at DESC"
            }
            (false, false) => {
                "SELECT thread_id, project_id, title, status, active_agent_id, active_model_id,
                        reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
                        history_epoch, pinned, archived, worktree_path, worktree_branch,
                        total_input_tokens, total_output_tokens, created_at, updated_at,
                        inference_speed
                 FROM threads
                 WHERE archived = 0
                 ORDER BY pinned DESC, updated_at DESC, created_at DESC"
            }
        };

        let mut stmt = conn.prepare_cached(sql).map_err(storage_err)?;
        let rows = if let Some(pid) = project_id {
            stmt.query_map(params![pid], map_thread_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        } else {
            stmt.query_map([], map_thread_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        };
        Ok(rows)
    }

    pub fn update_thread(&self, input: UpdateThreadInput) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let mut thread = get_thread_tx(&tx, &input.thread_id)?;
        let mut title_changed = false;

        if let Some(title) = input.title {
            let trimmed = title.trim();
            if !trimmed.is_empty() && trimmed != thread.title {
                thread.title = trimmed.to_string();
                title_changed = true;
            }
        }
        if let Some(agent_id) = input.active_agent_id {
            let trimmed = agent_id.trim();
            if !trimmed.is_empty() && trimmed != thread.active_agent_id {
                thread.active_model_id = None;
                thread.reasoning_effort = None;
                thread.inference_speed = None;
                thread.active_agent_id = trimmed.to_string();
            }
        }
        if let Some(model_opt) = input.active_model_id {
            thread.active_model_id = clean_opt_string(model_opt);
        }
        if let Some(effort_opt) = input.reasoning_effort {
            thread.reasoning_effort = clean_opt_string(effort_opt);
        }
        if let Some(speed_opt) = input.inference_speed {
            thread.inference_speed = clean_opt_string(speed_opt);
        }
        if let Some(mode) = input.execution_mode {
            let ceiling = if let Some(ref pid) = thread.project_id {
                get_project_tx(&tx, pid)?.max_execution_mode
            } else {
                None
            };
            thread.execution_mode = mode.clamp_to_ceiling(ceiling);
        }
        if let Some(pinned) = input.pinned {
            thread.pinned = pinned;
        }
        if let Some(archived) = input.archived {
            // Archiving changes visibility only. Preserve live gates and errors.
            thread.archived = archived;
            if thread.status == ThreadStatus::Archived {
                thread.status = ThreadStatus::Idle;
            }
        }
        thread.updated_at = now_rfc3339();

        save_thread_tx(&tx, &thread)?;
        if title_changed {
            reindex_thread_and_turns(&tx, &thread)?;
        }
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }

    pub fn update_thread_runtime_state(
        &self,
        thread_id: &str,
        update: ThreadRuntimeUpdate,
    ) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let mut thread = get_thread_tx(&tx, thread_id)?;
        let mut title_changed = false;

        if let Some(status) = update.status {
            thread.status = status;
        }
        if let Some(sid_opt) = update.native_session_id {
            thread.native_session_id = clean_opt_string(sid_opt);
        }
        if let Some(agent_opt) = update.native_session_agent_id {
            thread.native_session_agent_id = clean_opt_string(agent_opt);
        }
        if let Some(wt_path) = update.worktree_path {
            thread.worktree_path = clean_opt_string(wt_path);
        }
        if let Some(wt_branch) = update.worktree_branch {
            thread.worktree_branch = clean_opt_string(wt_branch);
        }
        if update.add_input_tokens != 0 {
            thread.total_input_tokens = thread
                .total_input_tokens
                .saturating_add(update.add_input_tokens);
        }
        if update.add_output_tokens != 0 {
            thread.total_output_tokens = thread
                .total_output_tokens
                .saturating_add(update.add_output_tokens);
        }
        if let Some(title) = update.title {
            let trimmed = title.trim();
            if !trimmed.is_empty() && trimmed != thread.title {
                thread.title = trimmed.to_string();
                title_changed = true;
            }
        }
        thread.updated_at = now_rfc3339();

        save_thread_tx(&tx, &thread)?;
        if title_changed {
            reindex_thread_and_turns(&tx, &thread)?;
        }
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }

    /// Increment `history_epoch` and invalidate any bound native CLI session so the next turn
    /// cleanly compiles a `ReplayFolded` handoff.
    pub fn bump_history_epoch(&self, thread_id: &str) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let mut thread = get_thread_tx(&tx, thread_id)?;
        thread.history_epoch += 1;
        thread.native_session_id = None;
        thread.native_session_agent_id = None;
        thread.updated_at = now_rfc3339();
        save_thread_tx(&tx, &thread)?;
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }

    pub fn delete_thread(&self, thread_id: &str) -> OllieResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        tx.execute(
            "DELETE FROM search_index WHERE thread_id = ?1",
            params![thread_id],
        )
        .map_err(storage_err)?;
        let affected = tx
            .execute(
                "DELETE FROM threads WHERE thread_id = ?1",
                params![thread_id],
            )
            .map_err(storage_err)?;
        if affected == 0 {
            return Err(OllieError::NotFound(format!("thread {thread_id}")));
        }
        tx.commit().map_err(storage_err)?;
        Ok(())
    }

    /// Fork a thread (optionally truncated at `through_seq`), bumping `history_epoch`, clearing
    /// `native_session_id` / worktree bindings, copying turns & checkpoints, and indexing in FTS5.
    pub fn fork_thread(
        &self,
        thread_id: &str,
        through_seq: Option<i64>,
    ) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let source = get_thread_tx(&tx, thread_id)?;
        // Keep large tool transcripts and assistant bodies inside SQLite. A fork
        // needs new local IDs, not a decoded copy of every historical turn.
        let (max_copied_seq,total_in,total_out):(i64,i64,i64)=tx.query_row(
            "SELECT COALESCE(MAX(seq),0),
                    COALESCE(SUM(json_extract(usage_json,'$.inputTokens')),0),
                    COALESCE(SUM(json_extract(usage_json,'$.outputTokens')),0)
             FROM turns WHERE thread_id=?1 AND seq<=?2",
            params![thread_id,through_seq.unwrap_or(i64::MAX)],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).map_err(storage_err)?;

        // Keep sibling branches identifiable, even if the same turn is forked
        // twice. Choose the label inside the insert transaction.
        let base = format!("{} (Fork #{max_copied_seq})", source.title);
        let titles: HashSet<String> = if let Some(ref pid) = source.project_id {
            tx.prepare("SELECT title FROM threads WHERE project_id = ?1 AND instr(title, ?2) = 1")
                .map_err(storage_err)?
                .query_map(params![pid, base], |row| row.get::<_, String>(0))
                .map_err(storage_err)?
                .collect::<Result<HashSet<_>, _>>()
                .map_err(storage_err)?
        } else {
            tx.prepare("SELECT title FROM threads WHERE project_id IS NULL AND instr(title, ?1) = 1")
                .map_err(storage_err)?
                .query_map(params![base], |row| row.get::<_, String>(0))
                .map_err(storage_err)?
                .collect::<Result<HashSet<_>, _>>()
                .map_err(storage_err)?
        };
        let mut title = base.clone();
        let mut copy = 2;
        while titles.contains(&title) {
            title = format!("{base} · {copy}");
            copy += 1;
        }
        let now = now_rfc3339();
        let forked = ThreadRecord {
            thread_id: new_id("thr"),
            project_id: source.project_id.clone(),
            title,
            status: ThreadStatus::Idle,
            active_agent_id: source.active_agent_id.clone(),
            active_model_id: source.active_model_id.clone(),
            reasoning_effort: source.reasoning_effort.clone(),
            inference_speed: source.inference_speed.clone(),
            execution_mode: source.execution_mode,
            native_session_id: None,
            native_session_agent_id: None,
            history_epoch: source.history_epoch + 1,
            pinned: false,
            archived: false,
            worktree_path: None,
            worktree_branch: None,
            total_input_tokens: total_in,
            total_output_tokens: total_out,
            created_at: now.clone(),
            updated_at: now,
        };

        insert_thread_tx(&tx, &forked)?;
        tx.execute(
            "UPDATE threads SET computer_scope_json =
                (SELECT computer_scope_json FROM threads WHERE thread_id = ?2)
             WHERE thread_id = ?1",
            params![forked.thread_id, thread_id],
        ).map_err(storage_err)?;
        upsert_thread_search_index(&tx, &forked)?;

        // Snapshot refs are owned by the source thread. The engine can pin a
        // new pair for the fork point after creating an isolated worktree.
        tx.execute(
            "INSERT INTO turns (
                turn_id,thread_id,seq,agent_id,model_id,reasoning_effort,inference_speed,execution_mode,
                prompt,attachments_json,steering_notes_json,assistant_text,reasoning_text,tool_calls_json,
                plan_items_json,status,error_message,footprint_json,usage_json,context_mode,started_at,
                completed_at,review_of_seq,handoff_from_agent_id)
             SELECT 'turn_'||lower(hex(randomblob(16))),?1,seq,agent_id,model_id,reasoning_effort,
                inference_speed,execution_mode,prompt,attachments_json,steering_notes_json,assistant_text,
                reasoning_text,tool_calls_json,plan_items_json,status,error_message,footprint_json,usage_json,
                context_mode,started_at,completed_at,review_of_seq,handoff_from_agent_id
             FROM turns WHERE thread_id=?2 AND seq<=?3",
            params![forked.thread_id,thread_id,max_copied_seq],
        ).map_err(storage_err)?;
        let fts_project_id = forked.project_id.as_deref().unwrap_or("");
        tx.execute(
            "INSERT INTO search_index (thread_id,turn_id,project_id,title,body)
             SELECT thread_id,turn_id,?2,?3,prompt||char(10)||
                COALESCE((SELECT group_concat(value,char(10)) FROM json_each(turns.steering_notes_json)),'')
                ||char(10)||assistant_text FROM turns WHERE thread_id=?1",
            params![forked.thread_id, fts_project_id, forked.title],
        ).map_err(storage_err)?;

        // Copy checkpoints within the forked turn range.
        if max_copied_seq > 0 {
            let mut cp_stmt = tx
                .prepare(
                    "SELECT through_seq, summary_markdown, token_estimate, created_at
                     FROM context_checkpoints
                     WHERE thread_id = ?1 AND through_seq <= ?2
                     ORDER BY through_seq ASC",
                )
                .map_err(storage_err)?;
            let checkpoints: Vec<(i64, String, i64, String)> = cp_stmt
                .query_map(params![thread_id, max_copied_seq], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?;
            drop(cp_stmt);

            for (seq, summary, tokens, created_at) in checkpoints {
                tx.execute(
                    "INSERT INTO context_checkpoints (
                        checkpoint_id, thread_id, through_seq, summary_markdown, token_estimate, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        new_id("cp"),
                        forked.thread_id,
                        seq,
                        summary,
                        tokens,
                        created_at
                    ],
                )
                .map_err(storage_err)?;
            }
        }

        tx.commit().map_err(storage_err)?;
        Ok(forked)
    }

    // -------------------------------------------------------------------------
    // Turns
    // -------------------------------------------------------------------------

    pub fn next_turn_seq(&self, thread_id: &str) -> OllieResult<i64> {
        let conn = self.conn.lock();
        let next: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM turns WHERE thread_id = ?1",
                params![thread_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        Ok(next)
    }

    pub fn create_turn(&self, turn: &TurnRecord) -> OllieResult<TurnRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let thread = get_thread_tx(&tx, &turn.thread_id)?;

        insert_turn_tx(&tx, turn)?;
        upsert_turn_search_index(&tx, &thread, turn)?;

        tx.execute(
            "UPDATE threads SET updated_at = ?2 WHERE thread_id = ?1",
            params![turn.thread_id, now_rfc3339()],
        )
        .map_err(storage_err)?;

        tx.commit().map_err(storage_err)?;
        Ok(turn.clone())
    }

    pub fn get_turn(&self, turn_id: &str) -> OllieResult<TurnRecord> {
        let conn = self.conn.lock();
        conn.query_row(
            "SELECT turn_id, thread_id, seq, agent_id, model_id, reasoning_effort, execution_mode,
                    prompt, attachments_json, steering_notes_json, assistant_text, reasoning_text,
                    tool_calls_json, plan_items_json, status, error_message, pre_snapshot_ref,
                    post_snapshot_ref, footprint_json, usage_json, context_mode, started_at, completed_at,
                    inference_speed, review_of_seq, handoff_from_agent_id
             FROM turns WHERE turn_id = ?1",
            params![turn_id],
            map_turn_row,
        )
        .optional()
        .map_err(storage_err)?
        .ok_or_else(|| OllieError::NotFound(format!("turn {turn_id}")))
    }

    pub fn list_turns(&self, thread_id: &str) -> OllieResult<Vec<TurnRecord>> {
        let conn = self.read_conn();
        list_turns_tx(&conn, thread_id)
    }

    /// Persist the uncertainty boundary before writing any Run bytes to SSH.
    pub fn begin_ssh_dispatch(&self, turn_id: &str) -> OllieResult<()> {
        let changed = self.conn.lock().execute(
            "UPDATE turns SET ssh_pending=1 WHERE turn_id=?1 AND status='running' AND ssh_pending=0",
            [turn_id],
        ).map_err(storage_err)?;
        if changed != 1 {
            return Err(OllieError::InvalidInput(
                "SSH turn already dispatched or missing".into(),
            ));
        }
        Ok(())
    }

    pub fn pending_ssh_turns(&self) -> OllieResult<Vec<(String, String)>> {
        let db = self.conn.lock();
        let mut stmt = db
            .prepare("SELECT thread_id, turn_id FROM turns WHERE ssh_pending=1")
            .map_err(storage_err)?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(storage_err)?;
        rows.collect::<Result<_, _>>().map_err(storage_err)
    }

    pub fn update_turn(&self, turn: &TurnRecord) -> OllieResult<TurnRecord> {
        self.persist_turn(turn, false)
    }

    /// Only a definitive response from the original host can clear this flag.
    pub fn finish_ssh_turn(&self, turn: &TurnRecord) -> OllieResult<TurnRecord> {
        self.persist_turn(turn, true)
    }

    fn persist_turn(&self, turn: &TurnRecord, confirmed: bool) -> OllieResult<TurnRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let thread = get_thread_tx(&tx, &turn.thread_id)?;

        let affected = tx
            .execute(
                "UPDATE turns SET
                    agent_id = ?2,
                    model_id = ?3,
                    reasoning_effort = ?4,
                    execution_mode = ?5,
                    prompt = ?6,
                    attachments_json = ?7,
                    steering_notes_json = CASE WHEN json_array_length(steering_notes_json)>json_array_length(?8) THEN steering_notes_json ELSE ?8 END,
                    assistant_text = ?9,
                    reasoning_text = ?10,
                    tool_calls_json = ?11,
                    plan_items_json = ?12,
                    status = ?13,
                    error_message = ?14,
                    pre_snapshot_ref = ?15,
                    post_snapshot_ref = ?16,
                    footprint_json = ?17,
                    usage_json = ?18,
                    context_mode = ?19,
                    started_at = ?20,
                    completed_at = ?21,
                    inference_speed = ?22,
                    ssh_pending = CASE WHEN ?23 THEN 0 ELSE ssh_pending END
                 WHERE turn_id = ?1",
                params![
                    turn.turn_id,
                    turn.agent_id,
                    turn.model_id,
                    turn.reasoning_effort,
                    turn.execution_mode.as_str(),
                    turn.prompt,
                    serde_json::to_string(&turn.attachments)?,
                    serde_json::to_string(&turn.steering_notes)?,
                    turn.assistant_text,
                    turn.reasoning_text,
                    serde_json::to_string(&turn.tool_calls)?,
                    serde_json::to_string(&turn.plan_items)?,
                    turn_status_to_str(turn.status),
                    turn.error_message,
                    turn.pre_snapshot_ref,
                    turn.post_snapshot_ref,
                    turn.footprint
                        .as_ref()
                        .map(serde_json::to_string)
                        .transpose()?,
                    turn.usage.as_ref().map(serde_json::to_string).transpose()?,
                    context_mode_to_str(turn.context_mode),
                    turn.started_at,
                    turn.completed_at,
                    turn.inference_speed,
                    confirmed,
                ],
            )
            .map_err(storage_err)?;

        if affected == 0 {
            return Err(OllieError::NotFound(format!("turn {}", turn.turn_id)));
        }

        upsert_turn_search_index(&tx, &thread, turn)?;
        tx.execute(
            "UPDATE threads SET updated_at = ?2 WHERE thread_id = ?1",
            params![turn.thread_id, now_rfc3339()],
        )
        .map_err(storage_err)?;

        tx.commit().map_err(storage_err)?;
        Ok(turn.clone())
    }

    /// Delete all turns with `seq > after_seq`, prune stale checkpoints & search index rows,
    /// and if any turns were removed, bump `history_epoch` and invalidate `native_session_id`.
    pub fn delete_turns_after_seq(&self, thread_id: &str, after_seq: i64) -> OllieResult<usize> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let deleted = Self::delete_after_tx(&tx, thread_id, after_seq)?;
        tx.commit().map_err(storage_err)?;
        Ok(deleted)
    }

    /// Publish a replacement only after the caller has prepared the entire
    /// replay and its independent Git snapshot. A late cancellation, failed
    /// insert or failed FTS write rolls back the original history as a unit.
    pub fn replace_turn(
        &self,
        original: &TurnRecord,
        expected_next_seq: i64,
        replacement: &TurnRecord,
        prepared: &ThreadRecord,
        auto_title: Option<String>,
        check_cancel: impl Fn() -> OllieResult<()>,
    ) -> OllieResult<ThreadRecord> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(storage_err)?;
        let id = &original.thread_id;
        check_cancel()?;
        let live = get_thread_tx(&tx, id)?;
        if replacement.thread_id != *id
            || prepared.thread_id != *id
            || replacement.seq != original.seq
            || prepared.history_epoch != live.history_epoch + 1
            || !tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND seq=?2 AND turn_id=?3
                    AND review_of_seq IS NULL)
                    AND (SELECT MAX(seq)+1 FROM turns WHERE thread_id=?1)=?4
                    AND NOT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND ssh_pending=1)",
                    params![id, original.seq, original.turn_id, expected_next_seq],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(storage_err)?
        {
            return Err(OllieError::InvalidInput(
                "The selected turn has changed".into(),
            ));
        }
        if let Some(project_id) = &live.project_id {
            let ceiling = get_project_tx(&tx, project_id)?.max_execution_mode;
            if replacement.execution_mode.clamp_to_ceiling(ceiling) != replacement.execution_mode {
                return Err(OllieError::PermissionDenied(
                    "Project permissions changed".into(),
                ));
            }
        }
        Self::delete_after_tx(&tx, id, original.seq - 1)?;
        // Keep unrelated changes (e.g. pin/archive) and the recalculated totals.
        let mut thread = get_thread_tx(&tx, id)?;
        thread.active_agent_id.clone_from(&replacement.agent_id);
        thread.active_model_id.clone_from(&replacement.model_id);
        thread
            .reasoning_effort
            .clone_from(&replacement.reasoning_effort);
        thread
            .inference_speed
            .clone_from(&replacement.inference_speed);
        thread.execution_mode = replacement.execution_mode;
        thread.worktree_path.clone_from(&prepared.worktree_path);
        thread.worktree_branch.clone_from(&prepared.worktree_branch);
        thread.status = ThreadStatus::Running;
        if let Some(title) =
            auto_title.filter(|_| original.seq == 1 && thread.title == prepared.title)
        {
            thread.title = title;
            upsert_thread_search_index(&tx, &thread)?;
        }
        save_thread_tx(&tx, &thread)?;
        insert_turn_tx(&tx, replacement)?;
        upsert_turn_search_index(&tx, &thread, replacement)?;
        check_cancel()?;
        tx.commit().map_err(storage_err)?;
        Ok(thread)
    }

    fn delete_after_tx(
        tx: &Transaction<'_>,
        thread_id: &str,
        after_seq: i64,
    ) -> OllieResult<usize> {
        let mut id_stmt = tx
            .prepare("SELECT turn_id FROM turns WHERE thread_id = ?1 AND seq > ?2")
            .map_err(storage_err)?;
        let turn_ids: Vec<String> = id_stmt
            .query_map(params![thread_id, after_seq], |row| row.get(0))
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        drop(id_stmt);

        for tid in &turn_ids {
            tx.execute(
                "DELETE FROM search_index WHERE thread_id = ?1 AND turn_id = ?2",
                params![thread_id, tid],
            )
            .map_err(storage_err)?;
        }

        let deleted = tx
            .execute(
                "DELETE FROM turns WHERE thread_id = ?1 AND seq > ?2",
                params![thread_id, after_seq],
            )
            .map_err(storage_err)?;

        tx.execute(
            "DELETE FROM context_checkpoints WHERE thread_id = ?1 AND through_seq > ?2",
            params![thread_id, after_seq],
        )
        .map_err(storage_err)?;

        if deleted > 0 {
            let remaining = list_turns_tx(tx, thread_id)?;
            let (total_in, total_out) = remaining.iter().fold((0i64, 0i64), |acc, t| {
                let (i, o) = t
                    .usage
                    .as_ref()
                    .map(|u| (u.input_tokens as i64, u.output_tokens as i64))
                    .unwrap_or((0, 0));
                (acc.0.saturating_add(i), acc.1.saturating_add(o))
            });

            tx.execute(
                "UPDATE threads SET
                    history_epoch = history_epoch + 1,
                    native_session_id = NULL,
                    native_session_agent_id = NULL,
                    total_input_tokens = ?2,
                    total_output_tokens = ?3,
                    updated_at = ?4
                 WHERE thread_id = ?1",
                params![thread_id, total_in, total_out, now_rfc3339()],
            )
            .map_err(storage_err)?;
        }

        Ok(deleted)
    }

    // -------------------------------------------------------------------------
    // Approvals
    // -------------------------------------------------------------------------

    pub fn insert_approval(&self, approval: &ApprovalRequest) -> OllieResult<ApprovalRequest> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO approvals (
                approval_id, short_code, thread_id, turn_id, agent_id, tool_name,
                risk_level, target_summary, detail_json, status, created_at, decided_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                approval.approval_id,
                approval.short_code,
                approval.thread_id,
                approval.turn_id,
                approval.agent_id,
                approval.tool_name,
                risk_level_to_str(approval.risk_level),
                approval.target_summary,
                serde_json::to_string(&approval.detail)?,
                approval_status_to_str(approval.status),
                approval.created_at,
                approval.decided_at,
            ],
        )
        .map_err(storage_err)?;
        Ok(approval.clone())
    }

    pub fn resolve_approval(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        reason: Option<&str>,
    ) -> OllieResult<ApprovalRequest> {
        let conn = self.conn.lock();
        let mut approval = get_approval_tx(&conn, approval_id)?;
        if approval.status != ApprovalStatus::Pending {
            return Err(OllieError::InvalidInput(format!(
                "approval {approval_id} is already {:?}",
                approval.status
            )));
        }

        approval.status = match decision {
            ApprovalDecision::Allow
            | ApprovalDecision::AllowTurn
            | ApprovalDecision::AllowAlways => ApprovalStatus::Allowed,
            ApprovalDecision::Deny => ApprovalStatus::Denied,
        };
        let now = now_rfc3339();
        approval.decided_at = Some(now.clone());

        let decision_str = match decision {
            ApprovalDecision::Allow => "allow",
            ApprovalDecision::AllowTurn => "allow_turn",
            ApprovalDecision::AllowAlways => "allow_always",
            ApprovalDecision::Deny => "deny",
        };

        conn.execute(
            "UPDATE approvals SET status = ?2, decision = ?3, reason = ?4, decided_at = ?5
             WHERE approval_id = ?1",
            params![
                approval_id,
                approval_status_to_str(approval.status),
                decision_str,
                reason,
                now
            ],
        )
        .map_err(storage_err)?;

        Ok(approval)
    }

    pub fn list_pending_approvals(
        &self,
        thread_id: Option<&str>,
    ) -> OllieResult<Vec<ApprovalRequest>> {
        let conn = self.conn.lock();
        let mut sql = String::from(
            "SELECT approval_id, short_code, thread_id, turn_id, agent_id, tool_name,
                    risk_level, target_summary, detail_json, status, created_at, decided_at
             FROM approvals WHERE status = 'pending'",
        );
        if thread_id.is_some() {
            sql.push_str(" AND thread_id = ?1");
        }
        sql.push_str(" ORDER BY created_at ASC");

        let mut stmt = conn.prepare(&sql).map_err(storage_err)?;
        let rows = if let Some(tid) = thread_id {
            stmt.query_map(params![tid], map_approval_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        } else {
            stmt.query_map([], map_approval_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        };
        Ok(rows)
    }

    pub fn expire_pending_for_thread(&self, thread_id: &str) -> OllieResult<usize> {
        let conn = self.conn.lock();
        let affected = conn
            .execute(
                "UPDATE approvals SET status = 'expired', decided_at = ?2
                 WHERE thread_id = ?1 AND status = 'pending'",
                params![thread_id, now_rfc3339()],
            )
            .map_err(storage_err)?;
        Ok(affected)
    }

    // -------------------------------------------------------------------------
    // Questions
    // -------------------------------------------------------------------------

    pub fn insert_question(&self, question: &QuestionRequest) -> OllieResult<QuestionRequest> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO questions (
                question_id, thread_id, turn_id, agent_id, prompt, options_json,
                allow_multiple, allow_free_text, status, answer, created_at, answered_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                question.question_id,
                question.thread_id,
                question.turn_id,
                question.agent_id,
                question.prompt,
                serde_json::to_string(&question.options)?,
                bool_to_int(question.allow_multiple),
                bool_to_int(question.allow_free_text),
                question_status_to_str(question.status),
                question.answer,
                question.created_at,
                question.answered_at,
            ],
        )
        .map_err(storage_err)?;
        Ok(question.clone())
    }

    pub fn answer_question(&self, question_id: &str, answer: &str) -> OllieResult<QuestionRequest> {
        let conn = self.conn.lock();
        let mut question = get_question_tx(&conn, question_id)?;
        if question.status != QuestionStatus::Pending {
            return Err(OllieError::InvalidInput(format!(
                "question {question_id} is already {:?}",
                question.status
            )));
        }

        let now = now_rfc3339();
        question.status = QuestionStatus::Answered;
        question.answer = Some(answer.to_string());
        question.answered_at = Some(now.clone());

        conn.execute(
            "UPDATE questions SET status = 'answered', answer = ?2, answered_at = ?3
             WHERE question_id = ?1",
            params![question_id, answer, now],
        )
        .map_err(storage_err)?;

        Ok(question)
    }

    pub fn list_pending_questions(
        &self,
        thread_id: Option<&str>,
    ) -> OllieResult<Vec<QuestionRequest>> {
        let conn = self.conn.lock();
        let mut sql = String::from(
            "SELECT question_id, thread_id, turn_id, agent_id, prompt, options_json,
                    allow_multiple, allow_free_text, status, answer, created_at, answered_at
             FROM questions WHERE status = 'pending'",
        );
        if thread_id.is_some() {
            sql.push_str(" AND thread_id = ?1");
        }
        sql.push_str(" ORDER BY created_at ASC");

        let mut stmt = conn.prepare(&sql).map_err(storage_err)?;
        let rows = if let Some(tid) = thread_id {
            stmt.query_map(params![tid], map_question_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        } else {
            stmt.query_map([], map_question_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        };
        Ok(rows)
    }

    pub fn cancel_pending_for_thread(&self, thread_id: &str) -> OllieResult<usize> {
        let conn = self.conn.lock();
        let affected = conn
            .execute(
                "UPDATE questions SET status = 'cancelled', answered_at = ?2
                 WHERE thread_id = ?1 AND status = 'pending'",
                params![thread_id, now_rfc3339()],
            )
            .map_err(storage_err)?;
        Ok(affected)
    }

    // -------------------------------------------------------------------------
    // BYOS Accounts
    // -------------------------------------------------------------------------

    pub fn create_account(
        &self,
        input: CreateAccountInput,
        home_dir: &str,
    ) -> OllieResult<ByosAccount> {
        let agent_id = input.agent_id.trim().to_string();
        let label = input.label.trim().to_string();
        if agent_id.is_empty() || label.is_empty() {
            return Err(OllieError::InvalidInput(
                "account agent_id and label cannot be empty".to_string(),
            ));
        }

        let account = ByosAccount {
            account_id: new_id("acc"),
            agent_id,
            label,
            home_dir: home_dir.to_string(),
            priority: input.priority.unwrap_or(0),
            enabled: true,
            cooldown_until: None,
            last_error: None,
            last_used_at: None,
            created_at: now_rfc3339(),
        };

        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO accounts (
                account_id, agent_id, label, home_dir, priority, enabled,
                cooldown_until, last_error, last_used_at, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                account.account_id,
                account.agent_id,
                account.label,
                account.home_dir,
                account.priority,
                bool_to_int(account.enabled),
                account.cooldown_until,
                account.last_error,
                account.last_used_at,
                account.created_at,
            ],
        )
        .map_err(storage_err)?;

        Ok(account)
    }

    pub fn list_accounts(&self, agent_id: Option<&str>) -> OllieResult<Vec<ByosAccount>> {
        let conn = self.conn.lock();
        let mut sql = String::from(
            "SELECT account_id, agent_id, label, home_dir, priority, enabled,
                    cooldown_until, last_error, last_used_at, created_at
             FROM accounts",
        );
        if agent_id.is_some() {
            sql.push_str(" WHERE agent_id = ?1");
        }
        sql.push_str(" ORDER BY priority ASC, created_at ASC");

        let mut stmt = conn.prepare(&sql).map_err(storage_err)?;
        let rows = if let Some(aid) = agent_id {
            stmt.query_map(params![aid], map_account_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        } else {
            stmt.query_map([], map_account_row)
                .map_err(storage_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(storage_err)?
        };
        Ok(rows)
    }

    pub fn get_account(&self, account_id: &str) -> OllieResult<ByosAccount> {
        let conn = self.conn.lock();
        get_account_tx(&conn, account_id)
    }

    pub fn update_account(
        &self,
        account_id: &str,
        label: Option<String>,
        priority: Option<i32>,
        enabled: Option<bool>,
    ) -> OllieResult<ByosAccount> {
        let conn = self.conn.lock();
        let mut account = get_account_tx(&conn, account_id)?;

        if let Some(lbl) = label {
            let trimmed = lbl.trim();
            if trimmed.is_empty() {
                return Err(OllieError::InvalidInput(
                    "account label cannot be empty".to_string(),
                ));
            }
            account.label = trimmed.to_string();
        }
        if let Some(p) = priority {
            account.priority = p;
        }
        if let Some(e) = enabled {
            account.enabled = e;
        }

        conn.execute(
            "UPDATE accounts SET label = ?2, priority = ?3, enabled = ?4 WHERE account_id = ?1",
            params![
                account.account_id,
                account.label,
                account.priority,
                bool_to_int(account.enabled)
            ],
        )
        .map_err(storage_err)?;
        Ok(account)
    }

    pub fn set_account_cooldown(
        &self,
        account_id: &str,
        cooldown_until: &str,
        last_error: Option<&str>,
    ) -> OllieResult<ByosAccount> {
        let conn = self.conn.lock();
        let mut account = get_account_tx(&conn, account_id)?;
        account.cooldown_until = Some(cooldown_until.to_string());
        account.last_error = last_error.map(str::to_string);

        conn.execute(
            "UPDATE accounts SET cooldown_until = ?2, last_error = ?3 WHERE account_id = ?1",
            params![account_id, account.cooldown_until, account.last_error],
        )
        .map_err(storage_err)?;
        Ok(account)
    }

    pub fn clear_account_cooldown(&self, account_id: &str) -> OllieResult<ByosAccount> {
        let conn = self.conn.lock();
        let mut account = get_account_tx(&conn, account_id)?;
        account.cooldown_until = None;
        account.last_error = None;

        conn.execute(
            "UPDATE accounts SET cooldown_until = NULL, last_error = NULL WHERE account_id = ?1",
            params![account_id],
        )
        .map_err(storage_err)?;
        Ok(account)
    }

    pub fn mark_account_used(
        &self,
        account_id: &str,
        used_at: Option<&str>,
    ) -> OllieResult<ByosAccount> {
        let conn = self.conn.lock();
        let mut account = get_account_tx(&conn, account_id)?;
        let ts = used_at.map(str::to_string).unwrap_or_else(now_rfc3339);
        account.last_used_at = Some(ts.clone());

        conn.execute(
            "UPDATE accounts SET last_used_at = ?2 WHERE account_id = ?1",
            params![account_id, ts],
        )
        .map_err(storage_err)?;
        Ok(account)
    }

    pub fn delete_account(&self, account_id: &str) -> OllieResult<()> {
        let conn = self.conn.lock();
        let affected = conn
            .execute(
                "DELETE FROM accounts WHERE account_id = ?1",
                params![account_id],
            )
            .map_err(storage_err)?;
        if affected == 0 {
            return Err(OllieError::NotFound(format!("account {account_id}")));
        }
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Custom Agents
    // -------------------------------------------------------------------------

    pub fn upsert_custom_agent(
        &self,
        config: &CustomAgentConfig,
    ) -> OllieResult<CustomAgentConfig> {
        if config.agent_id.trim().is_empty() || config.command.is_empty() {
            return Err(OllieError::InvalidInput(
                "custom agent requires non-empty agent_id and command".to_string(),
            ));
        }

        let mut stored = config.clone();
        if stored.created_at.trim().is_empty() {
            stored.created_at = now_rfc3339();
        }

        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO custom_agents (
                agent_id, display_name, command_json, protocol, env_allowlist_json, enabled, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(agent_id) DO UPDATE SET
                display_name = excluded.display_name,
                command_json = excluded.command_json,
                protocol = excluded.protocol,
                env_allowlist_json = excluded.env_allowlist_json,
                enabled = excluded.enabled",
            params![
                stored.agent_id,
                stored.display_name,
                serde_json::to_string(&stored.command)?,
                protocol_to_str(stored.protocol),
                serde_json::to_string(&stored.env_allowlist)?,
                bool_to_int(stored.enabled),
                stored.created_at,
            ],
        )
        .map_err(storage_err)?;

        Ok(stored)
    }

    pub fn list_custom_agents(&self) -> OllieResult<Vec<CustomAgentConfig>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT agent_id, display_name, command_json, protocol, env_allowlist_json, enabled, created_at
                 FROM custom_agents
                 ORDER BY created_at ASC",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map([], map_custom_agent_row)
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        Ok(rows)
    }

    pub fn delete_custom_agent(&self, agent_id: &str) -> OllieResult<()> {
        let conn = self.conn.lock();
        let affected = conn
            .execute(
                "DELETE FROM custom_agents WHERE agent_id = ?1",
                params![agent_id],
            )
            .map_err(storage_err)?;
        if affected == 0 {
            return Err(OllieError::NotFound(format!("custom agent {agent_id}")));
        }
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Context Checkpoints
    // -------------------------------------------------------------------------

    pub fn save_checkpoint(
        &self,
        checkpoint: &ContextCheckpoint,
    ) -> OllieResult<ContextCheckpoint> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO context_checkpoints (
                checkpoint_id, thread_id, through_seq, summary_markdown, token_estimate, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(checkpoint_id) DO UPDATE SET
                through_seq = excluded.through_seq,
                summary_markdown = excluded.summary_markdown,
                token_estimate = excluded.token_estimate",
            params![
                checkpoint.checkpoint_id,
                checkpoint.thread_id,
                checkpoint.through_seq,
                checkpoint.summary_markdown,
                checkpoint.token_estimate as i64,
                checkpoint.created_at,
            ],
        )
        .map_err(storage_err)?;
        Ok(checkpoint.clone())
    }

    pub fn latest_checkpoint(&self, thread_id: &str) -> OllieResult<Option<ContextCheckpoint>> {
        let conn = self.conn.lock();
        conn.query_row(
            "SELECT checkpoint_id, thread_id, through_seq, summary_markdown, token_estimate, created_at
             FROM context_checkpoints
             WHERE thread_id = ?1
             ORDER BY through_seq DESC, created_at DESC
             LIMIT 1",
            params![thread_id],
            |row| {
                Ok(ContextCheckpoint {
                    checkpoint_id: row.get(0)?,
                    thread_id: row.get(1)?,
                    through_seq: row.get(2)?,
                    summary_markdown: row.get(3)?,
                    token_estimate: row.get::<_, i64>(4)?.max(0) as u64,
                    created_at: row.get(5)?,
                })
            },
        )
        .optional()
        .map_err(storage_err)
    }

    // -------------------------------------------------------------------------
    // Full-Text Search (FTS5 + safe query sanitization + LIKE fallback)
    // -------------------------------------------------------------------------

    pub fn search_threads(&self, query: &str, limit: usize) -> OllieResult<Vec<SearchHit>> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let max_hits = limit.clamp(1, 200);
        let conn = self.read_conn();

        let mut results: Vec<SearchHit> = Vec::new();
        let mut seen: HashSet<(String, Option<String>)> = HashSet::new();

        // Primary path: FTS5 MATCH with sanitized tokens (never throws syntax errors on punctuation).
        if let Some(fts_query) = sanitize_fts_query(trimmed) {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT s.thread_id,
                            t.title,
                            s.project_id,
                            NULLIF(s.turn_id, '') AS turn_id,
                            tu.seq,
                            snippet(search_index, 4, '«', '»', '…', 20) AS body_snip,
                            snippet(search_index, 3, '«', '»', '…', 12) AS title_snip,
                            t.updated_at
                     FROM search_index s
                     INNER JOIN threads t ON t.thread_id = s.thread_id
                     LEFT JOIN turns tu ON tu.turn_id = s.turn_id AND s.turn_id != ''
                     WHERE search_index MATCH ?1
                     ORDER BY bm25(search_index), t.updated_at DESC
                     LIMIT ?2",
                )
                .map_err(storage_err)?;

            let fts_rows = stmt
                .query_map(params![fts_query, max_hits as i64], |row| {
                    let thread_id: String = row.get(0)?;
                    let thread_title: String = row.get(1)?;
                    let project_id: Option<String> = row
                        .get::<_, Option<String>>(2)?
                        .filter(|s| !s.is_empty());
                    let turn_id: Option<String> = row.get(3)?;
                    let turn_seq: Option<i64> = row.get(4)?;
                    let body_snip: String = row.get(5)?;
                    let title_snip: String = row.get(6)?;
                    let updated_at: String = row.get(7)?;
                    let snippet = if !body_snip.trim().is_empty() {
                        body_snip
                    } else if !title_snip.trim().is_empty() {
                        title_snip
                    } else {
                        thread_title.clone()
                    };
                    Ok(SearchHit {
                        thread_id,
                        thread_title,
                        project_id,
                        turn_id,
                        turn_seq,
                        snippet,
                        updated_at,
                    })
                })
                .map_err(storage_err)?;

            for hit in fts_rows {
                let hit = hit.map_err(storage_err)?;
                let key = (hit.thread_id.clone(), hit.turn_id.clone());
                if seen.insert(key) {
                    results.push(hit);
                }
            }
        }

        // Secondary path: LIKE fallback only when FTS5 produced no hits (e.g. mid-word
        // substrings) OR the query contains CJK/non-ASCII/punctuation characters that
        // FTS5 `unicode61` prefix matching cannot reliably match.
        // Avoids full-table `turns` scans when FTS5 already matched standard ASCII queries.
        if results.len() < max_hits
            && (results.is_empty() || query_requires_like_fallback(trimmed))
        {
            let remaining = (max_hits - results.len()) as i64;
            let like_pattern = format!("%{}%", escape_like_pattern(trimmed));

            // Match turns first (most specific context).
            {
                let mut turn_stmt = conn
                    .prepare_cached(
                        "SELECT tu.thread_id, t.title, t.project_id, tu.turn_id, tu.seq,
                                tu.prompt, tu.assistant_text, t.updated_at
                         FROM turns tu
                         INNER JOIN threads t ON t.thread_id = tu.thread_id
                         WHERE tu.prompt LIKE ?1 ESCAPE '\\'
                            OR tu.assistant_text LIKE ?1 ESCAPE '\\'
                            OR tu.steering_notes_json LIKE ?1 ESCAPE '\\'
                         ORDER BY t.updated_at DESC, tu.seq DESC
                         LIMIT ?2",
                    )
                    .map_err(storage_err)?;

                let turn_rows = turn_stmt
                    .query_map(params![like_pattern, remaining * 2], |row| {
                        let thread_id: String = row.get(0)?;
                        let thread_title: String = row.get(1)?;
                        let project_id: Option<String> = row
                            .get::<_, Option<String>>(2)?
                            .filter(|s| !s.is_empty());
                        let turn_id: String = row.get(3)?;
                        let turn_seq: i64 = row.get(4)?;
                        let prompt: String = row.get(5)?;
                        let assistant_text: String = row.get(6)?;
                        let updated_at: String = row.get(7)?;
                        let snippet = extract_like_snippet(&prompt, &assistant_text, trimmed);
                        Ok(SearchHit {
                            thread_id,
                            thread_title,
                            project_id,
                            turn_id: Some(turn_id),
                            turn_seq: Some(turn_seq),
                            snippet,
                            updated_at,
                        })
                    })
                    .map_err(storage_err)?;

                for hit in turn_rows {
                    if results.len() >= max_hits {
                        break;
                    }
                    let hit = hit.map_err(storage_err)?;
                    let key = (hit.thread_id.clone(), hit.turn_id.clone());
                    if seen.insert(key) {
                        results.push(hit);
                    }
                }
            }

            // Match thread titles as well.
            if results.len() < max_hits {
                let remaining = (max_hits - results.len()) as i64;
                let mut thread_stmt = conn
                    .prepare_cached(
                        "SELECT thread_id, title, project_id, updated_at
                         FROM threads
                         WHERE title LIKE ?1 ESCAPE '\\'
                         ORDER BY updated_at DESC
                         LIMIT ?2",
                    )
                    .map_err(storage_err)?;

                let thread_rows = thread_stmt
                    .query_map(params![like_pattern, remaining * 2], |row| {
                        let thread_id: String = row.get(0)?;
                        let thread_title: String = row.get(1)?;
                        let project_id: Option<String> = row
                            .get::<_, Option<String>>(2)?
                            .filter(|s| !s.is_empty());
                        let updated_at: String = row.get(3)?;
                        Ok(SearchHit {
                            thread_id,
                            snippet: thread_title.clone(),
                            thread_title,
                            project_id,
                            turn_id: None,
                            turn_seq: None,
                            updated_at,
                        })
                    })
                    .map_err(storage_err)?;

                for hit in thread_rows {
                    if results.len() >= max_hits {
                        break;
                    }
                    let hit = hit.map_err(storage_err)?;
                    let key = (hit.thread_id.clone(), hit.turn_id.clone());
                    if seen.insert(key) {
                        results.push(hit);
                    }
                }
            }
        }

        Ok(results)
    }
}

// =============================================================================
// Internal DB helpers & row mappers
// =============================================================================

fn save_computer_scope_tx(
    conn: &Connection,
    thread_id: &str,
    scope: &ThreadComputerScope,
) -> OllieResult<()> {
    // Native window handles and process IDs are reusable. Keep the active
    // lock in this process only and never save window titles to the database.
    let durable = match scope {
        ThreadComputerScope::LockedWindow { .. } => &ThreadComputerScope::Paused,
        other => other,
    };
    let updated = conn.execute(
        "UPDATE threads SET computer_scope_json = ?2 WHERE thread_id = ?1",
        params![thread_id, serde_json::to_string(durable)?],
    ).map_err(storage_err)?;
    if updated != 1 {
        return Err(OllieError::InvalidInput("Conversation no longer exists".into()));
    }
    Ok(())
}

fn get_settings_tx(conn: &Connection) -> OllieResult<AppSettings> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM settings WHERE key = ?1",
            params![SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage_err)?;

    match raw {
        Some(json) => Ok(serde_json::from_str(&json)?),
        None => Ok(AppSettings::default()),
    }
}

fn get_project_tx(conn: &Connection, project_id: &str) -> OllieResult<ProjectRecord> {
    conn.query_row(
        "SELECT project_id, name, repo_root_path, is_git_repo, default_branch,
                default_agent_id, default_model_id, default_execution_mode, max_execution_mode,
                worktree_policy, system_prompt, created_at, updated_at,
                default_reasoning_effort, default_inference_speed, ssh_json
         FROM projects WHERE project_id = ?1",
        params![project_id],
        map_project_row,
    )
    .optional()
    .map_err(storage_err)?
    .ok_or_else(|| OllieError::NotFound(format!("project {project_id}")))
}

fn get_thread_tx(conn: &Connection, thread_id: &str) -> OllieResult<ThreadRecord> {
    conn.query_row(
        "SELECT thread_id, project_id, title, status, active_agent_id, active_model_id,
                reasoning_effort, execution_mode, native_session_id, native_session_agent_id,
                history_epoch, pinned, archived, worktree_path, worktree_branch,
                total_input_tokens, total_output_tokens, created_at, updated_at,
                inference_speed
         FROM threads WHERE thread_id = ?1",
        params![thread_id],
        map_thread_row,
    )
    .optional()
    .map_err(storage_err)?
    .ok_or_else(|| OllieError::NotFound(format!("thread {thread_id}")))
}

fn get_approval_tx(conn: &Connection, approval_id: &str) -> OllieResult<ApprovalRequest> {
    conn.query_row(
        "SELECT approval_id, short_code, thread_id, turn_id, agent_id, tool_name,
                risk_level, target_summary, detail_json, status, created_at, decided_at
         FROM approvals WHERE approval_id = ?1",
        params![approval_id],
        map_approval_row,
    )
    .optional()
    .map_err(storage_err)?
    .ok_or_else(|| OllieError::NotFound(format!("approval {approval_id}")))
}

fn get_question_tx(conn: &Connection, question_id: &str) -> OllieResult<QuestionRequest> {
    conn.query_row(
        "SELECT question_id, thread_id, turn_id, agent_id, prompt, options_json,
                allow_multiple, allow_free_text, status, answer, created_at, answered_at
         FROM questions WHERE question_id = ?1",
        params![question_id],
        map_question_row,
    )
    .optional()
    .map_err(storage_err)?
    .ok_or_else(|| OllieError::NotFound(format!("question {question_id}")))
}

fn get_account_tx(conn: &Connection, account_id: &str) -> OllieResult<ByosAccount> {
    conn.query_row(
        "SELECT account_id, agent_id, label, home_dir, priority, enabled,
                cooldown_until, last_error, last_used_at, created_at
         FROM accounts WHERE account_id = ?1",
        params![account_id],
        map_account_row,
    )
    .optional()
    .map_err(storage_err)?
    .ok_or_else(|| OllieError::NotFound(format!("account {account_id}")))
}

fn insert_thread_tx(tx: &Transaction<'_>, thread: &ThreadRecord) -> OllieResult<()> {
    tx.execute(
        "INSERT INTO threads (
            thread_id, project_id, title, status, active_agent_id, active_model_id,
            reasoning_effort, inference_speed, execution_mode, native_session_id, native_session_agent_id,
            history_epoch, pinned, archived, worktree_path, worktree_branch,
            total_input_tokens, total_output_tokens, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
        params![
            thread.thread_id,
            thread.project_id,
            thread.title,
            thread_status_to_str(thread.status),
            thread.active_agent_id,
            thread.active_model_id,
            thread.reasoning_effort,
            thread.inference_speed,
            thread.execution_mode.as_str(),
            thread.native_session_id,
            thread.native_session_agent_id,
            thread.history_epoch,
            bool_to_int(thread.pinned),
            bool_to_int(thread.archived),
            thread.worktree_path,
            thread.worktree_branch,
            thread.total_input_tokens,
            thread.total_output_tokens,
            thread.created_at,
            thread.updated_at,
        ],
    )
    .map_err(storage_err)?;
    Ok(())
}

fn save_thread_tx(tx: &Transaction<'_>, thread: &ThreadRecord) -> OllieResult<()> {
    tx.execute(
        "UPDATE threads SET
            title = ?2,
            status = ?3,
            active_agent_id = ?4,
            active_model_id = ?5,
            reasoning_effort = ?6,
            inference_speed = ?7,
            execution_mode = ?8,
            native_session_id = ?9,
            native_session_agent_id = ?10,
            history_epoch = ?11,
            pinned = ?12,
            archived = ?13,
            worktree_path = ?14,
            worktree_branch = ?15,
            total_input_tokens = ?16,
            total_output_tokens = ?17,
            updated_at = ?18
         WHERE thread_id = ?1",
        params![
            thread.thread_id,
            thread.title,
            thread_status_to_str(thread.status),
            thread.active_agent_id,
            thread.active_model_id,
            thread.reasoning_effort,
            thread.inference_speed,
            thread.execution_mode.as_str(),
            thread.native_session_id,
            thread.native_session_agent_id,
            thread.history_epoch,
            bool_to_int(thread.pinned),
            bool_to_int(thread.archived),
            thread.worktree_path,
            thread.worktree_branch,
            thread.total_input_tokens,
            thread.total_output_tokens,
            thread.updated_at,
        ],
    )
    .map_err(storage_err)?;
    Ok(())
}

fn insert_turn_tx(tx: &Transaction<'_>, turn: &TurnRecord) -> OllieResult<()> {
    tx.execute(
        "INSERT INTO turns (
            turn_id, thread_id, seq, agent_id, model_id, reasoning_effort, inference_speed, execution_mode,
            prompt, attachments_json, steering_notes_json, assistant_text, reasoning_text,
            tool_calls_json, plan_items_json, status, error_message, pre_snapshot_ref,
            post_snapshot_ref, footprint_json, usage_json, context_mode, started_at, completed_at,
            review_of_seq, handoff_from_agent_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
        params![
            turn.turn_id,
            turn.thread_id,
            turn.seq,
            turn.agent_id,
            turn.model_id,
            turn.reasoning_effort,
            turn.inference_speed,
            turn.execution_mode.as_str(),
            turn.prompt,
            serde_json::to_string(&turn.attachments)?,
            serde_json::to_string(&turn.steering_notes)?,
            turn.assistant_text,
            turn.reasoning_text,
            serde_json::to_string(&turn.tool_calls)?,
            serde_json::to_string(&turn.plan_items)?,
            turn_status_to_str(turn.status),
            turn.error_message,
            turn.pre_snapshot_ref,
            turn.post_snapshot_ref,
            turn.footprint
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?,
            turn.usage.as_ref().map(serde_json::to_string).transpose()?,
            context_mode_to_str(turn.context_mode),
            turn.started_at,
            turn.completed_at,
            turn.review_of_seq,
            turn.handoff_from_agent_id,
        ],
    )
    .map_err(storage_err)?;
    Ok(())
}

fn list_turns_tx(conn: &Connection, thread_id: &str) -> OllieResult<Vec<TurnRecord>> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT turn_id, thread_id, seq, agent_id, model_id, reasoning_effort, execution_mode,
                    prompt, attachments_json, steering_notes_json, assistant_text, reasoning_text,
                    tool_calls_json, plan_items_json, status, error_message, pre_snapshot_ref,
                    post_snapshot_ref, footprint_json, usage_json, context_mode, started_at, completed_at,
                    inference_speed, review_of_seq, handoff_from_agent_id
             FROM turns
             WHERE thread_id = ?1
             ORDER BY seq ASC",
        )
        .map_err(storage_err)?;
    let rows = stmt
        .query_map(params![thread_id], map_turn_row)
        .map_err(storage_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage_err)?;
    Ok(rows)
}

fn upsert_thread_search_index(tx: &Transaction<'_>, thread: &ThreadRecord) -> OllieResult<()> {
    tx.execute(
        "DELETE FROM search_index WHERE thread_id = ?1 AND turn_id = ''",
        params![thread.thread_id],
    )
    .map_err(storage_err)?;
    tx.execute(
        "INSERT INTO search_index (thread_id, turn_id, project_id, title, body)
         VALUES (?1, '', ?2, ?3, '')",
        params![
            thread.thread_id,
            thread.project_id.as_deref().unwrap_or(""),
            thread.title
        ],
    )
    .map_err(storage_err)?;
    Ok(())
}

fn reindex_thread_and_turns(tx: &Transaction<'_>, thread: &ThreadRecord) -> OllieResult<()> {
    tx.execute(
        "DELETE FROM search_index WHERE thread_id = ?1",
        params![thread.thread_id],
    )
    .map_err(storage_err)?;
    upsert_thread_search_index(tx, thread)?;
    let turns = list_turns_tx(tx, &thread.thread_id)?;
    for turn in &turns {
        upsert_turn_search_index(tx, thread, turn)?;
    }
    Ok(())
}

fn upsert_turn_search_index(
    tx: &Transaction<'_>,
    thread: &ThreadRecord,
    turn: &TurnRecord,
) -> OllieResult<()> {
    tx.execute(
        "DELETE FROM search_index WHERE thread_id = ?1 AND turn_id = ?2",
        params![thread.thread_id, turn.turn_id],
    )
    .map_err(storage_err)?;

    let mut body = String::new();
    body.push_str(&turn.prompt);
    if !turn.steering_notes.is_empty() {
        body.push('\n');
        body.push_str(&turn.steering_notes.join("\n"));
    }
    if !turn.assistant_text.is_empty() {
        body.push('\n');
        body.push_str(&turn.assistant_text);
    }

    tx.execute(
        "INSERT INTO search_index (thread_id, turn_id, project_id, title, body)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            thread.thread_id,
            turn.turn_id,
            thread.project_id.as_deref().unwrap_or(""),
            thread.title,
            body
        ],
    )
    .map_err(storage_err)?;
    Ok(())
}

/// Convert arbitrary user search text into a safe FTS5 MATCH expression by splitting on
/// non-alphanumeric punctuation and quoting every token with prefix matching.
pub fn sanitize_fts_query(raw: &str) -> Option<String> {
    let mut terms = Vec::new();
    let mut current = String::new();

    for ch in raw.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            current.push(ch);
        } else if !current.is_empty() {
            terms.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        terms.push(current);
    }

    if terms.is_empty() {
        return None;
    }

    let quoted: Vec<String> = terms
        .into_iter()
        .map(|t| format!("\"{}\"*", t.replace('"', "")))
        .collect();
    Some(quoted.join(" "))
}

/// Returns `true` when `trimmed` contains characters (such as CJK, non-ASCII letters,
/// or punctuation/symbols) that FTS5 `unicode61` prefix matching cannot reliably match
/// as substrings, meaning a `LIKE` fallback scan may still surface additional hits.
fn query_requires_like_fallback(trimmed: &str) -> bool {
    trimmed
        .chars()
        .any(|ch| !(ch.is_ascii_alphanumeric() || ch == '_' || ch.is_ascii_whitespace()))
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

fn extract_like_snippet(prompt: &str, assistant_text: &str, needle: &str) -> String {
    let needle_lower = needle.to_lowercase();
    for source in [assistant_text, prompt] {
        let lower = source.to_lowercase();
        if let Some(byte_pos) = lower.find(&needle_lower) {
            // Map byte position safely onto char indices in `source`.
            let prefix_chars = lower[..byte_pos].chars().count();
            let chars: Vec<char> = source.chars().collect();
            let start = prefix_chars.saturating_sub(24);
            let end = (prefix_chars + needle.chars().count() + 48).min(chars.len());
            let mut snippet: String = chars[start..end].iter().collect();
            snippet = snippet.split_whitespace().collect::<Vec<_>>().join(" ");
            if start > 0 {
                snippet = format!("…{snippet}");
            }
            if end < chars.len() {
                snippet.push('…');
            }
            return snippet;
        }
    }
    let fallback: String = prompt.chars().take(96).collect();
    fallback.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn map_project_row(row: &Row<'_>) -> rusqlite::Result<ProjectRecord> {
    let default_mode_str: String = row.get(7)?;
    let max_mode_str: Option<String> = row.get(8)?;
    let policy_str: String = row.get(9)?;
    Ok(ProjectRecord {
        ssh: row
            .get::<_, Option<String>>(15)?
            .map(|json| {
                serde_json::from_str(&json).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        15,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })
            })
            .transpose()?,
        project_id: row.get(0)?,
        name: row.get(1)?,
        repo_root_path: row.get(2)?,
        is_git_repo: row.get::<_, i64>(3)? != 0,
        default_branch: row.get(4)?,
        default_agent_id: row.get(5)?,
        default_model_id: row.get(6)?,
        default_reasoning_effort: row.get(13)?,
        default_inference_speed: row.get(14)?,
        default_execution_mode: AgentExecutionMode::parse_flexible(&default_mode_str),
        max_execution_mode: max_mode_str.as_deref().map(AgentExecutionMode::parse_flexible),
        worktree_policy: worktree_policy_from_str(&policy_str),
        system_prompt: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

fn map_thread_row(row: &Row<'_>) -> rusqlite::Result<ThreadRecord> {
    let status_str: String = row.get(3)?;
    let mode_str: String = row.get(7)?;
    Ok(ThreadRecord {
        thread_id: row.get(0)?,
        project_id: row
            .get::<_, Option<String>>(1)?
            .filter(|s| !s.is_empty()),
        title: row.get(2)?,
        status: thread_status_from_str(&status_str),
        active_agent_id: row.get(4)?,
        active_model_id: row.get(5)?,
        reasoning_effort: row.get(6)?,
        inference_speed: row.get(19)?,
        execution_mode: AgentExecutionMode::parse_flexible(&mode_str),
        native_session_id: row.get(8)?,
        native_session_agent_id: row.get(9)?,
        history_epoch: row.get(10)?,
        pinned: row.get::<_, i64>(11)? != 0,
        archived: row.get::<_, i64>(12)? != 0,
        worktree_path: row.get(13)?,
        worktree_branch: row.get(14)?,
        total_input_tokens: row.get(15)?,
        total_output_tokens: row.get(16)?,
        created_at: row.get(17)?,
        updated_at: row.get(18)?,
    })
}

fn map_turn_row(row: &Row<'_>) -> rusqlite::Result<TurnRecord> {
    let mode_str: String = row.get(6)?;
    let attachments_json: String = row.get(8)?;
    let steering_json: String = row.get(9)?;
    let tool_calls_json: String = row.get(12)?;
    let plan_items_json: String = row.get(13)?;
    let status_str: String = row.get(14)?;
    let footprint_json: Option<String> = row.get(18)?;
    let usage_json: Option<String> = row.get(19)?;
    let context_mode_str: String = row.get(20)?;

    let attachments: Vec<AttachmentRef> =
        serde_json::from_str(&attachments_json).unwrap_or_default();
    let steering_notes: Vec<String> = serde_json::from_str(&steering_json).unwrap_or_default();
    let tool_calls: Vec<ToolCallRecord> =
        serde_json::from_str(&tool_calls_json).unwrap_or_default();
    let plan_items: Vec<PlanItem> = serde_json::from_str(&plan_items_json).unwrap_or_default();
    let footprint: Option<TurnArtifactFootprint> =
        footprint_json.and_then(|s| serde_json::from_str(&s).ok());
    let usage: Option<TokenUsage> = usage_json.and_then(|s| serde_json::from_str(&s).ok());

    Ok(TurnRecord {
        turn_id: row.get(0)?,
        thread_id: row.get(1)?,
        seq: row.get(2)?,
        agent_id: row.get(3)?,
        model_id: row.get(4)?,
        reasoning_effort: row.get(5)?,
        inference_speed: row.get(23)?,
        review_of_seq: row.get(24)?,
        handoff_from_agent_id: row.get(25)?,
        execution_mode: AgentExecutionMode::parse_flexible(&mode_str),
        prompt: row.get(7)?,
        attachments,
        steering_notes,
        assistant_text: row.get(10)?,
        reasoning_text: row.get(11)?,
        tool_calls,
        plan_items,
        status: turn_status_from_str(&status_str),
        error_message: row.get(15)?,
        pre_snapshot_ref: row.get(16)?,
        post_snapshot_ref: row.get(17)?,
        footprint,
        usage,
        context_mode: context_mode_from_str(&context_mode_str),
        started_at: row.get(21)?,
        completed_at: row.get(22)?,
    })
}

fn map_approval_row(row: &Row<'_>) -> rusqlite::Result<ApprovalRequest> {
    let risk_str: String = row.get(6)?;
    let detail_json: String = row.get(8)?;
    let status_str: String = row.get(9)?;
    let detail = serde_json::from_str(&detail_json).unwrap_or(serde_json::Value::Null);
    Ok(ApprovalRequest {
        approval_id: row.get(0)?,
        short_code: row.get(1)?,
        thread_id: row.get(2)?,
        turn_id: row.get(3)?,
        agent_id: row.get(4)?,
        tool_name: row.get(5)?,
        risk_level: risk_level_from_str(&risk_str),
        target_summary: row.get(7)?,
        detail,
        status: approval_status_from_str(&status_str),
        created_at: row.get(10)?,
        decided_at: row.get(11)?,
    })
}

fn map_question_row(row: &Row<'_>) -> rusqlite::Result<QuestionRequest> {
    let options_json: String = row.get(5)?;
    let status_str: String = row.get(8)?;
    let options: Vec<QuestionOption> = serde_json::from_str(&options_json).unwrap_or_default();
    Ok(QuestionRequest {
        question_id: row.get(0)?,
        thread_id: row.get(1)?,
        turn_id: row.get(2)?,
        agent_id: row.get(3)?,
        prompt: row.get(4)?,
        options,
        allow_multiple: row.get::<_, i64>(6)? != 0,
        allow_free_text: row.get::<_, i64>(7)? != 0,
        status: question_status_from_str(&status_str),
        answer: row.get(9)?,
        created_at: row.get(10)?,
        answered_at: row.get(11)?,
    })
}

fn map_account_row(row: &Row<'_>) -> rusqlite::Result<ByosAccount> {
    Ok(ByosAccount {
        account_id: row.get(0)?,
        agent_id: row.get(1)?,
        label: row.get(2)?,
        home_dir: row.get(3)?,
        priority: row.get(4)?,
        enabled: row.get::<_, i64>(5)? != 0,
        cooldown_until: row.get(6)?,
        last_error: row.get(7)?,
        last_used_at: row.get(8)?,
        created_at: row.get(9)?,
    })
}

fn map_custom_agent_row(row: &Row<'_>) -> rusqlite::Result<CustomAgentConfig> {
    let command_json: String = row.get(2)?;
    let protocol_str: String = row.get(3)?;
    let env_json: String = row.get(4)?;
    let command: Vec<String> = serde_json::from_str(&command_json).unwrap_or_default();
    let env_allowlist: Vec<String> = serde_json::from_str(&env_json).unwrap_or_default();
    Ok(CustomAgentConfig {
        agent_id: row.get(0)?,
        display_name: row.get(1)?,
        command,
        protocol: protocol_from_str(&protocol_str),
        env_allowlist,
        enabled: row.get::<_, i64>(5)? != 0,
        created_at: row.get(6)?,
    })
}

fn storage_err(err: rusqlite::Error) -> OllieError {
    OllieError::Storage(err.to_string())
}

fn bool_to_int(v: bool) -> i64 {
    if v { 1 } else { 0 }
}

fn clean_opt_string(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn worktree_policy_to_str(policy: WorktreePolicy) -> &'static str {
    match policy {
        WorktreePolicy::IsolatedWorktree => "isolated_worktree",
        WorktreePolicy::SharedInPlace => "shared_in_place",
    }
}

fn worktree_policy_from_str(s: &str) -> WorktreePolicy {
    match s {
        "shared_in_place" => WorktreePolicy::SharedInPlace,
        _ => WorktreePolicy::IsolatedWorktree,
    }
}

fn thread_status_to_str(status: ThreadStatus) -> &'static str {
    match status {
        ThreadStatus::Idle => "idle",
        ThreadStatus::Running => "running",
        ThreadStatus::AwaitingApproval => "awaiting_approval",
        ThreadStatus::AwaitingQuestion => "awaiting_question",
        ThreadStatus::Error => "error",
        ThreadStatus::Archived => "archived",
    }
}

fn thread_status_from_str(s: &str) -> ThreadStatus {
    match s {
        "running" => ThreadStatus::Running,
        "awaiting_approval" => ThreadStatus::AwaitingApproval,
        "awaiting_question" => ThreadStatus::AwaitingQuestion,
        "error" => ThreadStatus::Error,
        "archived" => ThreadStatus::Archived,
        _ => ThreadStatus::Idle,
    }
}

fn turn_status_to_str(status: TurnStatus) -> &'static str {
    match status {
        TurnStatus::Pending => "pending",
        TurnStatus::Running => "running",
        TurnStatus::Completed => "completed",
        TurnStatus::Cancelled => "cancelled",
        TurnStatus::Failed => "failed",
    }
}

fn turn_status_from_str(s: &str) -> TurnStatus {
    match s {
        "running" => TurnStatus::Running,
        "completed" => TurnStatus::Completed,
        "cancelled" => TurnStatus::Cancelled,
        "failed" => TurnStatus::Failed,
        _ => TurnStatus::Pending,
    }
}

fn context_mode_to_str(mode: ContextExecutionMode) -> &'static str {
    match mode {
        ContextExecutionMode::NativeResume => "native_resume",
        ContextExecutionMode::ReplayFolded => "replay_folded",
    }
}

fn context_mode_from_str(s: &str) -> ContextExecutionMode {
    match s {
        "replay_folded" => ContextExecutionMode::ReplayFolded,
        _ => ContextExecutionMode::NativeResume,
    }
}

fn risk_level_to_str(level: RiskLevel) -> &'static str {
    match level {
        RiskLevel::Low => "low",
        RiskLevel::Medium => "medium",
        RiskLevel::High => "high",
    }
}

fn risk_level_from_str(s: &str) -> RiskLevel {
    match s {
        "low" => RiskLevel::Low,
        "high" => RiskLevel::High,
        _ => RiskLevel::Medium,
    }
}

fn approval_status_to_str(status: ApprovalStatus) -> &'static str {
    match status {
        ApprovalStatus::Pending => "pending",
        ApprovalStatus::Allowed => "allowed",
        ApprovalStatus::Denied => "denied",
        ApprovalStatus::Expired => "expired",
    }
}

fn approval_status_from_str(s: &str) -> ApprovalStatus {
    match s {
        "allowed" => ApprovalStatus::Allowed,
        "denied" => ApprovalStatus::Denied,
        "expired" => ApprovalStatus::Expired,
        _ => ApprovalStatus::Pending,
    }
}

fn question_status_to_str(status: QuestionStatus) -> &'static str {
    match status {
        QuestionStatus::Pending => "pending",
        QuestionStatus::Answered => "answered",
        QuestionStatus::Cancelled => "cancelled",
    }
}

fn question_status_from_str(s: &str) -> QuestionStatus {
    match s {
        "answered" => QuestionStatus::Answered,
        "cancelled" => QuestionStatus::Cancelled,
        _ => QuestionStatus::Pending,
    }
}

fn protocol_to_str(protocol: AgentProtocolKind) -> &'static str {
    match protocol {
        AgentProtocolKind::CodexAppServer => "codex-app-server",
        AgentProtocolKind::ClaudeStreamJson => "claude-stream-json",
        AgentProtocolKind::Acp => "acp",
        AgentProtocolKind::DshHeadless => "dsh-headless",
        AgentProtocolKind::GenericStdio => "generic-stdio",
    }
}

fn protocol_from_str(s: &str) -> AgentProtocolKind {
    match s {
        "codex-app-server" => AgentProtocolKind::CodexAppServer,
        "claude-stream-json" => AgentProtocolKind::ClaudeStreamJson,
        "dsh-headless" => AgentProtocolKind::DshHeadless,
        "generic-stdio" => AgentProtocolKind::GenericStdio,
        _ => AgentProtocolKind::Acp,
    }
}

fn archive_legacy_db_files(path: &Path) -> OllieResult<PathBuf> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("ollie.db");
    let backup_main = path.with_file_name(format!("{file_name}.legacy-{ts}.bak"));
    if path.exists() {
        fs::rename(path, &backup_main)?;
    }
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", path.display()));
        if sidecar.exists() {
            let sidecar_bak = PathBuf::from(format!("{}{suffix}", backup_main.display()));
            let _ = fs::rename(&sidecar, &sidecar_bak);
        }
    }
    Ok(backup_main)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ollie_core::KeepAwakeMode;
    use tempfile::TempDir;

    fn sample_project(store: &OllieStore) -> ProjectRecord {
        store
            .create_project(
                CreateProjectInput {
                    ssh: None,
                    name: "Ollie".to_string(),
                    repo_root_path: "/tmp/ollie".to_string(),
                    default_agent_id: Some("codex".to_string()),
                    default_model_id: Some("o3".to_string()),
                    default_reasoning_effort: Some("high".to_string()),
                    default_inference_speed: Some("fast".to_string()),
                    default_execution_mode: Some(AgentExecutionMode::Auto),
                    max_execution_mode: Some(AgentExecutionMode::AcceptEdits),
                    worktree_policy: Some(WorktreePolicy::IsolatedWorktree),
                    system_prompt: Some("Always run cargo test.".to_string()),
                },
                true,
                Some("main".to_string()),
            )
            .unwrap()
    }

    fn sample_turn(thread_id: &str, seq: i64, prompt: &str, assistant: &str) -> TurnRecord {
        TurnRecord {
            review_of_seq: None,
            handoff_from_agent_id: None,
            turn_id: new_id("turn"),
            thread_id: thread_id.to_string(),
            seq,
            agent_id: "codex".to_string(),
            model_id: Some("o3".to_string()),
            reasoning_effort: Some("high".to_string()),
            inference_speed: Some("fast".to_string()),
            execution_mode: AgentExecutionMode::Supervised,
            prompt: prompt.to_string(),
            attachments: vec![],
            steering_notes: vec![],
            assistant_text: assistant.to_string(),
            reasoning_text: String::new(),
            tool_calls: vec![],
            plan_items: vec![],
            status: TurnStatus::Completed,
            error_message: None,
            pre_snapshot_ref: Some(format!("refs/ollie/threads/{thread_id}/turns/{seq}/pre")),
            post_snapshot_ref: Some(format!("refs/ollie/threads/{thread_id}/turns/{seq}/post")),
            footprint: None,
            usage: Some(TokenUsage {
                input_tokens: 100,
                output_tokens: 50,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                total_cost_usd: Some(0.01),
            }),
            context_mode: ContextExecutionMode::NativeResume,
            started_at: now_rfc3339(),
            completed_at: Some(now_rfc3339()),
        }
    }

    #[test]
    fn archive_preserves_runtime_and_restart_recovers_legacy_turns_and_gates() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("ollie.db");
        let store = OllieStore::open(&path).unwrap();
        let mut cases = Vec::new();
        for (status, legacy, ssh) in [
            (ThreadStatus::Running, false, false),
            (ThreadStatus::AwaitingApproval, true, false),
            (ThreadStatus::AwaitingQuestion, true, false),
            (ThreadStatus::Running, true, true),
        ] {
            let id = store.create_thread(Default::default()).unwrap().thread_id;
            store
                .create_turn(&sample_turn(&id, 1, "first", "done"))
                .unwrap();
            let mut turn = sample_turn(&id, 2, "next", "");
            turn.status = TurnStatus::Running;
            turn.completed_at = None;
            store.create_turn(&turn).unwrap();
            if ssh {
                store.begin_ssh_dispatch(&turn.turn_id).unwrap();
            }
            if status == ThreadStatus::AwaitingApproval {
                store.conn.lock().execute(
                    "INSERT INTO approvals(approval_id,short_code,thread_id,turn_id,agent_id,tool_name,
                     risk_level,target_summary,detail_json,status,created_at)
                     VALUES('a','code',?1,?2,'codex','shell','high','run','{}','pending','now')",
                    params![id, turn.turn_id],
                ).unwrap();
            } else if status == ThreadStatus::AwaitingQuestion {
                store.conn.lock().execute(
                    "INSERT INTO questions(question_id,thread_id,turn_id,agent_id,prompt,status,created_at)
                     VALUES('q',?1,?2,'codex','continue?','pending','now')",
                    params![id, turn.turn_id],
                ).unwrap();
            }
            store
                .update_thread_runtime_state(
                    &id,
                    ThreadRuntimeUpdate {
                        status: Some(status),
                        ..Default::default()
                    },
                )
                .unwrap();
            for archived in [true, false, true] {
                let updated = store
                    .update_thread(UpdateThreadInput {
                        thread_id: id.clone(),
                        archived: Some(archived),
                        ..Default::default()
                    })
                    .unwrap();
                assert_eq!(updated.status, status);
                assert_eq!(updated.archived, archived);
            }
            if legacy {
                store
                    .conn
                    .lock()
                    .execute(
                        "UPDATE threads SET status='archived' WHERE thread_id=?1",
                        [&id],
                    )
                    .unwrap();
            }
            cases.push((id, turn.turn_id, ssh));
        }
        drop(store);
        let store = OllieStore::open(&path).unwrap();
        assert_eq!(store.list_pending_approvals(None).unwrap().len(), 1);
        assert_eq!(store.list_pending_questions(None).unwrap().len(), 1);
        for _ in 0..2 {
            store.recover_interrupted_state("unconfirmed").unwrap();
        }
        assert!(store.list_pending_approvals(None).unwrap().is_empty());
        assert!(store.list_pending_questions(None).unwrap().is_empty());
        assert!(store
            .resolve_approval("a", ApprovalDecision::Allow, None)
            .is_err());
        assert!(store.answer_question("q", "yes").is_err());
        assert!(store.list_threads(None, false).unwrap().is_empty());
        for (id, turn_id, ssh) in cases {
            let thread = store.get_thread(&id).unwrap();
            let turn = store.get_turn(&turn_id).unwrap();
            assert!(thread.archived);
            assert_eq!(store.turn_at(&id, 1).unwrap().status, TurnStatus::Completed);
            assert!(turn.completed_at.is_some());
            if ssh {
                assert_eq!(thread.status, ThreadStatus::Error);
                assert_eq!(turn.status, TurnStatus::Failed);
                assert_eq!(turn.error_message.as_deref(), Some("unconfirmed"));
                assert_eq!(store.pending_ssh_turns().unwrap(), vec![(id, turn_id)]);
            } else {
                assert_eq!(thread.status, ThreadStatus::Idle);
                assert_eq!(turn.status, TurnStatus::Cancelled);
                let restored = store
                    .update_thread(UpdateThreadInput {
                        thread_id: id.clone(),
                        archived: Some(false),
                        ..Default::default()
                    })
                    .unwrap();
                assert!(!restored.archived);
                assert_eq!(restored.status, ThreadStatus::Idle);
                store
                    .create_turn(&sample_turn(&id, 3, "try again", "done"))
                    .unwrap();
            }
        }
    }

    #[test]
    fn re_edit_rolls_back_history_on_late_cancel_or_insert_failure() {
        let store = OllieStore::open_in_memory().unwrap();
        let id = store.create_thread(Default::default()).unwrap().thread_id;
        let first = sample_turn(&id, 1, "original", "done");
        let tail = sample_turn(&id, 2, "retainedtail", "done");
        for turn in [&first, &tail] {
            store.create_turn(turn).unwrap();
        }
        store
            .save_checkpoint(&ContextCheckpoint {
                checkpoint_id: new_id("cp"),
                thread_id: id.clone(),
                through_seq: 2,
                summary_markdown: "old history".into(),
                token_estimate: 10,
                created_at: now_rfc3339(),
            })
            .unwrap();
        let before = store
            .update_thread_runtime_state(
                &id,
                ThreadRuntimeUpdate {
                    native_session_id: Some(Some("sid".into())),
                    native_session_agent_id: Some(Some("codex".into())),
                    add_input_tokens: 200,
                    add_output_tokens: 100,
                    ..Default::default()
                },
            )
            .unwrap();
        let mut prepared = before.clone();
        prepared.history_epoch += 1;
        let mut replacement = sample_turn(&id, 1, "replacement", "");
        replacement.status = TurnStatus::Running;
        let unchanged = || {
            let live = store.get_thread(&id).unwrap();
            assert_eq!(live.title, before.title);
            assert_eq!(live.history_epoch, before.history_epoch);
            assert_eq!(live.native_session_id, before.native_session_id);
            assert_eq!(live.total_input_tokens, 200);
            assert_eq!(live.total_output_tokens, 100);
            assert_eq!(store.turn_at(&id, 1).unwrap().turn_id, first.turn_id);
            assert_eq!(store.turn_at(&id, 2).unwrap().turn_id, tail.turn_id);
            assert_eq!(store.latest_checkpoint(&id).unwrap().unwrap().through_seq, 2);
            assert_eq!(store.search_threads("retainedtail", 5).unwrap().len(), 1);
            assert!(store.search_threads("replacement", 5).unwrap().is_empty());
        };
        let started = std::cell::Cell::new(false);
        // A concurrent append does not increase the epoch. It must still be preserved.
        assert!(matches!(
            store.replace_turn(&first, 2, &replacement, &prepared, None, || Ok(())),
            Err(OllieError::InvalidInput(_))
        ));
        unchanged();
        let result = store.replace_turn(&first, 3, &replacement, &prepared, Some("new".into()), || {
            if started.replace(true) {
                return Err(OllieError::Cancelled("cancel before commit".into()));
            }
            Ok(())
        });
        assert!(matches!(result, Err(OllieError::Cancelled(_))));
        unchanged();

        store
            .conn
            .lock()
            .execute_batch(
                "CREATE TRIGGER reject_replacement BEFORE INSERT ON turns
                 BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;",
            )
            .unwrap();
        let err = store
            .replace_turn(&first, 3, &replacement, &prepared, Some("new".into()), || Ok(()))
            .unwrap_err();
        assert!(err.to_string().contains("injected write failure"), "{err}");
        unchanged();
    }

    #[test]
    fn computer_scope_migration_pauses_legacy_enabled_threads_and_saves_atomically() {
        for enabled in [false, true] {
            let store = OllieStore::open_in_memory().unwrap();
            let old = store.create_thread(Default::default()).unwrap();
            let mut settings = store.get_settings().unwrap();
            settings.computer_use.enabled = enabled;
            store.save_settings(&settings).unwrap();
            {
                let mut conn = store.conn.lock();
                conn.execute_batch(
                    "ALTER TABLE threads DROP COLUMN computer_scope_json;
                     DELETE FROM schema_migrations WHERE version = 8;",
                ).unwrap();
                run_migrations(&mut conn).unwrap();
                run_migrations(&mut conn).unwrap();
                conn.execute_batch(
                    "CREATE TRIGGER fail_scope_save BEFORE UPDATE OF computer_scope_json ON threads
                     BEGIN SELECT RAISE(ABORT, 'scope unavailable'); END;",
                ).unwrap();
            }
            let expected = if enabled { ThreadComputerScope::Paused } else { ThreadComputerScope::FullDesktop };
            assert_eq!(store.thread_computer_scope(&old.thread_id).unwrap(), expected);
            assert!(store.create_thread_with_scope(Default::default(), &ThreadComputerScope::Paused).is_err());
            assert_eq!(store.list_threads(None, true).unwrap().len(), 1);
        }
    }

    #[test]
    fn ssh_migration_preserves_local_projects_and_pending_turns_survive_reopen() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("ollie.db");
        let store = OllieStore::open(&db).unwrap();
        let local = sample_project(&store);
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(local.project_id.clone()),
                ..Default::default()
            })
            .unwrap();
        let mut turn = sample_turn(&thread.thread_id, 1, "hello", "");
        turn.status = TurnStatus::Running;
        store.create_turn(&turn).unwrap();
        // Recreate a populated pre-SSH database and let normal startup upgrade it.
        store
            .conn
            .lock()
            .execute_batch(
                "DROP INDEX one_unconfirmed_ssh_turn;
             ALTER TABLE projects DROP COLUMN ssh_json;
             ALTER TABLE turns DROP COLUMN ssh_pending;
             DELETE FROM schema_migrations WHERE version = 7;",
            )
            .unwrap();
        drop(store);
        let store = OllieStore::open(&db).unwrap();
        assert!(store.get_project(&local.project_id).unwrap().ssh.is_none());
        assert!(store.pending_ssh_turns().unwrap().is_empty());
        store.begin_ssh_dispatch(&turn.turn_id).unwrap();
        assert!(store.begin_ssh_dispatch(&turn.turn_id).is_err());
        turn.status = TurnStatus::Failed;
        store.update_turn(&turn).unwrap();
        drop(store);
        let store = OllieStore::open(&db).unwrap();
        assert_eq!(
            store.pending_ssh_turns().unwrap(),
            vec![(thread.thread_id, turn.turn_id.clone())]
        );
        turn.status = TurnStatus::Completed;
        store.finish_ssh_turn(&turn).unwrap();
        assert!(store.pending_ssh_turns().unwrap().is_empty());
        assert_eq!(
            store.get_turn(&turn.turn_id).unwrap().status,
            TurnStatus::Completed
        );
    }

    #[test]
    fn computer_activity_pages_calls_without_exporting_arguments_or_output() {
        use ollie_core::{ToolCallKind, ToolCallStatus};
        let store = OllieStore::open_in_memory().unwrap();
        let thread = store.create_thread(CreateThreadInput::default()).unwrap();
        let mut turn = sample_turn(&thread.thread_id, 1, "prompt", "answer");
        for name in [
            "ollie_computer.computer_click",
            "mcp__ollie_computer__computer_type",
            "browser_click",
            "computer_unrelated",
            "external.computer_click",
        ] {
            turn.tool_calls.push(ToolCallRecord {
                call_id: new_id("tool"),
                name: name.into(),
                kind: ToolCallKind::Mcp,
                input_summary: "do not expose typed text".into(),
                output_preview: "do not expose tool output".into(),
                status: ToolCallStatus::Completed,
                started_at: now_rfc3339(),
                completed_at: Some(now_rfc3339()),
            });
        }
        store.create_turn(&turn).unwrap();
        let copy = store.fork_thread(&thread.thread_id, None).unwrap();
        store.conn.lock().execute(
            "UPDATE threads SET created_at='2099-01-01T00:00:00.000Z' WHERE thread_id=?1",
            [&copy.thread_id],
        ).unwrap();
        let first = store.computer_activity(None, 1).unwrap();
        assert_eq!(first[0].tool_name, "computer_type");
        assert!(!serde_json::to_string(&first).unwrap().contains("do not expose"));
        let second = store.computer_activity(Some(first[0].cursor), 10).unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].tool_name, "computer_click");
        store.delete_thread(&thread.thread_id).unwrap();
        assert!(store.computer_activity(None, 10).unwrap().is_empty());
    }

    #[test]
    fn settings_and_project_crud_with_mode_clamping() {
        let store = OllieStore::open_in_memory().unwrap();

        let defaults = store.get_settings().unwrap();
        assert_eq!(defaults.locale, "zh-CN");

        let mut updated_settings = defaults;
        updated_settings.theme = "dark".to_string();
        updated_settings.keep_awake_mode = KeepAwakeMode::On;
        store.save_settings(&updated_settings).unwrap();
        let loaded = store.get_settings().unwrap();
        assert_eq!(loaded.theme, "dark");
        assert_eq!(loaded.keep_awake_mode, KeepAwakeMode::On);

        // Auto is clamped down to AcceptEdits ceiling!
        let proj = sample_project(&store);
        assert_eq!(proj.default_execution_mode, AgentExecutionMode::AcceptEdits);
        assert_eq!(proj.max_execution_mode, Some(AgentExecutionMode::AcceptEdits));

        let proj_upd = store
            .update_project(UpdateProjectInput {
                project_id: proj.project_id.clone(),
                name: Some("Ollie Desktop".to_string()),
                max_execution_mode: Some(Some(AgentExecutionMode::Supervised)),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(proj_upd.name, "Ollie Desktop");
        assert_eq!(proj_upd.default_execution_mode, AgentExecutionMode::Supervised);

        assert_eq!(store.list_projects().unwrap().len(), 1);
        store.delete_project(&proj.project_id).unwrap();
        assert!(store.list_projects().unwrap().is_empty());
    }

    #[test]
    fn thread_fork_revert_epoch_bump_and_checkpoints() {
        let store = OllieStore::open_in_memory().unwrap();
        let proj = sample_project(&store);

        let thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("Refactor Storage".to_string()),
                execution_mode: Some(AgentExecutionMode::Auto), // clamped to AcceptEdits
                ..Default::default()
            })
            .unwrap();
        assert_eq!(thread.execution_mode, AgentExecutionMode::AcceptEdits);
        assert_eq!(thread.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(thread.inference_speed.as_deref(), Some("fast"));
        assert_eq!(thread.history_epoch, 0);

        let thread = store
            .update_thread_runtime_state(
                &thread.thread_id,
                ThreadRuntimeUpdate {
                    status: Some(ThreadStatus::Idle),
                    native_session_id: Some(Some("sess_123".to_string())),
                    native_session_agent_id: Some(Some("codex".to_string())),
                    add_input_tokens: 300,
                    add_output_tokens: 150,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(thread.native_session_id.as_deref(), Some("sess_123"));

        for seq in 1..=3 {
            assert_eq!(store.next_turn_seq(&thread.thread_id).unwrap(), seq);
            let turn = sample_turn(
                &thread.thread_id,
                seq,
                &format!("Prompt {seq}"),
                &format!("Response {seq}"),
            );
            store.create_turn(&turn).unwrap();
        }

        store
            .save_checkpoint(&ContextCheckpoint {
                checkpoint_id: new_id("cp"),
                thread_id: thread.thread_id.clone(),
                through_seq: 2,
                summary_markdown: "Turns 1-2 finished.".to_string(),
                token_estimate: 10,
                created_at: now_rfc3339(),
            })
            .unwrap();
        assert_eq!(
            store
                .latest_checkpoint(&thread.thread_id)
                .unwrap()
                .unwrap()
                .through_seq,
            2
        );

        // Fork through seq 2 -> bumps epoch, clears native_session_id, copies turns 1..=2 & checkpoint
        let forked = store.fork_thread(&thread.thread_id, Some(2)).unwrap();
        assert_eq!(forked.title, format!("{} (Fork #2)", thread.title));
        let again = store.fork_thread(&thread.thread_id, Some(2)).unwrap();
        assert_eq!(again.title, format!("{} · 2", forked.title));
        assert_eq!(forked.history_epoch, 1);
        assert!(forked.native_session_id.is_none());
        assert_eq!(forked.total_input_tokens, 200);
        assert_eq!(forked.total_output_tokens, 100);
        assert_eq!(store.list_turns(&forked.thread_id).unwrap().len(), 2);
        assert!(store.latest_checkpoint(&forked.thread_id).unwrap().is_some());

        // Revert original thread to seq 1 -> deletes turns 2 & 3, bumps epoch, clears native session
        let deleted = store.delete_turns_after_seq(&thread.thread_id, 1).unwrap();
        assert_eq!(deleted, 2);
        let reverted = store.get_thread(&thread.thread_id).unwrap();
        assert_eq!(reverted.history_epoch, 1);
        assert!(reverted.native_session_id.is_none());
        assert_eq!(store.list_turns(&thread.thread_id).unwrap().len(), 1);
        assert!(store.latest_checkpoint(&thread.thread_id).unwrap().is_none());

        // Explicit bump_history_epoch increments again
        let bumped = store.bump_history_epoch(&thread.thread_id).unwrap();
        assert_eq!(bumped.history_epoch, 2);
    }

    #[test]
    fn approvals_questions_accounts_and_custom_agents_crud() {
        let store = OllieStore::open_in_memory().unwrap();
        let proj = sample_project(&store);
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("Approvals Test".to_string()),
                ..Default::default()
            })
            .unwrap();
        let turn = sample_turn(&thread.thread_id, 1, "run rm", "waiting");
        store.create_turn(&turn).unwrap();

        // Approvals
        let approval = ApprovalRequest {
            approval_id: new_id("appr"),
            short_code: "A1B2".to_string(),
            thread_id: thread.thread_id.clone(),
            turn_id: turn.turn_id.clone(),
            agent_id: "codex".to_string(),
            tool_name: "bash".to_string(),
            risk_level: RiskLevel::High,
            target_summary: "rm -rf target/".to_string(),
            detail: serde_json::json!({"cmd": "rm -rf target/"}),
            status: ApprovalStatus::Pending,
            created_at: now_rfc3339(),
            decided_at: None,
        };
        store.insert_approval(&approval).unwrap();
        assert_eq!(
            store.list_pending_approvals(Some(&thread.thread_id)).unwrap().len(),
            1
        );
        let resolved = store
            .resolve_approval(&approval.approval_id, ApprovalDecision::Allow, None)
            .unwrap();
        assert_eq!(resolved.status, ApprovalStatus::Allowed);
        assert!(store.list_pending_approvals(None).unwrap().is_empty());

        // Expire pending approval
        let approval2 = ApprovalRequest {
            approval_id: new_id("appr"),
            short_code: "C3D4".to_string(),
            ..approval
        };
        store.insert_approval(&approval2).unwrap();
        assert_eq!(store.expire_pending_for_thread(&thread.thread_id).unwrap(), 1);

        // Questions
        let q = QuestionRequest {
            question_id: new_id("qst"),
            thread_id: thread.thread_id.clone(),
            turn_id: turn.turn_id.clone(),
            agent_id: "claude".to_string(),
            prompt: "Choose target DB?".to_string(),
            options: vec![QuestionOption {
                id: "sqlite".to_string(),
                label: "SQLite".to_string(),
                description: Some("Embedded".to_string()),
            }],
            allow_multiple: false,
            allow_free_text: true,
            status: QuestionStatus::Pending,
            answer: None,
            created_at: now_rfc3339(),
            answered_at: None,
        };
        store.insert_question(&q).unwrap();
        assert_eq!(store.list_pending_questions(None).unwrap().len(), 1);
        let answered = store.answer_question(&q.question_id, "sqlite").unwrap();
        assert_eq!(answered.status, QuestionStatus::Answered);
        assert_eq!(answered.answer.as_deref(), Some("sqlite"));

        let q2 = QuestionRequest {
            question_id: new_id("qst"),
            ..q
        };
        store.insert_question(&q2).unwrap();
        assert_eq!(store.cancel_pending_for_thread(&thread.thread_id).unwrap(), 1);

        // BYOS Accounts
        let acc = store
            .create_account(
                CreateAccountInput {
                    agent_id: "codex".to_string(),
                    label: "Work Pro".to_string(),
                    priority: Some(1),
                    api_key_secret: None,
                },
                "/tmp/accounts/codex/1",
            )
            .unwrap();
        let acc = store
            .set_account_cooldown(&acc.account_id, "2099-01-01T00:00:00Z", Some("429 rate limit"))
            .unwrap();
        assert!(acc.cooldown_until.is_some());
        let acc = store.clear_account_cooldown(&acc.account_id).unwrap();
        assert!(acc.cooldown_until.is_none());
        let acc = store.mark_account_used(&acc.account_id, None).unwrap();
        assert!(acc.last_used_at.is_some());
        let acc = store
            .update_account(&acc.account_id, Some("Work Team".to_string()), Some(0), Some(false))
            .unwrap();
        assert_eq!(acc.label, "Work Team");
        assert_eq!(acc.priority, 0);
        assert!(!acc.enabled);
        store.delete_account(&acc.account_id).unwrap();
        assert!(store.list_accounts(None).unwrap().is_empty());

        // Custom Agents
        let custom = CustomAgentConfig {
            agent_id: "my-acp".to_string(),
            display_name: "My ACP".to_string(),
            command: vec!["my-acp-cli".to_string(), "--acp".to_string()],
            protocol: AgentProtocolKind::Acp,
            env_allowlist: vec!["MY_API_KEY".to_string()],
            enabled: true,
            created_at: now_rfc3339(),
        };
        store.upsert_custom_agent(&custom).unwrap();
        assert_eq!(store.list_custom_agents().unwrap().len(), 1);
        store.delete_custom_agent("my-acp").unwrap();
        assert!(store.list_custom_agents().unwrap().is_empty());
    }

    #[test]
    fn fts5_search_handles_special_chars_and_chinese_text() {
        let store = OllieStore::open_in_memory().unwrap();
        let proj = sample_project(&store);

        let t1 = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("修复数据库连接池泄漏问题".to_string()),
                ..Default::default()
            })
            .unwrap();
        store
            .create_turn(&sample_turn(
                &t1.thread_id,
                1,
                "排查 src/db/pool-manager.rs:128 中的连接超时",
                "已定位到 foo-bar:baz/qux 处的锁竞争并修复了数据库连接池。",
            ))
            .unwrap();

        // Special punctuation MUST NOT throw an FTS5 syntax error!
        let hits_punct = store.search_threads("foo-bar:baz/qux", 10).unwrap();
        assert!(!hits_punct.is_empty());
        assert_eq!(hits_punct[0].thread_id, t1.thread_id);

        // Path with colon and line number
        let hits_path = store.search_threads("src/db/pool-manager.rs:128", 10).unwrap();
        assert!(!hits_path.is_empty());

        // Adversarial FTS5 operator syntax
        let hits_weird = store
            .search_threads("\"unclosed (paren* OR NOT ---:::", 10)
            .unwrap();
        assert!(hits_weird.is_empty());

        // Pure Chinese substring (2-3 chars inside unsegmented CJK phrase) via LIKE fallback!
        let hits_cn = store.search_threads("数据库连接池", 10).unwrap();
        assert!(!hits_cn.is_empty());
        assert_eq!(hits_cn[0].thread_id, t1.thread_id);

        let hits_cn_short = store.search_threads("泄漏", 10).unwrap();
        assert!(!hits_cn_short.is_empty());

        // Deleting thread cleans up search index
        store.delete_thread(&t1.thread_id).unwrap();
        assert!(store.search_threads("foo-bar:baz/qux", 10).unwrap().is_empty());
        assert!(store.search_threads("数据库连接池", 10).unwrap().is_empty());
    }

    #[test]
    fn reindex_on_rename_and_idempotent_reopen_and_pin_archive_ordering() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state").join("ollie.db");

        {
            let store = OllieStore::open(&db_path).unwrap();
            let proj = sample_project(&store);

            let t1 = store
                .create_thread(CreateThreadInput {
                    project_id: Some(proj.project_id.clone()),
                    title: Some("AlphaOldTitle".to_string()),
                    ..Default::default()
                })
                .unwrap();
            let mut turn1 = sample_turn(&t1.thread_id, 1, "hello", "initial answer");
            store.create_turn(&turn1).unwrap();
            turn1.assistant_text = "updated answer with zeta_keyword".to_string();
            store.update_turn(&turn1).unwrap();
            assert_eq!(
                store.get_turn(&turn1.turn_id).unwrap().assistant_text,
                "updated answer with zeta_keyword"
            );

            // Rename thread -> old title disappears from FTS5, new title appears
            store
                .update_thread(UpdateThreadInput {
                    thread_id: t1.thread_id.clone(),
                    title: Some("BetaRenamedTitle".to_string()),
                    pinned: Some(true),
                    ..Default::default()
                })
                .unwrap();
            assert!(store.search_threads("AlphaOldTitle", 10).unwrap().is_empty());
            assert!(!store.search_threads("BetaRenamedTitle", 10).unwrap().is_empty());
            assert!(!store.search_threads("zeta_keyword", 10).unwrap().is_empty());

            // Create archived thread
            let t2 = store
                .create_thread(CreateThreadInput {
                    project_id: Some(proj.project_id.clone()),
                    title: Some("Archived Thread".to_string()),
                    ..Default::default()
                })
                .unwrap();
            store
                .update_thread(UpdateThreadInput {
                    thread_id: t2.thread_id.clone(),
                    archived: Some(true),
                    ..Default::default()
                })
                .unwrap();

            let active = store.list_threads(Some(&proj.project_id), false).unwrap();
            assert_eq!(active.len(), 1);
            assert_eq!(active[0].thread_id, t1.thread_id);

            let all = store.list_threads(Some(&proj.project_id), true).unwrap();
            assert_eq!(all.len(), 2);
            assert_eq!(all[0].thread_id, t1.thread_id); // pinned first
        }

        // Re-opening existing DB runs idempotent migrations and preserves data
        let reopened = OllieStore::open(&db_path).unwrap();
        assert_eq!(reopened.list_projects().unwrap().len(), 1);
        assert_eq!(reopened.list_threads(None, true).unwrap().len(), 2);
    }

    #[test]
    fn stage_attachment_blob_content_addresses_idempotently() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state").join("ollie.db");
        let blobs_dir = tmp.path().join("state").join("blobs");
        let store = OllieStore::open(&db_path).unwrap();

        let src_file = tmp.path().join("diagram.png");
        fs::write(&src_file, b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR123456").unwrap();

        let att1 = store.stage_attachment_blob(&blobs_dir, &src_file).unwrap();
        let att2 = store.stage_attachment_blob(&blobs_dir, &src_file).unwrap();

        assert_eq!(att1.mime_type, "image/png");
        assert_eq!(att1.size_bytes, 22);
        assert_eq!(att1.path, att2.path);
        assert_ne!(att1.attachment_id, att2.attachment_id);
        assert!(Path::new(&att1.path).is_file());
    }

    #[test]
    fn rotates_incompatible_legacy_database_on_open() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state").join("ollie.db");
        fs::create_dir_all(db_path.parent().unwrap()).unwrap();

        // Simulate a legacy v0.0.x SQLite database lacking the v1 `pinned` column & migration marker.
        {
            let legacy = Connection::open(&db_path).unwrap();
            legacy
                .execute_batch(
                    "CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL);",
                )
                .unwrap();
        }

        let store = OllieStore::open(&db_path).unwrap();
        assert!(store.list_projects().unwrap().is_empty());

        let backups: Vec<_> = fs::read_dir(db_path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".legacy-"))
            .collect();
        assert_eq!(backups.len(), 1);
    }

    #[test]
    fn standalone_direct_chat_crud_fork_search_and_project_delete_isolation() {
        let store = OllieStore::open_in_memory().unwrap();

        // Configure custom default agent in settings; standalone threads should inherit it.
        let mut settings = store.get_settings().unwrap();
        settings.default_agent_id = "claude".to_string();
        store.save_settings(&settings).unwrap();

        // 1. Create standalone chat with project_id: None and blank project_id: Some("   ").
        let chat1 = store
            .create_thread(CreateThreadInput {
                project_id: None,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(chat1.project_id, None);
        assert_eq!(chat1.title, "New Chat");
        assert_eq!(chat1.active_agent_id, "claude");
        assert_eq!(chat1.execution_mode, AgentExecutionMode::Supervised);

        let chat2 = store
            .create_thread(CreateThreadInput {
                project_id: Some("   ".to_string()),
                title: Some("纯单聊架构探讨".to_string()),
                agent_id: Some("codex".to_string()),
                execution_mode: Some(AgentExecutionMode::Auto),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(chat2.project_id, None);
        assert_eq!(chat2.title, "纯单聊架构探讨");
        assert_eq!(chat2.active_agent_id, "codex");
        assert_eq!(chat2.execution_mode, AgentExecutionMode::Auto);

        // Also create a real project and a project-scoped thread alongside standalone chats.
        let proj = sample_project(&store);
        let proj_thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("Project Thread".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(proj_thread.project_id.as_deref(), Some(proj.project_id.as_str()));

        // 2. list_threads(None, ...) includes both standalone & project threads;
        //    list_threads(Some(pid), ...) includes ONLY that project's threads.
        let all_threads = store.list_threads(None, false).unwrap();
        assert_eq!(all_threads.len(), 3);
        let proj_only = store.list_threads(Some(&proj.project_id), false).unwrap();
        assert_eq!(proj_only.len(), 1);
        assert_eq!(proj_only[0].thread_id, proj_thread.thread_id);

        // 3. update_thread works without project ceiling clamping and reindexes title in FTS5.
        let updated_chat1 = store
            .update_thread(UpdateThreadInput {
                thread_id: chat1.thread_id.clone(),
                title: Some("Standalone Quantum Notes".to_string()),
                execution_mode: Some(AgentExecutionMode::Auto),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated_chat1.project_id, None);
        assert_eq!(updated_chat1.execution_mode, AgentExecutionMode::Auto);
        assert_eq!(updated_chat1.title, "Standalone Quantum Notes");

        // Add turns to standalone chat and project thread.
        store
            .create_turn(&sample_turn(
                &chat1.thread_id,
                1,
                "Explain entanglement_token_alpha",
                "Quantum entanglement answer with 量子纠缠细节",
            ))
            .unwrap();
        store
            .create_turn(&sample_turn(
                &proj_thread.thread_id,
                1,
                "Project prompt project_token_beta",
                "Project response",
            ))
            .unwrap();

        // 4. fork_thread preserves project_id = None and deduplicates sibling titles where project_id IS NULL.
        let fork1 = store.fork_thread(&chat1.thread_id, Some(1)).unwrap();
        assert_eq!(fork1.project_id, None);
        assert_eq!(fork1.title, "Standalone Quantum Notes (Fork #1)");
        assert_eq!(store.list_turns(&fork1.thread_id).unwrap().len(), 1);

        let fork2 = store.fork_thread(&chat1.thread_id, Some(1)).unwrap();
        assert_eq!(fork2.project_id, None);
        assert_eq!(fork2.title, "Standalone Quantum Notes (Fork #1) · 2");

        // 5. search_threads returns project_id = None for standalone hits (both FTS5 and CJK LIKE fallback).
        let fts_hits = store.search_threads("entanglement_token_alpha", 10).unwrap();
        assert!(!fts_hits.is_empty());
        assert!(fts_hits.iter().all(|h| h.project_id.is_none()));

        let cjk_hits = store.search_threads("量子纠缠细节", 10).unwrap();
        assert!(!cjk_hits.is_empty());
        assert!(cjk_hits.iter().all(|h| h.project_id.is_none()));

        let title_hits = store.search_threads("纯单聊架构", 10).unwrap();
        assert!(!title_hits.is_empty());
        assert_eq!(title_hits[0].thread_id, chat2.thread_id);
        assert_eq!(title_hits[0].project_id, None);

        // 6. Deleting the project (or trying to delete empty project_id) MUST NOT touch standalone threads or their search_index!
        assert!(store.delete_project("").is_err());
        store.delete_project(&proj.project_id).unwrap();

        assert!(store.get_thread(&proj_thread.thread_id).is_err());
        assert!(store.search_threads("project_token_beta", 10).unwrap().is_empty());

        // Standalone threads and their search hits remain completely intact!
        let remaining = store.list_threads(None, true).unwrap();
        assert_eq!(remaining.len(), 4); // chat1, chat2, fork1, fork2
        assert!(remaining.iter().all(|t| t.project_id.is_none()));
        assert!(!store.search_threads("entanglement_token_alpha", 10).unwrap().is_empty());
        assert!(!store.search_threads("Standalone Quantum Notes", 10).unwrap().is_empty());
    }

    #[test]
    fn ascii_identifier_fts5_hit_skips_full_table_like_scan_while_preserving_cjk_and_substring_fallback()
    {
        let store = OllieStore::open_in_memory().unwrap();
        let proj = sample_project(&store);

        let indexed_thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("Indexed Thread".to_string()),
                ..Default::default()
            })
            .unwrap();
        let indexed_turn = sample_turn(
            &indexed_thread.thread_id,
            1,
            "Check boundary cases for sample02500 and case_02500_001.",
            "数据库连接池配置已就绪。",
        );
        store.create_turn(&indexed_turn).unwrap();

        // Create a second thread whose `turns` row is updated directly without updating `search_index`.
        // If `search_threads` unnecessarily runs the `turns LIKE` scan, this unindexed row would leak in.
        let unindexed_thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("Unindexed Control Thread".to_string()),
                ..Default::default()
            })
            .unwrap();
        let unindexed_turn = sample_turn(
            &unindexed_thread.thread_id,
            1,
            "placeholder text",
            "修复数据库连接池泄漏问题",
        );
        store.create_turn(&unindexed_turn).unwrap();
        store
            .conn
            .lock()
            .execute(
                "UPDATE turns SET prompt = 'sample02500 unindexed_only case_02500_001' WHERE turn_id = ?1",
                params![unindexed_turn.turn_id],
            )
            .unwrap();

        // 1. Standard ASCII/identifier query with an FTS5 hit MUST skip the `turns LIKE` scan!
        assert!(!query_requires_like_fallback("sample02500"));
        assert!(!query_requires_like_fallback("case_02500_001"));
        assert!(!query_requires_like_fallback("boundary cases"));

        let hits = store.search_threads("sample02500", 20).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].thread_id, indexed_thread.thread_id);
        assert_eq!(hits[0].turn_id.as_deref(), Some(indexed_turn.turn_id.as_str()));

        let ident_hits = store.search_threads("case_02500_001", 20).unwrap();
        assert_eq!(ident_hits.len(), 1);
        assert_eq!(ident_hits[0].thread_id, indexed_thread.thread_id);

        // 2. Mid-word substring query where FTS5 yields 0 hits MUST still fall back to `LIKE`.
        let sub_hits = store.search_threads("02500", 20).unwrap();
        assert!(sub_hits.iter().any(|h| h.thread_id == indexed_thread.thread_id));

        // 3. CJK query where one row matches FTS5 prefix and another is mid-phrase MUST still run `LIKE`.
        assert!(query_requires_like_fallback("数据库连接池"));
        let cjk_hits = store.search_threads("数据库连接池", 20).unwrap();
        assert_eq!(cjk_hits.len(), 2);
        assert!(cjk_hits.iter().any(|h| h.thread_id == indexed_thread.thread_id));
        assert!(cjk_hits.iter().any(|h| h.thread_id == unindexed_thread.thread_id));
    }

    #[test]
    fn file_backed_store_uses_wal_pragmas_and_concurrent_read_only_connection() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state").join("ollie.db");
        let store = OllieStore::open(&db_path).unwrap();
        assert!(store.read_conn.is_some());

        // Verify WAL pragmas on writer connection and query_only on read connection.
        {
            let conn = store.conn.lock();
            let journal_mode: String = conn
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap();
            assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
            let journal_size_limit: i64 = conn
                .query_row("PRAGMA journal_size_limit", [], |r| r.get(0))
                .unwrap();
            assert_eq!(journal_size_limit, 4_194_304);
        }
        {
            let rconn = store.read_conn();
            let query_only: i64 = rconn
                .query_row("PRAGMA query_only", [], |r| r.get(0))
                .unwrap();
            assert_eq!(query_only, 1);
            assert!(rconn
                .execute(
                    "INSERT INTO settings (key, value_json, updated_at) VALUES ('k', '{}', 'now')",
                    [],
                )
                .is_err());
        }

        let proj = sample_project(&store);
        let thread = store
            .create_thread(CreateThreadInput {
                project_id: Some(proj.project_id.clone()),
                title: Some("Concurrent Reader Thread".to_string()),
                ..Default::default()
            })
            .unwrap();
        let mut turn = sample_turn(
            &thread.thread_id,
            1,
            "Prompt concurrency_probe_token",
            "Assistant response",
        );
        turn.steering_notes = vec!["keep it fast".to_string()];
        store.create_turn(&turn).unwrap();

        // Hold the writer mutex and verify every read-heavy query completes via `read_conn`
        // without contending on or deadlocking against `self.conn`.
        let _writer_lock = store.conn.lock();
        assert_eq!(store.list_projects().unwrap().len(), 1);
        assert_eq!(store.list_threads(None, false).unwrap().len(), 1);
        assert_eq!(
            store.list_turns_page(&thread.thread_id, None, 10).unwrap().len(),
            1
        );
        assert_eq!(store.list_snapshot_seqs(&thread.thread_id).unwrap(), vec![1]);
        assert!(store.snapshot_refs(&thread.thread_id, 1).unwrap().is_some());
        assert!(store
            .cold_history(&thread.thread_id, 1, 0)
            .unwrap()
            .contains("concurrency_probe_token"));
        assert_eq!(
            store.earlier_steering(&thread.thread_id, 1).unwrap(),
            vec![(1, vec!["keep it fast".to_string()])]
        );
        assert_eq!(
            store.search_threads("concurrency_probe_token", 10).unwrap().len(),
            1
        );
    }
}

/**
 * @fileoverview 项目与 Git Worktree 读模型投影仓储（Project & Worktree Repository）。
 *
 * 架构定位：
 * - 负责 `projects` 与 `worktrees` 两张投影表的增删改查；
 * - {@link deleteProject} 使用 SQLite `SAVEPOINT` 嵌套事务机制，既可独立调用，也可安全运行于
 *   `commitDecision` 外层 `BEGIN IMMEDIATE` 事务内，删除项目时将原有会话保留为无项目 Scratch 会话。
 */

import type { DatabaseSync } from "node:sqlite";
import {
  normalizeAgentExecutionMode,
  type AgentExecutionMode,
  type CompactionPolicy,
  type ProjectRecord,
  type WorktreeRecord,
} from "@ollie/contracts";

/** 新增或按 `project_id` 幂等覆盖项目投影记录。 */
export function upsertProject(db: DatabaseSync, project: ProjectRecord): void {
  const defaultExecMode: AgentExecutionMode = project.defaultExecutionMode
    ? normalizeAgentExecutionMode(project.defaultExecutionMode)
    : normalizeAgentExecutionMode(project.approvalPolicy);
  const maxExecMode: AgentExecutionMode | null =
    project.maxExecutionMode ? normalizeAgentExecutionMode(project.maxExecutionMode) : null;

  db.prepare(
    `INSERT INTO projects (
      project_id, slug, name, repo_root_path, worktree_policy, default_agent, default_model,
      approval_policy, default_execution_mode, max_execution_mode, system_prompt, compaction_json, auto_claim_json, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      slug = excluded.slug,
      name = excluded.name,
      repo_root_path = excluded.repo_root_path,
      worktree_policy = excluded.worktree_policy,
      default_agent = excluded.default_agent,
      default_model = excluded.default_model,
      approval_policy = excluded.approval_policy,
      default_execution_mode = excluded.default_execution_mode,
      max_execution_mode = excluded.max_execution_mode,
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
    defaultExecMode,
    maxExecMode,
    project.systemPrompt,
    JSON.stringify(project.compaction),
    JSON.stringify(project.autoClaimPatterns),
    project.version,
    project.createdAt,
    project.updatedAt,
  );
}

/** 按创建时间升序加载全部项目投影（用于守护进程启动水合）。 */
export function listProjects(db: DatabaseSync): ProjectRecord[] {
  const rows = db
    .prepare(
      `SELECT project_id, slug, name, repo_root_path, worktree_policy, default_agent, default_model,
              approval_policy, default_execution_mode, max_execution_mode, system_prompt, compaction_json, auto_claim_json, version, created_at, updated_at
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
    default_execution_mode: string | null;
    max_execution_mode: string | null;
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
    defaultExecutionMode: r.default_execution_mode
      ? normalizeAgentExecutionMode(r.default_execution_mode)
      : normalizeAgentExecutionMode(r.approval_policy),
    maxExecutionMode: r.max_execution_mode
      ? normalizeAgentExecutionMode(r.max_execution_mode)
      : null,
    systemPrompt: r.system_prompt,
    compaction: JSON.parse(r.compaction_json) as CompactionPolicy,
    autoClaimPatterns: JSON.parse(r.auto_claim_json) as string[],
    version: Number(r.version),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/**
 * 在外键安全顺序与 `SAVEPOINT` 保护下删除项目。
 *
 * 执行顺序（遵守 `PRAGMA foreign_keys = ON` 约束）：
 * 1. 将名下所有会话的 `project_id` 与 `worktree_id` 置空，使其无缝保留为 Scratch 会话而不销毁对话记录；
 * 2. 将指向该项目的 `bot_instances.default_project_id` 置空；
 * 3. 删除归属于该项目的 `channel_bindings` 与 `worktrees`；
 * 4. 删除 `projects` 主行。
 */
export function deleteProject(db: DatabaseSync, projectId: string): void {
  db.exec("SAVEPOINT sp_delete_project");
  try {
    db.prepare("UPDATE threads SET project_id = NULL, worktree_id = NULL WHERE project_id = ?").run(
      projectId,
    );
    db.prepare("UPDATE bot_instances SET default_project_id = NULL WHERE default_project_id = ?").run(
      projectId,
    );
    db.prepare("DELETE FROM channel_bindings WHERE project_id = ?").run(projectId);
    db.prepare("DELETE FROM worktrees WHERE project_id = ?").run(projectId);
    db.prepare("DELETE FROM projects WHERE project_id = ?").run(projectId);
    db.exec("RELEASE SAVEPOINT sp_delete_project");
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT sp_delete_project");
    db.exec("RELEASE SAVEPOINT sp_delete_project");
    throw error;
  }
}

/** 新增或更新 Git Worktree 池实例记录。 */
export function upsertWorktree(db: DatabaseSync, worktree: WorktreeRecord): void {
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

/** 按创建时间升序加载全部 Git Worktree 池记录。 */
export function listWorktrees(db: DatabaseSync): WorktreeRecord[] {
  const rows = db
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

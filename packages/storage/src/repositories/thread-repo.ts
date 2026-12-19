/**
 * @fileoverview 会话线程读模型投影仓储（Thread Repository）。
 *
 * 架构定位：
 * - 负责 `threads` 表的持久化读写与外键安全级联删除；
 * - {@link deleteThread} 采用 SQLite `SAVEPOINT` 嵌套事务，既支持独立调用也支持嵌入
 *   `commitDecision` 的单写事务回调中，按子表依赖逆序安全清除审批、足迹、压缩检查点与轮次。
 */

import type { DatabaseSync } from "node:sqlite";
import type { ThreadRecord } from "@ollie/contracts";

/** 新增或按 `thread_id` 幂等更新会话线程投影记录。 */
export function upsertThread(db: DatabaseSync, thread: ThreadRecord): void {
  db.prepare(
    `INSERT INTO threads (
      thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
      preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
      history_epoch, native_session_ref, native_session_key,
      version, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET
      project_id = excluded.project_id,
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
    thread.projectId ?? null,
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

/** 按最近更新时间倒序加载全部会话投影（用于守护进程启动水合与侧栏列表排序）。 */
export function listThreads(db: DatabaseSync): ThreadRecord[] {
  const rows = db
    .prepare(
      `SELECT thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
              preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
              history_epoch, native_session_ref, native_session_key,
              version, created_by, created_at, updated_at
       FROM threads ORDER BY updated_at DESC`,
    )
    .all() as {
    thread_id: string;
    project_id: string | null;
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
    projectId: r.project_id ?? null,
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

/**
 * 在外键安全顺序与 `SAVEPOINT` 保护下删除会话及其全部子表记录。
 *
 * 执行顺序（严格遵循 `PRAGMA foreign_keys = ON` 依赖拓扑逆序）：
 * 1. `approvals`（外键同时指向 `threads` 与 `turns`）；
 * 2. `turn_footprints`（外键指向 `turns`）；
 * 3. `compaction_checkpoints`（外键同时指向 `threads` 与 `turns`）；
 * 4. `turns`（外键指向 `threads`）；
 * 5. 解绑 `channel_bindings.thread_id` 与 `worktrees.thread_id` 置为 `NULL`；
 * 6. 删除 `threads` 主行。
 */
export function deleteThread(db: DatabaseSync, threadId: string): void {
  db.exec("SAVEPOINT sp_delete_thread");
  try {
    db.prepare(
      "DELETE FROM approvals WHERE thread_id = ? OR turn_id IN (SELECT turn_id FROM turns WHERE thread_id = ?)",
    ).run(threadId, threadId);
    db.prepare(
      "DELETE FROM turn_footprints WHERE turn_id IN (SELECT turn_id FROM turns WHERE thread_id = ?)",
    ).run(threadId);
    db.prepare("DELETE FROM compaction_checkpoints WHERE thread_id = ?").run(threadId);
    db.prepare("DELETE FROM turns WHERE thread_id = ?").run(threadId);
    db.prepare("UPDATE channel_bindings SET thread_id = NULL WHERE thread_id = ?").run(threadId);
    db.prepare("UPDATE worktrees SET thread_id = NULL WHERE thread_id = ?").run(threadId);
    db.prepare("DELETE FROM threads WHERE thread_id = ?").run(threadId);
    db.exec("RELEASE SAVEPOINT sp_delete_thread");
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT sp_delete_thread");
    db.exec("RELEASE SAVEPOINT sp_delete_thread");
    throw error;
  }
}

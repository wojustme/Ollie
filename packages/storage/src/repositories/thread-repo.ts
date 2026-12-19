/**
 * @fileoverview 会话线程读模型投影仓储（Thread Repository）。
 *
 * 架构定位：
 * - 负责 `threads` 表的持久化读写与外键安全级联删除；
 * - {@link deleteThread} 采用 SQLite `SAVEPOINT` 嵌套事务，既支持独立调用也支持嵌入
 *   `commitDecision` 的单写事务回调中，按子表依赖逆序安全清除审批、足迹、压缩检查点与轮次。
 */

import type { DatabaseSync } from "node:sqlite";
import type { AgentBuildExecutionMode, ThreadRecord, ThreadSearchHit } from "@ollie/contracts";

function parseAllowlistJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

/** 新增或按 `thread_id` 幂等更新会话线程投影记录。 */
export function upsertThread(db: DatabaseSync, thread: ThreadRecord): void {
  const allowlistJson = JSON.stringify(thread.approvalAllowlist ?? []);
  db.prepare(
    `INSERT INTO threads (
      thread_id, project_id, worktree_id, title, source_surface, active_turn_id, running_turn_id,
      preferred_agent, preferred_model, preferred_reasoning_effort, preferred_agent_mode,
      previous_build_mode, approval_allowlist_json, parent_thread_id, delegated_by_turn_id, delegation_depth,
      history_epoch, native_session_ref, native_session_key,
      version, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      previous_build_mode = excluded.previous_build_mode,
      approval_allowlist_json = excluded.approval_allowlist_json,
      parent_thread_id = excluded.parent_thread_id,
      delegated_by_turn_id = excluded.delegated_by_turn_id,
      delegation_depth = excluded.delegation_depth,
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
    thread.previousBuildMode ?? null,
    allowlistJson,
    thread.parentThreadId ?? null,
    thread.delegatedByTurnId ?? null,
    thread.delegationDepth ?? 0,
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
              previous_build_mode, approval_allowlist_json, parent_thread_id, delegated_by_turn_id, delegation_depth,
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
    previous_build_mode: string | null;
    approval_allowlist_json: string | null;
    parent_thread_id: string | null;
    delegated_by_turn_id: string | null;
    delegation_depth: number | null;
    history_epoch: number;
    native_session_ref: string | null;
    native_session_key: string | null;
    version: number;
    created_by: string;
    created_at: string;
    updated_at: string;
  }[];

  return rows.map((r) => {
    const allowlist = parseAllowlistJson(r.approval_allowlist_json);
    return {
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
      previousBuildMode: (r.previous_build_mode as AgentBuildExecutionMode | null) ?? null,
      approvalAllowlist: allowlist,
      parentThreadId: r.parent_thread_id ?? null,
      delegatedByTurnId: r.delegated_by_turn_id ?? null,
      delegationDepth: Number(r.delegation_depth ?? 0),
      historyEpoch: Number(r.history_epoch),
      nativeSessionRef: r.native_session_ref,
      nativeSessionKey: r.native_session_key,
      version: Number(r.version),
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

function buildSnippet(text: string, needleLower: string, maxLen = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const idx = flat.toLowerCase().indexOf(needleLower);
  if (idx < 0) {
    return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
  }
  const half = Math.floor((maxLen - needleLower.length) / 2);
  const start = Math.max(0, idx - Math.max(20, half));
  const end = Math.min(flat.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

/**
 * 跨会话全文搜索：覆盖会话标题、未丢弃轮次的 Prompt / Answer 及工具足迹（支持中英文子串精确匹配）。
 */
export function searchThreads(
  db: DatabaseSync,
  rawQuery: string,
  limit = 25,
): ThreadSearchHit[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const cappedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const escaped = query.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${escaped}%`;
  const needleLower = query.toLowerCase();

  const hits: ThreadSearchHit[] = [];
  const seenKeys = new Set<string>();

  // 1. 优先匹配会话标题
  const titleRows = db
    .prepare(
      `SELECT thread_id, project_id, title, updated_at
       FROM threads
       WHERE lower(title) LIKE lower(?) ESCAPE '\\'
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(pattern, cappedLimit) as {
    thread_id: string;
    project_id: string | null;
    title: string;
    updated_at: string;
  }[];

  for (const row of titleRows) {
    const key = `${row.thread_id}:title`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    hits.push({
      threadId: row.thread_id,
      projectId: row.project_id ?? null,
      threadTitle: row.title,
      turnId: null,
      turnSeq: null,
      snippet: row.title,
      matchedIn: "title",
      updatedAt: row.updated_at,
    });
    if (hits.length >= cappedLimit) return hits;
  }

  // 2. 搜索未丢弃轮次的 Prompt、Answer 与工具足迹
  const turnRows = db
    .prepare(
      `SELECT t.turn_id, t.thread_id, t.seq, t.prompt_text, t.answer_text, t.created_at,
              th.project_id, th.title AS thread_title, th.updated_at AS thread_updated_at,
              fp.files_read_json, fp.files_changed_json, fp.summary_line
       FROM turns t
       INNER JOIN threads th ON th.thread_id = t.thread_id
       LEFT JOIN turn_footprints fp ON fp.turn_id = t.turn_id
       WHERE t.state != 'discarded'
         AND (
           lower(t.prompt_text) LIKE lower(?) ESCAPE '\\'
           OR lower(t.answer_text) LIKE lower(?) ESCAPE '\\'
           OR lower(COALESCE(fp.summary_line, '')) LIKE lower(?) ESCAPE '\\'
           OR lower(COALESCE(fp.files_read_json, '')) LIKE lower(?) ESCAPE '\\'
           OR lower(COALESCE(fp.files_changed_json, '')) LIKE lower(?) ESCAPE '\\'
         )
       ORDER BY COALESCE(t.completed_at, t.created_at) DESC
       LIMIT ?`,
    )
    .all(pattern, pattern, pattern, pattern, pattern, cappedLimit * 2) as {
    turn_id: string;
    thread_id: string;
    seq: number;
    prompt_text: string;
    answer_text: string;
    created_at: string;
    project_id: string | null;
    thread_title: string;
    thread_updated_at: string;
    files_read_json: string | null;
    files_changed_json: string | null;
    summary_line: string | null;
  }[];

  for (const row of turnRows) {
    const key = `${row.thread_id}:${row.turn_id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    let matchedIn: ThreadSearchHit["matchedIn"] = "answer";
    let sourceText = row.answer_text;
    if (row.prompt_text.toLowerCase().includes(needleLower)) {
      matchedIn = "prompt";
      sourceText = row.prompt_text;
    } else if (row.answer_text.toLowerCase().includes(needleLower)) {
      matchedIn = "answer";
      sourceText = row.answer_text;
    } else {
      matchedIn = "footprint";
      sourceText = [row.summary_line ?? "", row.files_changed_json ?? "", row.files_read_json ?? ""]
        .filter(Boolean)
        .join(" ");
    }

    hits.push({
      threadId: row.thread_id,
      projectId: row.project_id ?? null,
      threadTitle: row.thread_title,
      turnId: row.turn_id,
      turnSeq: Number(row.seq),
      snippet: buildSnippet(sourceText, needleLower),
      matchedIn,
      updatedAt: row.thread_updated_at || row.created_at,
    });
    if (hits.length >= cappedLimit) break;
  }

  return hits;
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
      "DELETE FROM questions WHERE thread_id = ? OR turn_id IN (SELECT turn_id FROM turns WHERE thread_id = ?)",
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

/**
 * @fileoverview BYOS 多账号池读模型投影仓储（Agent Account Repository）。
 *
 * 架构定位（参见 `docs/02-storage-and-event-engine.md` 与 `docs/05-agent-runtime-and-desktop.md` 第 2 节）：
 * - 负责 `agent_accounts` 表的 CRUD 与 429 限流冷却状态持久化；
 * - 所有写方法均接收 `DatabaseSync` 参数，既支持独立调用，也可无缝参与 `commitDecision` 单写事务。
 */

import type { DatabaseSync } from "node:sqlite";
import type { AgentAccountRecord, AgentAccountStatus, AgentId } from "@ollie/contracts";

interface AccountRow {
  account_id: string;
  agent_id: string;
  label: string;
  isolated_home_path: string;
  status: AgentAccountStatus;
  cooldown_until: string | null;
  priority: number;
  updated_at: string;
}

function mapAccountRow(row: AccountRow): AgentAccountRecord {
  return {
    accountId: row.account_id,
    agentId: row.agent_id,
    label: row.label,
    isolatedHomePath: row.isolated_home_path,
    status: row.status,
    cooldownUntil: row.cooldown_until,
    priority: Number(row.priority),
    updatedAt: row.updated_at,
  };
}

/** 新增或按 `account_id` 幂等覆盖 BYOS 账号投影记录。 */
export function upsertAccount(db: DatabaseSync, account: AgentAccountRecord): void {
  db.prepare(
    `INSERT INTO agent_accounts (
      account_id, agent_id, label, isolated_home_path, status, cooldown_until, priority, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET
      agent_id = excluded.agent_id,
      label = excluded.label,
      isolated_home_path = excluded.isolated_home_path,
      status = excluded.status,
      cooldown_until = excluded.cooldown_until,
      priority = excluded.priority,
      updated_at = excluded.updated_at`,
  ).run(
    account.accountId,
    account.agentId,
    account.label,
    account.isolatedHomePath,
    account.status,
    account.cooldownUntil,
    account.priority,
    account.updatedAt,
  );
}

/** 按主键读取单条 BYOS 账号记录；不存在时返回 `null`。 */
export function getAccount(db: DatabaseSync, accountId: string): AgentAccountRecord | null {
  const row = db
    .prepare(
      `SELECT account_id, agent_id, label, isolated_home_path, status, cooldown_until, priority, updated_at
       FROM agent_accounts
       WHERE account_id = ?`,
    )
    .get(accountId) as AccountRow | undefined;
  return row ? mapAccountRow(row) : null;
}

/** 按 `priority ASC, account_id ASC` 加载 BYOS 账号列表（可选按 `agentId` 过滤）。 */
export function listAccounts(db: DatabaseSync, agentId?: AgentId): AgentAccountRecord[] {
  const rows = agentId
    ? (db
        .prepare(
          `SELECT account_id, agent_id, label, isolated_home_path, status, cooldown_until, priority, updated_at
           FROM agent_accounts
           WHERE agent_id = ?
           ORDER BY priority ASC, account_id ASC`,
        )
        .all(agentId) as unknown as AccountRow[])
    : (db
        .prepare(
          `SELECT account_id, agent_id, label, isolated_home_path, status, cooldown_until, priority, updated_at
           FROM agent_accounts
           ORDER BY priority ASC, account_id ASC`,
        )
        .all() as unknown as AccountRow[]);

  return rows.map(mapAccountRow);
}

/** 更新指定 BYOS 账号的健康/冷却/禁用状态与 `cooldown_until`；账号不存在时返回 `null`。 */
export function updateAccountStatus(
  db: DatabaseSync,
  accountId: string,
  status: AgentAccountStatus,
  cooldownUntil: string | null,
  updatedAt = new Date().toISOString(),
): AgentAccountRecord | null {
  const result = db
    .prepare(
      `UPDATE agent_accounts
       SET status = ?, cooldown_until = ?, updated_at = ?
       WHERE account_id = ?`,
    )
    .run(status, cooldownUntil, updatedAt, accountId);

  if (Number(result.changes) === 0) {
    return null;
  }
  return getAccount(db, accountId);
}

/** 删除指定 BYOS 账号记录，返回是否实际删除了行。 */
export function deleteAccount(db: DatabaseSync, accountId: string): boolean {
  const result = db.prepare("DELETE FROM agent_accounts WHERE account_id = ?").run(accountId);
  return Number(result.changes) > 0;
}

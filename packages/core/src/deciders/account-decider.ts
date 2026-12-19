/**
 * @fileoverview BYOS 多账号池纯领域决策器（Account Deciders）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md` 第 2 节）：
 * - 100% 纯函数、零 I/O：仅接收当前账号投影、命令信封与解析后的隔离目录路径，
 *   严格校验不变式并产出待原子落盘的 {@link DomainEvent}；
 * - 校验 `accountId` 与 `agentId` 仅含安全标识字符，杜绝拼装 `~/.ollie/accounts/<agentId>/<accountId>/` 时的路径穿越。
 */

import {
  AGENT_ACCOUNT_STATUSES,
  requireInvariant,
  type AgentAccountRecord,
  type AgentAccountStatus,
  type CommandEnvelope,
  type DomainEvent,
  type OllieCommand,
} from "@ollie/contracts";

const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9._-]+$/;

function isValidStatus(value: string): value is AgentAccountStatus {
  return (AGENT_ACCOUNT_STATUSES as readonly string[]).includes(value);
}

function assertValidIsoTimestamp(value: string, fieldName: string): void {
  requireInvariant(
    value.trim().length > 0 && !Number.isNaN(Date.parse(value)),
    "invalid_input",
    `${fieldName} must be a valid ISO timestamp`,
  );
}

/**
 * BYOS 账号注册纯决策器（处理 `account.register` 命令）。
 */
export function decideAccountRegister(
  existing: AgentAccountRecord | null,
  envelope: CommandEnvelope<Extract<OllieCommand, { type: "account.register" }>>,
  resolvedIsolatedHomePath: string,
): DomainEvent[] {
  const { command, issuedAt } = envelope;
  const accountId = command.accountId.trim();
  const agentId = String(command.agentId).trim();
  const label = command.label.trim();
  const isolatedHomePath = resolvedIsolatedHomePath.trim();

  requireInvariant(accountId.length > 0, "invalid_input", "accountId cannot be empty");
  requireInvariant(
    SAFE_IDENTIFIER_RE.test(accountId) && accountId !== "." && accountId !== "..",
    "invalid_input",
    "accountId may only contain letters, digits, '.', '_' or '-'",
  );
  requireInvariant(agentId.length > 0, "invalid_input", "agentId cannot be empty");
  requireInvariant(
    SAFE_IDENTIFIER_RE.test(agentId) && agentId !== "." && agentId !== "..",
    "invalid_input",
    "agentId may only contain letters, digits, '.', '_' or '-'",
  );
  requireInvariant(label.length > 0, "invalid_input", "Account label cannot be empty");
  requireInvariant(
    isolatedHomePath.length > 0,
    "invalid_input",
    "isolatedHomePath cannot be empty",
  );
  requireInvariant(
    !existing,
    "conflict",
    `Account '${accountId}' already exists`,
  );

  const priority = command.priority ?? 100;
  requireInvariant(
    Number.isInteger(priority) && Number.isFinite(priority),
    "invalid_input",
    "priority must be a finite integer",
  );

  const status: AgentAccountStatus = command.status ?? "healthy";
  requireInvariant(isValidStatus(status), "invalid_input", `Unsupported account status '${status}'`);

  let cooldownUntil: string | null = null;
  if (command.cooldownUntil !== undefined && command.cooldownUntil !== null) {
    assertValidIsoTimestamp(command.cooldownUntil, "cooldownUntil");
    cooldownUntil = command.cooldownUntil;
  }

  const account: AgentAccountRecord = {
    accountId,
    agentId,
    label,
    isolatedHomePath,
    status,
    cooldownUntil: status === "cooldown" ? cooldownUntil : null,
    priority,
    updatedAt: issuedAt,
  };

  return [{ type: "account.registered", account }];
}

/**
 * BYOS 账号更新纯决策器（处理 `account.update` 命令）。
 *
 * 支持更新标签、隔离目录、调度优先级、启用/禁用/健康状态以及 429 冷却恢复时间；
 * 当状态显式切离 `cooldown`（例如切回 `healthy` 或 `disabled`）且未显式传入 `cooldownUntil` 时，
 * 自动清空陈旧的 `cooldownUntil`。
 */
export function decideAccountUpdate(
  existing: AgentAccountRecord | null,
  envelope: CommandEnvelope<Extract<OllieCommand, { type: "account.update" }>>,
): DomainEvent[] {
  const { command, issuedAt } = envelope;
  requireInvariant(existing, "not_found", `Account '${command.accountId}' not found`);

  let nextLabel = existing.label;
  if (command.label !== undefined) {
    const trimmed = command.label.trim();
    requireInvariant(trimmed.length > 0, "invalid_input", "Account label cannot be empty");
    nextLabel = trimmed;
  }

  let nextHomePath = existing.isolatedHomePath;
  if (command.isolatedHomePath !== undefined) {
    const trimmed = command.isolatedHomePath.trim();
    requireInvariant(trimmed.length > 0, "invalid_input", "isolatedHomePath cannot be empty");
    nextHomePath = trimmed;
  }

  let nextPriority = existing.priority;
  if (command.priority !== undefined) {
    requireInvariant(
      Number.isInteger(command.priority) && Number.isFinite(command.priority),
      "invalid_input",
      "priority must be a finite integer",
    );
    nextPriority = command.priority;
  }

  let nextStatus: AgentAccountStatus = existing.status;
  if (command.status !== undefined) {
    requireInvariant(
      isValidStatus(command.status),
      "invalid_input",
      `Unsupported account status '${command.status}'`,
    );
    nextStatus = command.status;
  }

  let nextCooldownUntil: string | null = existing.cooldownUntil;
  if (command.cooldownUntil !== undefined) {
    if (command.cooldownUntil !== null) {
      assertValidIsoTimestamp(command.cooldownUntil, "cooldownUntil");
    }
    nextCooldownUntil = command.cooldownUntil;
  } else if (command.status !== undefined && command.status !== "cooldown") {
    nextCooldownUntil = null;
  }

  const updated: AgentAccountRecord = {
    ...existing,
    label: nextLabel,
    isolatedHomePath: nextHomePath,
    priority: nextPriority,
    status: nextStatus,
    cooldownUntil: nextCooldownUntil,
    updatedAt: issuedAt,
  };

  return [{ type: "account.updated", account: updated }];
}

/**
 * BYOS 账号删除纯决策器（处理 `account.delete` 命令）。
 */
export function decideAccountDelete(
  existing: AgentAccountRecord | null,
  envelope: CommandEnvelope<Extract<OllieCommand, { type: "account.delete" }>>,
): DomainEvent[] {
  requireInvariant(existing, "not_found", `Account '${envelope.command.accountId}' not found`);
  return [{ type: "account.deleted", accountId: existing.accountId }];
}

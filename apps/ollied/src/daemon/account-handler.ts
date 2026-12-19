/**
 * @fileoverview BYOS 多账号池 RPC 命令与只读查询处理器。
 *
 * 架构定位（对应 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md` 第 2 节）：
 * - 集中承载 `account.register` / `account.update` / `account.delete` 写命令以及 `accounts.list` 查询，
 *   减少对 `rpc-handler.ts` 的侵入；
 * - 注册账号若省略 `isolatedHomePath`，严格在纯决策校验通过后自动创建 `~/.ollie/accounts/<agentId>/<accountId>/`
 *   （权限 `0o700`，遵循 `OLLIE_HOME` / `config.homeDir` 隔离布局）。
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AgentAccountRecord,
  CommandEnvelope,
  OllieCommand,
  OllieQuery,
  RpcClientFrame,
  RpcServerFrame,
} from "@ollie/contracts";
import {
  decideAccountDelete,
  decideAccountRegister,
  decideAccountUpdate,
} from "@ollie/core";
import { resolveOllieHome } from "../home.ts";
import { applyMemoryProjections, persistEventProjections } from "./projections.ts";
import type { DaemonRuntimeContext } from "./types.ts";

export type AccountCommand = Extract<
  OllieCommand,
  { type: "account.register" | "account.update" | "account.delete" }
>;

export function isAccountCommand(cmd: OllieCommand): cmd is AccountCommand {
  return (
    cmd.type === "account.register" ||
    cmd.type === "account.update" ||
    cmd.type === "account.delete"
  );
}

/** 按调度优先级（升序）与账号 ID（字典序）确定性排序 BYOS 账号列表。 */
export function sortAccounts(accounts: Iterable<AgentAccountRecord>): AgentAccountRecord[] {
  return [...accounts].sort(
    (a, b) => a.priority - b.priority || a.accountId.localeCompare(b.accountId),
  );
}

function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * 解析 BYOS 账号的隔离 HOME 目录路径：
 * - 显式提供非空 `isolatedHomePath` 时规范化并返回 `autoCreate = false`；
 * - 省略时回落至 `<homeDir>/accounts/<agentId>/<accountId>` 并标记 `autoCreate = true`。
 */
function resolveAccountHomePath(
  homeDir: string | undefined,
  agentId: string,
  accountId: string,
  explicitPath?: string,
): { isolatedHomePath: string; autoCreate: boolean } {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    return {
      isolatedHomePath: expandHomePath(explicitPath),
      autoCreate: false,
    };
  }
  const layout = resolveOllieHome(homeDir);
  return {
    isolatedHomePath: join(layout.accountsDir, agentId.trim(), accountId.trim()),
    autoCreate: true,
  };
}

/**
 * 处理 `account.register` / `account.update` / `account.delete` 单写命令：
 * 纯函数校验 -> 单写事务原子提交 -> 自动创建隔离目录（如需）-> 内存与账号池同步 -> 事件广播。
 */
export function handleAccountCommand(
  ctx: DaemonRuntimeContext,
  frame: Extract<RpcClientFrame, { type: "cmd" }>,
  cmd: AccountCommand,
  actorUserId: string,
  now: string,
  emitToClient: (serverFrame: RpcServerFrame) => void,
): void {
  const existing = ctx.state.accounts.get(cmd.accountId.trim()) ?? null;
  let shouldAutoCreateDir = false;

  const events = (() => {
    if (cmd.type === "account.register") {
      const resolved = resolveAccountHomePath(
        ctx.config.homeDir,
        cmd.agentId,
        cmd.accountId,
        cmd.isolatedHomePath,
      );
      shouldAutoCreateDir = resolved.autoCreate;
      const env: CommandEnvelope<Extract<OllieCommand, { type: "account.register" }>> = {
        ...frame.envelope,
        actorUserId,
        issuedAt: now,
        command: cmd,
      };
      return decideAccountRegister(existing, env, resolved.isolatedHomePath);
    }

    if (cmd.type === "account.update") {
      const normalizedCmd: Extract<OllieCommand, { type: "account.update" }> =
        cmd.isolatedHomePath !== undefined && cmd.isolatedHomePath.trim().length > 0
          ? { ...cmd, isolatedHomePath: expandHomePath(cmd.isolatedHomePath) }
          : cmd;
      const env: CommandEnvelope<Extract<OllieCommand, { type: "account.update" }>> = {
        ...frame.envelope,
        actorUserId,
        issuedAt: now,
        command: normalizedCmd,
      };
      return decideAccountUpdate(existing, env);
    }

    const env: CommandEnvelope<Extract<OllieCommand, { type: "account.delete" }>> = {
      ...frame.envelope,
      actorUserId,
      issuedAt: now,
      command: cmd,
    };
    return decideAccountDelete(existing, env);
  })();

  const committed = ctx.store.commitDecision({
    idempotencyKey: frame.envelope.idempotencyKey,
    commandType: cmd.type,
    actorUserId,
    streamScope: `account:${cmd.accountId.trim()}`,
    now,
    events,
    applyProjections: (db) => {
      persistEventProjections(ctx.store, ctx.state, events, actorUserId, now, db);
    },
  });

  if (!committed.deduplicated) {
    if (shouldAutoCreateDir) {
      const registered = events.find(
        (ev): ev is Extract<typeof ev, { type: "account.registered" }> =>
          ev.type === "account.registered",
      );
      if (registered) {
        mkdirSync(registered.account.isolatedHomePath, { recursive: true, mode: 0o700 });
      }
    }
    applyMemoryProjections(ctx.state, events, actorUserId, now, ctx.accountPool);
    ctx.broadcast(committed.committedEvents);
  }

  emitToClient({
    type: "res",
    requestId: frame.requestId,
    ok: true,
    data: committed.receipt,
    lastEventSeq: committed.receipt.lastEventSeq,
  });
}

/** 处理只读查询 `accounts.list`（支持可选 `agentId` 过滤）。 */
export function handleAccountsListQuery(
  ctx: DaemonRuntimeContext,
  requestId: string,
  query: Extract<OllieQuery, { type: "accounts.list" }>,
  currentSeq: number,
  emitToClient: (serverFrame: RpcServerFrame) => void,
): void {
  const all = sortAccounts(ctx.state.accounts.values());
  const data = query.agentId ? all.filter((acc) => acc.agentId === query.agentId) : all;
  emitToClient({
    type: "res",
    requestId,
    ok: true,
    lastEventSeq: currentSeq,
    data,
  });
}

/**
 * @fileoverview `ollie accounts list | add | remove` CLI 子命令实现。
 *
 * 架构边界（参见 `docs/01-architecture-overview.md` 第 1 节）：
 * - 严格通过 `OllieRpcWebSocketClient` 经 WS RPC 与守护进程 `ollied` 通信，
 *   绝不直接打开 SQLite 或在客户端侧创建/读写 `~/.ollie/accounts/` 目录。
 */

import { randomUUID } from "node:crypto";
import {
  buildDeleteAccountCommand,
  buildRegisterAccountCommand,
  OllieClientSyncStore,
  OllieRpcWebSocketClient,
} from "@ollie/client";
import type { AgentAccountRecord, CommandEnvelope, OllieQuery } from "@ollie/contracts";
import type { CliCommandRoute } from "./cli-router.ts";
import { ensureDaemonRunning } from "./daemon-client.ts";

export type AccountsCliRoute = Extract<CliCommandRoute, { mode: "accounts" }>;

export interface AccountsRpcTransport {
  sendQuery<T = unknown>(query: OllieQuery): Promise<T>;
  sendCommand(envelope: CommandEnvelope): Promise<unknown>;
}

export interface RunAccountsCliDeps {
  client?: AccountsRpcTransport;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

function formatAccountStatus(account: AgentAccountRecord): string {
  if (account.status === "cooldown" && account.cooldownUntil) {
    return `cooldown (until ${account.cooldownUntil})`;
  }
  return account.status;
}

function formatAccountsTable(accounts: readonly AgentAccountRecord[]): string {
  if (accounts.length === 0) {
    return "No BYOS accounts configured. Use `ollie accounts add <agentId> [label]` to register one.\n";
  }
  const lines = [
    `BYOS Accounts (${accounts.length}):`,
    ...accounts.map(
      (acc) =>
        `  - ${acc.accountId}  [${acc.agentId}]  ${acc.label}  status=${formatAccountStatus(acc)}  priority=${acc.priority}  home=${acc.isolatedHomePath}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * 执行 `ollie accounts list | add | remove` 命令并返回退出码。
 */
export async function runAccountsCliCommand(
  route: AccountsCliRoute,
  deps?: RunAccountsCliDeps,
): Promise<number> {
  const stdout = deps?.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = deps?.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  if (route.action === "add" && !route.agentId) {
    stderr(
      "Usage: ollie accounts add <agentId> [label] [--id <accountId>] [--home <path>] [--priority <n>] [--server <wsUrl>]\n",
    );
    return 1;
  }

  if (route.action === "remove" && !route.accountId) {
    stderr("Usage: ollie accounts remove <accountId> [--server <wsUrl>]\n");
    return 1;
  }

  let ownedClient: OllieRpcWebSocketClient | null = null;
  let transport: AccountsRpcTransport;

  if (deps?.client) {
    transport = deps.client;
  } else {
    const endpoint = route.serverUrl
      ? { wsRpcUrl: route.serverUrl, token: process.env.OLLIE_DAEMON_TOKEN ?? null }
      : await ensureDaemonRunning();
    ownedClient = new OllieRpcWebSocketClient({
      url: endpoint.wsRpcUrl,
      token: endpoint.token,
      store: new OllieClientSyncStore("tui"),
      autoReconnect: false,
    });
    await ownedClient.connect();
    transport = ownedClient;
  }

  try {
    if (route.action === "list") {
      const accounts = await transport.sendQuery<AgentAccountRecord[]>(
        route.agentId ? { type: "accounts.list", agentId: route.agentId } : { type: "accounts.list" },
      );
      if (route.json) {
        stdout(`${JSON.stringify(accounts, null, 2)}\n`);
      } else {
        stdout(formatAccountsTable(accounts));
      }
      return 0;
    }

    if (route.action === "add") {
      const agentId = route.agentId!;
      const accountId =
        route.accountId?.trim() ||
        `acc_${String(agentId).replace(/[^a-zA-Z0-9._-]/g, "")}_${randomUUID().slice(0, 8)}`;
      const label = route.label?.trim() || `${agentId} (${accountId})`;

      await transport.sendCommand(
        buildRegisterAccountCommand({
          idempotencyKey: `cli-acc-add-${accountId}-${randomUUID().slice(0, 6)}`,
          accountId,
          agentId,
          label,
          ...(route.homePath ? { isolatedHomePath: route.homePath } : {}),
          ...(route.priority !== null ? { priority: route.priority } : {}),
          ...(route.status ? { status: route.status } : {}),
        }),
      );

      const accounts = await transport.sendQuery<AgentAccountRecord[]>({
        type: "accounts.list",
        agentId,
      });
      const created = accounts.find((a) => a.accountId === accountId) ?? null;

      if (route.json) {
        stdout(`${JSON.stringify(created ?? { accountId, agentId, label }, null, 2)}\n`);
      } else if (created) {
        stdout(
          `Registered BYOS account '${created.accountId}' (${created.agentId}) — ${created.label}\n` +
            `  Status:   ${formatAccountStatus(created)}\n` +
            `  Priority: ${created.priority}\n` +
            `  Home:     ${created.isolatedHomePath}\n`,
        );
      } else {
        stdout(`Registered BYOS account '${accountId}' (${agentId}).\n`);
      }
      return 0;
    }

    // route.action === "remove"
    const accountId = route.accountId!;
    await transport.sendCommand(
      buildDeleteAccountCommand({
        idempotencyKey: `cli-acc-rm-${accountId}-${randomUUID().slice(0, 6)}`,
        accountId,
      }),
    );

    if (route.json) {
      stdout(`${JSON.stringify({ deleted: true, accountId }, null, 2)}\n`);
    } else {
      stdout(`Removed BYOS account '${accountId}'.\n`);
    }
    return 0;
  } finally {
    ownedClient?.disconnect();
  }
}

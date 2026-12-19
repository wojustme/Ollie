/**
 * @fileoverview `ollie accounts list | add | remove | login | probe` CLI 子命令实现。
 *
 * 架构边界（参见 `docs/01-architecture-overview.md` 第 1 节）：
 * - 所有持久化元数据读写严格经 `OllieRpcWebSocketClient` 通过 WS RPC 与守护进程 `ollied` 通信；
 * - `login` 子命令通过 RPC 获取目标账号隔离 HOME 路径后，以隔离环境变量启动对应 CLI 的交互式登录流程；
 * - `probe` 子命令通过 `account.probe` 查询校验各隔离 HOME 凭据目录的鉴权就绪状态。
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  buildDeleteAccountCommand,
  buildRegisterAccountCommand,
  buildUpdateAccountCommand,
  OllieClientSyncStore,
  OllieRpcWebSocketClient,
} from "@ollie/client";
import type {
  AccountProbeResult,
  AgentAccountRecord,
  CommandEnvelope,
  OllieQuery,
} from "@ollie/contracts";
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
  spawnLogin?: (spec: {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  }) => Promise<number>;
}

/** 根据 Agent ID 与隔离 HOME 目录构建 CLI 交互式登录命令与隔离环境变量。 */
export function buildAccountLoginCommandSpec(account: AgentAccountRecord): {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
} {
  const home = account.isolatedHomePath;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
  };

  switch (String(account.agentId).toLowerCase()) {
    case "claude":
      return { command: "claude", args: [], env };
    case "codex":
      return { command: "codex", args: ["login"], env };
    case "traex":
      return { command: "traex", args: ["login"], env };
    case "antigravity":
      return { command: "agy", args: [], env };
    case "dsh":
      return { command: "dsh", args: ["login"], env };
    default:
      return { command: String(account.agentId), args: ["login"], env };
  }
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

function formatProbeResults(results: readonly AccountProbeResult[]): string {
  if (results.length === 0) {
    return "No BYOS accounts matched for probe.\n";
  }
  const lines = [
    `BYOS Account Auth Probe (${results.length}):`,
    ...results.map((r) => {
      const icon = r.authenticated ? "✓" : "✗";
      return `  ${icon} ${r.accountId} [${r.agentId}] status=${r.status} — ${r.detail}`;
    }),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * 执行 `ollie accounts list | add | remove | login | probe` 命令并返回退出码。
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

  if (route.action === "login" && !route.accountId) {
    stderr("Usage: ollie accounts login <accountId> [--server <wsUrl>]\n");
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

    if (route.action === "probe") {
      const results = await transport.sendQuery<AccountProbeResult[]>(
        route.accountId
          ? { type: "account.probe", accountId: route.accountId }
          : { type: "account.probe" },
      );
      if (route.json) {
        stdout(`${JSON.stringify(results, null, 2)}\n`);
      } else {
        stdout(formatProbeResults(results));
      }
      return results.every((r) => r.authenticated) ? 0 : 1;
    }

    if (route.action === "login") {
      const accounts = await transport.sendQuery<AgentAccountRecord[]>({ type: "accounts.list" });
      const target = accounts.find((a) => a.accountId === route.accountId);
      if (!target) {
        stderr(`Account '${route.accountId}' not found.\n`);
        return 1;
      }

      mkdirSync(target.isolatedHomePath, { recursive: true, mode: 0o700 });
      const spec = buildAccountLoginCommandSpec(target);
      stdout(
        `Launching isolated login for '${target.accountId}' (${target.agentId})\n  HOME=${target.isolatedHomePath}\n  CMD =${spec.command} ${spec.args.join(" ")}\n`,
      );

      const exitCode = deps?.spawnLogin
        ? await deps.spawnLogin(spec)
        : await new Promise<number>((resolveExit) => {
            const child = spawn(spec.command, spec.args, {
              env: spec.env,
              stdio: "inherit",
            });
            child.once("error", () => resolveExit(1));
            child.once("exit", (code) => resolveExit(code ?? 0));
          });

      if (exitCode === 0 && target.status === "auth_expired") {
        await transport.sendCommand(
          buildUpdateAccountCommand({
            idempotencyKey: `cli-acc-login-ok-${target.accountId}-${randomUUID().slice(0, 6)}`,
            accountId: target.accountId,
            status: "healthy",
            cooldownUntil: null,
          }),
        );
      }
      return exitCode;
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
            `  Home:     ${created.isolatedHomePath}\n` +
            `  Next:     ollie accounts login ${created.accountId}\n`,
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

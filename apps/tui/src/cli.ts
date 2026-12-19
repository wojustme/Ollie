#!/usr/bin/env node
/**
 * @fileoverview `ollie` 命令行主入口（TUI / Web / Daemon / Doctor 统一门面）。
 *
 * 架构边界：
 * - CLI 本身不直接持有 SQLite 或运行 CLI Agent 子进程，所有状态与执行均委托给后台守护进程 `ollied`；
 * - 在 `tui` 模式下支持类 `tmux` 的脱离与重连：按 `Ctrl+D` 或 `/detach` 退出终端后，
 *   后台 `ollied` 及运行中的 Agent 回合继续执行，重新运行 `ollie --thread <id>` 即可按游标追平；
 * - 当标准输入非 TTY（如 CI 管道或脚本调用）时自动降级输出一次结构化文本快照后干净退出。
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OllieRpcWebSocketClient } from "@ollie/client";
import { runAccountsCliCommand } from "./accounts-cli.ts";
import { parseOllieCliArgs } from "./cli-router.ts";
import {
  ensureDaemonRunning,
  ensureProjectAndThread,
  fetchDaemonHealth,
  openUrlInBrowser,
  readDaemonRuntimeInfo,
  readRecentDaemonLogs,
  stopRunningDaemon,
} from "./daemon-client.ts";
import { launchInkWorkbench } from "./ink-workbench.ts";
import { probeInstalledAgents, TuiWorkbenchSession } from "./tui-workbench.ts";

/**
 * 执行 `ollie` CLI 主流程并返回进程退出码（`0` 表示正常，非 `0` 表示状态异常或失败）。
 */
export async function runOllieCli(argv = process.argv.slice(2)): Promise<number> {
  const route = parseOllieCliArgs(argv);

  if (route.mode === "version") {
    process.stdout.write("ollie v2.0.0-alpha.0\n");
    return 0;
  }

  if (route.mode === "help") {
    process.stdout.write(
      [
        "Ollie — Local-First Multi-Agent Workbench (TUI + Local Web + Desktop)",
        "",
        "Usage:",
        "  ollie [dir]              Launch interactive TUI conversational workbench (default)",
        "  ollie web [dir]          Ensure ollied is running and open Local Web workbench",
        "  ollie start [--foreground] [--port <port>]",
        "  ollie stop | restart | status | logs",
        "  ollie accounts list [--agent <id>] [--json]",
        "  ollie accounts add <agentId> [label] [--id <id>] [--home <path>] [--priority <n>]",
        "  ollie accounts remove <accountId>",
        "  ollie doctor             Detect local Git, SQLite, and 5 CLI agents (codex, claude, traex, antigravity, dsh)",
        "",
        "Options (TUI mode):",
        "  --agent <id>             Preferred agent (codex | claude | traex | antigravity | dsh)",
        "  --thread <id>            Re-attach directly to an existing thread ID",
        "  --server <wsUrl>         Connect to a remote team ollied WebSocket RPC endpoint",
        "",
      ].join("\n"),
    );
    return 0;
  }

  // `ollie doctor`：检测 Node/SQLite 运行时、后台 ollied 健康状态以及 5 款 CLI Agent 的 PATH 可用性
  if (route.mode === "doctor") {
    const probes = await probeInstalledAgents();
    const meta = await readDaemonRuntimeInfo();
    const health = meta ? await fetchDaemonHealth(meta.httpBaseUrl) : null;
    process.stdout.write("Ollie Environment Doctor:\n");
    process.stdout.write(`  - Node.js: ${process.version} (node:sqlite native enabled)\n`);
    process.stdout.write(
      `  - Daemon (ollied): ${health ? `✓ running at ${meta?.httpBaseUrl}` : "○ stopped (auto-starts on 'ollie')"}\n`,
    );
    for (const p of probes) {
      const badge = p.installedPath ? `✓ ${p.installedPath}` : "✗ not found on PATH";
      process.stdout.write(`  - ${p.displayName} (${p.agentId}): ${badge}\n`);
    }
    return 0;
  }

  // `ollie accounts list | add | remove`：严格经 WS RPC 管理 BYOS 多账号池
  if (route.mode === "accounts") {
    return runAccountsCliCommand(route);
  }

  // 守护进程生命周期子命令：start / stop / restart / status / logs
  if (route.mode === "daemon") {
    if (route.action === "start") {
      const info = await ensureDaemonRunning({
        port: route.port,
        foreground: route.foreground,
      });
      if (!route.foreground) {
        process.stdout.write(
          `ollied running at ${info.httpBaseUrl} (WS RPC: ${info.wsRpcUrl})\n`,
        );
      }
      return 0;
    }

    if (route.action === "stop") {
      const stopped = await stopRunningDaemon();
      process.stdout.write(stopped ? "ollied stopped.\n" : "ollied is not running.\n");
      return 0;
    }

    if (route.action === "restart") {
      await stopRunningDaemon();
      await new Promise((r) => setTimeout(r, 300));
      const info = await ensureDaemonRunning({ port: route.port });
      process.stdout.write(`ollied restarted at ${info.httpBaseUrl}\n`);
      return 0;
    }

    if (route.action === "status") {
      const meta = await readDaemonRuntimeInfo();
      const health = meta ? await fetchDaemonHealth(meta.httpBaseUrl) : null;
      if (!meta || !health) {
        process.stdout.write("ollied status: stopped\n");
        return 1;
      }
      process.stdout.write(`${JSON.stringify({ ...meta, health }, null, 2)}\n`);
      return 0;
    }

    if (route.action === "logs") {
      const logs = await readRecentDaemonLogs();
      process.stdout.write(`${logs}\n`);
      return 0;
    }
  }

  // `ollie web [dir]`：自动拉起守护进程、绑定当前目录项目并唤起默认浏览器访问 Local Web
  if (route.mode === "web") {
    const info = await ensureDaemonRunning({ port: route.port });
    const session = new TuiWorkbenchSession();
    const client = new OllieRpcWebSocketClient({
      url: info.wsRpcUrl,
      token: info.token,
      store: session.store,
      autoReconnect: false,
    });
    await client.connect();
    await ensureProjectAndThread(client, route.projectDir);
    client.disconnect();

    process.stdout.write(`Opening Ollie Local Web Workbench at ${info.httpBaseUrl}\n`);
    openUrlInBrowser(info.httpBaseUrl);
    return 0;
  }

  // 交互式 TUI 对话工作台模式（支持连接本地守护进程或 `--server` 远程团队节点）
  if (route.mode !== "tui") {
    return 0;
  }
  const endpoint = route.serverUrl
    ? { wsRpcUrl: route.serverUrl, token: process.env.OLLIE_DAEMON_TOKEN ?? null }
    : await ensureDaemonRunning();

  const session = new TuiWorkbenchSession();
  const client = new OllieRpcWebSocketClient({
    url: endpoint.wsRpcUrl,
    token: endpoint.token,
    store: session.store,
  });

  await client.connect();
  await ensureProjectAndThread(client, route.projectDir, {
    threadId: route.threadId,
    agentOverride: route.agentOverride,
  });

  // 挂载 RPC 通道并发起基于 `lastSeenSeq` 的增量游标订阅，实现与 Web/Desktop 实时同源
  session.attach({
    send: (frame) => client.send(frame),
    onFrame: (handler) => client.onFrame(handler),
  });

  // 非 TTY 环境降级为单次快照输出，避免 Ink 原始终端输入模式报错
  if (!process.stdin.isTTY) {
    process.stdout.write(`${session.renderSnapshot()}\n`);
    session.detach();
    client.disconnect();
    return 0;
  }

  await launchInkWorkbench(session, client);
  process.stdout.write("Detached from Ollie TUI (ollied remains running in background).\n");
  return 0;
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runOllieCli()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`ollie error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}

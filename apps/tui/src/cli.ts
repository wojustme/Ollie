#!/usr/bin/env node
/**
 * @fileoverview `ollie` 命令行主入口（TUI / Run / Web / Daemon / Accounts / Doctor 统一门面）。
 *
 * 架构边界：
 * - CLI 本身不直接持有 SQLite 或运行 CLI Agent 子进程，所有状态与执行均委托给后台守护进程 `ollied`；
 * - 支持类 `tmux` 的脱离与重连、`ollie run` 管道脚本化单次执行、`ollie web` 令牌与深链直达、
 *   `ollie logs -f` 实时追踪以及 `ollie accounts login/probe`。
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OllieRpcWebSocketClient } from "@ollie/client";
import { OLLIE_VERSION } from "@ollie/contracts";
import { runAccountsCliCommand } from "./accounts-cli.ts";
import { parseOllieCliArgs } from "./cli-router.ts";
import { runTaskCliCommand } from "./task-cli.ts";
import {
  buildWebLaunchUrl,
  ensureDaemonRunning,
  ensureProjectAndThread,
  fetchDaemonHealth,
  followDaemonLogs,
  getDaemonStatus,
  openUrlInBrowser,
  readDaemonRuntimeInfo,
  readRecentDaemonLogs,
  stopRunningDaemon,
} from "./daemon-client.ts";
import { launchInkWorkbench } from "./ink-workbench.ts";
import { probeInstalledAgents, TuiWorkbenchSession } from "./tui-workbench.ts";

async function readPipedStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

/**
 * 执行 `ollie` CLI 主流程并返回进程退出码（`0` 表示正常，非 `0` 表示状态异常或失败）。
 */
export async function runOllieCli(argv = process.argv.slice(2)): Promise<number> {
  const route = parseOllieCliArgs(argv);

  if (route.mode === "version") {
    process.stdout.write(`ollie v${OLLIE_VERSION}\n`);
    return 0;
  }

  if (route.mode === "help") {
    process.stdout.write(
      [
        "Ollie — Local-First Multi-Agent Workbench (TUI + Local Web + Desktop)",
        "",
        "Usage:",
        "  ollie [dir]                  Launch interactive TUI conversational workbench (default)",
        "  ollie run <prompt> [opts]    Run a single headless turn (supports piped stdin & --json)",
        "  ollie web [dir] [--thread]   Ensure ollied is running and open Local Web with auth & deep-link",
        "  ollie start [--foreground] [--port <port>]",
        "  ollie stop | restart | status | logs [-f]",
        "  ollie accounts list [--agent <id>] [--json]",
        "  ollie accounts add <agentId> [label] [--id <id>] [--home <path>] [--priority <n>]",
        "  ollie accounts login <accountId>",
        "  ollie accounts probe [accountId] [--json]",
        "  ollie accounts remove <accountId>",
        "  ollie task spawn [--agent <id>] [--mode plan|supervised|accept_edits|auto] [--wait] [--json] <prompt>",
        "  ollie task list | status <id> | wait <id> | cancel <id>",
        "  ollie doctor                 Detect local Git, SQLite, and 5 CLI agents",
        "",
        "Options (TUI & run modes):",
        "  --agent <id>                 Preferred agent (codex | claude | traex | antigravity | dsh)",
        "  --model <id>                 Model override (run mode)",
        "  --thread <id>                Re-attach directly to an existing thread ID",
        "  --server <wsUrl>             Connect to a remote team ollied WebSocket RPC endpoint",
        "  --json                       Stream structured JSON output (run / accounts)",
        "",
      ].join("\n"),
    );
    return 0;
  }

  // `ollie doctor`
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

  // `ollie accounts list | add | remove | login | probe`
  if (route.mode === "accounts") {
    return runAccountsCliCommand(route);
  }

  // `ollie task spawn | list | status | wait | cancel`：非交互式任务编排
  if (route.mode === "task") {
    return runTaskCliCommand(route);
  }

  // 守护进程生命周期子命令：start / stop / restart / status / logs [-f]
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
      const status = await getDaemonStatus();
      if (!status) {
        process.stdout.write("ollied status: stopped\n");
        return 1;
      }
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return 0;
    }

    if (route.action === "logs") {
      if (route.follow) {
        await followDaemonLogs();
        return 0;
      }
      const logs = await readRecentDaemonLogs();
      process.stdout.write(`${logs}\n`);
      return 0;
    }
  }

  // `ollie web [dir] [--thread <id>]`：自动拉起守护进程、绑定目录并携带 Token/Thread Fragment 唤起浏览器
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
    const ensured = await ensureProjectAndThread(client, route.projectDir, {
      threadId: route.threadId,
    });
    client.disconnect();

    const targetUrl = buildWebLaunchUrl(info.httpBaseUrl, {
      token: info.token,
      threadId: route.threadId ?? ensured.threadId,
    });
    process.stdout.write(`Opening Ollie Local Web Workbench at ${info.httpBaseUrl}\n`);
    openUrlInBrowser(targetUrl);
    return 0;
  }

  // `ollie run "<prompt>"`：无头单次执行与 Unix 管道流式模式
  if (route.mode === "run") {
    const piped = await readPipedStdin();
    const combinedPrompt = [route.prompt, piped ? `\n\n<stdin>\n${piped}\n</stdin>` : ""]
      .filter(Boolean)
      .join("")
      .trim();
    if (!combinedPrompt) {
      process.stderr.write("Usage: ollie run \"<prompt>\" (or pipe input via stdin)\n");
      return 1;
    }

    const endpoint = route.serverUrl
      ? { wsRpcUrl: route.serverUrl, token: process.env.OLLIE_DAEMON_TOKEN ?? null }
      : await ensureDaemonRunning();

    const session = new TuiWorkbenchSession();
    const client = new OllieRpcWebSocketClient({
      url: endpoint.wsRpcUrl,
      token: endpoint.token,
      store: session.store,
      autoReconnect: false,
    });
    await client.connect();

    try {
      const { threadId } = await ensureProjectAndThread(client, route.projectDir, {
        threadId: route.threadId,
        agentOverride: route.agentOverride,
      });

      const turnId = `turn_${randomUUID().slice(0, 8)}`;
      let streamedAny = false;

      const completionPromise = new Promise<number>((resolveCode) => {
        const unsub = client.onFrame((frame) => {
          if (frame.type !== "evt") return;
          const ev = frame.envelope.event;
          if (ev.type === "turn.stream_delta" && ev.turnId === turnId) {
            streamedAny = true;
            if (route.json) {
              process.stdout.write(`${JSON.stringify(ev)}\n`);
            } else {
              process.stdout.write(ev.deltaText);
            }
          } else if (ev.type === "turn.tool_activity" && ev.turnId === turnId && route.json) {
            process.stdout.write(`${JSON.stringify(ev)}\n`);
          } else if (ev.type === "turn.completed" && ev.turnId === turnId) {
            if (route.json) {
              process.stdout.write(`${JSON.stringify(ev)}\n`);
            } else if (!streamedAny && ev.answerText) {
              process.stdout.write(`${ev.answerText}\n`);
            } else if (streamedAny) {
              process.stdout.write("\n");
            }
            unsub();
            resolveCode(0);
          } else if (ev.type === "turn.failed" && ev.turnId === turnId) {
            if (route.json) {
              process.stdout.write(`${JSON.stringify(ev)}\n`);
            } else {
              process.stderr.write(`Turn failed: ${ev.failureReason}\n`);
            }
            unsub();
            resolveCode(1);
          } else if (ev.type === "turn.cancelled" && ev.turnId === turnId) {
            if (route.json) {
              process.stdout.write(`${JSON.stringify(ev)}\n`);
            } else {
              process.stderr.write(`Turn cancelled: ${ev.reason}\n`);
            }
            unsub();
            resolveCode(1);
          }
        });
      });

      client.send(session.store.buildSubscribeFrame(`run-sub-${randomUUID()}`));
      await client.sendCommand(
        session.store.buildInputCommand({
          idempotencyKey: `cli-run-${turnId}`,
          threadId,
          turnIdForNewTurn: turnId,
          text: combinedPrompt,
          ...(route.agentOverride ? { agentOverride: route.agentOverride } : {}),
          ...(route.modelOverride ? { modelOverride: route.modelOverride } : {}),
        }),
      );

      return await completionPromise;
    } finally {
      client.disconnect();
    }
  }

  // 交互式 TUI 对话工作台模式
  if (route.mode !== "tui") {
    return 0;
  }
  const endpoint = route.serverUrl
    ? {
        httpBaseUrl: route.serverUrl.replace(/^ws(s?):/, "http$1:").replace(/\/v2\/rpc.*$/, ""),
        wsRpcUrl: route.serverUrl,
        token: process.env.OLLIE_DAEMON_TOKEN ?? null,
      }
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

  session.attach({
    send: (frame) => client.send(frame),
    onFrame: (handler) => client.onFrame(handler),
  });

  if (!process.stdin.isTTY) {
    process.stdout.write(`${session.renderSnapshot()}\n`);
    session.detach();
    client.disconnect();
    return 0;
  }

  await launchInkWorkbench(session, client, {
    httpBaseUrl: endpoint.httpBaseUrl,
    authToken: endpoint.token,
    projectDir: route.projectDir,
  });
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

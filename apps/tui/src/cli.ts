#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OllieRpcWebSocketClient } from "@ollie/client";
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
        "  ollie doctor             Detect local Git, SQLite, codex-cli, and agy-cli on PATH",
        "",
        "Options (TUI mode):",
        "  --agent <id>             Preferred agent (codex | antigravity)",
        "  --thread <id>            Re-attach directly to an existing thread ID",
        "  --server <wsUrl>         Connect to a remote team ollied WebSocket RPC endpoint",
        "",
      ].join("\n"),
    );
    return 0;
  }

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

  // Interactive TUI Conversational Workbench (`ollie` or `ollie <dir>`)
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

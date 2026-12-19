#!/usr/bin/env node
/**
 * @fileoverview `ollied` 可执行守护进程入口（同时承担独立本地守护进程与 Tauri v2 Sidecar 角色）。
 *
 * 生命周期流程（对应 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md`）：
 * 1. 解析 `--host` / `--port` / `--home` / `--token` / `--db` / `--web-dist` 启动参数（兼容 `port=0` 临时端口）；
 * 2. 初始化 `~/.ollie` 目录结构，构造 `OllieDaemon`（开启自动 Reactor 轮询）与 `OllieHttpServer`；
 * 3. 启动监听后原子写入 `run/ollied.json` 元数据，向 stdout 打印监听地址供 Tauri Sidecar 或 `ollie` CLI 捕获；
 * 4. 捕获 `SIGINT` / `SIGTERM`，有序关闭 HTTP/WS 连接、关停守护进程与 SQLite 并清理 `run/ollied.json`。
 */

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DaemonControlSocketServer,
  DailyRotatingLogger,
  DEFAULT_LOG_RETENTION_DAYS,
  ensureOllieHomeLayout,
  loadOllieConfig,
  OllieDaemon,
  OllieHttpServer,
  removeRuntimeMeta,
  resolveOllieHome,
  runMcpStdioBridge,
  writeRuntimeMeta,
  type DaemonRuntimeMeta,
  type OllieFileConfig,
} from "./index.ts";

/** 运行中的 CLI 守护进程句柄，便于编程式启动与优雅停机 */
export interface RunningCliDaemon {
  readonly daemon: OllieDaemon;
  readonly server: OllieHttpServer;
  readonly logger: DailyRotatingLogger;
  readonly controlSocket: DaemonControlSocketServer | null;
  readonly fileConfig: OllieFileConfig;
  stop(): Promise<void>;
}

/**
 * 自动探测随仓库或打包产物附带的静态 Web 工作台构建目录（`apps/web/dist`）。
 */
function resolveBundledWebDistDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../web/dist"),
    resolve(here, "../../../apps/web/dist"),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

/**
 * 启动 `ollied` 守护进程与 HTTP/WS 网关（同时供独立本地模式与 Tauri v2 Sidecar 调用）。
 */
export async function startCliDaemon(
  argv = process.argv.slice(2),
  options?: { onGracefulStop?: () => void },
): Promise<RunningCliDaemon> {
  const readFlag = (name: string): string | undefined => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };

  const homeOverride = readFlag("--home");
  const layout = resolveOllieHome(homeOverride);
  await ensureOllieHomeLayout(layout);

  const fileConfig = await loadOllieConfig(layout.configPath);
  const host = readFlag("--host") ?? fileConfig.host ?? "127.0.0.1";
  const portRaw = readFlag("--port");
  const port = portRaw !== undefined ? Number.parseInt(portRaw, 10) : (fileConfig.port ?? 3410);
  const token = readFlag("--token") ?? process.env.OLLIE_DAEMON_TOKEN ?? null;
  const databasePath = readFlag("--db") ?? layout.dbPath;
  const webDistDir = readFlag("--web-dist") ?? resolveBundledWebDistDir();
  const logRetentionDays = fileConfig.logRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS;

  const logger = new DailyRotatingLogger({
    logsDir: layout.logsDir,
    retentionDays: logRetentionDays,
  });

  const daemon = new OllieDaemon({
    mode: "local_solo",
    host,
    port,
    databasePath,
    homeDir: layout.homeDir,
    autoStartReactor: true,
    ...(fileConfig.pool?.idleTimeoutMs !== undefined
      ? { poolIdleTimeoutMs: fileConfig.pool.idleTimeoutMs }
      : {}),
    ...(fileConfig.pool?.silenceTimeoutMs !== undefined
      ? { poolSilenceTimeoutMs: fileConfig.pool.silenceTimeoutMs }
      : {}),
    ...(fileConfig.customAgents && fileConfig.customAgents.length > 0
      ? { customAgents: fileConfig.customAgents }
      : {}),
  });

  const server = new OllieHttpServer(daemon, {
    host,
    port,
    authToken: token,
    webDistDir,
    blobsDir: layout.blobsDir,
  });

  const bound = await server.listen();
  const startedAt = new Date().toISOString();

  let stopPromise: Promise<void> | null = null;
  let controlSocket: DaemonControlSocketServer | null = null;

  const stop = async () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      await logger.info("ollied stopping", { pid: process.pid, port: bound.port }).catch(() => {});
      if (controlSocket) {
        await controlSocket.close().catch(() => {});
      }
      await server.close().catch(() => {});
      daemon.close();
      await removeRuntimeMeta(layout).catch(() => {});
      await logger.flush().catch(() => {});
    })();
    return stopPromise;
  };

  let activeControlSocketPath: string | null = null;
  const buildStatusPayload = () => ({
    pid: process.pid,
    host: bound.host,
    port: bound.port,
    httpBaseUrl: bound.httpBaseUrl,
    wsRpcUrl: bound.wsRpcUrl,
    token,
    databasePath,
    controlSocketPath: activeControlSocketPath,
    startedAt,
    config: {
      logRetentionDays,
      ...(fileConfig.defaultAgent ? { defaultAgent: fileConfig.defaultAgent } : {}),
      ...(fileConfig.defaultModel ? { defaultModel: fileConfig.defaultModel } : {}),
    },
    health: daemon.getHealthSummary(),
  });

  if (!argv.includes("--no-control-socket")) {
    const candidateSocket = new DaemonControlSocketServer({
      socketPath: layout.controlSocketPath,
      getStatus: buildStatusPayload,
      onStop: async () => {
        await logger.info("ollied received stop command over control socket").catch(() => {});
        await stop();
        options?.onGracefulStop?.();
      },
    });
    try {
      await candidateSocket.listen();
      controlSocket = candidateSocket;
      activeControlSocketPath = layout.controlSocketPath;
    } catch (err) {
      await logger
        .warn("Failed to bind control socket; continuing with PID/HTTP fallback", {
          socketPath: layout.controlSocketPath,
          error: err instanceof Error ? err.message : String(err),
        })
        .catch(() => {});
    }
  }

  const runtimeMeta: DaemonRuntimeMeta = {
    pid: process.pid,
    host: bound.host,
    port: bound.port,
    httpBaseUrl: bound.httpBaseUrl,
    wsRpcUrl: bound.wsRpcUrl,
    token,
    databasePath,
    controlSocketPath: activeControlSocketPath,
    startedAt,
  };
  await writeRuntimeMeta(layout, runtimeMeta);

  await logger
    .info("ollied started", {
      pid: process.pid,
      httpBaseUrl: bound.httpBaseUrl,
      wsRpcUrl: bound.wsRpcUrl,
      controlSocketPath: activeControlSocketPath,
      logRetentionDays,
    })
    .catch(() => {});

  return { daemon, server, logger, controlSocket, fileConfig, stop };
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs[0] === "mcp-stdio") {
    void runMcpStdioBridge().catch((err) => {
      process.stderr.write(`ollied mcp-stdio failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
  } else {
    startCliDaemon(cliArgs, {
      onGracefulStop: () => process.exit(0),
    })
      .then(({ server, stop }) => {
        process.stdout.write(
          `ollied listening on ${server.httpBaseUrl} (WS RPC: ${server.wsRpcUrl})\n`,
        );
        const handleSignal = () => {
          void stop().finally(() => process.exit(0));
        };
        process.once("SIGINT", handleSignal);
        process.once("SIGTERM", handleSignal);
      })
      .catch((err) => {
        process.stderr.write(`ollied failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      });
  }
}

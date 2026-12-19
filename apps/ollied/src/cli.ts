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
  ensureOllieHomeLayout,
  OllieDaemon,
  OllieHttpServer,
  removeRuntimeMeta,
  resolveOllieHome,
  writeRuntimeMeta,
} from "./index.ts";

/** 运行中的 CLI 守护进程句柄，便于编程式启动与优雅停机 */
export interface RunningCliDaemon {
  readonly daemon: OllieDaemon;
  readonly server: OllieHttpServer;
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
export async function startCliDaemon(argv = process.argv.slice(2)): Promise<RunningCliDaemon> {
  const readFlag = (name: string): string | undefined => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };

  const host = readFlag("--host") ?? "127.0.0.1";
  const portRaw = readFlag("--port");
  const port = portRaw !== undefined ? Number.parseInt(portRaw, 10) : 3410;
  const homeOverride = readFlag("--home");
  const token = readFlag("--token") ?? process.env.OLLIE_DAEMON_TOKEN ?? null;
  const layout = resolveOllieHome(homeOverride);
  await ensureOllieHomeLayout(layout);

  const databasePath = readFlag("--db") ?? layout.dbPath;
  const webDistDir = readFlag("--web-dist") ?? resolveBundledWebDistDir();

  const daemon = new OllieDaemon({
    mode: "local_solo",
    host,
    port,
    databasePath,
    homeDir: layout.homeDir,
    autoStartReactor: true,
  });

  const server = new OllieHttpServer(daemon, {
    host,
    port,
    authToken: token,
    webDistDir,
    blobsDir: layout.blobsDir,
  });

  const bound = await server.listen();
  await writeRuntimeMeta(layout, {
    pid: process.pid,
    host: bound.host,
    port: bound.port,
    httpBaseUrl: bound.httpBaseUrl,
    wsRpcUrl: bound.wsRpcUrl,
    token,
    databasePath,
    startedAt: new Date().toISOString(),
  });

  const stop = async () => {
    await server.close();
    daemon.close();
    await removeRuntimeMeta(layout);
  };

  return { daemon, server, stop };
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  startCliDaemon()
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

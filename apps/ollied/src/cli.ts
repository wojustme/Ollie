#!/usr/bin/env node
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

export interface RunningCliDaemon {
  readonly daemon: OllieDaemon;
  readonly server: OllieHttpServer;
  stop(): Promise<void>;
}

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
 * CLI entrypoint for `ollied` (used both standalone for Local TUI/Web and as a Tauri v2 Sidecar).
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

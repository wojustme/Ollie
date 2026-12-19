import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OllieRpcWebSocketClient } from "@ollie/client";
import type { AgentId, ThreadDetailView, WorkbenchBootstrapView } from "@ollie/contracts";

export interface RuntimeDaemonInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsRpcUrl: string;
  readonly token: string | null;
  readonly databasePath: string;
  readonly startedAt: string;
}

export function resolveOllieHomeDir(): string {
  return resolve(process.env.OLLIE_HOME ?? join(homedir(), ".ollie"));
}

export async function readDaemonRuntimeInfo(): Promise<RuntimeDaemonInfo | null> {
  const metaPath = join(resolveOllieHomeDir(), "run", "ollied.json");
  try {
    const raw = await readFile(metaPath, "utf8");
    return JSON.parse(raw) as RuntimeDaemonInfo;
  } catch {
    return null;
  }
}

export async function fetchDaemonHealth(
  httpBaseUrl: string,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${httpBaseUrl}/healthz`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveOlliedCliEntry(): { command: string; args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const distCandidate = resolve(here, "../../ollied/dist/cli.js");
  if (existsSync(distCandidate)) {
    return { command: process.execPath, args: [distCandidate] };
  }
  const srcCandidate = resolve(here, "../../ollied/src/cli.ts");
  return {
    command: process.execPath,
    args: ["--conditions=development", "--experimental-strip-types", srcCandidate],
  };
}

export async function ensureDaemonRunning(options?: {
  port?: number;
  foreground?: boolean;
}): Promise<{ httpBaseUrl: string; wsRpcUrl: string; token: string | null; spawned: boolean }> {
  const port = options?.port ?? 3410;
  const existing = await readDaemonRuntimeInfo();
  if (existing) {
    const health = await fetchDaemonHealth(existing.httpBaseUrl);
    if (health) {
      return {
        httpBaseUrl: existing.httpBaseUrl,
        wsRpcUrl: existing.wsRpcUrl,
        token: existing.token,
        spawned: false,
      };
    }
  }

  const defaultBase = `http://127.0.0.1:${port}`;
  const probeDefault = await fetchDaemonHealth(defaultBase);
  if (probeDefault) {
    return {
      httpBaseUrl: defaultBase,
      wsRpcUrl: `ws://127.0.0.1:${port}/v2/rpc`,
      token: null,
      spawned: false,
    };
  }

  const entry = resolveOlliedCliEntry();
  const spawnArgs = [...entry.args, "--port", String(port)];

  if (options?.foreground) {
    const child = spawn(entry.command, spawnArgs, { stdio: "inherit" });
    await new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
    });
    return {
      httpBaseUrl: defaultBase,
      wsRpcUrl: `ws://127.0.0.1:${port}/v2/rpc`,
      token: null,
      spawned: true,
    };
  }

  const child = spawn(entry.command, spawnArgs, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const meta = await readDaemonRuntimeInfo();
    const targetUrl = meta?.httpBaseUrl ?? defaultBase;
    const health = await fetchDaemonHealth(targetUrl);
    if (health) {
      return {
        httpBaseUrl: targetUrl,
        wsRpcUrl: meta?.wsRpcUrl ?? `ws://127.0.0.1:${port}/v2/rpc`,
        token: meta?.token ?? null,
        spawned: true,
      };
    }
  }

  throw new Error(`Timed out waiting for ollied to start on ${defaultBase}`);
}

export async function stopRunningDaemon(): Promise<boolean> {
  const meta = await readDaemonRuntimeInfo();
  if (!meta) return false;
  try {
    process.kill(meta.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

export async function readRecentDaemonLogs(): Promise<string> {
  const logsDir = join(resolveOllieHomeDir(), "logs");
  try {
    const files = (await readdir(logsDir)).filter((f) => f.endsWith(".log")).sort();
    const latest = files[files.length - 1];
    if (!latest) return "No log files found in ~/.ollie/logs.";
    return await readFile(join(logsDir, latest), "utf8");
  } catch {
    return "No log directory found (~/.ollie/logs).";
  }
}

export function openUrlInBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.unref();
}

/**
 * Bootstraps the client store, ensures `projectDir` is registered as an Ollie Project,
 * and activates either the requested thread, latest project thread, or a fresh thread.
 */
export async function ensureProjectAndThread(
  client: OllieRpcWebSocketClient,
  projectDir: string,
  options?: { threadId?: string | null; agentOverride?: AgentId | null },
): Promise<{ projectId: string; threadId: string }> {
  const bootstrap = await client.sendQuery<WorkbenchBootstrapView>({
    type: "workbench.bootstrap",
  });
  client.store.applyBootstrap(bootstrap);

  const normalizedDir = resolve(projectDir);
  let project = [...client.store.projects.values()].find(
    (p) => resolve(p.repoRootPath) === normalizedDir,
  );

  if (!project) {
    const projectId = `prj_${randomUUID().slice(0, 8)}`;
    const dirName = basename(normalizedDir) || "workspace";
    const slug = `${dirName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "repo"}-${projectId.slice(-4)}`;
    await client.sendCommand({
      idempotencyKey: `cli-prj-${projectId}`,
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "project.create",
        projectId,
        slug,
        name: dirName,
        repoRootPath: normalizedDir,
        worktreePolicy: "isolated_worktree",
        defaultAgent: options?.agentOverride ?? "codex",
        defaultModel: "default",
      },
    });
    const refreshed = await client.sendQuery<WorkbenchBootstrapView>({ type: "workbench.bootstrap" });
    client.store.applyBootstrap(refreshed);
    project = client.store.projects.get(projectId)!;
  }

  let threadId = options?.threadId ?? null;
  if (threadId && !client.store.threads.has(threadId)) {
    threadId = null;
  }
  if (!threadId) {
    const existingThread = [...client.store.threads.values()].find(
      (th) => th.projectId === project.projectId,
    );
    threadId = existingThread?.threadId ?? null;
  }

  if (!threadId) {
    threadId = `th_${randomUUID().slice(0, 8)}`;
    await client.sendCommand({
      idempotencyKey: `cli-th-${threadId}`,
      actorUserId: "",
      issuedAt: new Date().toISOString(),
      command: {
        type: "thread.create",
        threadId,
        projectId: project.projectId,
        title: `${project.name} Session`,
        sourceSurface: "tui",
        preferredAgent: options?.agentOverride ?? project.defaultAgent,
        preferredModel: project.defaultModel,
      },
    });
  }

  const detail = await client.sendQuery<ThreadDetailView>({ type: "thread.get", threadId });
  client.store.applyThreadDetail(detail);
  client.store.setActiveThread(threadId);
  return { projectId: project.projectId, threadId };
}

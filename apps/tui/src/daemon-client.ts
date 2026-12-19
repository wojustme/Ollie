/**
 * @fileoverview 本地 `ollied` 守护进程发现、自动拉起、健康检查与项目会话引导模块。
 *
 * 核心职责：
 * - 读取 `$OLLIE_HOME/run/ollied.json` 运行时元数据并探测 `/healthz`，优先复用已在运行的守护进程；
 * - 未检测到存活守护进程时，以 `detached: true` + `unref()` 后台派生 `ollied` 并轮询等待就绪；
 * - 提供 `ensureProjectAndThread()`：引导 `workbench.bootstrap`、自动将当前工作目录注册为 Project，
 *   并激活指定会话 / 已有项目会话 / 新建 TUI 会话。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OllieRpcWebSocketClient } from "@ollie/client";
import type { AgentId, ThreadDetailView, WorkbenchBootstrapView } from "@ollie/contracts";

/**
 * 守护进程写入 `$OLLIE_HOME/run/ollied.json` 的运行时元数据。
 */
export interface RuntimeDaemonInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsRpcUrl: string;
  readonly token: string | null;
  readonly databasePath: string;
  readonly controlSocketPath?: string | null;
  readonly startedAt: string;
}

/**
 * 解析 Ollie 数据目录（优先使用环境变量 `OLLIE_HOME`，默认 `~/.ollie`）。
 */
export function resolveOllieHomeDir(): string {
  return resolve(process.env.OLLIE_HOME ?? join(homedir(), ".ollie"));
}

/**
 * 解析本地守护进程 Unix Domain 控制套接字路径（`$OLLIE_HOME/run/ollied.sock`）。
 */
export function resolveControlSocketPath(): string {
  return join(resolveOllieHomeDir(), "run", "ollied.sock");
}

/**
 * 通过 `$OLLIE_HOME/run/ollied.sock` 向守护进程发送 JSON-line 控制命令（`status` / `stop`）。
 * 套接字不可用、超时或响应非法时返回 `null`，便于调用方平滑回落至 PID / HTTP 通道。
 */
export async function sendDaemonControlCommand<T = Record<string, unknown>>(
  cmd: "status" | "stop",
  options?: { socketPath?: string; timeoutMs?: number },
): Promise<T | null> {
  const socketPath = options?.socketPath ?? resolveControlSocketPath();
  const timeoutMs = options?.timeoutMs ?? 1500;

  return new Promise<T | null>((resolvePromise) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;

    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolvePromise(value);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();

    socket.setEncoding("utf8");
    socket.once("error", () => finish(null));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ cmd })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nlIdx = buffer.indexOf("\n");
      if (nlIdx < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, nlIdx).trim()) as T);
      } catch {
        finish(null);
      }
    });
    socket.once("end", () => {
      if (settled) return;
      const trimmed = buffer.trim();
      if (!trimmed) {
        finish(null);
        return;
      }
      try {
        finish(JSON.parse(trimmed) as T);
      } catch {
        finish(null);
      }
    });
  });
}

/**
 * 读取本地守护进程运行时元数据文件；若文件不存在或 JSON 损坏则返回 `null`。
 */
export async function readDaemonRuntimeInfo(): Promise<RuntimeDaemonInfo | null> {
  const metaPath = join(resolveOllieHomeDir(), "run", "ollied.json");
  try {
    const raw = await readFile(metaPath, "utf8");
    return JSON.parse(raw) as RuntimeDaemonInfo;
  } catch {
    return null;
  }
}

/**
 * 向目标 `ollied` 的 `GET /healthz` 发起 1.5 秒超时探测，存活时返回健康摘要 JSON。
 */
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

/**
 * 定位本地 `ollied` CLI 启动入口：优先使用已编译产物 `dist/cli.js`，开发态回退到 `src/cli.ts`。
 */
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

/**
 * 确保本机 `ollied` 守护进程处于运行状态：
 * 1. 先检查 `run/ollied.json` 记录的实例是否健康；
 * 2. 再探测默认环回端口 `127.0.0.1:<port>`；
 * 3. 若均未运行则派生新进程（后台模式通过 `detached` + `unref` 与终端生命周期解耦，最长等待 6 秒就绪）。
 */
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

  // 前台阻塞模式：直接继承父进程 stdio，适用于 `ollie start --foreground`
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

  // 后台常驻模式：脱离当前终端进程组，确保关闭/脱离 TUI 时守护进程不被误杀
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

/**
 * 查询本机 `ollied` 实时状态：
 * 1. 优先经由 `$OLLIE_HOME/run/ollied.sock` 发送 `status` 命令；
 * 2. 套接字不可用时回落至读取 `run/ollied.json` 并探测 `GET /healthz`。
 */
export async function getDaemonStatus(options?: {
  socketPath?: string;
}): Promise<Record<string, unknown> | null> {
  const socketRes = await sendDaemonControlCommand<{
    ok?: boolean;
    status?: Record<string, unknown>;
  }>("status", options);
  if (socketRes?.ok && socketRes.status) {
    return socketRes.status;
  }

  const meta = await readDaemonRuntimeInfo();
  const health = meta ? await fetchDaemonHealth(meta.httpBaseUrl) : null;
  if (!meta || !health) return null;
  return { ...meta, health };
}

/**
 * 请求本机 `ollied` 优雅停机：
 * 1. 优先通过 `$OLLIE_HOME/run/ollied.sock` 发送 `stop` 控制命令；
 * 2. 套接字不可用时回落至向 `run/ollied.json` 记录的 PID 发送 `SIGTERM`。
 */
export async function stopRunningDaemon(options?: {
  socketPath?: string;
}): Promise<boolean> {
  const socketRes = await sendDaemonControlCommand<{
    ok?: boolean;
    stopping?: boolean;
  }>("stop", options);
  if (socketRes?.ok) {
    return true;
  }

  const meta = await readDaemonRuntimeInfo();
  if (!meta) return false;
  try {
    process.kill(meta.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取 `$OLLIE_HOME/logs` 中按字典序最新的守护进程日志文件。
 */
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

/**
 * 持续追踪 `$OLLIE_HOME/logs` 最新日志文件新增内容（服务于 `ollie logs -f`），直至收到中断信号。
 */
export async function followDaemonLogs(
  onChunk: (chunk: string) => void = (chunk) => process.stdout.write(chunk),
  signal?: AbortSignal,
): Promise<void> {
  const logsDir = join(resolveOllieHomeDir(), "logs");
  let activeFile: string | null = null;
  let offset = 0;

  const pollOnce = async () => {
    try {
      const files = (await readdir(logsDir)).filter((f) => f.endsWith(".log")).sort();
      const latest = files[files.length - 1] ?? null;
      if (!latest) return;
      const fullPath = join(logsDir, latest);
      if (fullPath !== activeFile) {
        activeFile = fullPath;
        offset = 0;
      }
      const content = await readFile(fullPath, "utf8");
      if (content.length > offset) {
        onChunk(content.slice(offset));
        offset = content.length;
      } else if (content.length < offset) {
        offset = content.length;
      }
    } catch {
      // 日志目录尚未创建或正在轮转时静默等待下一次轮询
    }
  };

  await pollOnce();
  await new Promise<void>((resolveDone) => {
    const timer = setInterval(() => {
      void pollOnce();
    }, 500);
    const cleanup = () => {
      clearInterval(timer);
      resolveDone();
    };
    if (signal) {
      if (signal.aborted) {
        cleanup();
        return;
      }
      signal.addEventListener("abort", cleanup, { once: true });
    }
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  });
}

/**
 * 构造浏览器打开 Local Web 工作台的安全启动 URL：
 * 通过 Fragment（`#token=...&thread=...`）传递一次性鉴权令牌与深链会话 ID，避免经 HTTP 请求头泄露。
 */
export function buildWebLaunchUrl(
  httpBaseUrl: string,
  options?: { token?: string | null; threadId?: string | null },
): string {
  const base = httpBaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (options?.token && options.token.trim()) {
    params.set("token", options.token.trim());
  }
  if (options?.threadId && options.threadId.trim()) {
    params.set("thread", options.threadId.trim());
  }
  const hash = params.toString();
  return hash ? `${base}/#${hash}` : `${base}/`;
}

/**
 * 按当前操作系统调用系统默认浏览器打开目标 URL（macOS `open` / Windows `cmd start` / Linux `xdg-open`）。
 */
export function openUrlInBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.unref();
}

/**
 * 完成客户端状态引导，确保 `projectDir` 已注册为 Ollie Project，
 * 并激活目标会话（优先级：`options.threadId` > 该项目已有会话 > 自动新建 TUI 会话）。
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

  // 若目标目录尚未登记项目，则通过幂等命令自动创建（默认启用 isolated_worktree 隔离策略）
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

  // 若该项目下尚无会话，则新建一条来源标记为 `tui` 的默认会话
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

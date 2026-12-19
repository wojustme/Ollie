/**
 * @fileoverview `~/.ollie` 主目录布局管理、守护进程运行时元数据与 SHA-256 内容寻址 Blob 附件库。
 *
 * 架构职责（对应 `docs/01-architecture-overview.md` 与 `docs/02-storage-and-event-engine.md`）：
 * - 统一规范宿主机目录拓扑：`run/`（进程元数据）、`state/`（SQLite 主库与挂载附件）、
 *   `state/blobs/<前2位哈希>/<sha256>`（两级哈希分桶内容寻址库）、`worktrees/`（并发 Git 工作树）、
 *   `scratch/`（未绑定项目的临时会话目录）、`accounts/`（BYOS 账号隔离 HOME）、`logs/`。
 * - 运行时元数据文件 `run/ollied.json` 以 `0o600` 权限落盘，供本地 TUI / CLI 自动发现正在运行的守护进程端口与 Token。
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** `~/.ollie` 宿主机标准目录布局 */
export interface OllieHomeLayout {
  readonly homeDir: string;
  readonly configPath: string;
  readonly runDir: string;
  readonly stateDir: string;
  readonly blobsDir: string;
  readonly worktreesDir: string;
  readonly scratchDir: string;
  readonly accountsDir: string;
  readonly logsDir: string;
  readonly dbPath: string;
  readonly runtimeMetaPath: string;
  readonly controlSocketPath: string;
}

/** 写入 `run/ollied.json` 的活跃守护进程自描述信息（供 `ollie` CLI / TUI 自动附着） */
export interface DaemonRuntimeMeta {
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
 * 解析 `OLLIE_HOME` 目录布局（优先级：显式参数 > 环境变量 `OLLIE_HOME` > `~/.ollie`）。
 */
export function resolveOllieHome(overrideDir?: string): OllieHomeLayout {
  const homeDir = resolve(overrideDir ?? process.env.OLLIE_HOME ?? join(homedir(), ".ollie"));
  const runDir = join(homeDir, "run");
  const stateDir = join(homeDir, "state");
  return {
    homeDir,
    configPath: join(homeDir, "config.toml"),
    runDir,
    stateDir,
    blobsDir: join(stateDir, "blobs"),
    worktreesDir: join(homeDir, "worktrees"),
    scratchDir: join(homeDir, "scratch"),
    accountsDir: join(homeDir, "accounts"),
    logsDir: join(homeDir, "logs"),
    dbPath: join(stateDir, "ollie.db"),
    runtimeMetaPath: join(runDir, "ollied.json"),
    controlSocketPath: join(runDir, "ollied.sock"),
  };
}

/**
 * 确保 `~/.ollie` 所需的全部子目录均已创建，幂等安全。
 */
export async function ensureOllieHomeLayout(layout: OllieHomeLayout): Promise<void> {
  await Promise.all([
    mkdir(layout.runDir, { recursive: true }),
    mkdir(layout.stateDir, { recursive: true }),
    mkdir(layout.blobsDir, { recursive: true }),
    mkdir(layout.worktreesDir, { recursive: true }),
    mkdir(layout.scratchDir, { recursive: true }),
    mkdir(layout.accountsDir, { recursive: true }),
    mkdir(layout.logsDir, { recursive: true }),
  ]);
}

/**
 * 以仅当前用户可读写的 `0o600` 权限写入活跃守护进程元数据，防止同机其他用户读取 Loopback Token。
 */
export async function writeRuntimeMeta(
  layout: OllieHomeLayout,
  meta: DaemonRuntimeMeta,
): Promise<void> {
  await mkdir(layout.runDir, { recursive: true });
  await writeFile(layout.runtimeMetaPath, JSON.stringify(meta, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

/** 读取当前记录的活跃守护进程元数据；文件不存在或损坏时返回 `null` */
export async function readRuntimeMeta(layout: OllieHomeLayout): Promise<DaemonRuntimeMeta | null> {
  try {
    const raw = await readFile(layout.runtimeMetaPath, "utf8");
    return JSON.parse(raw) as DaemonRuntimeMeta;
  } catch {
    return null;
  }
}

/** 守护进程优雅退出时清理 `run/ollied.json` 元数据文件 */
export async function removeRuntimeMeta(layout: OllieHomeLayout): Promise<void> {
  await rm(layout.runtimeMetaPath, { force: true });
}

/**
 * 按 SHA-256 哈希两级分桶（`<blobsDir>/<sha[0..2]>/<sha>`）写入内容寻址附件，天然去重。
 */
export async function storeContentBlob(
  blobsDir: string,
  content: Buffer,
): Promise<{ sha256: string; sizeBytes: number; path: string }> {
  const sha256 = createHash("sha256").update(content).digest("hex");
  const bucketDir = join(blobsDir, sha256.slice(0, 2));
  const filePath = join(bucketDir, sha256);
  await mkdir(bucketDir, { recursive: true });
  await writeFile(filePath, content);
  return { sha256, sizeBytes: content.byteLength, path: filePath };
}

/**
 * 按严格 64 位小写十六进制 SHA-256 校验并读取内容寻址附件，彻底阻断路径穿越攻击。
 */
export async function readContentBlob(blobsDir: string, sha256: string): Promise<Buffer | null> {
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return null;
  }
  try {
    return await readFile(join(blobsDir, sha256.slice(0, 2), sha256));
  } catch {
    return null;
  }
}

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface OllieHomeLayout {
  readonly homeDir: string;
  readonly runDir: string;
  readonly stateDir: string;
  readonly blobsDir: string;
  readonly worktreesDir: string;
  readonly accountsDir: string;
  readonly logsDir: string;
  readonly dbPath: string;
  readonly runtimeMetaPath: string;
}

export interface DaemonRuntimeMeta {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsRpcUrl: string;
  readonly token: string | null;
  readonly databasePath: string;
  readonly startedAt: string;
}

export function resolveOllieHome(overrideDir?: string): OllieHomeLayout {
  const homeDir = resolve(overrideDir ?? process.env.OLLIE_HOME ?? join(homedir(), ".ollie"));
  const runDir = join(homeDir, "run");
  const stateDir = join(homeDir, "state");
  return {
    homeDir,
    runDir,
    stateDir,
    blobsDir: join(stateDir, "blobs"),
    worktreesDir: join(homeDir, "worktrees"),
    accountsDir: join(homeDir, "accounts"),
    logsDir: join(homeDir, "logs"),
    dbPath: join(stateDir, "ollie.db"),
    runtimeMetaPath: join(runDir, "ollied.json"),
  };
}

export async function ensureOllieHomeLayout(layout: OllieHomeLayout): Promise<void> {
  await Promise.all([
    mkdir(layout.runDir, { recursive: true }),
    mkdir(layout.stateDir, { recursive: true }),
    mkdir(layout.blobsDir, { recursive: true }),
    mkdir(layout.worktreesDir, { recursive: true }),
    mkdir(layout.accountsDir, { recursive: true }),
    mkdir(layout.logsDir, { recursive: true }),
  ]);
}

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

export async function readRuntimeMeta(layout: OllieHomeLayout): Promise<DaemonRuntimeMeta | null> {
  try {
    const raw = await readFile(layout.runtimeMetaPath, "utf8");
    return JSON.parse(raw) as DaemonRuntimeMeta;
  } catch {
    return null;
  }
}

export async function removeRuntimeMeta(layout: OllieHomeLayout): Promise<void> {
  await rm(layout.runtimeMetaPath, { force: true });
}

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

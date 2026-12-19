/**
 * @fileoverview 宿主机本地目录只读浏览服务（支撑 Web / Desktop 绑定项目仓库的目录选择器）。
 *
 * 架构职责（对应 `docs/01-architecture-overview.md` 宿主机状态唯一归属原则）：
 * - 前端浏览器无法直接扫描本机文件系统；所有目录浏览统一通过 `ollied` 的 `GET /api/fs/directories`
 *   只读暴露，并自动标注 `.git` 仓库标识与常用开发目录快捷入口（Home / codes / Projects 等）。
 */

import type { Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** 侧边快捷跳转目录项 */
export interface FsDirectoryShortcut {
  readonly label: string;
  readonly path: string;
}

/** 目录列表中的单个子目录条目 */
export interface FsDirectoryEntry {
  readonly name: string;
  readonly path: string;
  /** 是否包含 `.git` 目录或工作树指针文件 */
  readonly isGitRepo: boolean;
  readonly hasChildren?: boolean;
}

/** `GET /api/fs/directories` 返回的目录浏览视图 */
export interface FsDirectoryListing {
  readonly currentPath: string;
  readonly parentPath: string | null;
  readonly homePath: string;
  readonly shortcuts: FsDirectoryShortcut[];
  readonly entries: FsDirectoryEntry[];
}

/** 目录浏览查询选项 */
export interface ListLocalDirectoriesOptions {
  readonly path?: string | null;
  readonly showHidden?: boolean;
  readonly homeDir?: string;
}

/** 目录浏览校验异常（携带明确 HTTP 状态码，由 HTTP 层透传给前端提示） */
export class FsDirectoryError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "FsDirectoryError";
    this.statusCode = statusCode;
  }
}

async function isExistingDirectory(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    await access(join(dirPath, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * 展开 `~` / `~/` 前缀并归一化为宿主机绝对路径；空输入默认回落到用户主目录。
 */
export function resolveDirectoryPath(rawPath: string | null | undefined, homePath: string): string {
  const trimmed = (rawPath ?? "").trim();
  if (!trimmed || trimmed === "~") {
    return homePath;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homePath, trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * 列出指定宿主机路径下的直接子目录（支持符号链接指向目录解析、隐藏目录开关与 `.git` 检测）。
 */
export async function listLocalDirectories(
  options: ListLocalDirectoriesOptions = {},
): Promise<FsDirectoryListing> {
  const homePath = resolve(options.homeDir ?? homedir());
  const showHidden = Boolean(options.showHidden);
  const currentPath = resolveDirectoryPath(options.path, homePath);

  let targetStat: Awaited<ReturnType<typeof stat>>;
  try {
    targetStat = await stat(currentPath);
  } catch {
    throw new FsDirectoryError(`Directory does not exist: ${currentPath}`, 400);
  }

  if (!targetStat.isDirectory()) {
    throw new FsDirectoryError(`Path is not a directory: ${currentPath}`, 400);
  }

  let dirents: Dirent[];
  try {
    dirents = await readdir(currentPath, { withFileTypes: true });
  } catch {
    throw new FsDirectoryError(`Cannot read directory: ${currentPath}`, 400);
  }

  const shortcutCandidates: FsDirectoryShortcut[] = [
    { label: "Home", path: homePath },
    { label: "Desktop", path: join(homePath, "Desktop") },
    { label: "Documents", path: join(homePath, "Documents") },
    { label: "codes", path: join(homePath, "codes") },
    { label: "Projects", path: join(homePath, "Projects") },
    { label: "workspace", path: join(homePath, "workspace") },
    { label: "dev", path: join(homePath, "dev") },
  ];

  const [shortcuts, rawEntries] = await Promise.all([
    Promise.all(
      shortcutCandidates.map(async (candidate) =>
        (await isExistingDirectory(candidate.path)) ? candidate : null,
      ),
    ).then((items) => items.filter((item): item is FsDirectoryShortcut => item !== null)),
    Promise.all(
      dirents.map(async (dirent): Promise<FsDirectoryEntry | null> => {
        if (!showHidden && dirent.name.startsWith(".")) {
          return null;
        }
        const entryPath = join(currentPath, dirent.name);
        let isDir = dirent.isDirectory();
        if (!isDir && dirent.isSymbolicLink()) {
          isDir = await isExistingDirectory(entryPath);
        }
        if (!isDir) {
          return null;
        }
        try {
          const isGitRepo = await hasGitMarker(entryPath);
          return {
            name: dirent.name,
            path: entryPath,
            isGitRepo,
          };
        } catch {
          return null;
        }
      }),
    ),
  ]);

  const entries = rawEntries
    .filter((entry): entry is FsDirectoryEntry => entry !== null)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
        a.name.localeCompare(b.name),
    );

  const parent = dirname(currentPath);
  const parentPath = parent !== currentPath ? parent : null;

  return {
    currentPath,
    parentPath,
    homePath,
    shortcuts,
    entries,
  };
}

/**
 * @fileoverview 会话工作区路径解析、隔离 Git Worktree 分配与 `/v2/blobs` 附件安全物化模块。
 *
 * 架构职责（对应 `docs/01-architecture-overview.md` 与 `docs/03-workspace-and-context-engine.md`）：
 * 1. **三种工作区模式统一解析**：
 *    - 未绑定项目的 Scratch 会话：自动创建隔离临时目录 `~/.ollie/scratch/<shortId>`。
 *    - `shared_in_place` 或非 Git 目录：直接指向项目 `repoRootPath`。
 *    - `isolated_worktree` Git 仓库：为会话创建独立分支 `ollie/<shortId>` 与并发工作树，
 *      持久化 `WorktreeRecord` 并绑定到会话；若分支冲突则平滑降级到 `repoRootPath`。
 * 2. **附件安全物化**：将回合引用的 SHA-256 Blob 物化到
 *    `<stateDir>/mounted-attachments/<turnId>/<safeName>`，严格清洗路径穿越字符与重名冲突，
 *    供下游 5 类 CLI Agent 通过本地文件路径读取多模态图片或文本文档。
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  ProjectRecord,
  ThreadRecord,
  TurnAttachmentRef,
  WorktreeRecord,
} from "@ollie/contracts";
import { LOCAL_OWNER_USER_ID } from "@ollie/storage";
import { readContentBlob, resolveOllieHome } from "../home.ts";
import { applyMemoryProjections } from "./projections.ts";
import type { DaemonRuntimeContext } from "./types.ts";

/** 已物化到本地磁盘、可直接传给 CLI Driver 的回合附件描述 */
export interface MountedTurnAttachment {
  readonly name: string;
  readonly mime: string;
  readonly mountedPath: string;
}

/**
 * 提取会话短标识（用于 Scratch 目录名、Worktree 目录名与默认分支后缀）。
 */
export function getThreadShortId(threadId: string): string {
  return threadId.replace(/^th_/, "").slice(0, 12);
}

/**
 * 清洗用户上传的附件文件名，阻断路径穿越（`../`、反斜杠、NUL 字节）与隐藏文件前缀，
 * 同时为纯非 ASCII 文件名保留原始扩展名并生成安全 ASCII 落盘名（如 `架构图.png` -> `attachment-1.png`）。
 */
export function sanitizeAttachmentFileName(rawName: string, index: number): string {
  const base = basename(rawName.replace(/\\/g, "/")).replace(/\0/g, "");
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  if (!cleaned || /^_+$/.test(cleaned)) {
    return `attachment-${index + 1}`;
  }
  const extMatch = /^_+(\.[A-Za-z0-9_-]{1,16})$/.exec(cleaned);
  if (extMatch) {
    return `attachment-${index + 1}${extMatch[1]}`;
  }
  return cleaned;
}

/**
 * 为指定会话解析（或按需创建）CLI Agent 执行时的宿主机工作目录。
 */
export async function resolveWorkspacePath(
  ctx: DaemonRuntimeContext,
  project: ProjectRecord | null,
  thread: ThreadRecord,
): Promise<string> {
  // 无绑定项目（Scratch 快速对话）：分配独立临时沙盒目录
  if (!project) {
    const layout = resolveOllieHome(ctx.config.homeDir);
    const shortId = getThreadShortId(thread.threadId);
    const scratchDir = join(layout.scratchDir, shortId);
    await mkdir(scratchDir, { recursive: true });
    return scratchDir;
  }

  // 已绑定独立 Worktree：直接复用现有路径
  if (thread.worktreeId) {
    const existing = ctx.state.worktrees.get(thread.worktreeId);
    if (existing) {
      return existing.path;
    }
  }

  if (project.worktreePolicy === "shared_in_place") {
    return project.repoRootPath;
  }

  const isGit = await ctx.workspace.isGitRepository(project.repoRootPath);
  if (!isGit) {
    return project.repoRootPath;
  }

  const layout = resolveOllieHome(ctx.config.homeDir);
  const shortId = getThreadShortId(thread.threadId);
  const projectWorktreeParent = join(layout.worktreesDir, project.slug);
  const worktreePath = join(projectWorktreeParent, shortId);
  const branchName = `ollie/${shortId}`;

  try {
    await mkdir(projectWorktreeParent, { recursive: true });
    const { headCommitSha } = await ctx.workspace.createIsolatedWorktree({
      repoRootPath: project.repoRootPath,
      worktreePath,
      branchName,
    });
    const now = new Date().toISOString();
    const wtRecord: WorktreeRecord = {
      worktreeId: `wt_${shortId}`,
      projectId: project.projectId,
      threadId: thread.threadId,
      path: worktreePath,
      branchName,
      baseCommitSha: headCommitSha,
      headCommitSha,
      dirtyFiles: 0,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    ctx.store.upsertWorktree(wtRecord);
    const updatedThread: ThreadRecord = {
      ...(ctx.state.threads.get(thread.threadId) ?? thread),
      worktreeId: wtRecord.worktreeId,
      updatedAt: now,
    };
    ctx.store.upsertThread(updatedThread);
    const boundEnvelope = ctx.store.appendEphemeralEvent({
      streamScope: `thread:${thread.threadId}`,
      actorId: LOCAL_OWNER_USER_ID,
      causationKey: `wt-bind-${wtRecord.worktreeId}`,
      now,
      event: {
        type: "thread.worktree_bound",
        threadId: thread.threadId,
        worktree: wtRecord,
      },
    });
    applyMemoryProjections(ctx.state, [boundEnvelope.event], LOCAL_OWNER_USER_ID, now);
    ctx.broadcast([boundEnvelope]);
    return worktreePath;
  } catch {
    // 若 worktree 分支已存在或宿主机受限，平滑回退到项目根目录，避免阻断对话执行
    return project.repoRootPath;
  }
}

/**
 * 将回合关联的 SHA-256 Blob 物化到受控挂载目录 `<stateDir>/mounted-attachments/<turnId>/<safeName>`。
 */
export async function materializeTurnAttachments(
  ctx: DaemonRuntimeContext,
  turnId: string,
  attachments: readonly TurnAttachmentRef[] | undefined,
): Promise<MountedTurnAttachment[]> {
  if (!attachments || attachments.length === 0) {
    return [];
  }
  const layout = resolveOllieHome(ctx.config.homeDir);
  const mountDir = join(layout.stateDir, "mounted-attachments", turnId);
  await mkdir(mountDir, { recursive: true });

  const usedNames = new Set<string>();
  const mounted: MountedTurnAttachment[] = [];

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    let blob = await readContentBlob(ctx.blobsDir, att.blobSha256);
    if (!blob && ctx.blobsDir !== layout.blobsDir) {
      blob = await readContentBlob(layout.blobsDir, att.blobSha256);
    }
    if (!blob) {
      continue;
    }
    let safeName = sanitizeAttachmentFileName(att.name, i);
    if (usedNames.has(safeName)) {
      safeName = `${i + 1}-${safeName}`;
    }
    usedNames.add(safeName);
    const mountedPath = join(mountDir, safeName);
    await writeFile(mountedPath, blob);
    mounted.push({
      name: att.name,
      mime: att.mime,
      mountedPath,
    });
  }

  return mounted;
}

/**
 * 删除会话后尽力清理对应的临时 Scratch 目录（失败静默忽略，不影响主事务）。
 */
export function cleanupScratchDirectory(homeDir: string | undefined, threadId: string): void {
  const layout = resolveOllieHome(homeDir);
  const shortId = getThreadShortId(threadId);
  if (!shortId) return;
  const scratchDir = join(layout.scratchDir, shortId);
  void rm(scratchDir, { recursive: true, force: true }).catch(() => {});
}

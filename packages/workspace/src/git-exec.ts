/**
 * @module @ollie/workspace/git-exec
 *
 * Git 底层命令安全执行封装与 Hidden Refs 命名空间工具。
 *
 * 设计要点（对应 `docs/03-workspace-and-context-engine.md`）：
 * 1. 所有 Git 调用统一使用 `child_process.execFile("git", args)`，严禁 shell 字符串插值，
 *    避免分支名、文件路径或 commit message 触发命令注入。
 * 2. 隐藏引用命名空间固定为 `refs/ollie/threads/<threadId>/turns/<turnSeq>/<phase>`，
 *    既对用户日常 `git branch` / `git log` 完全不可见，又天然受 Git 引用可达性保护不被 `git gc` 回收。
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { GitDiffFileEntry } from "@ollie/contracts";

const execFileAsync = promisify(execFile);

/** 单次 `git diff` / `git ls-files` 等输出缓冲上限（16 MiB），兼容大型代码仓改动审阅 */
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** 轮次快照采集阶段：`"pre"` 为轮次执行前基线，`"post"` 为轮次执行后终态 */
export type SnapshotPhase = "pre" | "post";

/**
 * 构造标准的 Git 隐藏引用名（Hidden Ref），用于每轮零拷贝工作区快照锚点。
 *
 * 安全校验：限制 `threadId` 仅含字母、数字、下划线与连字符，防止路径穿越或非法 Git ref 注入。
 */
export function buildHiddenSnapshotRef(
  threadId: string,
  turnSeq: number,
  phase: SnapshotPhase,
): string {
  if (!/^[\w-]+$/.test(threadId) || !Number.isSafeInteger(turnSeq) || turnSeq < 1) {
    throw new Error(`Invalid snapshot ref coordinates: thread=${threadId}, seq=${turnSeq}`);
  }
  return `refs/ollie/threads/${threadId}/turns/${turnSeq}/${phase}`;
}

/**
 * 将 `git diff --name-status` 首字符状态码归一化为 Ollie 领域文件变更类型。
 */
export function mapGitStatusCode(code: string | undefined): GitDiffFileEntry["status"] {
  if (!code) return "modified";
  const prefix = code[0];
  if (prefix === "A") return "added";
  if (prefix === "D") return "deleted";
  if (prefix === "R") return "renamed";
  return "modified";
}

/**
 * 直接以 argv 数组方式执行本地 `git` 二进制并返回去除首尾空白的 stdout。
 * 支持通过 `extraEnv` 注入临时 `GIT_INDEX_FILE`，在不触碰真实 `.git/index` 的前提下操作对象库。
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  return stdout.trim();
}

/**
 * 保留原始空白符（用于 `git diff` 补丁原文，避免 `.trim()` 破坏末尾换行导致 `git apply` 失败）。
 */
export async function runGitRaw(
  cwd: string,
  args: readonly string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  return stdout;
}

/**
 * 以原始 Buffer 或字符串形式向 `git` 命令的 stdin 喂入数据（如 `git apply` 补丁），避免创建中间临时补丁文件。
 */
export async function runGitWithInput(
  cwd: string,
  args: readonly string[],
  input: string | Buffer,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn("git", [...args], {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      const stdout = Buffer.concat(outChunks).toString("utf8").trim();
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      if (code === 0) {
        resolvePromise(stdout);
      } else {
        rejectPromise(new Error(stderr || stdout || `git ${args[0] ?? ""} exited with code ${code}`));
      }
    });
    child.stdin.end(input);
  });
}

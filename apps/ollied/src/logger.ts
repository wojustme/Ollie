/**
 * @fileoverview `ollied` 按日轮转文件日志器（`~/.ollie/logs/ollied-YYYY-MM-DD.log`）。
 *
 * 核心能力：
 * - 按 UTC 日期键自动切分每日日志文件（`ollied-YYYY-MM-DD.log`），与 `ollie logs` 字典序读取天然契合；
 * - 首次写入及跨日翻转时自动清理超过 `retentionDays`（默认 14 天）的过期历史日志；
 * - 内部通过串行写入链保证并发日志不乱序，并提供 `flush()` 供优雅停机落盘。
 */

import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_LOG_RETENTION_DAYS } from "./config.ts";

/** 守护进程日志级别 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** 按日轮转日志器配置选项 */
export interface DailyRotatingLoggerOptions {
  /** 日志目录路径（通常为 `~/.ollie/logs`） */
  readonly logsDir: string;
  /** 日志保留天数（默认 14 天；仅清理超过该天数的历史日志文件） */
  readonly retentionDays?: number;
  /** 日志文件名前缀（默认 `"ollied"`，产物形如 `ollied-YYYY-MM-DD.log`） */
  readonly filePrefix?: string;
  /** 可注入时钟函数（便于确定性单元测试跨日轮转与过期清理） */
  readonly now?: () => Date;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 将日期格式化为 UTC `YYYY-MM-DD` 键 */
export function formatUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * 清理指定日志目录中超过 `retentionDays` 天的旧轮转日志文件，返回实际删除的文件名列表。
 */
export async function pruneExpiredDailyLogs(options: {
  logsDir: string;
  retentionDays: number;
  filePrefix?: string;
  referenceDate?: Date;
}): Promise<string[]> {
  const retentionDays = Math.max(1, Math.floor(options.retentionDays));
  const prefix = options.filePrefix ?? "ollied";
  const refDate = options.referenceDate ?? new Date();
  const refUtcMidnightMs = Date.UTC(
    refDate.getUTCFullYear(),
    refDate.getUTCMonth(),
    refDate.getUTCDate(),
  );
  // 保留包含当天在内的最近 retentionDays 天（例如 retentionDays=7 时，保留 [today-6 .. today]）
  const cutoffMs = refUtcMidnightMs - (retentionDays - 1) * MS_PER_DAY;
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escapedPrefix}-(\\d{4}-\\d{2}-\\d{2})\\.log$`);

  let entries: string[];
  try {
    entries = await readdir(options.logsDir);
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const name of entries) {
    const match = pattern.exec(name);
    if (!match) continue;
    const fileDateMs = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (!Number.isFinite(fileDateMs)) continue;
    if (fileDateMs < cutoffMs) {
      await rm(join(options.logsDir, name), { force: true });
      removed.push(name);
    }
  }
  return removed.sort();
}

/**
 * 面向 `ollied` 后台守护进程的按日轮转文件日志器。
 */
export class DailyRotatingLogger {
  readonly logsDir: string;
  readonly retentionDays: number;
  readonly filePrefix: string;
  private readonly now: () => Date;
  private lastPrunedDateKey: string | null = null;
  private dirEnsured = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: DailyRotatingLoggerOptions) {
    this.logsDir = options.logsDir;
    this.retentionDays = Math.max(1, Math.floor(options.retentionDays ?? DEFAULT_LOG_RETENTION_DAYS));
    this.filePrefix = options.filePrefix ?? "ollied";
    this.now = options.now ?? (() => new Date());
  }

  /** 计算指定时间点对应的每日日志绝对路径 */
  getLogFilePath(date = this.now()): string {
    return join(this.logsDir, `${this.filePrefix}-${formatUtcDateKey(date)}.log`);
  }

  /** 写入单条结构化日志行，必要时自动创建目录并清理过期日志 */
  log(level: LogLevel, message: string, meta?: Record<string, unknown>): Promise<void> {
    const ts = this.now();
    const dateKey = formatUtcDateKey(ts);
    const metaSuffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    const line = `${ts.toISOString()} [${level.toUpperCase()}] ${message}${metaSuffix}\n`;

    const op = this.writeChain.then(async () => {
      if (!this.dirEnsured) {
        await mkdir(this.logsDir, { recursive: true });
        this.dirEnsured = true;
      }
      if (this.lastPrunedDateKey !== dateKey) {
        this.lastPrunedDateKey = dateKey;
        await pruneExpiredDailyLogs({
          logsDir: this.logsDir,
          retentionDays: this.retentionDays,
          filePrefix: this.filePrefix,
          referenceDate: ts,
        });
      }
      await appendFile(this.getLogFilePath(ts), line, "utf8");
    });

    // 防止单次 I/O 异常毒化后续写入链
    this.writeChain = op.catch(() => {});
    return op;
  }

  debug(message: string, meta?: Record<string, unknown>): Promise<void> {
    return this.log("debug", message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): Promise<void> {
    return this.log("info", message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): Promise<void> {
    return this.log("warn", message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): Promise<void> {
    return this.log("error", message, meta);
  }

  /** 立即执行一次过期日志清理，返回被删除的旧日志文件名列表 */
  async pruneExpiredLogs(referenceDate = this.now()): Promise<string[]> {
    await this.flush();
    return pruneExpiredDailyLogs({
      logsDir: this.logsDir,
      retentionDays: this.retentionDays,
      filePrefix: this.filePrefix,
      referenceDate,
    });
  }

  /** 等待所有排队中的日志写入完成 */
  async flush(): Promise<void> {
    await this.writeChain;
  }
}

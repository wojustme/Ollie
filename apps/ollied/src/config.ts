/**
 * @fileoverview 零依赖轻量级 `~/.ollie/config.toml` 解析与加载模块。
 *
 * 设计原则：
 * - 完全可选（Zero-Config Local Startup）：当 `config.toml` 不存在时返回空配置对象，
 *   所有字段回落至本地默认值；
 * - 零第三方依赖：原生支持注释（`#`）、节表头（`[section]` / `[a.b]`）、单/双引号字符串、
 *   整数/浮点数、布尔值与基础数组；
 * - 兼容顶层扁平键与语义分组节（`[server]`、`[log]`/`[logging]`/`[logs]`、`[defaults]`/`[agent]`）。
 */

import { readFile } from "node:fs/promises";
import type { AgentProtocolKind, CustomAgentConfig } from "@ollie/contracts";

/** 默认按日轮转日志保留天数 */
export const DEFAULT_LOG_RETENTION_DAYS = 14;

/** 常驻暖会话池与静默看门狗可选配置 */
export interface OlliePoolFileConfig {
  readonly idleTimeoutMs?: number;
  readonly silenceTimeoutMs?: number;
}

/** 从 `~/.ollie/config.toml` 解析得到的守护进程可选配置 */
export interface OllieFileConfig {
  readonly host?: string;
  readonly port?: number;
  readonly logRetentionDays?: number;
  readonly defaultAgent?: string;
  readonly defaultModel?: string;
  readonly pool?: OlliePoolFileConfig;
  readonly customAgents?: readonly CustomAgentConfig[];
}

/**
 * 去除 TOML 行尾 `#` 注释（自动忽略引号字符串内部的 `#`）。
 */
function stripInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * 解析双引号 TOML 字符串中的常见转义字符。
 */
function unescapeBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i]!;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      default:
        out += `\\${next}`;
        break;
    }
  }
  return out;
}

/**
 * 解析单个 TOML 标量或内联数组值。
 */
function parseTomlValue(rawValue: string): unknown {
  const value = rawValue.trim();
  if (!value) return "";

  // 双引号基础字符串
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return unescapeBasicString(value.slice(1, -1));
  }
  // 单引号字面量字符串
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  // 布尔值
  if (value === "true") return true;
  if (value === "false") return false;
  // 内联数组
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    const items: unknown[] = [];
    let current = "";
    let inDouble = false;
    let inSingle = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (inDouble) {
        current += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        current += ch;
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        current += ch;
      } else if (ch === "'") {
        inSingle = true;
        current += ch;
      } else if (ch === ",") {
        if (current.trim()) items.push(parseTomlValue(current));
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim()) items.push(parseTomlValue(current));
    return items;
  }
  // 整数与浮点数（允许下划线分隔符，如 3_410）
  const numericCandidate = value.replace(/_/g, "");
  if (/^[+-]?\d+(?:\.\d+)?$/.test(numericCandidate)) {
    const num = Number(numericCandidate);
    if (Number.isFinite(num)) return num;
  }
  return value;
}

/**
 * 零依赖轻量级 TOML 文本解析器，返回嵌套普通对象。
 */
export function parseLightweightToml(content: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let currentTarget: Record<string, unknown> = root;

  const lines = content.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const cleaned = stripInlineComment(lines[lineIdx]!).trim();
    if (!cleaned) continue;

    // 节表头 `[section]` 或 `[section.subsection]`
    if (cleaned.startsWith("[") && cleaned.endsWith("]") && !cleaned.startsWith("[[")) {
      const sectionPath = cleaned
        .slice(1, -1)
        .split(".")
        .map((part) => part.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      if (sectionPath.length === 0) {
        throw new Error(`Invalid empty TOML table header at line ${lineIdx + 1}`);
      }
      let cursor = root;
      for (const segment of sectionPath) {
        const existing = cursor[segment];
        if (existing === undefined) {
          const nextObj: Record<string, unknown> = {};
          cursor[segment] = nextObj;
          cursor = nextObj;
        } else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
          cursor = existing as Record<string, unknown>;
        } else {
          throw new Error(`TOML table conflict at '${segment}' (line ${lineIdx + 1})`);
        }
      }
      currentTarget = cursor;
      continue;
    }

    const eqIdx = cleaned.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid TOML assignment at line ${lineIdx + 1}: ${cleaned}`);
    }
    const rawKey = cleaned.slice(0, eqIdx).trim();
    const rawVal = cleaned.slice(eqIdx + 1).trim();
    const keyParts = rawKey
      .split(".")
      .map((part) => part.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    if (keyParts.length === 0) {
      throw new Error(`Invalid empty TOML key at line ${lineIdx + 1}`);
    }

    let cursor = currentTarget;
    for (let i = 0; i < keyParts.length - 1; i++) {
      const seg = keyParts[i]!;
      const existing = cursor[seg];
      if (existing === undefined) {
        const nextObj: Record<string, unknown> = {};
        cursor[seg] = nextObj;
        cursor = nextObj;
      } else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
        cursor = existing as Record<string, unknown>;
      } else {
        throw new Error(`TOML dotted key conflict at '${seg}' (line ${lineIdx + 1})`);
      }
    }
    cursor[keyParts[keyParts.length - 1]!] = parseTomlValue(rawVal);
  }

  return root;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function pickNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) {
      return item.trim();
    }
  }
  return undefined;
}

function pickSafeIntInRange(min: number, max: number, ...candidates: unknown[]): number | undefined {
  for (const item of candidates) {
    if (typeof item === "number" && Number.isSafeInteger(item) && item >= min && item <= max) {
      return item;
    }
  }
  return undefined;
}

/**
 * 将 `config.toml` 文本解析并提取为强类型 {@link OllieFileConfig}。
 */
export function parseOllieConfigToml(content: string): OllieFileConfig {
  const parsed = parseLightweightToml(content);
  const server = asObject(parsed.server) ?? asObject(parsed.daemon);
  const logSection = asObject(parsed.log) ?? asObject(parsed.logging) ?? asObject(parsed.logs);
  const defaults = asObject(parsed.defaults) ?? asObject(parsed.agent);

  const host = pickNonEmptyString(server?.host, parsed.host);
  const port = pickSafeIntInRange(0, 65535, server?.port, parsed.port);
  const logRetentionDays = pickSafeIntInRange(
    1,
    3650,
    logSection?.retentionDays,
    logSection?.retention_days,
    parsed.logRetentionDays,
    parsed.log_retention_days,
  );
  const defaultAgent = pickNonEmptyString(
    defaults?.defaultAgent,
    defaults?.default_agent,
    defaults?.agent,
    parsed.defaultAgent,
    parsed.default_agent,
  );
  const defaultModel = pickNonEmptyString(
    defaults?.defaultModel,
    defaults?.default_model,
    defaults?.model,
    parsed.defaultModel,
    parsed.default_model,
  );

  const poolSection = asObject(parsed.pool);
  const idleTimeoutMs = pickSafeIntInRange(
    1_000,
    24 * 60 * 60 * 1000,
    poolSection?.idleTimeoutMs,
    poolSection?.idle_timeout_ms,
  );
  const silenceTimeoutMs = pickSafeIntInRange(
    5_000,
    24 * 60 * 60 * 1000,
    poolSection?.silenceTimeoutMs,
    poolSection?.silence_timeout_ms,
  );
  const pool: OlliePoolFileConfig | undefined =
    idleTimeoutMs !== undefined || silenceTimeoutMs !== undefined
      ? {
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
          ...(silenceTimeoutMs !== undefined ? { silenceTimeoutMs } : {}),
        }
      : undefined;

  const customAgents: CustomAgentConfig[] = [];
  const agentsSection = asObject(parsed.agents);
  if (agentsSection) {
    for (const [rawId, rawCfg] of Object.entries(agentsSection)) {
      const cfg = asObject(rawCfg);
      if (!cfg) continue;
      const agentId = rawId.trim().toLowerCase();
      if (!/^[a-z][a-z0-9-]*$/.test(agentId)) continue;
      const rawCmd = cfg.command;
      const command = Array.isArray(rawCmd)
        ? rawCmd.map((item) => String(item).trim()).filter(Boolean)
        : typeof rawCmd === "string" && rawCmd.trim()
          ? rawCmd.trim().split(/\s+/)
          : [];
      if (command.length === 0) continue;
      const displayName = pickNonEmptyString(cfg.displayName, cfg.display_name, cfg.name) ?? agentId;
      const rawProtocol = pickNonEmptyString(cfg.protocol) ?? "acp";
      const protocol: AgentProtocolKind =
        rawProtocol === "codex-app-server" ||
        rawProtocol === "claude-stream-json" ||
        rawProtocol === "acp" ||
        rawProtocol === "dsh-headless" ||
        rawProtocol === "generic-stdio"
          ? rawProtocol
          : "acp";
      const rawAllowlist = cfg.envAllowlist ?? cfg.env_allowlist;
      const envAllowlist = Array.isArray(rawAllowlist)
        ? rawAllowlist.map((item) => String(item).trim()).filter(Boolean)
        : undefined;
      const defaultModel = pickNonEmptyString(cfg.defaultModel, cfg.default_model);
      customAgents.push({
        agentId,
        displayName,
        protocol,
        command,
        ...(envAllowlist && envAllowlist.length > 0 ? { envAllowlist } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        source: "config",
      });
    }
  }

  return {
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(logRetentionDays !== undefined ? { logRetentionDays } : {}),
    ...(defaultAgent !== undefined ? { defaultAgent } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(customAgents.length > 0 ? { customAgents } : {}),
  };
}

/**
 * 读取并解析可选的 `~/.ollie/config.toml`：
 * - 文件不存在（`ENOENT`）时静默返回 `{}`，保障零配置开箱启动；
 * - 文件存在但语法无效时抛出可读错误。
 */
export async function loadOllieConfig(configPath: string): Promise<OllieFileConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {};
    }
    throw err;
  }
  return parseOllieConfigToml(raw);
}

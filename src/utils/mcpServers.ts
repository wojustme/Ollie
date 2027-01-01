import type { TranslationKey } from "../i18n";
import type { McpServerConfig } from "../ipc/types.ts";

const RESERVED_MCP_IDS = new Set(["ollie_browser", "ollie_computer", "ollie_prototype"]);

export interface McpServerDraft {
  name: string;
  id: string;
  transport?: "stdio" | "streamable-http";
  command: string;
  url?: string;
  args: string;
  env: string;
  clearEnv?: boolean;
}

export function storedMcpEnvKeys(server?: McpServerConfig): string[] {
  if (!server) return [];
  if (server.envKeys && server.envKeys.length > 0) return server.envKeys;
  return Object.keys(server.env ?? {});
}

export function hasStoredMcpEnvSecrets(server?: McpServerConfig): boolean {
  return Boolean(server && (server.envKeys?.length ?? 0) > 0 && Object.keys(server.env ?? {}).length === 0);
}

export interface McpDraftError {
  error: TranslationKey;
  field: keyof McpServerDraft;
  vars?: Record<string, string | number>;
}

function parseMcpArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (/[\r\n]/.test(trimmed)) {
    return trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaped) current += "\\";
  if (current.length > 0) args.push(current);
  return args;
}

export function mcpServerDraft(server?: McpServerConfig): McpServerDraft {
  const args = server?.args ?? [];
  const multiline = args.some((arg) => /[\s"'\\]/.test(arg));
  // With only one argument the editor uses shell-style parsing, not line mode.
  const formattedArgs = multiline && args.length === 1
    ? JSON.stringify(args[0])
    : args.join(multiline ? "\n" : " ");
  const draft: McpServerDraft = {
    name: server?.name ?? "",
    id: server?.id ?? "",
    command: server?.command ?? "",
    args: formattedArgs,
    env: hasStoredMcpEnvSecrets(server)
      ? ""
      : Object.entries(server?.env ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
    clearEnv: false,
  };
  if (server?.transport === "streamable-http") {
    draft.transport = "streamable-http";
    draft.url = server.url ?? "";
  }
  return draft;
}

function isValidMcpHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password || parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}

export function parseMcpServerDraft(
  draft: McpServerDraft,
  servers: McpServerConfig[],
  original?: McpServerConfig
): McpServerConfig | McpDraftError {
  const id = draft.id.trim();
  const name = draft.name.trim();
  const isHttp = draft.transport === "streamable-http";
  const command = draft.command.trim();
  const url = (draft.url ?? "").trim();
  if (!id) return { field: "id", error: "mcpValidationIdRequired" };
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return { field: "id", error: "mcpValidationIdFormat" };
  }
  if (RESERVED_MCP_IDS.has(id.toLowerCase())) {
    return { field: "id", error: "mcpValidationIdReserved" };
  }
  if (servers.some((item) =>
    item.id !== original?.id && item.id.toLowerCase() === id.toLowerCase()
  )) {
    return { field: "id", error: "mcpValidationIdDuplicate", vars: { id } };
  }
  if (!name) return { field: "name", error: "mcpValidationNameRequired" };
  if (isHttp) {
    if (!url || !isValidMcpHttpUrl(url)) {
      return { field: "url", error: "mcpValidationUrlInvalid" };
    }
  } else if (!command) {
    return { field: "command", error: "mcpValidationCommandRequired" };
  }

  // Keep arguments and environment values byte-for-byte when editing other fields.
  const initial = mcpServerDraft(original);
  const storedSecrets = hasStoredMcpEnvSecrets(original);
  const env = new Map<string, string>();
  const shouldParseEnv = storedSecrets
    ? !draft.clearEnv && draft.env.trim().length > 0
    : draft.env !== initial.env;
  if (shouldParseEnv) {
    for (const [index, row] of draft.env.split(/\r?\n/).entries()) {
      const line = row.trim();
      if (!line) continue;
      const equals = line.indexOf("=");
      const key = line.slice(0, equals).trim();
      if (equals <= 0 || !key || /\s/.test(key)) {
        return { field: "env", error: "mcpValidationEnvLine", vars: { line: index + 1 } };
      }
      env.set(key, line.slice(equals + 1));
    }
  }

  const next: McpServerConfig = { transport: "stdio",
    id,
    name,
    command: isHttp ? "" : command,
    args: isHttp
      ? []
      : original && draft.args === initial.args
        ? original.args
        : parseMcpArgs(draft.args),
    env: storedSecrets
      ? (shouldParseEnv ? Object.fromEntries(env) : {})
      : (original && draft.env === initial.env ? original.env : Object.fromEntries(env)),
    enabled: original?.enabled ?? true,
  };
  if (isHttp) {
    next.transport = "streamable-http";
    next.url = url;
  } else if (original?.transport === "streamable-http") {
    next.transport = "stdio";
    next.url = null;
  }
  if (storedSecrets) {
    if (draft.clearEnv) {
      next.envKeys = [];
      next.envSecretId = null;
      next.envReplace = true;
    } else if (shouldParseEnv) {
      next.envKeys = Array.from(env.keys()).sort();
      next.envReplace = true;
    } else {
      next.envKeys = original?.envKeys;
      next.envSecretId = original?.envSecretId ?? null;
    }
  } else if (original && draft.env !== initial.env && env.size === 0) {
    next.envReplace = true;
  }
  return next;
}

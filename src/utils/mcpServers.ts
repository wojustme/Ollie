import type { TranslationKey } from "../i18n";
import type { McpServerConfig } from "../ipc/types.ts";

const RESERVED_MCP_IDS = new Set(["ollie_browser", "ollie_computer"]);

export interface McpServerDraft {
  name: string;
  id: string;
  command: string;
  args: string;
  env: string;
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
  return {
    name: server?.name ?? "",
    id: server?.id ?? "",
    command: server?.command ?? "",
    args: formattedArgs,
    env: Object.entries(server?.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
  };
}

export function parseMcpServerDraft(
  draft: McpServerDraft,
  servers: McpServerConfig[],
  original?: McpServerConfig
): McpServerConfig | McpDraftError {
  const id = draft.id.trim();
  const name = draft.name.trim();
  const command = draft.command.trim();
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
  if (!command) return { field: "command", error: "mcpValidationCommandRequired" };

  // Keep arguments and environment values byte-for-byte when editing other fields.
  const initial = mcpServerDraft(original);
  const env = new Map<string, string>();
  if (draft.env !== initial.env) {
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
  return {
    id,
    name,
    command,
    args: original && draft.args === initial.args ? original.args : parseMcpArgs(draft.args),
    env: original && draft.env === initial.env ? original.env : Object.fromEntries(env),
    enabled: original?.enabled ?? true,
  };
}

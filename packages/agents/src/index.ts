import type { AgentDriver, AgentManifest } from "@ollie/agent-sdk";
import type { AgentAccountRecord, AgentId, BuiltinAgentId } from "@ollie/contracts";
import { createBuiltinAgentDrivers } from "./runtime.ts";

export {
  BUILTIN_AGENT_MODELS,
  BUILTIN_AGENT_MODES,
  buildPromptWithContext,
  buildSanitizedAgentEnv,
  CliProcessAgentDriver,
  createBuiltinAgentDrivers,
  parseCliProtocolLine,
  type ParsedProtocolEvent,
} from "./runtime.ts";

const BASE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "XDG_CONFIG_HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "SSH_AUTH_SOCK",
] as const;

/**
 * Phase 1 built-in CLI Agent manifests:
 * Scoped strictly to `codex` (OpenAI Codex CLI) and `antigravity` (AGY CLI).
 */
export const BUILTIN_AGENT_MANIFESTS: Readonly<Record<BuiltinAgentId, AgentManifest>> = {
  codex: {
    id: "codex",
    displayName: "OpenAI Codex",
    command: ["codex", "app-server"],
    processModel: "shared",
    maxConcurrency: 8,
    envAllowlist: [...BASE_ENV_ALLOWLIST, "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
    accountHomeEnvKeys: ["CODEX_HOME", "HOME"],
    capabilities: {
      resume: true,
      steer: true,
      fork: true,
      revert: true,
      models: true,
      usage: true,
      contextInjection: "native",
      permissionHook: "native",
    },
  },
  antigravity: {
    id: "antigravity",
    displayName: "Antigravity (AGY)",
    command: ["agy", "acp"],
    processModel: "per-session",
    maxConcurrency: 6,
    envAllowlist: [...BASE_ENV_ALLOWLIST, "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY"],
    accountHomeEnvKeys: ["HOME", "XDG_CONFIG_HOME"],
    capabilities: {
      resume: true,
      steer: true,
      fork: false,
      revert: false,
      models: true,
      usage: true,
      contextInjection: "native",
      permissionHook: "native",
    },
  },
};

/**
 * BYOS Account Pool Scheduler:
 * 1. Prefers the sticky `preferredAccountId` used in previous turns to preserve native KV prompt cache.
 * 2. Automatically skips accounts currently in `cooldown` until `cooldownUntil <= now`, rotating seamlessly.
 */
export class ByosAccountPool {
  private readonly accounts = new Map<string, AgentAccountRecord>();

  register(account: AgentAccountRecord): void {
    this.accounts.set(account.accountId, { ...account });
  }

  markRateLimited(accountId: string, cooldownUntilIso: string, nowIso = new Date().toISOString()): void {
    const current = this.accounts.get(accountId);
    if (!current) return;
    this.accounts.set(accountId, {
      ...current,
      status: "cooldown",
      cooldownUntil: cooldownUntilIso,
      updatedAt: nowIso,
    });
  }

  selectAccount(
    agentId: AgentId,
    preferredAccountId: string | null,
    nowIso = new Date().toISOString(),
  ): AgentAccountRecord | null {
    const nowMs = Date.parse(nowIso);
    const eligible: AgentAccountRecord[] = [];

    for (const acc of this.accounts.values()) {
      if (acc.agentId !== agentId) continue;
      if (acc.status === "disabled" || acc.status === "auth_expired") continue;
      if (acc.status === "cooldown" && acc.cooldownUntil && Date.parse(acc.cooldownUntil) > nowMs) {
        continue;
      }
      eligible.push(acc);
    }

    if (eligible.length === 0) {
      return null;
    }

    if (preferredAccountId) {
      const sticky = eligible.find((a) => a.accountId === preferredAccountId);
      if (sticky) return sticky;
    }

    eligible.sort((a, b) => a.priority - b.priority || a.accountId.localeCompare(b.accountId));
    return eligible[0] ?? null;
  }
}

export function createDefaultDriverRegistry(options?: {
  permissionTimeoutMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
}): Map<AgentId, AgentDriver> {
  return createBuiltinAgentDrivers(BUILTIN_AGENT_MANIFESTS, options);
}

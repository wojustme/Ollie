import type { AgentExecutionMode, AppSettings, CurrentChromeStatus, OllieToolGrant, SendMessageInput, SshBinding, ThreadComputerScope } from "./types.ts";

export const TOOL_LABELS = {
  web: "ollieWeb", browser: "ollieBrowser", computer: "ollieComputer", mcp: "ollieMcp", parallel: "ollieParallel",
} as const satisfies Record<OllieToolGrant, string>;
export const TOOL_GROUPS = Object.keys(TOOL_LABELS) as OllieToolGrant[];

export function enabledMcpServices(settings: AppSettings) {
  const servers = new Map<string, { id: string; name: string }>();
  for (const server of settings.mcpServers ?? []) {
    const id = server.id.trim().toLowerCase();
    if (!server.enabled || !server.command.trim() || !/^[a-zA-Z0-9_-]{1,128}$/.test(server.id.trim()) || id === "ollie_browser" ||
      id === "ollie_computer" || id === "ollie_prototype" || servers.has(id)) continue;
    servers.set(id, { id: server.id.trim(), name: server.name.trim() || server.id.trim() });
  }
  return [...servers.values()];
}

export function webAutoAvailable(hasTools = true) {
  return hasTools;
}

export function browserAutoAvailable(
  settings: AppSettings,
  mode: AgentExecutionMode,
  chrome?: CurrentChromeStatus | null,
  remote?: SshBinding | null,
) {
  if (remote || mode === "plan" || settings.browserUse?.enabled === false) return false;
  if (chrome?.state === "lost" || chrome?.state === "connecting") return false;
  if (chrome?.state === "connected" && !chrome.selectedTargetId && chrome.source !== "extension") {
    return false;
  }
  return true;
}

export function computerAutoAvailable(
  settings: AppSettings,
  mode: AgentExecutionMode,
  scope?: ThreadComputerScope,
  remote?: SshBinding | null,
) {
  return !remote && !!settings.computerUse?.enabled && mode !== "plan" && scope?.mode !== "paused";
}

export function isBuiltinMcpCli(agentId: string): boolean {
  return agentId === "codex" || agentId === "claude" || agentId === "antigravity" || agentId === "dsh";
}

export function prototypeAutoAvailable(
  settings: AppSettings,
  builtinToolsSupported: boolean,
  agentId: string,
  remote?: SshBinding | null,
): boolean {
  if (settings.prototypeUse?.enabled === false) return false;
  if (builtinToolsSupported) return true;
  return !remote && isBuiltinMcpCli(agentId);
}

export function prototypeDisabledReason(
  settings: AppSettings,
  builtinToolsSupported: boolean,
  agentId: string,
  remote?: SshBinding | null,
): "olliePrototypeOff" | "olliePrototypeSshOff" | null {
  if (settings.prototypeUse?.enabled === false) return "olliePrototypeOff";
  if (builtinToolsSupported) return null;
  if (remote && isBuiltinMcpCli(agentId)) return "olliePrototypeSshOff";
  return null;
}

export function toolDisabledReason(
  group: OllieToolGrant,
  settings: AppSettings,
  mode: AgentExecutionMode,
  remote?: SshBinding | null,
) {
  if (mode === "plan" && group !== "web") return "ollieToolPlan";
  if (remote && (group === "browser" || group === "computer")) return "ollieSshLocalToolOff";
  if (group === "browser" && settings.browserUse?.enabled === false) return "ollieBrowserOff";
  if (group === "computer" && !settings.computerUse?.enabled) return "ollieComputerOff";
  if (group === "mcp") {
    if (remote) return (remote.mcpServers?.length ?? 0) === 0 ? "ollieSshMcpOff" : null;
    if (!enabledMcpServices(settings).length) return "ollieMcpOff";
  }
  return null;
}

// A disconnected Chrome session uses the managed browser. Losing a live
// session must never implicitly change its destination to a fresh profile.
export function toolStateIssue(groups: SendMessageInput["toolGrants"], chrome: CurrentChromeStatus | null,
  scope: ThreadComputerScope | undefined) {
  if (groups?.includes("computer") && scope?.mode === "paused") return "ollieComputerPaused";
  if (groups?.includes("browser")) {
    if (chrome?.state === "lost") return "chromeLostHint";
    if (chrome?.state === "connecting") return "chromeConnecting";
    if (chrome?.state === "connected" && !chrome.selectedTargetId && chrome.source !== "extension") {
      return "ollieChromeTab";
    }
  }
  return null;
}

// Validate again on dispatch. A queued request must never gain a new category
// or silently fall back to another set of tools.
export function toolsAvailable(
  input: SendMessageInput,
  settings: AppSettings,
  hasTools: boolean,
  remote?: SshBinding | null,
) {
  const groups = input.toolGrants;
  if (groups === undefined) return true;
  if (!Array.isArray(groups)) return false;
  if (!groups.length) return true;
  return hasTools && !!input.executionMode && groups.length === new Set(groups).size &&
    groups.every(group => TOOL_GROUPS.includes(group) && !toolDisabledReason(group, settings, input.executionMode!, remote));
}

export const OLLIE_TOOL_PREFIX = "ollie_tool_";
export const OLLIE_MCP_PREFIX = "ollie_mcp_";

export function isOllieBuiltinTool(name: string): boolean {
  return name.startsWith(OLLIE_TOOL_PREFIX);
}

export function isOllieMcpTool(name: string): boolean {
  return name.startsWith(OLLIE_MCP_PREFIX);
}

export function stripOllieToolPrefix(name: string): string {
  return name.startsWith(OLLIE_TOOL_PREFIX) ? name.slice(OLLIE_TOOL_PREFIX.length) : name;
}

export function externalGroup(name: string): OllieToolGrant | null {
  if (name.startsWith(OLLIE_MCP_PREFIX) || name === "mcp_list_tools" || name === "mcp_call_tool") {
    return "mcp";
  }
  const bare = stripOllieToolPrefix(name);
  if (bare === "parallel_tasks") return "parallel";
  if (bare === "web_search" || bare === "web_fetch") return "web";
  if (/^browser_[a-z0-9_]+$/.test(bare)) return "browser";
  if (/^computer_[a-z0-9_]+$/.test(bare)) return "computer";
  return null;
}

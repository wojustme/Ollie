import type { ComputerUseSettings, ThreadComputerScope } from "./types.ts";

export const COMPUTER_SCREENSHOT_DIMENSIONS = [1024, 1280, 1568] as const;

export const DEFAULT_THREAD_COMPUTER_SCOPE: ThreadComputerScope = {
  mode: "full_desktop",
};

// Unsent drafts have no SQLite row yet. Keep their restriction alongside
// the local draft cache. Never restore an OS window handle after a reload.
export function loadDraftComputerScope(draftKey: string): ThreadComputerScope | undefined {
  try {
    if (typeof window === "undefined") return;
    const raw = window.localStorage.getItem(`ollie:scope:${draftKey}`);
    if (!raw) return;
    const scope = JSON.parse(raw);
    if (scope?.mode === "locked_app" && typeof scope.appName === "string" && scope.appName.trim()) {
      return { mode: "locked_app", appName: scope.appName };
    }
  } catch {
    // An unreadable restriction must not silently grant access.
  }
  return { mode: "paused" };
}

export function saveDraftComputerScope(draftKey: string, scope?: ThreadComputerScope) {
  if (typeof window === "undefined") return;
  const key = `ollie:scope:${draftKey}`;
  if (scope && scope.mode !== "full_desktop") {
    const saved = scope.mode === "locked_window" ? { mode: "paused" } : scope;
    window.localStorage.setItem(key, JSON.stringify(saved));
  } else {
    window.localStorage.removeItem(key);
  }
}

export function isMacPlatform(platform?: string | null): boolean {
  if (platform) {
    return platform === "macos" || platform === "darwin";
  }
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.platform === "string" &&
    navigator.platform
  ) {
    return /Mac/i.test(navigator.platform);
  }
  return false;
}

export function defaultEmergencyStopShortcut(platform?: string | null): string {
  return isMacPlatform(platform)
    ? "CommandOrControl+Shift+Escape"
    : "Alt+Shift+Escape";
}

export function createDefaultComputerUseSettings(
  platform?: string | null
): ComputerUseSettings {
  return {
    driver: "auto",
    enabled: false,
    maxScreenshotDimension: 1280,
    allowTerminalApps: false,
    customBlockedApps: [],
    emergencyStopShortcut: defaultEmergencyStopShortcut(platform),
    restorePreviousFocus: false,
  };
}

export function normalizeComputerUseSettings(
  raw?: Partial<ComputerUseSettings> | null,
  platform?: string | null
): ComputerUseSettings {
  const defaults = createDefaultComputerUseSettings(platform);
  const dim = Number(raw?.maxScreenshotDimension);
  const validDim =
    Number.isFinite(dim) && dim >= 512 && dim <= 4096
      ? Math.round(dim)
      : defaults.maxScreenshotDimension;
  const shortcut = raw?.emergencyStopShortcut?.trim();

  return {
    driver: raw?.driver === "native" ? "native" : "auto",
    enabled: raw?.enabled ?? defaults.enabled,
    maxScreenshotDimension: validDim,
    allowTerminalApps: raw?.allowTerminalApps ?? defaults.allowTerminalApps,
    customBlockedApps: Array.isArray(raw?.customBlockedApps)
      ? raw.customBlockedApps.map((s) => s.trim()).filter(Boolean)
      : [],
    emergencyStopShortcut: shortcut || defaults.emergencyStopShortcut,
    restorePreviousFocus: raw?.restorePreviousFocus ?? defaults.restorePreviousFocus,
  };
}

export function parseCustomBlockedApps(raw: string): string[] {
  const tokens = raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(token);
    }
  }
  return out;
}

export function formatCustomBlockedApps(apps?: string[] | null): string {
  return (apps ?? []).join("\n");
}

export function parseShortcutDisplayKeys(
  shortcut: string,
  isMac: boolean
): { keys: string[]; joinWithPlus: boolean } {
  const rawTokens = shortcut
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);

  if (rawTokens.length === 0) {
    return isMac
      ? { keys: ["⌘", "⇧", "⎋"], joinWithPlus: false }
      : { keys: ["Alt", "Shift", "Esc"], joinWithPlus: true };
  }

  const keys = rawTokens.map((token) => {
    const lower = token.toLowerCase();
    if (
      lower === "commandorcontrol" ||
      lower === "cmdorctrl" ||
      lower === "cmdorcontrol" ||
      lower === "super" ||
      lower === "command" ||
      lower === "cmd" ||
      lower === "meta"
    ) {
      return isMac ? "⌘" : "Ctrl";
    }
    if (lower === "control" || lower === "ctrl") {
      return isMac ? "⌃" : "Ctrl";
    }
    if (lower === "shift") {
      return isMac ? "⇧" : "Shift";
    }
    if (lower === "alt" || lower === "option" || lower === "opt") {
      return isMac ? "⌥" : "Alt";
    }
    if (lower === "escape" || lower === "esc") {
      return isMac ? "⎋" : "Esc";
    }
    if (lower === "space") {
      return "Space";
    }
    if (token.length === 1) {
      return token.toUpperCase();
    }
    return token;
  });

  return { keys, joinWithPlus: !isMac };
}

export function formatComputerShortcut(shortcut: string, isMac: boolean): string {
  const { keys, joinWithPlus } = parseShortcutDisplayKeys(shortcut, isMac);
  return joinWithPlus ? keys.join("+") : keys.join("");
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function isScreenshotToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return false;
  // Strip optional MCP server prefixes like "ollie_computer__", "mcp__ollie_computer__", "ollie_computer:"
  const withoutServer = normalized.includes("__")
    ? normalized.slice(normalized.lastIndexOf("__") + 2)
    : normalized.includes(":")
      ? normalized.slice(normalized.lastIndexOf(":") + 1)
      : normalized.includes("/")
        ? normalized.slice(normalized.lastIndexOf("/") + 1)
        : normalized;
  const bare = withoutServer.startsWith("ollie_tool_")
    ? withoutServer.slice("ollie_tool_".length)
    : withoutServer;
  return bare.startsWith("computer_") || bare === "browser_screenshot";
}

function cleanMatchedPath(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^['"`(]+/, "")
    .replace(/['"`),.;:]+$/, "");
  if (!trimmed) return null;
  if (!/(?:^|[\\/])screenshots[\\/][^\\/]+\.(?:jpe?g|png)$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function extractScreenshotPath(
  toolName: string,
  outputPreview: string
): string | null {
  if (!isScreenshotToolName(toolName) || !outputPreview) return null;

  // 1. Explicitly quoted path (handles spaces in usernames / folders cleanly)
  const quotedRe =
    /(["'`])((?:[A-Za-z]:[\\/]|~[\\/]|[\\/])?[^"'`\r\n]*?(?:^|[\\/])screenshots[\\/][^"'`\r\n\\/]+\.(?:jpe?g|png))\1/gi;
  for (const match of outputPreview.matchAll(quotedRe)) {
    const cleaned = cleanMatchedPath(match[2] ?? "");
    if (cleaned) return cleaned;
  }

  // 2. Unquoted token without whitespace (covers standard paths and relative screenshots/...)
  const unquotedRe =
    /(?:^|[\s:=(\[{])((?:[A-Za-z]:[\\/]|~[\\/]|[\\/])?(?:[^\s"'`<>()[\]{}|]*[\\/])?screenshots[\\/][^\s"'`<>()[\]{}|\\/]+\.(?:jpe?g|png))/gi;
  for (const match of outputPreview.matchAll(unquotedRe)) {
    const cleaned = cleanMatchedPath(match[1] ?? "");
    if (cleaned) return cleaned;
  }

  // 3. Fallback for unquoted absolute paths that contain spaces (e.g. "C:\Users\Alice Smith\...\screenshots\shot.jpg")
  const spacedAbsRe =
    /(?:^|[\s:=(\[])((?:[A-Za-z]:[\\/]|~[\\/]|\/)[^\r\n"'`]*?[\\/]screenshots[\\/][^\r\n"'`\\/]+\.(?:jpe?g|png))/gi;
  for (const match of outputPreview.matchAll(spacedAbsRe)) {
    const cleaned = cleanMatchedPath(match[1] ?? "");
    if (cleaned) return cleaned;
  }

  return null;
}

export const extractScreenshotPathFromToolOutput = extractScreenshotPath;

export function getScreenshotFileName(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

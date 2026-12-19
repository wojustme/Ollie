/**
 * 浏览器端启动参数解析与跨端 Handoff 工具（`urlAuth.ts`）。
 *
 * 职责：
 * - 解析 `ollie web` 传递的 URL Fragment（`#token=...&thread=...`），并向后兼容 Query（`?token=...&thread=...`）；
 * - 将短期访问令牌安全存入 `sessionStorage`（`ollie_rpc_token`），并构造已剥离 `token` 的脱敏 URL，
 *   供 `window.history.replaceState` 立即从地址栏抹除敏感凭据；
 * - 保留深链会话参数（`thread`），以便 `workbench.bootstrap` 完成后自动定位至目标会话。
 */

export const SESSION_TOKEN_STORAGE_KEY = "ollie_rpc_token";

export interface StartupLocationLike {
  pathname: string;
  search: string;
  hash: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ParsedStartupLocation {
  tokenFromUrl: string | null;
  threadId: string | null;
  hadTokenInUrl: boolean;
  scrubbedUrl: string;
}

/** 解析形如 `#token=abc&thread=th_1` 或 `?token=abc` 的键值参数串。 */
function parseParamString(raw: string): URLSearchParams {
  const cleaned = raw.replace(/^[#?]/, "");
  return new URLSearchParams(cleaned);
}

/**
 * 解析启动 URL 中的 `token` 与 `thread` 参数，并生成剥离 `token` 后的安全地址。
 *
 * 优先级：Fragment（`#...`，不经过 HTTP 请求头与代理日志）优先于 Query（`?...`）。
 */
export function parseStartupLocationParams(
  location: StartupLocationLike,
): ParsedStartupLocation {
  const hashRaw = location.hash.replace(/^#/, "");
  const searchRaw = location.search.replace(/^\?/, "");

  const hashLooksParametric =
    hashRaw.includes("=") && (hashRaw.includes("token=") || hashRaw.includes("thread="));
  const hashParams = hashLooksParametric ? parseParamString(hashRaw) : new URLSearchParams();
  const searchParams = parseParamString(searchRaw);

  const hashToken = hashParams.get("token")?.trim() || null;
  const searchToken = searchParams.get("token")?.trim() || null;
  const tokenFromUrl = hashToken ?? searchToken;

  const hashThread = hashParams.get("thread")?.trim() || null;
  const searchThread = searchParams.get("thread")?.trim() || null;
  const threadId = hashThread ?? searchThread;

  const hadTokenInUrl = hashParams.has("token") || searchParams.has("token");

  if (hashParams.has("token")) {
    hashParams.delete("token");
  }
  if (searchParams.has("token")) {
    searchParams.delete("token");
  }

  const nextSearch = searchParams.toString();
  let nextHash = "";
  if (hashLooksParametric) {
    const serialized = hashParams.toString();
    nextHash = serialized ? `#${serialized}` : "";
  } else if (location.hash) {
    nextHash = location.hash;
  }

  const scrubbedUrl = `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${nextHash}`;

  return {
    tokenFromUrl,
    threadId,
    hadTokenInUrl,
    scrubbedUrl,
  };
}

/**
 * 在浏览器启动阶段解析令牌与深链会话：
 * - 若 URL 中携带了 `token`，立即写入 `sessionStorage` 并返回脱敏 URL 供 `replaceState` 清理；
 * - 若 URL 中未携带 `token`，则回退读取 `sessionStorage` 中同标签页已持久化的令牌。
 */
export function resolveStartupAuthAndThread(
  location: StartupLocationLike,
  storage?: StorageLike | null,
): {
  token: string | null;
  deepLinkThreadId: string | null;
  shouldReplaceUrl: boolean;
  scrubbedUrl: string;
} {
  const parsed = parseStartupLocationParams(location);

  let token = parsed.tokenFromUrl;
  if (token) {
    try {
      storage?.setItem(SESSION_TOKEN_STORAGE_KEY, token);
    } catch {
      // 隐私模式或受限环境禁止访问 sessionStorage 时忽略落盘，仅在内存中保留
    }
  } else {
    try {
      token = storage?.getItem(SESSION_TOKEN_STORAGE_KEY)?.trim() || null;
    } catch {
      token = null;
    }
  }

  return {
    token,
    deepLinkThreadId: parsed.threadId,
    shouldReplaceUrl: parsed.hadTokenInUrl,
    scrubbedUrl: parsed.scrubbedUrl,
  };
}

/** 生成用于“Resume in TUI”一键复制的 CLI 恢复命令。 */
export function buildResumeInTuiCommand(threadId: string): string {
  const safeId = threadId.trim();
  return `ollie --thread ${safeId}`;
}

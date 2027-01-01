import type { AgentExecutionMode } from "../ipc/types.ts";
import type { MobileConnectionState } from "./model.ts";

export const PINNED_HOST_KEY = "ollie:mobile:pinnedHost";

export interface StoredPinnedHost {
  host: NonNullable<MobileConnectionState["host"]>;
  endpoints: string[];
}

export const INITIAL_CONN: MobileConnectionState = {
  phase: "unpaired",
  linkReady: false,
  controlReady: false,
  connectionGeneration: 0,
  host: null,
  deviceId: null,
  activeEndpoint: null,
  serverEpoch: null,
  lastCursor: 0,
  latencyMs: null,
  reconnecting: false,
  reconnectAttempt: 0,
  sasCode: null,
  lastError: null,
};

const FORWARD_PHASE_RANK: Partial<Record<MobileConnectionState["phase"], number>> = {
  connecting: 1,
  pairing_pending: 2,
  resyncing: 3,
  ready: 4,
};

/** Monotonic merge preventing stale invoke returns from overwriting newer state events. */
export function mergeConnectionState(
  prev: MobileConnectionState,
  next: MobileConnectionState
): MobileConnectionState {
  if (next.connectionGeneration < prev.connectionGeneration) {
    return prev;
  }
  if (next.connectionGeneration === prev.connectionGeneration) {
    const prevRank = FORWARD_PHASE_RANK[prev.phase];
    const nextRank = FORWARD_PHASE_RANK[next.phase];
    if (prevRank !== undefined && nextRank !== undefined && prevRank >= 3 && nextRank < 3) {
      return prev;
    }
    if (prev.phase === "revoked" && nextRank !== undefined && nextRank < 3) {
      return prev;
    }
  }
  return next;
}

export function loadPinnedHost(): StoredPinnedHost | null {
  try {
    const raw = localStorage.getItem(PINNED_HOST_KEY);
    return raw ? (JSON.parse(raw) as StoredPinnedHost) : null;
  } catch {
    return null;
  }
}

export function savePinnedHost(val: StoredPinnedHost | null) {
  try {
    if (val) localStorage.setItem(PINNED_HOST_KEY, JSON.stringify(val));
    else localStorage.removeItem(PINNED_HOST_KEY);
  } catch {
    // ignore storage limits
  }
}

function formatCodedError(code: string | null, detail: string): string {
  switch (code) {
    case "host_offline":
      return `无法连接桌面端（${detail}）。请确认手机与桌面在同一 Wi-Fi，且桌面已开启「设置 → 远程控制」。`;
    case "invalid_input":
      return `输入或请求参数无效（${detail}）。`;
    case "identity_changed":
      return `桌面公钥认证失败（${detail}），请重新扫码配对。`;
    case "unauthorized":
    case "forbidden":
      return `权限不足或设备授权已变更（${detail}）。`;
    case "mode_elevation_denied":
      return `当前权限模式受限（${detail}）。`;
    case "ssh_disconnected":
      return `SSH 项目在桌面端已断开，请先在桌面重连后再操作。`;
    case "delivery_unknown":
    case "resync_required":
      return `局域网同步中断（${detail}），正在重新拉取最新状态。`;
    case "already_resolved":
      return `该审批或提问已在桌面端处理完成。`;
    default:
      return code && detail ? `[${code}] ${detail}` : detail;
  }
}

export function formatMobileError(err: unknown): string {
  if (err == null) return "未知错误，请稍后重试。";
  if (typeof err === "string") {
    const trimmed = err.trim();
    if (!trimmed) return "请求失败，请重试。";
    const m = trimmed.match(/^\[([a-z_]+)\]\s*(.*)$/i);
    if (m) return formatCodedError(m[1]?.toLowerCase() ?? null, m[2] ?? trimmed);
    return trimmed;
  }
  if (err instanceof Error) {
    const rawMsg = (err.message || String(err)).trim();
    const codeProp =
      "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : null;
    if (codeProp) return formatCodedError(codeProp, rawMsg);
    const m = rawMsg.match(/^\[([a-z_]+)\]\s*(.*)$/i);
    if (m) return formatCodedError(m[1]?.toLowerCase() ?? null, m[2] ?? rawMsg);
    return rawMsg;
  }
  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const inner =
      obj.error && typeof obj.error === "object"
        ? (obj.error as Record<string, unknown>)
        : obj;
    const code = typeof inner.code === "string" ? inner.code : null;
    const msg = typeof inner.message === "string" ? inner.message : null;
    if (code || msg) return formatCodedError(code, msg ?? code ?? "");
  }
  return String(err);
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export const MODE_META: Record<
  AgentExecutionMode,
  { label: string; shortLabel: string; desc: string }
> = {
  plan: {
    label: "仅规划（只读）",
    shortLabel: "仅规划",
    desc: "只读分析与出方案，禁止写入文件或执行命令。",
  },
  supervised: {
    label: "每次确认",
    shortLabel: "每次确认",
    desc: "修改文件或执行命令前均需审批放行。",
  },
  accept_edits: {
    label: "自动编辑",
    shortLabel: "自动编辑",
    desc: "自动放行项目内文件编辑，命令执行仍需确认。",
  },
  auto: {
    label: "自动执行",
    shortLabel: "自动执行",
    desc: "工作区内自动读写与运行命令，并遵循桌面端已开启的工具权限。",
  },
};

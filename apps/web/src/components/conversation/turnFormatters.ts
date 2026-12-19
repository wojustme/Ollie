/**
 * @file 对话回合展示格式化、剪贴板复制与浮层锚定定位工具。
 *
 * 为助手卡片的过程抽屉（`TurnProcessDrawers`）与底栏（`TurnFooterBar`）提供共享纯函数和定位 Hook，
 * 确保耗时、Token 紧凑刻度、上下文占比计算在所有展示入口保持统一口径。
 */
import { useCallback, useLayoutEffect, useState, type RefObject } from "react";

export interface FloatingPosition {
  top: number;
  left: number;
  maxHeight: number;
  side: "top" | "bottom";
}

const VIEWPORT_PADDING = 12;
const SIDE_OFFSET = 8;

/**
 * 将毫秒耗时格式化为中文紧凑表达：
 * - `< 1s` -> `0.4 秒`（最小显示 `0.1 秒`）
 * - `1s ~ <10s` -> `1.8 秒` / `2 秒`（整秒去尾零）
 * - `10s ~ <60s` -> `25 秒`
 * - `>= 60s` -> `1 分 12 秒` / `2 分`
 */
export function formatDurationZh(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = ms / 1000;
  if (totalSec < 1) {
    const tenths = Math.max(0.1, Math.round(totalSec * 10) / 10);
    return `${tenths} 秒`;
  }
  if (totalSec < 10) {
    const rounded = Math.round(totalSec * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} 秒`;
  }
  if (totalSec < 60) {
    return `${Math.round(totalSec)} 秒`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (secs === 60) {
    return `${mins + 1} 分`;
  }
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分`;
}

/**
 * 将 Token 数量格式化为紧凑数值（`<1K` 保留整数，`K`/`M` 最多两位有效小数并去除多余尾零），
 * 例如 `809` -> `"809"`、`99900` -> `"99.9K"`、`100709` -> `"100.71K"`。
 */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(2).replace(/\.?0+$/, "")}K`;
  }
  return String(Math.round(count));
}

/** 根据总 Token 消耗与模型上下文窗口容量计算占比文案（如 `10%`、`<1%`） */
export function formatContextPercent(
  totalTokens: number,
  contextWindow: number | null | undefined,
): string | null {
  if (!contextWindow || contextWindow <= 0 || totalTokens <= 0) return null;
  const ratio = (totalTokens / contextWindow) * 100;
  if (ratio > 0 && ratio < 1) return "<1%";
  return `${Math.min(100, Math.round(ratio))}%`;
}

/** 根据起止 ISO 时间戳推导经过的毫秒数（用于在驱动未回传 `usage.durationMs` 时兜底） */
export function computeElapsedMs(
  startedAt?: string | null,
  completedAt?: string | null,
): number | null {
  if (!startedAt || !completedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return end - start;
}

/** 将单次工具调用的起止时间戳格式化为等宽短耗时标签（`120ms` / `1.4s` / `1m 5s`） */
export function formatActivityElapsed(
  startedAt?: string | null,
  finishedAt?: string | null,
): string | null {
  const ms = computeElapsedMs(startedAt, finishedAt);
  if (ms === null) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/**
 * 跨上下文安全复制文本到剪贴板：
 * 优先调用 `navigator.clipboard.writeText`，在非 HTTPS 或受限 WebView 环境下自动降级为隐藏 `<textarea>` + `execCommand("copy")`。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 浏览器剪贴板 API 不可用时降级到 textarea 方案
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Portal 浮层锚定定位 Hook：
 * 监听窗口缩放与任意滚动容器（capture 阶段），优先向触发器上方弹出并在空间不足时自动翻转至下方，
 * 避免被 `.assistant-message { overflow: hidden }` 裁切或超出视口边界。
 */
export function useAnchoredFloat(
  open: boolean,
  triggerRef: RefObject<HTMLButtonElement | null>,
  panelRef: RefObject<HTMLDivElement | null>,
  estimatedWidth: number,
  estimatedHeight: number,
  align: "start" | "end" = "end",
): FloatingPosition | null {
  const [position, setPosition] = useState<FloatingPosition | null>(null);

  const update = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;

    const rect = triggerEl.getBoundingClientRect();
    const panelEl = panelRef.current;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const spaceAbove = Math.max(0, rect.top - SIDE_OFFSET - VIEWPORT_PADDING);
    const spaceBelow = Math.max(0, vh - rect.bottom - SIDE_OFFSET - VIEWPORT_PADDING);
    const height = panelEl ? panelEl.offsetHeight : estimatedHeight;

    const side: "top" | "bottom" =
      spaceAbove >= height || spaceAbove >= spaceBelow ? "top" : "bottom";
    const availableHeight = side === "top" ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(160, Math.min(460, availableHeight));
    const effectiveHeight = Math.min(height, maxHeight);

    const top =
      side === "top"
        ? Math.max(VIEWPORT_PADDING, rect.top - SIDE_OFFSET - effectiveHeight)
        : Math.min(rect.bottom + SIDE_OFFSET, vh - effectiveHeight - VIEWPORT_PADDING);

    const width = panelEl ? panelEl.offsetWidth : Math.min(estimatedWidth, vw - VIEWPORT_PADDING * 2);
    const preferredLeft = align === "end" ? rect.right - width : rect.left;
    const maxLeft = Math.max(VIEWPORT_PADDING, vw - width - VIEWPORT_PADDING);
    const left = Math.min(Math.max(VIEWPORT_PADDING, preferredLeft), maxLeft);

    setPosition({ top, left, maxHeight, side });
  }, [align, estimatedHeight, estimatedWidth, panelRef, triggerRef]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    update();
    const raf = requestAnimationFrame(update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, update]);

  return position;
}

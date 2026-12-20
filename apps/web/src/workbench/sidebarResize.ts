/**
 * 侧栏拖拽调宽纯函数与本地持久化工具。
 *
 * 职责：
 * - 统一维护侧栏默认宽度、最小/最大边界与主工作区保底宽度；
 * - 随视口宽度动态夹紧侧栏上限，防止窄屏下挤压主内容区；
 * - 读写 `localStorage` 保存用户偏好的侧栏宽度。
 */

export const SIDEBAR_WIDTH_STORAGE_KEY = "ollie:sidebar-width";
export const DEFAULT_SIDEBAR_WIDTH = 280;
export const MIN_SIDEBAR_WIDTH = 220;
export const MAX_SIDEBAR_WIDTH = 520;
export const MIN_MAIN_PANE_WIDTH = 420;

export interface SidebarWidthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * 计算指定视口宽度下允许的侧栏最大宽度（既不超过全局上限，也为右侧主工作区保留保底宽度）。
 */
export function resolveMaxSidebarWidth(viewportWidth?: number | null): number {
  if (typeof viewportWidth !== "number" || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return MAX_SIDEBAR_WIDTH;
  }
  const viewportCap = Math.floor(viewportWidth - MIN_MAIN_PANE_WIDTH);
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, viewportCap));
}

/**
 * 将候选宽度夹紧到 `[MIN_SIDEBAR_WIDTH, resolveMaxSidebarWidth(viewportWidth)]` 整数像素区间。
 */
export function clampSidebarWidth(width: number, viewportWidth?: number | null): number {
  if (!Number.isFinite(width)) {
    return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, viewportWidth);
  }
  const maxWidth = resolveMaxSidebarWidth(viewportWidth);
  return Math.round(Math.min(maxWidth, Math.max(MIN_SIDEBAR_WIDTH, width)));
}

/**
 * 从持久化存储恢复上次拖拽保存的侧栏宽度（异常或缺失时回退默认值并按视口夹紧）。
 */
export function readStoredSidebarWidth(
  storage: SidebarWidthStorage | null | undefined,
  viewportWidth?: number | null,
): number {
  if (!storage) {
    return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, viewportWidth);
  }
  try {
    const raw = storage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) {
      return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, viewportWidth);
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, viewportWidth);
    }
    return clampSidebarWidth(parsed, viewportWidth);
  } catch {
    return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, viewportWidth);
  }
}

/**
 * 将用户调整后的侧栏宽度写入持久化存储（存储不可用时静默忽略）。
 */
export function writeStoredSidebarWidth(
  storage: SidebarWidthStorage | null | undefined,
  width: number,
  viewportWidth?: number | null,
): number {
  const clamped = clampSidebarWidth(width, viewportWidth);
  if (storage) {
    try {
      storage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // 隐私模式或受限 WebView 下忽略持久化异常
    }
  }
  return clamped;
}

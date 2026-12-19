/**
 * `@ollie/web` 前端包入口与桌面壳桥接探测模块。
 *
 * 架构边界：
 * - 同一份 React 前端产物既可作为本地/团队 Web 工作台运行在浏览器中，
 *   也可嵌入 Tauri v2 桌面壳（`apps/desktop`）运行；
 * - 客户端不直接触碰宿主机文件系统、SQLite 或 CLI 进程，仅在检测到
 *   `window.__OLLIE_DESKTOP__` 时按需调用桌面原生能力（目录选择、外部 IDE、托盘、密钥链）。
 */

import type { DesktopBridge } from "@ollie/contracts";

export { OllieClientSyncStore } from "@ollie/client";

declare global {
  interface Window {
    /** 由 Tauri 桌面壳或 `main.tsx` 自动注入的原生能力桥接对象。 */
    __OLLIE_DESKTOP__?: DesktopBridge;
  }
}

/**
 * 运行时探测当前前端是否运行在 Tauri v2 桌面壳内。
 * @returns 桌面环境下返回 `DesktopBridge` 实例；纯 Web 浏览器环境下返回 `null`。
 */
export function detectDesktopBridge(): DesktopBridge | null {
  if (typeof window !== "undefined" && window.__OLLIE_DESKTOP__) {
    return window.__OLLIE_DESKTOP__;
  }
  return null;
}

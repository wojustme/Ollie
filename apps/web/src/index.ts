import type { DesktopBridge } from "@ollie/contracts";

export { OllieClientSyncStore } from "@ollie/client";

declare global {
  interface Window {
    __OLLIE_DESKTOP__?: DesktopBridge;
  }
}

/**
 * Detects whether the shared frontend is running inside the Tauri v2 Desktop Shell
 * or in a standard local/team Web browser.
 */
export function detectDesktopBridge(): DesktopBridge | null {
  if (typeof window !== "undefined" && window.__OLLIE_DESKTOP__) {
    return window.__OLLIE_DESKTOP__;
  }
  return null;
}

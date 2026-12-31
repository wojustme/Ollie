import type { AgentDoctorItem, AppSettings } from "./types.ts";

type Mode = AppSettings["performanceMode"];

export function effectiveMode({ settings, onBattery }: { settings: AppSettings; onBattery: boolean }): Mode {
  return onBattery && settings.performanceMode === "balanced" ? "eco" : settings.performanceMode;
}

// Explicit refresh and opening a model picker remain available in every mode.
// Only the two built-in providers are eligible for speculative CLI launches.
export function modelWarmup(
  mode: Mode, foreground: boolean, items: AgentDoctorItem[], overrides: AppSettings["agentOverrides"]
) {
  if (mode !== "performance" || !foreground) return [];
  return ["codex", "antigravity"].filter((id) =>
    overrides?.[id]?.enabled !== false &&
    items.some((item) => item.agentId === id && item.installed && !item.custom)
  );
}

export function patchBudget(mode: Mode, foreground: boolean) {
  if (!foreground) return { files: 0, preload: false };
  if (mode === "eco") return { files: 2, preload: false };
  return { files: 8, preload: mode === "performance" };
}

export function foreground() {
  return !document.hidden && document.hasFocus();
}

export function watchFocus(callback: () => void) {
  window.addEventListener("focus", callback);
  window.addEventListener("blur", callback);
  document.addEventListener("visibilitychange", callback);
  return () => {
    window.removeEventListener("focus", callback);
    window.removeEventListener("blur", callback);
    document.removeEventListener("visibilitychange", callback);
  };
}

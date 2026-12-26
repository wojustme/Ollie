import { useEffect, useSyncExternalStore } from "react";
import { effectiveMode, foreground, modelWarmup, watchFocus } from "./ipc/performance";
import { getState, storeActions, useStoreSelector } from "./ipc/store";
import { clearMarkdownCache } from "./utils/markdown";

export function useForeground() {
  return useSyncExternalStore(watchFocus, foreground);
}

export function usePerformance() {
  const mode = useStoreSelector(effectiveMode);
  const arch = useStoreSelector((s) => s.arch);
  const active = useForeground();
  // Use a primitive selector. A model response also updates doctorItems
  // and must not restart the warmup sequence.
  const warmup = useStoreSelector((s) =>
    modelWarmup(s.settings.performanceMode, active, s.doctorItems, s.settings.agentOverrides).join(",")
  );

  useEffect(() => {
    document.documentElement.dataset.arch = arch;
  }, [arch]);

  useEffect(() => {
    document.documentElement.dataset.performance = mode;
    document.documentElement.toggleAttribute("data-background", !active);
    if (active) return;
    // Ignore brief focus changes, e.g. opening a native file chooser.
    const timer = window.setTimeout(() => {
      clearMarkdownCache();
      storeActions.releaseInactiveHistory();
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [mode, active]);

  useEffect(() => {
    if (!warmup) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      // Serialize launches and share the existing model TTL and in-flight
      // request with the configuration panel. Never issue a prompt here.
      for (const id of warmup.split(",")) {
        const { settings, doctorItems } = getState();
        if (cancelled || !foreground() || settings.performanceMode !== "performance") return;
        if (modelWarmup(settings.performanceMode, true, doctorItems, settings.agentOverrides).includes(id)) {
          await storeActions.refreshAgentModels(id);
        }
      }
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [warmup]);
}

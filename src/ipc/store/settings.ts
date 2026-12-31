import type {
  AppSettings,
  KeepAwakeMode
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage } from './shared';

/** Per-store settings state and effects; no import of the public store singleton. */
export function createSettings(ctx: Pick<StoreContext, "api" | "pushToast" | "setState" | "state">) {
  let settingsWrite: Promise<boolean> | null = null;

  async function saveSettings(patch: Partial<AppSettings>): Promise<boolean> {
    const previous = ctx.state.settings;
    const next = { ...previous, ...patch };
    // Renaming or removing a server unmounts its editor. Keep the old list
    // and its drafts until the backend accepts the change.
    if (patch.mcpServers === undefined) {
      ctx.setState((prev) => ({ ...prev, settings: next }));
    }
    try {
      const saved = await ctx.api.updateSettings(next);
      ctx.setState((prev) => ({ ...prev, settings: saved }));
      return true;
    } catch (err) {
      ctx.setState((prev) => prev.settings === next ? { ...prev, settings: previous } : prev);
      ctx.pushToast(`Failed to save settings: ${errorMessage(err)}`, "error");
      return false;
    }
  }

  return {
    actions: {
      async updateSettings(patch: Partial<AppSettings>) {
        // IPC replaces the entire settings object. Merge each patch only after
        // earlier saves finish so a quick toggle cannot undo a pending MCP edit.
        const save = () => saveSettings(patch);
        const task = settingsWrite ? settingsWrite.then(save) : save();
        settingsWrite = task;
        try {
          return await task;
        } finally {
          if (settingsWrite === task) settingsWrite = null;
        }
      },

      async setKeepAwake(mode: KeepAwakeMode) {
        try {
          const res = await ctx.api.setKeepAwakeMode(mode);
          ctx.setState((prev) => ({
            ...prev,
            keepAwakeActive: res.active,
            settings: { ...prev.settings, keepAwakeMode: res.mode },
          }));
        } catch (err) {
          ctx.pushToast(`Keep-awake error: ${errorMessage(err)}`, "error");
        }
      }
    },
  };
}

import type { StoreContext } from './ports';
import type { ToastAction, ToastItem } from './state';

/** Per-store notifications state and effects; no import of the public store singleton. */
export function createNotifications(ctx: Pick<StoreContext, "isDisposed" | "setState">) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  function pushToast(
    message: string,
    level: ToastItem["level"] = "info",
    action?: ToastAction,
    durationMs = action ? 6000 : 4200,
    placement?: ToastItem["placement"]
  ) {
    if (ctx.isDisposed()) return;
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    ctx.setState((prev) => ({
      ...prev,
      toasts: [...prev.toasts.slice(-3), { id, level, message, action, placement }],
    }));
    const timer = globalThis.setTimeout(() => {
      timers.delete(timer);
      dismissToast(id);
    }, durationMs);
    timers.add(timer);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof (timer as { unref?: unknown; }).unref === "function"
    ) {
      (timer as { unref: () => void; }).unref();
    }
  }

  function dismissToast(id: string) {
    ctx.setState((prev) => ({
      ...prev,
      toasts: prev.toasts.filter((t) => t.id !== id),
    }));
  }

  return {
    dispose() { for (const timer of timers) clearTimeout(timer); timers.clear(); },
    pushToast, dismissToast,
    actions: {

    },
  };
}

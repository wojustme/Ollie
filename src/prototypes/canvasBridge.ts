import { useSyncExternalStore } from "react";
import type { PrototypeSummary } from "../ipc/generated";

export type PrototypeCanvasStatus = {
  threadId: string | null;
  count: number;
  latestVersion: number;
  latestTitle: string;
  open: boolean;
};

const EMPTY_STATUS: PrototypeCanvasStatus = {
  threadId: null,
  count: 0,
  latestVersion: 0,
  latestTitle: "",
  open: false,
};

type ToggleRequest = {
  threadId?: string | null;
  open?: boolean;
  item?: PrototypeSummary;
};

const MAX_STATUS_THREADS = 128;
const statusByThread = new Map<string, PrototypeCanvasStatus>();
const statusListeners = new Set<() => void>();
const toggleListeners = new Set<(req: ToggleRequest) => void>();
let pendingOpen: { threadId: string; item?: PrototypeSummary } | null = null;

function notifyStatus() {
  for (const fn of statusListeners) fn();
}

export function publishPrototypeCanvasStatus(status: PrototypeCanvasStatus) {
  if (!status.threadId) return;
  const prev = statusByThread.get(status.threadId);
  if (
    prev &&
    prev.count === status.count &&
    prev.latestVersion === status.latestVersion &&
    prev.latestTitle === status.latestTitle &&
    prev.open === status.open
  ) {
    // Refresh LRU position without notifying listeners when unchanged.
    statusByThread.delete(status.threadId);
    statusByThread.set(status.threadId, prev);
    return;
  }
  statusByThread.delete(status.threadId);
  statusByThread.set(status.threadId, status);
  while (statusByThread.size > MAX_STATUS_THREADS) {
    const oldest = statusByThread.keys().next().value;
    if (oldest === undefined) break;
    statusByThread.delete(oldest);
  }
  notifyStatus();
}

export function forgetPrototypeCanvasStatus(threadId: string) {
  const deleted = statusByThread.delete(threadId);
  if (pendingOpen?.threadId === threadId) pendingOpen = null;
  if (deleted) notifyStatus();
}

export function getPrototypeCanvasStatus(threadId: string | null): PrototypeCanvasStatus {
  if (!threadId) return EMPTY_STATUS;
  return statusByThread.get(threadId) ?? EMPTY_STATUS;
}

export function usePrototypeCanvasStatus(threadId: string | null): PrototypeCanvasStatus {
  return useSyncExternalStore(
    listener => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    () => getPrototypeCanvasStatus(threadId),
    () => EMPTY_STATUS,
  );
}

export function requestPrototypeCanvasToggle(threadId: string | null, open?: boolean) {
  if (!threadId) return;
  if (toggleListeners.size === 0) {
    if (open !== false) pendingOpen = { threadId };
    return;
  }
  for (const fn of toggleListeners) fn({ threadId, open });
}

export function requestPrototypeCanvasOpen(threadId: string, item?: PrototypeSummary) {
  pendingOpen = { threadId, item };
  for (const fn of toggleListeners) fn({ threadId, open: true, item });
}

export function consumePendingPrototypeCanvasOpen(threadId: string): { item?: PrototypeSummary } | null {
  if (pendingOpen && pendingOpen.threadId === threadId) {
    const req = pendingOpen;
    pendingOpen = null;
    return { item: req.item };
  }
  return null;
}

export function subscribePrototypeCanvasToggle(listener: (req: ToggleRequest) => void) {
  toggleListeners.add(listener);
  return () => { toggleListeners.delete(listener); };
}

import type { ThreadRecord } from "../ipc/types";

export type GroupSelectionState = "none" | "partial" | "all";

export function pruneSelection(
  selected: ReadonlySet<string>,
  existingIds: ReadonlySet<string>
): Set<string> {
  const next = new Set<string>();
  for (const id of selected) {
    if (existingIds.has(id)) next.add(id);
  }
  return next;
}

export function toggleThreadSelection(
  selected: ReadonlySet<string>,
  threadId: string,
  visibleOrder: readonly string[],
  anchorId: string | null,
  shiftKey: boolean
): { next: Set<string>; anchor: string } {
  const next = new Set(selected);
  if (shiftKey && anchorId) {
    const startIdx = visibleOrder.indexOf(anchorId);
    const endIdx = visibleOrder.indexOf(threadId);
    if (startIdx >= 0 && endIdx >= 0) {
      const low = Math.min(startIdx, endIdx);
      const high = Math.max(startIdx, endIdx);
      const shouldSelect = selected.has(anchorId);
      for (let i = low; i <= high; i++) {
        const id = visibleOrder[i]!;
        if (shouldSelect) next.add(id);
        else next.delete(id);
      }
      return { next, anchor: anchorId };
    }
  }

  if (next.has(threadId)) next.delete(threadId);
  else next.add(threadId);
  return { next, anchor: threadId };
}

export function getGroupSelectionState(
  selected: ReadonlySet<string>,
  groupIds: readonly string[]
): GroupSelectionState {
  if (groupIds.length === 0) return "none";
  let count = 0;
  for (const id of groupIds) {
    if (selected.has(id)) count++;
  }
  if (count === 0) return "none";
  if (count === groupIds.length) return "all";
  return "partial";
}

export function toggleGroupSelection(
  selected: ReadonlySet<string>,
  groupIds: readonly string[]
): Set<string> {
  const next = new Set(selected);
  if (groupIds.length === 0) return next;
  const allSelected = groupIds.every((id) => next.has(id));
  for (const id of groupIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function getBatchArchiveAction(
  selectedThreads: readonly Pick<ThreadRecord, "threadId" | "archived">[]
): { targetArchived: boolean; affectedIds: string[] } {
  if (selectedThreads.length === 0) {
    return { targetArchived: true, affectedIds: [] };
  }
  if (selectedThreads.every((th) => th.archived)) {
    return {
      targetArchived: false,
      affectedIds: selectedThreads.map((th) => th.threadId),
    };
  }
  return {
    targetArchived: true,
    affectedIds: selectedThreads
      .filter((th) => !th.archived)
      .map((th) => th.threadId),
  };
}

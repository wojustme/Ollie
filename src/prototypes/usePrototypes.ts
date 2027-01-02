import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PrototypeSummary, TurnRecord } from "../ipc/generated";
import { listPrototypes } from "../ipc/commands";
import { errorMessage } from "../ipc/errors";
import { useStoreSelector } from "../ipc/store";
import { prototypeRefreshKey, type PrototypeTarget } from "./model";

const EMPTY: PrototypeSummary[] = [];
const EMPTY_TARGETS: PrototypeTarget[] = [];
const MAX_TARGETS = 5;

type Catalog = {
  threadId: string | null;
  items: PrototypeSummary[];
  error: string | null;
  panel: PrototypeSummary | null;
  targets: PrototypeTarget[];
};

function matches(a: PrototypeSummary, b: PrototypeSummary) {
  return a.threadId === b.threadId && a.prototypeId === b.prototypeId && a.version === b.version &&
    a.turnId === b.turnId && a.createdAt === b.createdAt;
}

export function usePrototypes(threadId: string | null, turns: readonly TurnRecord[]) {
  const [snapshot, setSnapshot] = useState<Catalog>({
    threadId: null, items: EMPTY, error: null, panel: null, targets: EMPTY_TARGETS,
  });
  const [retry, setRetry] = useState(0);
  const liveRev = useStoreSelector(s => (threadId ? s.prototypeRevisionByThread[threadId] ?? 0 : 0));
  const refreshKeyRef = useRef<{ turns: readonly TurnRecord[]; key: string } | null>(null);
  const key = useMemo(() => {
    const prev = refreshKeyRef.current;
    if (prev) {
      if (prev.turns === turns) return prev.key;
      const len = turns.length;
      if (len > 0 && prev.turns.length === len) {
        const prevLast = prev.turns[len - 1]!;
        const nextLast = turns[len - 1]!;
        if (
          prevLast.turnId === nextLast.turnId &&
          prevLast.status === nextLast.status &&
          prevLast.toolCalls === nextLast.toolCalls
        ) {
          let prefixSame = true;
          for (let i = 0; i < len - 1; i++) {
            if (prev.turns[i] !== turns[i]) {
              prefixSame = false;
              break;
            }
          }
          if (prefixSame) {
            refreshKeyRef.current = { turns, key: prev.key };
            return prev.key;
          }
        }
      }
    }
    const nextKey = prototypeRefreshKey(turns);
    refreshKeyRef.current = { turns, key: nextKey };
    return nextKey;
  }, [turns]);
  const lastTurn = turns.at(-1)?.turnId;
  useEffect(() => {
    if (!threadId) {
      setSnapshot({ threadId: null, items: EMPTY, error: null, panel: null, targets: EMPTY_TARGETS });
      return;
    }
    let current = true;
    void listPrototypes(threadId).then(
      items => {
        if (!current) return;
        setSnapshot(previous => {
          const same = previous.threadId === threadId;
          const prior = same ? previous.items : EMPTY;
          // Opening a historical thread must never auto-open and run the iframe.
          // Only a new publication at the live edge (or an explicit restore) opens the pane.
          const fresh = items.filter(item => same && (item.turnId === lastTurn || !!item.restoredFrom) &&
            !prior.some(old => matches(old, item))).at(-1);
          const kept = same && previous.panel ? items.find(i => matches(i, previous.panel!)) ?? null : null;
          const targets = !fresh && kept
            ? previous.targets.map(t => ({ ...t, item: kept }))
            : EMPTY_TARGETS;
          return { threadId, items, error: null, panel: fresh ?? kept, targets };
        });
      },
      error => {
        if (current) setSnapshot(previous => ({
          threadId,
          items: previous.threadId === threadId ? previous.items : EMPTY,
          error: errorMessage(error),
          panel: null,
          targets: EMPTY_TARGETS,
        }));
      },
    );
    return () => { current = false; };
  }, [threadId, key, liveRev, lastTurn, retry]);

  const open = useCallback((panel: PrototypeSummary | null) => {
    setSnapshot(prev => prev.threadId !== threadId || (panel && panel.threadId !== threadId) ? prev
      : { ...prev, panel, targets: EMPTY_TARGETS });
  }, [threadId]);

  const select = useCallback((target: PrototypeTarget | null) => {
    setSnapshot(prev => prev.threadId !== threadId || (target && (!prev.panel || !matches(prev.panel, target.item))) ? prev
      : { ...prev, targets: target ? [target] : EMPTY_TARGETS });
  }, [threadId]);

  const setTargets = useCallback((next: PrototypeTarget[]) => {
    setSnapshot(prev => {
      if (prev.threadId !== threadId) return prev;
      if (!next.length) return { ...prev, targets: EMPTY_TARGETS };
      const panel = prev.panel;
      if (!panel) return prev;
      const valid: PrototypeTarget[] = [];
      for (const t of next) {
        if (valid.length >= MAX_TARGETS) break;
        if (!matches(panel, t.item)) continue;
        if (valid.length > 0 && valid[0]!.device !== t.device) continue;
        if (!valid.some(existing => existing.selector === t.selector)) valid.push(t);
      }
      return { ...prev, targets: valid.length ? valid : EMPTY_TARGETS };
    });
  }, [threadId]);

  const addTarget = useCallback((target: PrototypeTarget) => {
    setSnapshot(prev => {
      if (prev.threadId !== threadId || !prev.panel || !matches(prev.panel, target.item)) return prev;
      if (prev.targets.length > 0 && prev.targets[0]!.device !== target.device) {
        return { ...prev, targets: [target] };
      }
      const idx = prev.targets.findIndex(t => t.selector === target.selector);
      if (idx >= 0) {
        const updated = [...prev.targets];
        updated[idx] = target;
        return { ...prev, targets: updated };
      }
      if (prev.targets.length >= MAX_TARGETS) return prev;
      return { ...prev, targets: [...prev.targets, target] };
    });
  }, [threadId]);

  const removeTarget = useCallback((selectorOrIndex: string | number) => {
    setSnapshot(prev => {
      if (prev.threadId !== threadId || !prev.targets.length) return prev;
      const next = typeof selectorOrIndex === "number"
        ? prev.targets.filter((_, i) => i !== selectorOrIndex)
        : prev.targets.filter(t => t.selector !== selectorOrIndex);
      return { ...prev, targets: next.length ? next : EMPTY_TARGETS };
    });
  }, [threadId]);

  const clearTargets = useCallback(() => {
    setSnapshot(prev => prev.threadId !== threadId || !prev.targets.length ? prev
      : { ...prev, targets: EMPTY_TARGETS });
  }, [threadId]);

  const reload = useCallback(() => setRetry(n => n + 1), []);

  const same = snapshot.threadId === threadId;
  const items = same ? snapshot.items : EMPTY;
  const targets = same ? snapshot.targets : EMPTY_TARGETS;

  const latestByPrototype = useMemo(() => {
    const byId = new Map<string, PrototypeSummary>();
    for (const item of items) {
      const prior = byId.get(item.prototypeId);
      if (!prior || item.version > prior.version) byId.set(item.prototypeId, item);
    }
    return [...byId.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.version - a.version
    );
  }, [items]);

  const latestItem = latestByPrototype[0] ?? null;

  const error = same ? snapshot.error : null;
  const panel = same ? snapshot.panel : null;
  const target = targets[0] ?? null;

  return useMemo(() => ({
    items,
    error,
    panel,
    target,
    targets,
    latestByPrototype,
    latestItem,
    open,
    select,
    setTargets,
    addTarget,
    removeTarget,
    clearTargets,
    reload,
  }), [
    items,
    error,
    panel,
    target,
    targets,
    latestByPrototype,
    latestItem,
    open,
    select,
    setTargets,
    addTarget,
    removeTarget,
    clearTargets,
    reload,
  ]);
}

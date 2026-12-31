import { MAX_CACHED_THREADS, mergeLatestPage, mergeTurnPage, PAGE_SIZE, seekPage } from "../history";
import type { StoreContext } from './ports';
import { errorMessage } from './shared';
import type { OllieState } from './state';

/** Per-store history state and effects; no import of the public store singleton. */
export function createHistory(ctx: Pick<StoreContext, "actions" | "api" | "pushToast" | "setState" | "state">) {
  const recentlyViewed = new Set<string>();

  const pageRequests = new Map<string, Map<number, Promise<boolean>>>();

  const diffRequests = new Map<string, symbol>();

  function touchThread(threadId: string) {
    recentlyViewed.delete(threadId);
    recentlyViewed.add(threadId);
  }

  function trimTurnCache(next: OllieState, limit = MAX_CACHED_THREADS): OllieState {
    const ids = Object.keys(next.turnsByThread);
    if (ids.length <= limit) return next;
    const keep = new Set([next.activeThreadId]);
    if (next.activeTab === "arena") {
      keep.add(next.arenaLeftThreadId);
      keep.add(next.arenaRightThreadId);
    }
    const turnsByThread = { ...next.turnsByThread };
    const loadedTurnThreads = { ...next.loadedTurnThreads };
    let count = ids.length;
    for (const id of new Set([...recentlyViewed, ...ids])) {
      if (count <= limit) break;
      const turns = turnsByThread[id];
      if (!turns || keep.has(id) || next.messageQueues[id]?.paused === false || next.turnSaveFailures[id]) continue;
      const latest = turns.at(-1);
      if (latest?.status === "running" || latest?.status === "pending") continue;
      delete turnsByThread[id];
      delete loadedTurnThreads[id];
      recentlyViewed.delete(id);
      pageRequests.delete(id);
      count--;
    }
    return { ...next, turnsByThread, loadedTurnThreads };
  }

  function requestPage(threadId: string, beforeSeq: number | null, force = false, limit = PAGE_SIZE) {
    if (force) pageRequests.delete(threadId);
    const requests = pageRequests.get(threadId) ?? new Map<number, Promise<boolean>>();
    pageRequests.set(threadId, requests);
    // A short seek and a full page may share the same upper bound.
    const requestId = (beforeSeq ?? 0) * (limit === PAGE_SIZE ? 1 : -1);
    const existing = requests.get(requestId);
    if (existing) return existing;
    const atRequest = new Map((ctx.state.turnsByThread[threadId] ?? []).map((turn) => [turn.turnId, turn]));
    const epoch = ctx.state.threads.find((thread) => thread.threadId === threadId)?.historyEpoch;
    const task = ctx.api.listTurnsPage(threadId, beforeSeq, limit)
      .then((page) => {
        // A revert, deletion or eviction invalidates all older replies.
        if (pageRequests.get(threadId) !== requests) return false;
        if (ctx.state.threads.find((thread) => thread.threadId === threadId)?.historyEpoch !== epoch) return false;
        ctx.setState((prev) => {
          const current = prev.turnsByThread[threadId] ?? [];
          const merged = beforeSeq == null
            ? mergeLatestPage(current, page, force)
            : mergeTurnPage(current, page, beforeSeq - 1);
          // Force replaces the old snapshot, not events received since the
          // request began. Preserve completed turns, deltas and newly started
          // successors even when the SQLite reply predates them.
          const bySeq = new Map(merged.map((turn) => [turn.seq, turn]));
          for (const turn of current) {
            if (atRequest.get(turn.turnId) !== turn) bySeq.set(turn.seq, turn);
          }
          const turns = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
          return {
            ...prev,
            turnsByThread: { ...prev.turnsByThread, [threadId]: turns },
            loadedTurnThreads: { ...prev.loadedTurnThreads, [threadId]: true },
          };
        });
        return true;
      })
      .catch((err) => {
        if (pageRequests.get(threadId) === requests) {
          if (beforeSeq == null) {
            ctx.setState((prev) => ({
              ...prev,
              loadedTurnThreads: { ...prev.loadedTurnThreads, [threadId]: false },
            }));
          }
          ctx.pushToast(`Failed to load turns: ${errorMessage(err)}`, "error");
        }
        return false;
      })
      .finally(() => {
        requests.delete(requestId);
        if (!requests.size && pageRequests.get(threadId) === requests) pageRequests.delete(threadId);
      });
    requests.set(requestId, task);
    return task;
  }

  return {
    dispose() { pageRequests.clear(); diffRequests.clear(); recentlyViewed.clear(); },
    invalidateDiffCount: (id: string) => { diffRequests.delete(id); },
    invalidateTurnPages: (id: string) => { pageRequests.delete(id); },
    forgetViewedThread: (id: string) => { recentlyViewed.delete(id); },
    touchThread, trimTurnCache, requestPage,
    actions: {
      async loadTurns(threadId: string, force = false) {
        touchThread(threadId);
        if (!force && ctx.state.loadedTurnThreads[threadId]) return true;
        return requestPage(threadId, null, force);
      },

      releaseInactiveHistory() {
        ctx.setState((prev) => trimTurnCache(prev, 0));
      },

      async loadTurnAt(threadId: string, seq: number, jump = false) {
        const turns = ctx.state.turnsByThread[threadId];
        if (turns?.some((turn) => turn.seq === seq)) return true;
        const { before, limit } = jump ? seekPage(seq) : {
          before: Math.ceil(seq / PAGE_SIZE) * PAGE_SIZE + 1, limit: PAGE_SIZE,
        };
        await requestPage(threadId, before, false, limit);
        return ctx.state.turnsByThread[threadId]?.some((turn) => turn.seq === seq) ?? false;
      },

      async refreshDiffCount(threadId: string, afterTurnSeq: number | null = null) {
        const thread = ctx.state.threads.find((th) => th.threadId === threadId);
        const ssh = ctx.state.projects.find((p) => p.projectId === thread?.projectId)?.ssh;
        if (ssh && (!thread?.worktreePath || !ctx.state.connectedSsh.has(ssh.identity))) return;
        if (thread && thread.projectId === null) {
          ctx.actions.setDiffCount(threadId, 0);
          return;
        }
        if (afterTurnSeq == null && diffRequests.has(threadId)) return;
        const id = Symbol();
        diffRequests.set(threadId, id);
        try {
          const count = await ctx.api.getThreadDiffCount(threadId, afterTurnSeq);
          if (diffRequests.get(threadId) !== id) return;
          ctx.actions.setDiffCount(threadId, count);
        } catch {
          // ignore diff count failures on non-git repos
        } finally {
          if (diffRequests.get(threadId) === id) diffRequests.delete(threadId);
        }
      },

      setDiffCount(threadId: string, count: number, stats?: { additions: number; deletions: number; }) {
        diffRequests.delete(threadId);
        ctx.setState((prev) => {
          const prior = prev.diffStatsByThread[threadId];
          if (prev.diffCountByThread[threadId] === count && prior?.additions === stats?.additions &&
            prior?.deletions === stats?.deletions) return prev;
          const diffStatsByThread = { ...prev.diffStatsByThread };
          if (stats && count) diffStatsByThread[threadId] = stats;
          else delete diffStatsByThread[threadId];
          return {
            ...prev, diffStatsByThread,
            diffCountByThread: { ...prev.diffCountByThread, [threadId]: count },
          };
        });
      }
    },
  };
}

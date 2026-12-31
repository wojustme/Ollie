import type { ThreadTrajectoryPage, TurnRecord } from "../../ipc/types";

export const TRAJECTORY_PAGE_SIZE = 40;

export function mergeTrajectoryPage(previous: ThreadTrajectoryPage | null, next: ThreadTrajectoryPage): ThreadTrajectoryPage {
  if (!previous || previous.threadId !== next.threadId || previous.historyEpoch !== next.historyEpoch) return next;
  const byId = new Map(previous.turns.map((turn) => [turn.turnId, turn]));
  return {
    ...next,
    turns: next.turns.map((turn) => {
      const old = byId.get(turn.turnId);
      return old && JSON.stringify(old) === JSON.stringify(turn) ? old : turn;
    }),
  };
}

export function turnsInTrajectoryPage(
  page: ThreadTrajectoryPage | null, turns: readonly TurnRecord[], latest: boolean, filtered = false,
): readonly TurnRecord[] {
  if (filtered) {
    const ids = new Set(page?.turns.map((turn) => turn.turnId));
    return turns.filter((turn) => ids.has(turn.turnId));
  }
  if (!page?.turns.length) return turns.filter((turn) => turn.status === "running" || turn.status === "pending");
  const first = page.turns[0]!.seq;
  const last = page.turns.at(-1)!.seq;
  return turns.filter((turn) => turn.seq >= first && (latest || turn.seq <= last));
}

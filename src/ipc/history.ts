import type { TurnRecord } from "./types.ts";

export const PAGE_SIZE = 40;
export const MAX_CACHED_THREADS = 4;
// A random jump only needs the target and its visible neighbours. Keep
// the regular 40-turn page for startup and continued sequential scrolling.
export function seekPage(seq: number) {
  const limit = 12;
  return { before: Math.max(limit, seq + 7) + 1, limit };
}

// Turn sequence numbers start at one. Keep the current tail for in-flight
// updates, and a bounded, independently replaceable window for scroll/search.
export function mergeTurnPage(
  current: TurnRecord[],
  page: TurnRecord[],
  focusSeq: number
): TurnRecord[] {
  const bySeq = new Map(page.map((turn) => [turn.seq, turn]));
  // A stream may already have advanced beyond what the SQLite read captured.
  for (const turn of current) bySeq.set(turn.seq, turn);
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const tail = sorted.at(-1)?.seq ?? 0;
  if (sorted.length <= 4 * PAGE_SIZE) return sorted;
  return sorted.filter((turn) =>
    turn.seq > tail - PAGE_SIZE ||
    (turn.seq > focusSeq - PAGE_SIZE * 2 && turn.seq <= focusSeq + PAGE_SIZE)
  );
}

// An older page may be in flight when a turn completes or a new one starts.
export function mergeLatestPage(
  current: TurnRecord[],
  page: TurnRecord[],
  force: boolean
): TurnRecord[] {
  if (force || !current.length) return page;
  const bySeq = new Map(page.map((turn) => [turn.seq, turn]));
  for (const turn of current) {
    const saved = bySeq.get(turn.seq);
    if (!saved || saved.status === "running" || saved.status === "pending") {
      bySeq.set(turn.seq, turn);
    }
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

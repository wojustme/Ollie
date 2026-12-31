import type { ProjectRecord, ThreadRecord, TurnRecord } from "./types.ts";

export type PendingTurn =
  | { kind: "message" }
  | { kind: "review"; turnSeq: number; agentId: string };

export function isThreadRunning(thread: ThreadRecord, last: TurnRecord | undefined) {
  return thread.status === "running" || thread.status === "awaiting_approval" ||
    thread.status === "awaiting_question" || last?.status === "running" || last?.status === "pending";
}

export function reviewerFor(author: string) {
  if (author === "codex") return "antigravity";
  if (author === "antigravity") return "codex";
  return null;
}

export function reviewerForTurn(turn: TurnRecord) {
  if (turn.status !== "completed" || turn.reviewOfSeq != null) return null;
  return reviewerFor(turn.agentId);
}

export function shouldShowContextTag(turn: TurnRecord) {
  if (turn.reviewOfSeq != null) return false;
  if (turn.contextMode === "native_resume") return true;
  // Fresh sessions also use replay internally, even with no history to pass on.
  return !!turn.handoffFromAgentId && turn.handoffFromAgentId !== turn.agentId;
}

// Match OllieStore::handoff_from_agent. A read-only review runs outside the
// reviewer's writing session and cannot acknowledge the handoff on its behalf.
export function handoffFrom(turns: readonly TurnRecord[] | undefined, recipient: string) {
  if (!turns) return null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.status !== "completed") continue;
    if (turn.agentId !== recipient) return turn.agentId;
    if (turn.reviewOfSeq == null) return null;
  }
  return null;
}

// Copied history has no snapshot refs except at the fork point. A linked
// checkout needs both refs to fork. Shared and unborn repositories can still
// fork in place. For a review, files come from the latest preceding writer,
// which can differ from the turn the user asked to review.
export function historyActions(
  turn: TurnRecord,
  turns: readonly TurnRecord[],
  project: ProjectRecord | undefined,
  worktreePath: string | null
) {
  const canRevert = turn.reviewOfSeq == null &&
    (!!turn.postSnapshotRef || (!project?.isGitRepo && !worktreePath));
  if (!project?.isGitRepo || project.worktreePolicy !== "isolated_worktree" || !worktreePath) {
    return { canRevert, canFork: true };
  }
  let writer = turn;
  if (turn.reviewOfSeq != null) {
    let expected = turn.seq - 1;
    for (let i = turns.length - 1; i >= 0; i--) {
      const prev = turns[i]!;
      if (prev.seq >= turn.seq) continue;
      if (prev.seq !== expected) break;
      if (prev.reviewOfSeq == null) {
        writer = prev;
        break;
      }
      expected--;
    }
  }
  // At a page boundary the writer might not be cached. Let the engine verify it.
  const canFork = writer.reviewOfSeq != null || !!(writer.preSnapshotRef && writer.postSnapshotRef);
  return { canRevert, canFork };
}

// A queued review is announced just before the author finishes. A late
// completion or rejection from another request must leave that job intact.
export function clearPreparing(
  jobs: Record<string, PendingTurn>,
  threadId: string,
  expected: PendingTurn | undefined
) {
  if (!expected || jobs[threadId] !== expected) return jobs;
  const next = { ...jobs };
  delete next[threadId];
  return next;
}

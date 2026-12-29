import type { ApprovalRequest, QuestionRequest, ToolCallRecord, TurnRecord, WorktreeDiffResponse } from "../ipc/types";

export function turnWaitState(
  turn: Pick<TurnRecord, "threadId" | "turnId" | "status">,
  approvals: readonly ApprovalRequest[],
  questions: readonly QuestionRequest[]
) {
  if (turn.status !== "running" && turn.status !== "pending") return null;
  const pending = (item: ApprovalRequest | QuestionRequest) =>
    item.status === "pending" && item.threadId === turn.threadId && item.turnId === turn.turnId;
  const approval = approvals.some(pending);
  const question = questions.some(pending);
  return approval && question ? "both" : approval ? "approval" : question ? "question" : null;
}

export function turnWaitLabel(state: ReturnType<typeof turnWaitState>, locale: string) {
  const zh = locale === "zh-CN";
  switch (state) {
    case "both": return zh ? "待审批与回答" : "Approval & input needed";
    case "approval": return zh ? "待审批" : "Awaiting approval";
    case "question": return zh ? "待回答" : "Awaiting answer";
    default: return null;
  }
}

// Keep active calls and the latest example of each outcome counted in the header.
export function timelineToolRows(
  calls: ToolCallRecord[],
  live: boolean,
  showAll: boolean,
  limit = 5
) {
  if (showAll || calls.length <= limit) return calls;
  let lastFailure = -1;
  let lastDenial = -1;
  for (let i = calls.length - 1; i >= 0; i--) {
    const status = calls[i]?.status;
    if (status === "failed" && lastFailure < 0) lastFailure = i;
    if (status === "denied" && lastDenial < 0) lastDenial = i;
    if (lastFailure >= 0 && lastDenial >= 0) break;
  }
  return calls.filter((call, i) =>
    i >= calls.length - limit || i === lastFailure || i === lastDenial || (live && call.status === "running")
  );
}

// Only retain the small slice displayed in history. A single snapshot may
// contain thousands of files. The Diff pane fetches the full list on demand.
export function timelineChanges(diff: WorktreeDiffResponse) {
  return {
    count: diff.files.length,
    additions: diff.totalAdditions,
    deletions: diff.totalDeletions,
    files: diff.files.slice(0, 5).map(({ path, additions, deletions }) => ({ path, additions, deletions })),
  };
}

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

// Bound mounted tool rows while streaming. Keep every active call and the
// most recent failure visible even if newer parallel operations finished.
export function timelineToolRows(
  calls: ToolCallRecord[],
  live: boolean,
  showAll: boolean,
  limit = 5
) {
  if (showAll || calls.length <= limit) return calls;
  let lastProblem = -1;
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i]?.status === "failed" || calls[i]?.status === "denied") {
      lastProblem = i;
      break;
    }
  }
  return calls.filter((call, i) =>
    i >= calls.length - limit || i === lastProblem || (live && call.status === "running")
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

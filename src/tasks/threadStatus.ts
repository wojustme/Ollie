import type { ThreadRecord } from "../ipc/types";
import type { PendingTurn } from "../ipc/collaboration";

export function pendingByThread(items: { threadId: string; status: string }[]) {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.status === "pending") counts.set(item.threadId, (counts.get(item.threadId) ?? 0) + 1);
  }
  return counts;
}

export function threadStatus(
  thread: Pick<ThreadRecord, "status" | "threadId">,
  approvals: Map<string, number>,
  questions: Map<string, number>,
  preparing: PendingTurn | undefined,
  paused: boolean,
  zh: boolean,
) {
  const { threadId, status } = thread;
  const a = approvals.get(threadId) ?? Number(status === "awaiting_approval");
  const q = questions.get(threadId) ?? Number(status === "awaiting_question");
  if (a || q) return {
    kind: "waiting",
    label: [a && (zh ? "待审批 " : "Approvals ") + a, q && (zh ? "待回答 " : "Questions ") + q]
      .filter(Boolean).join(" · "),
    attention: true, running: status === "running" || !!preparing,
  };
  const running = status === "running" || !!preparing;
  if (paused) return { kind: "paused", label: zh ? "队列暂停" : "Queue paused", attention: true, running };
  if (preparing) return { kind: "preparing", label: preparing.kind === "review"
    ? (zh ? "审查排队中" : "Review queued") : (zh ? "准备中" : "Preparing"), attention: false, running };
  if (running) return { kind: "running", label: zh ? "执行中" : "Running", attention: false, running };
  if (status === "error") return { kind: "error", label: zh ? "执行失败" : "Failed", attention: false, running };
  return { kind: "idle", label: "", attention: false, running };
}

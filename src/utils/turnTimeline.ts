import type { ApprovalRequest, QuestionRequest, ToolCallRecord, TurnRecord, WorktreeDiffResponse } from "../ipc/types";
import type { I18nContextValue, Locale } from "../i18n";
import { formatTurnTimestamp } from "../i18n/index.ts";
import { summarizeTurnToolCalls, toolDisplayName } from "./toolSummary.ts";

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

export type TurnHeaderStatusTone = "running" | "waiting" | "completed" | "failed" | "cancelled";
export type TurnHeaderStatusAction = "jump_pending" | "jump_error" | null;

export interface TurnHeaderStatus {
  tone: TurnHeaderStatusTone;
  label: string;
  tooltip: string;
  action: TurnHeaderStatusAction;
}

function compactInlineSnippet(text: string, maxLength = 140): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export function resolveTurnHeaderStatus(
  turn: Pick<
    TurnRecord,
    "status" | "startedAt" | "completedAt" | "errorMessage" | "olliePaused" | "toolCalls" | "planItems"
  >,
  waitState: ReturnType<typeof turnWaitState>,
  options: {
    locale: Locale;
    builtin: boolean;
    t: I18nContextValue["t"];
    durationText: string | null;
    displayError: string | null;
  }
): TurnHeaderStatus {
  const { locale, builtin, t, durationText, displayError } = options;
  const isRunning = turn.status === "running" || turn.status === "pending";
  const startedAtText = formatTurnTimestamp(turn.startedAt);
  const startedHint = startedAtText
    ? t("turnHeaderStatusStartedAt", { time: startedAtText })
    : null;

  if (isRunning) {
    if (waitState) {
      const reason = turnWaitLabel(waitState, locale)!;
      const label = t("turnHeaderStatusWaiting", { reason });
      return {
        tone: "waiting",
        label,
        action: "jump_pending",
        tooltip: [label, startedHint, t("turnHeaderStatusJumpToPending")]
          .filter(Boolean)
          .join(" · "),
      };
    }

    if (turn.olliePaused) {
      const label = t("turnHeaderStatusWaiting", {
        reason: t("turnHeaderStatusPauseRequested"),
      });
      return {
        tone: "waiting",
        label,
        action: null,
        tooltip: [label, startedHint].filter(Boolean).join(" · "),
      };
    }

    const label = t("turnHeaderStatusRunning");
    const activeStep = turn.planItems.find((item) => item.status === "in_progress")?.title?.trim();
    const { runningTools } = summarizeTurnToolCalls(turn.toolCalls, turn.status, true);
    const activeTool = runningTools.at(-1);
    const activityHint = activeStep
      ? compactInlineSnippet(activeStep, 80)
      : activeTool
        ? t("turnHeaderStatusActiveTool", {
            tool: toolDisplayName(activeTool.name, builtin, t),
          })
        : null;
    return {
      tone: "running",
      label,
      action: null,
      tooltip: [label, startedHint, activityHint].filter(Boolean).join(" · "),
    };
  }

  const completedAtText = turn.completedAt ? formatTurnTimestamp(turn.completedAt) : "";
  const timeRange =
    startedAtText && completedAtText
      ? `${startedAtText} → ${completedAtText}`
      : startedAtText || null;
  const durationHint = durationText
    ? t("turnHeaderStatusDuration", { duration: durationText })
    : null;

  if (turn.status === "completed") {
    const label = t("turnHeaderStatusSucceeded");
    const { failedTools, deniedTools } = summarizeTurnToolCalls(turn.toolCalls, turn.status, false);
    const recoveredHint =
      failedTools.length > 0
        ? t("turnHeaderStatusRecoveredTools", { count: failedTools.length })
        : null;
    const deniedHint =
      deniedTools.length > 0
        ? t("turnHeaderStatusDeniedTools", { count: deniedTools.length })
        : null;
    return {
      tone: "completed",
      label,
      action: null,
      tooltip: [label, durationHint, timeRange, recoveredHint, deniedHint]
        .filter(Boolean)
        .join(" · "),
    };
  }

  if (turn.status === "cancelled") {
    const label = t("turnHeaderStatusCancelled");
    return {
      tone: "cancelled",
      label,
      action: null,
      tooltip: [label, durationHint, timeRange, t("turnHeaderStatusCancelledHint")]
        .filter(Boolean)
        .join(" · "),
    };
  }

  const label = t("turnHeaderStatusFailed");
  const errorSnippet = compactInlineSnippet(displayError ?? turn.errorMessage ?? "");
  const action: TurnHeaderStatusAction = displayError ? "jump_error" : null;
  return {
    tone: "failed",
    label,
    action,
    tooltip: [
      label,
      durationHint,
      timeRange,
      errorSnippet || null,
      action === "jump_error" ? t("turnHeaderStatusJumpToError") : null,
    ]
      .filter(Boolean)
      .join(" · "),
  };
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

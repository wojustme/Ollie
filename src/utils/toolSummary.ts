import type { ToolCallRecord, ToolCallStatus, TurnStatus } from "../ipc/types";
import type { I18nContextValue } from "../i18n";

export function toolDisplayName(name: string, builtin: boolean, t: I18nContextValue["t"]) {
  if (name === "subAgentActivity") return t("subAgentActivity");
  if (name === "collabAgentToolCall") return t("subAgentCollaboration");
  if (builtin) {
    switch (name) {
      case "list_files": return t("ollieListFiles");
      case "read_file": return t("ollieReadFile");
      case "search_text": return t("ollieSearchText");
      case "git_status": return t("ollieGitStatus");
      case "git_diff": return t("ollieGitDiff");
    }
  }
  return name;
}

export type DisplayToolCallStatus = ToolCallStatus | "cancelled";

export interface TurnToolSummary {
  runningTools: ToolCallRecord[];
  failedTools: ToolCallRecord[];
  recoveredErrors: boolean;
  activePreviewTool: ToolCallRecord | null;
}

/**
 * Reconcile a persisted tool call status against its owning turn's lifecycle so
 * historical/orphan `running` entries never stay stuck as running once a turn ends.
 */
export function resolveEffectiveToolCallStatus(
  callStatus: ToolCallStatus,
  turnStatus: TurnStatus,
  isTurnRunning: boolean
): DisplayToolCallStatus {
  if (isTurnRunning || callStatus !== "running") {
    return callStatus;
  }
  if (turnStatus === "completed") {
    return "completed";
  }
  if (turnStatus === "cancelled") {
    return "cancelled";
  }
  return "failed";
}

/**
 * Compute header badge counts and collapsed preview item for a turn's tool timeline.
 */
export function summarizeTurnToolCalls(
  toolCalls: ToolCallRecord[],
  turnStatus: TurnStatus,
  isTurnRunning: boolean
): TurnToolSummary {
  const runningTools = isTurnRunning
    ? toolCalls.filter((c) => c.status === "running")
    : [];
  const failedTools = toolCalls.filter(
    (c) => c.status === "failed" || c.status === "denied"
  );
  const recoveredErrors =
    !isTurnRunning && turnStatus === "completed" && failedTools.length > 0;

  const activePreviewTool =
    runningTools[runningTools.length - 1] ??
    (!isTurnRunning && turnStatus === "completed"
      ? toolCalls[toolCalls.length - 1]
      : failedTools[failedTools.length - 1] ?? toolCalls[toolCalls.length - 1]) ??
    null;

  return {
    runningTools,
    failedTools,
    recoveredErrors,
    activePreviewTool,
  };
}

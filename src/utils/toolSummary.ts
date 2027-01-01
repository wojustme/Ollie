import type { ToolCallRecord, ToolCallStatus, TurnStatus } from "../ipc/types";
import type { I18nContextValue } from "../i18n";
import { externalGroup, stripOllieToolPrefix, TOOL_LABELS } from "../ipc/ollieTools.ts";

export function toolDisplayName(name: string, builtin: boolean, t: I18nContextValue["t"]) {
  if (name === "subAgentActivity") return t("subAgentActivity");
  if (name === "collabAgentToolCall") return t("subAgentCollaboration");
  const normalizedProto = stripOllieToolPrefix(
    name.replace(/^(?:mcp__)?ollie_prototype(?:__|\/|:|\.)/i, "")
  );
  switch (normalizedProto) {
    case "list_prototypes": return t("ollieListPrototypes");
    case "read_prototype": return t("ollieReadPrototype");
    case "publish_prototype": return t("olliePublishPrototype");
    case "patch_prototype": return t("olliePatchPrototype");
  }
  if (builtin) {
    if (name === "ollie_mcp_list_tools" || name === "mcp_list_tools") return t("ollieMcpList");
    if (name === "ollie_mcp_call_tool" || name === "mcp_call_tool") return t("ollieMcpCall");
    switch (stripOllieToolPrefix(name)) {
      case "list_files": return t("ollieListFiles");
      case "read_file": return t("ollieReadFile");
      case "search_text": return t("ollieSearchText");
      case "git_status": return t("ollieGitStatus");
      case "git_diff": return t("ollieGitDiff");
      case "create_file": return t("ollieCreateFile");
      case "edit_file": return t("ollieEditFile");
      case "delete_file": return t("ollieDeleteFile");
      case "run_command": return t("ollieRunCommand");
      case "update_plan": return t("ollieUpdatePlan");
      case "web_search": return t("ollieSearchWeb");
      case "web_fetch": return t("ollieFetchPage");
    }
    const group = externalGroup(name);
    if (group) return t(TOOL_LABELS[group]);
  }
  return name;
}

export type DisplayToolCallStatus = ToolCallStatus | "cancelled";

export interface TurnToolSummary {
  runningTools: ToolCallRecord[];
  failedTools: ToolCallRecord[];
  deniedTools: ToolCallRecord[];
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
  const runningTools: ToolCallRecord[] = [];
  const failedTools: ToolCallRecord[] = [];
  const deniedTools: ToolCallRecord[] = [];
  for (const call of toolCalls) {
    if (call.status === "failed") failedTools.push(call);
    else if (call.status === "denied") deniedTools.push(call);
    else if (isTurnRunning && call.status === "running") runningTools.push(call);
  }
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
    deniedTools,
    recoveredErrors,
    activePreviewTool,
  };
}

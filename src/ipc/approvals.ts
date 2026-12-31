import type { ApprovalRequest, OllieToolGrant, ProjectRecord, ThreadRecord } from "./types.ts";
import { externalGroup } from "./ollieTools.ts";
import { asRecord } from "./wire.ts";

export const TURN_PERMISSIONS = "item/permissions/requestApproval";

type OllieApproval =
  | { kind: "edit"; workspaceRoot: string; path: string; diff: string }
  | { kind: "shell"; workspaceRoot: string; cwd: string; command: string; timeoutMs: number }
  | { kind: "external"; category: OllieToolGrant; target: string; args: Record<string, unknown> }
  | { kind: "invalid" };

function ollieApproval(approval: ApprovalRequest): OllieApproval | null {
  const { ollieAction, workspaceRoot, command, cwd, timeoutMs, path, diff } = asRecord(approval.detail);
  if (approval.agentId !== "ollie") return null;
  const group = externalGroup(approval.toolName);
  if (group || ollieAction === "external") {
    const { category, target, arguments: args } = asRecord(approval.detail);
    if (!group || ollieAction !== "external" || category !== group ||
        typeof target !== "string" || !target.trim() || !args || typeof args !== "object" || Array.isArray(args)) {
      return { kind: "invalid" };
    }
    return { kind: "external", category: group, target, args: args as Record<string, unknown> };
  }
  if (ollieAction === undefined && !["run_command", "create_file", "edit_file", "delete_file"].includes(approval.toolName)) {
    return null;
  }
  if (typeof workspaceRoot !== "string" || !workspaceRoot) return { kind: "invalid" };
  if (ollieAction === "shell" && approval.toolName === "run_command" &&
      typeof command === "string" && command.trim() && typeof cwd === "string" &&
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return { kind: "shell", workspaceRoot, command, cwd: cwd || ".", timeoutMs };
  }
  if (ollieAction === "edit" && ["create_file", "edit_file", "delete_file"].includes(approval.toolName) &&
      typeof path === "string" && path && typeof diff === "string" && diff) {
    return { kind: "edit", workspaceRoot, path, diff };
  }
  return { kind: "invalid" };
}

// Ollie implements turn and session grants by approving individual calls.
// A CLI's persistent rule remains a separate fallback for always-only prompts.
export function approvalChoices(approval: ApprovalRequest, thread?: ThreadRecord, project?: ProjectRecord) {
  const action = ollieApproval(approval);
  const profile = !action && approval.toolName === TURN_PERMISSIONS;
  const detail = asRecord(approval.detail);
  const options = Array.isArray(detail.options) ? detail.options.map(asRecord) : null;
  const once = options?.find((option) => typeof option.kind === "string" && ["allow_once", "allow"].includes(option.kind));
  const always = options?.find((option) => option?.kind === "allow_always");
  const canAllowOnce = action ? action.kind !== "invalid" : !options || !!once;
  const canAllowTurn = !profile && canAllowOnce;
  const canAllowSession = canAllowTurn && !!thread && thread.threadId === approval.threadId &&
    thread.activeAgentId === approval.agentId &&
    !thread.archived && thread.executionMode !== "plan" && (!project?.ssh || !!action) &&
    (!thread.projectId || project?.projectId === thread.projectId) &&
    (!project?.maxExecutionMode || project.maxExecutionMode === "auto");
  return {
    profile, action, canAllowTurn, canAllowSession,
    canAllow: profile || canAllowOnce,
    canRemember: !action && !profile && !canAllowOnce && !!always,
    allowLabel: !action && typeof once?.name === "string" ? once.name : undefined,
    rememberLabel: typeof always?.name === "string" ? always.name : undefined,
  };
}

// Scope checks are shared by the inbox and the inline cards. Focus and
// visibility are checked against the mounted card at the time of keydown.
export function approvalShortcut(
  approval: ApprovalRequest,
  key: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey" | "repeat" | "isComposing" | "defaultPrevented">,
): import("./types").ApprovalDecision | null {
  if (approval.status !== "pending" || key.defaultPrevented || key.repeat || key.isComposing ||
      key.altKey || key.metaKey || key.ctrlKey) return null;
  if (!key.shiftKey && key.key === "d") return "deny";
  const choices = approvalChoices(approval);
  if (choices.action || choices.profile || approval.riskLevel === "high") return null;
  if (key.shiftKey) return key.key === "A" && choices.canRemember ? "allow_always" : null;
  if (key.key === "a" && choices.canAllow) return "allow";
  if (key.key === "t" && choices.canAllowTurn) return "allow_turn";
  return null;
}

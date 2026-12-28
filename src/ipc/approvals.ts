import type { ApprovalRequest } from "./types";

export const TURN_PERMISSIONS = "item/permissions/requestApproval";

// Only an explicit native option can carry a remembered grant. Never expand
// a one-time response into a rule covering every use of a tool.
export function approvalChoices(approval: ApprovalRequest) {
  const profile = approval.toolName === TURN_PERMISSIONS;
  const options = Array.isArray(approval.detail?.options) ? approval.detail.options : null;
  const once = options?.find((option) => ["allow_once", "allow"].includes(option?.kind));
  const always = options?.find((option) => option?.kind === "allow_always");
  const canAllowOnce = !options || !!once;
  return {
    profile,
    canAllow: profile || canAllowOnce,
    canAllowTurn: !profile && canAllowOnce,
    canRemember: !profile && !!always,
    allowLabel: typeof once?.name === "string" ? once.name : undefined,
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
  if (choices.profile || approval.riskLevel === "high") return null;
  if (key.shiftKey) return key.key === "A" && choices.canRemember ? "allow_always" : null;
  if (key.key === "a" && choices.canAllow) return "allow";
  if (key.key === "t" && choices.canAllowTurn) return "allow_turn";
  return null;
}

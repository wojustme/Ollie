import type { ApprovalRequest } from "./types";

export const TURN_PERMISSIONS = "item/permissions/requestApproval";

// Only an explicit native option can carry a remembered grant. Never expand
// a one-time response into a rule covering every use of a tool.
export function approvalChoices(approval: ApprovalRequest) {
  const profile = approval.toolName === TURN_PERMISSIONS;
  const options = Array.isArray(approval.detail?.options) ? approval.detail.options : null;
  const once = options?.find((option) => ["allow_once", "allow"].includes(option?.kind));
  const always = options?.find((option) => option?.kind === "allow_always");
  return {
    profile,
    canAllow: profile || !options || !!once,
    canRemember: !profile && !!always,
    allowLabel: typeof once?.name === "string" ? once.name : undefined,
    rememberLabel: typeof always?.name === "string" ? always.name : undefined,
  };
}

import type {
  AgentDoctorItem,
  AgentModelDescriptor,
  CustomAgentConfig,
  DiffFileEntry,
  ThreadRecord,
  TurnStatus,
  WorktreeDiffResponse,
} from "../../ipc/types";
import type { LlmConfig } from "../../ipc/llm.ts";
import { builtinModels, isBuiltinAgent } from "../../ipc/builtin.ts";
import type { WorkbenchTask } from "../../workbench/model";

export function arenaAgentModels(
  agentId: string,
  customAgents: CustomAgentConfig[],
  llmConfig: LlmConfig,
  doctorItems: AgentDoctorItem[],
  discoveredModels: Record<string, AgentModelDescriptor[]>,
): AgentModelDescriptor[] {
  if (!agentId) return [];
  if (isBuiltinAgent(agentId, customAgents)) {
    return builtinModels(llmConfig);
  }
  const live = discoveredModels[agentId];
  if (live && live.length > 0) return live;
  return doctorItems.find((item) => item.agentId === agentId)?.models ?? [];
}

export function resolveArenaModel(
  agentId: string,
  currentModelId: string,
  models: AgentModelDescriptor[],
  customAgents: CustomAgentConfig[],
  avoidModelId?: string,
): string {
  const isBuiltin = isBuiltinAgent(agentId, customAgents);
  if (models.length === 0) return "";
  if (currentModelId && models.some((m) => m.id === currentModelId)) {
    return currentModelId;
  }
  if (!isBuiltin) {
    if (!currentModelId) return "";
    return "";
  }
  if (avoidModelId) {
    const distinct = models.find((m) => m.id !== avoidModelId);
    if (distinct) return distinct.id;
  }
  return models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? "";
}

export function canFollowUpBoth(
  left?: ThreadRecord,
  right?: ThreadRecord,
  leftOnline = true,
  rightOnline = true,
): boolean {
  return Boolean(
    left &&
      right &&
      left.threadId !== right.threadId &&
      !left.archived &&
      !right.archived &&
      leftOnline &&
      rightOnline
  );
}

export function arenaPhase(thread: ThreadRecord, last: TurnStatus | undefined,
  approval: boolean, question: boolean, preparing: boolean) {
  const needsApproval = approval || thread.status === "awaiting_approval";
  const needsAnswer = question || thread.status === "awaiting_question";
  if (needsApproval && needsAnswer) return "both";
  if (needsApproval) return "approval";
  if (needsAnswer) return "question";
  if (last === "pending") return "pending";
  if (thread.status === "running" || last === "running") return "running";
  if (preparing) return "preparing";
  if (thread.status === "error") return "failed";
  return last ?? "idle";
}

export type Phase = ReturnType<typeof arenaPhase>;

export function canCompare(a?: ThreadRecord, b?: ThreadRecord) {
  return !!(a && b && a.projectId && a.projectId === b.projectId &&
    a.threadId !== b.threadId && a.worktreePath && b.worktreePath &&
    a.worktreePath !== b.worktreePath && !a.archived && !b.archived);
}

export interface FilePair {
  path: string;
  a?: DiffFileEntry;
  b?: DiffFileEntry;
}

// Join by destination, preserving each side's rename source for the patch query.
// A missing entry means unchanged relative to that side's base, not deleted.
export function pairFiles(left: DiffFileEntry[], right: DiffFileEntry[]) {
  const byPath = new Map<string, FilePair>();
  for (const a of left) byPath.set(a.path, { path: a.path, a });
  for (const b of right) {
    const file = byPath.get(b.path);
    if (file) file.b = b;
    else byPath.set(b.path, { path: b.path, b });
  }
  return [...byPath.values()];
}

// A target branch can advance after a pinned working tree was captured.
// Compare both blob IDs (reviewKey) when the helper supplies them.
export function checkedPatch(summary: WorktreeDiffResponse, file: DiffFileEntry, response: WorktreeDiffResponse) {
  const match = response.files.find((f) => f.path === file.path);
  if (summary.threadId !== response.threadId || summary.baseRef !== response.baseRef ||
      summary.headRef !== response.headRef || !match || match.oldPath !== file.oldPath ||
      match.status !== file.status || (file.reviewKey && match.reviewKey !== file.reviewKey)) return null;
  return match.patch;
}

// Only a finished workbench test against this exact tree is evidence.
// A landing check runs against a different checkout. Shell output is free text.
export function currentTest(tasks: WorkbenchTask[], head: string) {
  let latest: WorkbenchTask | undefined;
  for (const task of tasks) {
    if (task.kind !== "test" || task.stale || task.landing) continue;
    if (!latest || latest.startedAt < task.startedAt) latest = task;
  }
  if (!head || !latest || latest.revision !== head || latest.finishedAt == null ||
      (latest.status !== "passed" && latest.status !== "failed")) return;
  return latest;
}

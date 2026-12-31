import {
  clampExecutionMode
} from "../../utils/agents";
import { PROJECT_EXECUTION_VERSION } from "../builtin";
import type {
  ProjectRecord,
  QueueContext,
  SendMessageInput,
  ThreadRecord
} from "../types";
import type { DraftThread, QueueSettings } from './state';
import { DRAFT_THREAD_PREFIX } from './state';

export function draftKeyForProject(projectId: string | null): string {
  const normalized = projectId?.trim() || null;
  return normalized
    ? `${DRAFT_THREAD_PREFIX}${normalized}`
    : `${DRAFT_THREAD_PREFIX}direct`;
}

export function isDraftThreadId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(DRAFT_THREAD_PREFIX);
}

export function upsertById<T>(
  list: T[],
  item: T,
  getId: (x: T) => string,
  prepend = true
): T[] {
  const id = getId(item);
  const idx = list.findIndex((x) => getId(x) === id);
  if (idx === -1) return prepend ? [item, ...list] : [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

export { errorMessage } from "../errors";

export function queueNeedsReview(saved: QueueSettings, current: QueueSettings, projectReadVersion?: number,
  toolGrants?: SendMessageInput["toolGrants"]) {
  return saved.agentId !== current.agentId || saved.modelId !== current.modelId ||
    ((projectReadVersion === PROJECT_EXECUTION_VERSION || !!toolGrants?.length) && saved.executionMode !== current.executionMode) ||
    clampExecutionMode(saved.executionMode, current.executionMode) !== saved.executionMode;
}

export function queueContext(thread: ThreadRecord | DraftThread, project?: ProjectRecord): QueueContext {
  return {
    historyEpoch: "historyEpoch" in thread ? thread.historyEpoch : 0,
    projectId: thread.projectId,
    worktreePath: "worktreePath" in thread ? thread.worktreePath : null,
    worktreeBranch: "worktreeBranch" in thread ? thread.worktreeBranch : null,
    repoRootPath: project?.repoRootPath ?? null,
    worktreePolicy: project?.worktreePolicy ?? null,
    defaultBranch: project?.defaultBranch ?? null,
    sshIdentity: project?.ssh?.identity ?? null,
  };
}

export function queueContextChanged(saved: QueueContext, thread: ThreadRecord | DraftThread, project?: ProjectRecord) {
  const current = queueContext(thread, project);
  return (Object.keys(current) as (keyof QueueContext)[]).some((key) => saved[key] !== current[key]);
}

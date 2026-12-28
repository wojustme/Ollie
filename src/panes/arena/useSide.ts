import { useEffect, useState } from "react";
import { useSshOnline } from "../../components/SshStatus";
import { getThreadUsageSignature } from "../../components/ContextUsageRing";
import { getThreadDiffSummary, threadUsage } from "../../ipc/commands";
import { storeActions, useStoreSelector } from "../../ipc/store";
import type { ThreadUsage, WorktreeDiffResponse } from "../../ipc/types";
import { listTasks } from "../../workbench/tasks";
import { arenaPhase, currentTest, type Phase } from "./model";

type Snapshot = {
  key: string;
  diff?: WorktreeDiffResponse;
  test?: ReturnType<typeof currentTest>;
  error?: string;
};

export function useSide(id: string | null, refresh: number) {
  const thread = useStoreSelector(s => s.threads.find(t => t.threadId === id && !t.archived));
  const threadId = thread?.threadId;
  const project = useStoreSelector(s => s.projects.find(p => p.projectId === thread?.projectId));
  const online = useSshOnline(project?.ssh);
  const loaded = useStoreSelector(s => threadId ? s.loadedTurnThreads[threadId] : undefined);
  const preparing = useStoreSelector(s => threadId ? s.preparingThreads[threadId] : undefined);
  const forking = useStoreSelector(s => !!threadId && !!s.forkingThreads[threadId]);
  const approval = useStoreSelector(s => s.pendingApprovals.some(a => a.threadId === threadId && a.status === "pending"));
  const question = useStoreSelector(s => s.pendingQuestions.some(q => q.threadId === threadId && q.status === "pending"));
  // Keep high-frequency token deltas local to the affected conversation.
  const last = useStoreSelector(s => threadId ? s.turnsByThread[threadId]?.at(-1)?.status : undefined);
  const phase: Phase = thread ? arenaPhase(thread, last, approval, question, !!preparing || forking) : "idle";
  const busy = !!preparing || forking || ["approval", "question", "both", "pending", "running"].includes(phase);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (threadId) void storeActions.loadTurns(threadId);
  }, [threadId, retry, thread?.historyEpoch]);

  const [usageResult, setUsage] = useState<{ key: string; value: ThreadUsage }>();
  const usageKey = thread ? JSON.stringify([getThreadUsageSignature(thread), thread.updatedAt, last, refresh]) : "";
  useEffect(() => {
    if (!threadId || !loaded) return;
    let live = true;
    void threadUsage(threadId).then(value => {
      if (live) setUsage({ key: usageKey, value });
    }, () => { if (live) setUsage(undefined); });
    return () => { live = false; };
  }, [threadId, usageKey, loaded]);

  const [snapshot, setSnapshot] = useState<Snapshot>();
  const projectId = project?.projectId;
  const remote = project?.ssh?.identity;
  const ready = !!thread?.worktreePath && project?.isGitRepo && online && !busy && loaded;
  const key = ready ? JSON.stringify([threadId, projectId, remote, thread.worktreePath,
    thread.historyEpoch, thread.updatedAt, project.defaultBranch, refresh]) : "";
  useEffect(() => {
    if (!key || !threadId || !projectId) {
      setSnapshot(undefined);
      return;
    }
    let live = true;
    // Don't re-scan Git during a stream or when stepping quickly through the picker.
    const timer = window.setTimeout(async () => {
      try {
        const diff = await getThreadDiffSummary(threadId, null);
        if (!live) return;
        setSnapshot({ key, diff });
        storeActions.setDiffCount(threadId, diff.files.length, {
          additions: diff.totalAdditions, deletions: diff.totalDeletions,
        });
        if (!remote) {
          const tasks = await listTasks({ projectId, threadId }).catch(() => []);
          const test = currentTest(tasks, diff.headRef);
          if (live && test) setSnapshot({ key, diff, test });
        }
      } catch (e) {
        if (live) setSnapshot({ key, error: String(e) });
      }
    }, 150);
    return () => { live = false; window.clearTimeout(timer); };
  }, [key, projectId, threadId, remote]);

  return {
    thread, project, online, phase, busy, preparing, forking, loaded,
    retry: () => setRetry(n => n + 1),
    usage: usageResult?.key === usageKey ? usageResult.value : undefined,
    snapshot: snapshot?.key === key ? snapshot : undefined,
  } as const;
}

export type Side = ReturnType<typeof useSide>;

import { createTranslator } from "../../i18n";
import {
  isAgentEnabled
} from "../../utils/agents";
import { builtinDefault, builtinDefaultEffort, isBuiltinAgent } from "../builtin";
import { isThreadRunning } from "../collaboration";
import type { RecoveryPreview, RecoveryStamp, RecoveryTarget } from "../recovery";
import { createThreadUpdates, shouldApplyThreadUpdate } from "../threadUpdates";
import type {
  CreateProjectInput,
  CreateThreadInput,
  ProjectRecord,
  ThreadRecord,
  TurnRecord,
  UpdateProjectInput,
  UpdateThreadInput
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage, isDraftThreadId, upsertById } from './shared';

/** Per-store threads state and effects; no import of the public store singleton. */
export function createThreads(ctx: Pick<StoreContext, "actions" | "api" | "composerDrafts" | "discardOtherTurnDeltas" | "forgetProjectDraft" | "forgetQueueDrag" | "forgetViewedThread" | "getDraftConfig" | "invalidateDiffCount" | "invalidateTurnPages" | "pushToast" | "resolveNewAgent" | "setState" | "state" | "syncProjectDraftSettings" | "touchThread">) {
  const forgetListeners = new Set<(ids: ReadonlySet<string>) => void>();

  function subscribeForgetThreads(listener: (ids: ReadonlySet<string>) => void) {
    forgetListeners.add(listener);
    return () => {
      forgetListeners.delete(listener);
    };
  }
  function applyThreadUpdate(thread: ThreadRecord, fromReply = false) {
    if (ctx.state.turnSaveFailures[thread.threadId]) thread = { ...thread, status: "error" };
    ctx.setState((prev) => {
      const index = prev.threads.findIndex((t) => t.threadId === thread.threadId);
      // A reply arriving after deletion must not resurrect the thread.
      if (index < 0) return fromReply ? prev : { ...prev, threads: [thread, ...prev.threads] };
      if (!shouldApplyThreadUpdate(prev.threads[index]!, thread)) return prev;
      const threads = prev.threads.slice();
      threads[index] = thread;
      return { ...prev, threads };
    });
  }

  const threadUpdates = createThreadUpdates(
    async (input) => applyThreadUpdate(await ctx.api.updateThread(input), true),
    (err) => ctx.pushToast(`Update thread failed: ${errorMessage(err)}`, "error"),
  );

  function forgetThreads(ids: Set<string>) {
    if (!ids.size) return;
    for (const id of ids) {
      ctx.discardOtherTurnDeltas(id, "");
      ctx.composerDrafts.discard(id);
      ctx.forgetQueueDrag(id);
      ctx.forgetViewedThread(id);
      ctx.invalidateTurnPages(id);
      ctx.invalidateDiffCount(id);
    }
    ctx.setState((prev) => {
      const threads = prev.threads.filter((thread) => !ids.has(thread.threadId));
      const turnsByThread = { ...prev.turnsByThread };
      const preparingThreads = { ...prev.preparingThreads };
      const messageQueues = { ...prev.messageQueues };
      const loadedTurnThreads = { ...prev.loadedTurnThreads };
      const diffCountByThread = { ...prev.diffCountByThread };
      const diffStatsByThread = { ...prev.diffStatsByThread };
      const threadComputerScopes = { ...prev.threadComputerScopes };
      const turnSaveFailures = { ...prev.turnSaveFailures };
      const trajectoryVersionByThread = { ...prev.trajectoryVersionByThread };
      const prototypeRevisionByThread = { ...prev.prototypeRevisionByThread };
      let liveTrajectoryByTurn = prev.liveTrajectoryByTurn;
      let liveCloned = false;
      for (const id of ids) {
        const droppedTurns = prev.turnsByThread[id];
        if (droppedTurns) {
          for (const turn of droppedTurns) {
            if (turn.turnId in liveTrajectoryByTurn) {
              if (!liveCloned) {
                liveTrajectoryByTurn = { ...liveTrajectoryByTurn };
                liveCloned = true;
              }
              delete liveTrajectoryByTurn[turn.turnId];
            }
          }
        }
        delete turnsByThread[id];
        delete preparingThreads[id];
        delete messageQueues[id];
        delete loadedTurnThreads[id];
        delete diffCountByThread[id];
        delete diffStatsByThread[id];
        delete threadComputerScopes[id];
        delete turnSaveFailures[id];
        delete trajectoryVersionByThread[id];
        delete prototypeRevisionByThread[id];
      }
      const pendingApprovals = prev.pendingApprovals.some((a) => ids.has(a.threadId))
        ? prev.pendingApprovals.filter((a) => !ids.has(a.threadId))
        : prev.pendingApprovals;
      const pendingQuestions = prev.pendingQuestions.some((q) => ids.has(q.threadId))
        ? prev.pendingQuestions.filter((q) => !ids.has(q.threadId))
        : prev.pendingQuestions;
      const nextActiveId =
        prev.activeThreadId && ids.has(prev.activeThreadId)
          ? threads.find((thread) => !thread.archived)?.threadId ?? null
          : prev.activeThreadId;
      const nextActiveThread = nextActiveId
        ? threads.find((thread) => thread.threadId === nextActiveId)
        : null;
      const nextTab =
        nextActiveThread && nextActiveThread.projectId === null && prev.activeTab === "diff"
          ? "chat"
          : prev.activeTab;
      return {
        ...prev, threads, turnsByThread, preparingThreads, messageQueues, loadedTurnThreads, diffCountByThread, diffStatsByThread,
        threadComputerScopes, turnSaveFailures, liveTrajectoryByTurn, trajectoryVersionByThread, prototypeRevisionByThread,
        pendingApprovals, pendingQuestions,
        activeThreadId: nextActiveId,
        activeTab: nextTab,
      };
    });
    for (const listener of forgetListeners) {
      try {
        listener(ids);
      } catch {
        // Ignore cleanup listener errors so thread deletion completes.
      }
    }
  }

  async function prepareRecovery(threadId: string) {
    const check = () => {
      const thread = ctx.state.threads.find((th) => th.threadId === threadId);
      if (!thread || ctx.state.preparingThreads[threadId] || ctx.state.forkingThreads[threadId] ||
        isThreadRunning(thread, ctx.state.turnsByThread[threadId]?.at(-1))) {
        throw new Error("Wait for this conversation to finish before recovery.");
      }
    };
    check();
    ctx.actions.pauseMessageQueue(threadId);
    if (!await ctx.actions.flushMessageQueue(threadId)) throw new Error("Could not save pending messages.");
    check();
  }

  async function moveSingleThread(
    threadId: string,
    targetProjectId: string | null,
    keepWorkspaces = true
  ): Promise<{ thread: ThreadRecord; previousProjectId: string | null }> {
    const normalizedTarget = targetProjectId?.trim() || null;
    ctx.actions.pauseMessageQueue(threadId);
    const settings = threadUpdates.pending(threadId);
    if (settings) await settings;
    if (!await ctx.actions.flushMessageQueue(threadId)) {
      throw new Error("Could not save pending messages.");
    }
    const previousProjectId =
      ctx.state.threads.find((th) => th.threadId === threadId)?.projectId ?? null;
    const updated = await ctx.api.moveThread(threadId, normalizedTarget, keepWorkspaces);
    applyThreadUpdate(updated, true);
    ctx.invalidateDiffCount(threadId);
    ctx.setState((prev) => {
      const diffCountByThread = { ...prev.diffCountByThread };
      const diffStatsByThread = { ...prev.diffStatsByThread };
      delete diffCountByThread[threadId];
      delete diffStatsByThread[threadId];

      const scopeChanged = previousProjectId !== updated.projectId;
      let turnsByThread = prev.turnsByThread;
      const cachedTurns = prev.turnsByThread[threadId];
      if (
        scopeChanged &&
        cachedTurns?.some((turn) => turn.preSnapshotRef !== null || turn.postSnapshotRef !== null)
      ) {
        turnsByThread = {
          ...prev.turnsByThread,
          [threadId]: cachedTurns.map((turn) =>
            turn.preSnapshotRef !== null || turn.postSnapshotRef !== null
              ? { ...turn, preSnapshotRef: null, postSnapshotRef: null }
              : turn
          ),
        };
      }

      const isActive = prev.activeThreadId === threadId;
      const isDirect = updated.projectId === null;
      const targetIsSsh =
        updated.projectId !== null &&
        prev.projects.some((p) => p.projectId === updated.projectId && Boolean(p.ssh));
      const invalidateActiveWorkspace = isActive && (isDirect || scopeChanged || targetIsSsh);
      const nextTab =
        invalidateActiveWorkspace && (prev.activeTab === "diff" || prev.activeTab === "workbench")
          ? "chat"
          : prev.activeTab;

      return {
        ...prev,
        turnsByThread,
        diffCountByThread,
        diffStatsByThread,
        activeTab: nextTab,
        diffDrawerOpen: invalidateActiveWorkspace ? false : prev.diffDrawerOpen,
        diffSelectedFile: invalidateActiveWorkspace ? null : prev.diffSelectedFile,
        diffTurnSeq: invalidateActiveWorkspace ? null : prev.diffTurnSeq,
        lastMovedTarget: {
          projectId: updated.projectId,
          seq: (prev.lastMovedTarget?.seq ?? 0) + 1,
        },
      };
    });
    return { thread: updated, previousProjectId };
  }

  async function undoMovedThreads(
    entries: { thread: ThreadRecord; previousProjectId: string | null }[]
  ) {
    const t = createTranslator(ctx.state.settings.locale);
    let failedReason: string | null = null;
    let restored = 0;
    for (const entry of entries) {
      try {
        await moveSingleThread(entry.thread.threadId, entry.previousProjectId, true);
        restored++;
      } catch (err) {
        failedReason ??= errorMessage(err);
      }
    }
    if (failedReason) {
      ctx.pushToast(t("moveUndoFailed", { reason: failedReason }), "error", undefined, undefined, "top-center");
    } else if (restored > 0) {
      ctx.pushToast(t("moveUndoSuccessToast"), "info", undefined, undefined, "top-center");
    }
  }

  return {
    applyThreadUpdate, threadUpdates, forgetThreads, subscribeForgetThreads,
    dispose() { forgetListeners.clear(); },
    actions: {
      async createProject(input: CreateProjectInput): Promise<ProjectRecord | null> {
        try {
          const proj = await ctx.api.createProject(input);
          ctx.setState((prev) => ({
            ...prev,
            projects: upsertById(prev.projects, proj, (p) => p.projectId),
          }));
          return proj;
        } catch (err) {
          ctx.pushToast(`Create project failed: ${errorMessage(err)}`, "error");
          return null;
        }
      },

      async updateProject(input: UpdateProjectInput): Promise<ProjectRecord | null> {
        try {
          const proj = await ctx.api.updateProject(input);
          ctx.setState((prev) => ({
            ...prev,
            projects: upsertById(prev.projects, proj, (p) => p.projectId),
          }));
          ctx.syncProjectDraftSettings(proj);
          return proj;
        } catch (err) {
          ctx.pushToast(`Update project failed: ${errorMessage(err)}`, "error");
          return null;
        }
      },

      async deleteProject(
        projectId: string,
        keepWorkspaces = true,
        expectedThreadIds = ctx.state.threads.filter((th) => th.projectId === projectId).map((th) => th.threadId),
      ) {
        try {
          await ctx.api.deleteProject(projectId, keepWorkspaces, expectedThreadIds);
          ctx.forgetProjectDraft(projectId);
          forgetThreads(
            new Set(
              ctx.state.threads
                .filter((th) => th.projectId !== null && th.projectId === projectId)
                .map((th) => th.threadId)
            )
          );
          ctx.setState((prev) => ({
            ...prev,
            projects: prev.projects.filter((p) => p.projectId !== projectId),
          }));
          return true;
        } catch (err) {
          ctx.pushToast(`Delete project failed: ${errorMessage(err)}`, "error");
          return false;
        }
      },

      async createThread(input: CreateThreadInput, select = true): Promise<ThreadRecord | null> {
        try {
          const normalizedProjectId = input.projectId?.trim() || null;
          let effectiveInput: CreateThreadInput = {
            ...input,
            projectId: normalizedProjectId,
          };
          const proj = ctx.state.projects.find((p) => p.projectId === normalizedProjectId);
          const agentId = input.agentId ?? ctx.resolveNewAgent(proj);
          if (!input.agentId && agentId !== (proj?.defaultAgentId ?? ctx.state.settings.defaultAgentId)) {
            effectiveInput = {
              ...effectiveInput, agentId, modelId: undefined, reasoningEffort: undefined, inferenceSpeed: null,
            };
          }
          if (isBuiltinAgent(agentId, ctx.state.customAgents)) {
            if (proj?.ssh || !isAgentEnabled("ollie", ctx.state.settings)) return null;
            effectiveInput = {
              ...effectiveInput, agentId: "ollie", inferenceSpeed: null,
              reasoningEffort: effectiveInput.reasoningEffort !== undefined ? effectiveInput.reasoningEffort :
                effectiveInput.modelId ? null : builtinDefaultEffort(ctx.state.llmConfig, proj),
              modelId: effectiveInput.modelId ?? builtinDefault(ctx.state.llmConfig, proj),
            };
          } else if (!normalizedProjectId) {
            // Bind the resolved CLI with its model. An explicit null requests
            // the CLI's own defaults, including in parallel Arena conversations.
            effectiveInput.agentId = agentId;
            if (effectiveInput.modelId === undefined) {
              const defaults = ctx.state.settings.agentOverrides?.[agentId];
              effectiveInput.modelId = defaults?.defaultModelId;
              if (effectiveInput.reasoningEffort === undefined) {
                effectiveInput.reasoningEffort = defaults?.defaultReasoningEffort;
              }
            }
          }
          const thread = await ctx.api.createThread(effectiveInput);
          ctx.touchThread(thread.threadId);
          ctx.setState((prev) => ({
            ...prev,
            threads: upsertById(prev.threads, thread, (t) => t.threadId),
            turnsByThread: { ...prev.turnsByThread, [thread.threadId]: [] },
            loadedTurnThreads: { ...prev.loadedTurnThreads, [thread.threadId]: true },
            activeThreadId: select ? thread.threadId : prev.activeThreadId,
            draftThread: select ? null : prev.draftThread,
            activeTab: select ? "chat" : prev.activeTab,
          }));
          return thread;
        } catch (err) {
          ctx.pushToast(`Create thread failed: ${errorMessage(err)}`, "error");
          return null;
        }
      },

      async updateThread(input: UpdateThreadInput) {
        if (isBuiltinAgent(input.activeAgentId, ctx.state.customAgents)) {
          const thread = ctx.getDraftConfig(input.threadId) ?? ctx.state.threads.find((th) => th.threadId === input.threadId);
          const project = ctx.state.projects.find((p) => p.projectId === thread?.projectId);
          if (project?.ssh) return false;
          // Switching agents explicitly requests defaults, even if the previous write is still pending.
          const selected = input.activeModelId !== undefined
            ? input.activeModelId
            : thread?.activeAgentId === "ollie" ? thread.activeModelId : null;
          const same = thread?.activeAgentId === "ollie" && selected === thread.activeModelId;
          input = {
            ...input, inferenceSpeed: null,
            activeModelId: selected ?? builtinDefault(ctx.state.llmConfig, project),
            reasoningEffort: !selected ? builtinDefaultEffort(ctx.state.llmConfig, project) :
              input.reasoningEffort !== undefined ? input.reasoningEffort : same ? thread.reasoningEffort : null,
          };
        }
        if (isDraftThreadId(input.threadId)) {
          return ctx.actions.updateDraftThread({
            draftKey: input.threadId,
            activeAgentId: input.activeAgentId,
            activeModelId: input.activeModelId,
            reasoningEffort: input.reasoningEffort,
            inferenceSpeed: input.inferenceSpeed,
            executionMode: input.executionMode,
          });
        }
        const agent = input.activeAgentId
          ? ctx.state.threads.find((thread) => thread.threadId === input.threadId)?.activeAgentId
          : undefined;
        return threadUpdates.enqueue(input, agent);
      },

      async deleteThread(threadId: string, keepWorkspaces = true) {
        try {
          const settings = threadUpdates.pending(threadId);
          if (settings) await settings;
          await ctx.api.deleteThread(threadId, keepWorkspaces);
          return true;
        } catch (err) {
          ctx.pushToast(`Delete thread failed: ${errorMessage(err)}`, "error");
          return false;
        }
      },

      async moveThread(
        threadId: string,
        targetProjectId: string | null,
        keepWorkspaces = true,
        options?: { silent?: boolean }
      ): Promise<ThreadRecord | null> {
        const { moved } = await ctx.actions.moveThreads(
          [threadId],
          targetProjectId,
          keepWorkspaces,
          options
        );
        return moved[0]?.thread ?? null;
      },

      async moveThreads(
        threadIds: string[],
        targetProjectId: string | null,
        keepWorkspaces = true,
        options?: { silent?: boolean }
      ): Promise<{
        moved: { thread: ThreadRecord; previousProjectId: string | null }[];
        failed: { threadId: string; error: string }[];
      }> {
        const uniqueIds = Array.from(new Set(threadIds));
        const normalizedTarget = targetProjectId?.trim() || null;
        const moved: { thread: ThreadRecord; previousProjectId: string | null }[] = [];
        const failed: { threadId: string; error: string }[] = [];
        for (const threadId of uniqueIds) {
          try {
            const result = await moveSingleThread(threadId, normalizedTarget, keepWorkspaces);
            moved.push(result);
          } catch (err) {
            failed.push({ threadId, error: errorMessage(err) });
          }
        }
        if (!options?.silent) {
          const t = createTranslator(ctx.state.settings.locale);
          if (moved.length > 0) {
            const targetLabel = normalizedTarget
              ? (ctx.state.projects.find((p) => p.projectId === normalizedTarget)?.name ?? normalizedTarget)
              : t("directChat");
            let undone = false;
            const undoAction = {
              label: t("undo"),
              onClick: () => {
                if (undone) return;
                undone = true;
                void undoMovedThreads(moved);
              },
            };
            if (failed.length === 0) {
              const message =
                moved.length === 1
                  ? t("moveThreadSuccessToast", {
                      title: moved[0]!.thread.title,
                      target: targetLabel,
                    })
                  : t("moveThreadsSuccessToast", {
                      count: moved.length,
                      target: targetLabel,
                    });
              ctx.pushToast(message, "info", undoAction, 6500, "top-center");
            } else {
              ctx.pushToast(
                t("moveThreadsPartialToast", {
                  moved: moved.length,
                  failed: failed.length,
                }),
                "warn",
                undoAction,
                6500,
                "top-center"
              );
            }
          } else if (failed.length > 0) {
            ctx.pushToast(
              t("moveThreadFailed", { reason: failed[0]!.error }),
              "error",
              undefined,
              undefined,
              "top-center"
            );
          }
        }
        return { moved, failed };
      },

      async archiveThreads(threadIds: string[], archived: boolean): Promise<{
        succeeded: string[];
        failed: string[];
      }> {
        const succeeded: string[] = [];
        const failed: string[] = [];
        const chunkSize = 6;
        for (let i = 0;i < threadIds.length;i += chunkSize) {
          const batch = threadIds.slice(i, i + chunkSize);
          const results = await Promise.all(
            batch.map(async (threadId) => ({
              threadId,
              ok: await ctx.actions.updateThread({ threadId, archived }),
            }))
          );
          for (const item of results) {
            if (item.ok) succeeded.push(item.threadId);
            else failed.push(item.threadId);
          }
        }
        return { succeeded, failed };
      },

      async deleteThreads(threadIds: string[], keepWorkspaces = true): Promise<{
        deletedIds: string[];
        failed: { threadId: string; error: string; }[];
      }> {
        const deletedIds: string[] = [];
        const failed: { threadId: string; error: string; }[] = [];
        for (const threadId of threadIds) {
          try {
            const settings = threadUpdates.pending(threadId);
            if (settings) await settings;
            await ctx.api.deleteThread(threadId, keepWorkspaces);
            deletedIds.push(threadId);
          } catch (err) {
            failed.push({ threadId, error: errorMessage(err) });
          }
        }
        return { deletedIds, failed };
      },

      async forkThread(threadId: string, throughSeq?: number | null) {
        if (ctx.state.forkingThreads[threadId] || ctx.state.preparingThreads[threadId]) return;
        ctx.setState((prev) => ({
          ...prev,
          forkingThreads: { ...prev.forkingThreads, [threadId]: true },
        }));
        const t = createTranslator(ctx.state.settings.locale);
        try {
          const settings = threadUpdates.pending(threadId);
          if (settings && !(await settings)) return;
          const forked = await ctx.api.forkThread(threadId, throughSeq);
          ctx.setState((prev) => ({
            ...prev,
            threads: upsertById(prev.threads, forked, (t) => t.threadId),
          }));
          if (ctx.state.activeThreadId === threadId && ctx.state.activeTab === "chat") {
            ctx.actions.selectThread(forked.threadId);
          }
          ctx.pushToast(t(forked.nativeSessionId ? "nativeForkCreated" : "replayForkCreated", {
            title: forked.title,
          }));
        } catch (err) {
          ctx.pushToast(t("forkFailed", { reason: errorMessage(err) }), "error");
        } finally {
          ctx.setState((prev) => {
            const forkingThreads = { ...prev.forkingThreads };
            delete forkingThreads[threadId];
            return { ...prev, forkingThreads };
          });
        }
      },

      async previewRecovery(threadId: string, target: RecoveryTarget): Promise<RecoveryPreview> {
        await prepareRecovery(threadId);
        return ctx.api.previewRecovery(threadId, target);
      },

      async applyRecovery(stamp: RecoveryStamp): Promise<void> {
        const { threadId, target } = stamp;
        await prepareRecovery(threadId);
        const updated = await ctx.api.applyRecovery(stamp);
        applyThreadUpdate(updated, true);
        if (target.kind === "turn") {
          const threadDraft = ctx.composerDrafts.forThread(threadId);
          const activeReEdit = threadDraft.read().reEdit;
          if (activeReEdit && activeReEdit.turnSeq > target.seq) threadDraft.cancelReEdit();
          ctx.setState((prev) => {
            const existing = prev.turnsByThread[threadId] ?? [];
            const kept: TurnRecord[] = [];
            let liveTrajectoryByTurn = prev.liveTrajectoryByTurn;
            let liveCloned = false;
            for (const turn of existing) {
              if (turn.seq <= target.seq) {
                kept.push(turn);
              } else if (turn.turnId in liveTrajectoryByTurn) {
                if (!liveCloned) {
                  liveTrajectoryByTurn = { ...liveTrajectoryByTurn };
                  liveCloned = true;
                }
                delete liveTrajectoryByTurn[turn.turnId];
              }
            }
            return {
              ...prev,
              turnsByThread: {
                ...prev.turnsByThread,
                [threadId]: kept,
              },
              liveTrajectoryByTurn,
            };
          });
          await ctx.actions.loadTurns(threadId, true);
        }
        if (ctx.state.activeThreadId === threadId) ctx.actions.setDiffTurnSeq(null);
        ctx.invalidateDiffCount(threadId);
        await ctx.actions.refreshDiffCount(threadId);
      }
    },
  };
}

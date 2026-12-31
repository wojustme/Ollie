import { createTranslator } from "../../i18n";
import {
  clampExecutionMode,
  resolveDefaultSelectableAgent
} from "../../utils/agents";
import { builtinDefault, builtinDefaultEffort, builtinInputIssue, findBuiltinModel, isBuiltinAgent } from "../builtin";
import { isThreadRunning } from "../collaboration";
import {
  loadDraftComputerScope,
  saveDraftComputerScope
} from "../computer";
import { type LlmConfig } from "../llm";
import { toolsAvailable } from "../ollieTools";
import { recoveryDraft } from "../ollieUsage";
import type {
  AgentDoctorItem,
  ProjectRecord,
  TurnRecord
} from "../types";
import type { StoreContext } from './ports';
import { draftKeyForProject } from './shared';
import type { DraftThread, UpdateDraftThreadPatch } from './state';

/** Per-store drafts state and effects; no import of the public store singleton. */
export function createDrafts(ctx: Pick<StoreContext, "composerDrafts" | "currentComposerDraft" | "pauseMessageQueue" | "pushToast" | "setMessageQueue" | "setState" | "state">) {
  const draftConfigsByKey = new Map<string, DraftThread>();

  const draftUserModifiedKeys = new Set<string>();

  function forgetProjectDraft(projectId: string) {
    const key = draftKeyForProject(projectId);
    try { saveDraftComputerScope(key); } catch { /* Retain restriction if storage is unavailable. */ }
    draftConfigsByKey.delete(key);
    draftUserModifiedKeys.delete(key);
    if (ctx.state.messageQueues[key]) ctx.setMessageQueue(key, [], false);
    ctx.composerDrafts.discard(key);
    ctx.setState((prev) => {
      const clearDraft = prev.draftThread?.projectId === projectId;
      const hasPrep = key in prev.preparingThreads;
      const hasScope = key in prev.threadComputerScopes;
      if (!clearDraft && !hasPrep && !hasScope) return prev;
      let preparingThreads = prev.preparingThreads;
      if (hasPrep) {
        preparingThreads = { ...prev.preparingThreads };
        delete preparingThreads[key];
      }
      let threadComputerScopes = prev.threadComputerScopes;
      if (hasScope) {
        threadComputerScopes = { ...prev.threadComputerScopes };
        delete threadComputerScopes[key];
      }
      return {
        ...prev,
        draftThread: clearDraft ? null : prev.draftThread,
        preparingThreads,
        threadComputerScopes,
      };
    });
  }

  function syncProjectDraftSettings(proj: ProjectRecord) {
    const key = draftKeyForProject(proj.projectId);
    const cached = draftConfigsByKey.get(key);
    if (!cached) return;
    const clamped = clampExecutionMode(cached.executionMode, proj.maxExecutionMode);
    const changedAgent = proj.ssh && !draftUserModifiedKeys.has(key) && cached.activeAgentId !== proj.defaultAgentId;
    if (clamped === cached.executionMode && !changedAgent) return;
    const updated: DraftThread = {
      ...cached, executionMode: clamped,
      ...(changedAgent && {
        activeAgentId: proj.defaultAgentId, activeModelId: null, reasoningEffort: null, inferenceSpeed: null,
      }),
    };
    draftConfigsByKey.set(key, updated);
    ctx.setState((prev) =>
      prev.draftThread?.draftKey === key ? { ...prev, draftThread: updated } : prev
    );
  }

  function hasDraftContent(key: string): boolean {
    const editor = ctx.composerDrafts.forThread(key).read();
    return !!(editor.prompt || editor.attachments.length || editor.pending || editor.reEdit ||
      ctx.state.messageQueues[key]?.items.length || ctx.state.preparingThreads[key]);
  }

  function resolveNewAgent(
    project?: ProjectRecord,
    doctorItems = ctx.state.doctorChecked ? ctx.state.doctorItems : undefined
  ) {
    const preferred = project?.defaultAgentId ?? ctx.state.settings.defaultAgentId;
    // Never reroute a project prompt to the desktop agent. If the saved
    // agent is unavailable, the composer asks for an explicit new choice.
    if (project || !doctorItems) return preferred;
    return resolveDefaultSelectableAgent(
      [preferred], doctorItems, ctx.state.settings, ctx.state.customAgents, true
    ) ?? preferred;
  }

  function buildFreshDraft(projectId: string | null, doctorItems?: AgentDoctorItem[]): DraftThread {
    const normalizedProjectId = projectId?.trim() || null;
    const draftKey = draftKeyForProject(normalizedProjectId);
    const proj = normalizedProjectId
      ? ctx.state.projects.find((p) => p.projectId === normalizedProjectId)
      : undefined;

    const activeAgentId = resolveNewAgent(proj, doctorItems);
    const defaults = normalizedProjectId ? proj : ctx.state.settings.agentOverrides?.[activeAgentId];
    const builtin = !proj?.ssh && isBuiltinAgent(activeAgentId, ctx.state.customAgents);

    const executionMode = clampExecutionMode(
      proj?.defaultExecutionMode ?? "supervised",
      proj?.maxExecutionMode
    );

    return {
      draftKey,
      projectId: normalizedProjectId,
      activeAgentId,
      activeModelId: builtin ? builtinDefault(ctx.state.llmConfig, proj) : defaults?.defaultModelId ?? null,
      reasoningEffort: builtin ? builtinDefaultEffort(ctx.state.llmConfig, proj) : defaults?.defaultReasoningEffort ?? null,
      inferenceSpeed: builtin ? null : proj?.defaultInferenceSpeed ?? null,
      executionMode,
    };
  }

  return {
    getDraftConfig: (id: string) => draftConfigsByKey.get(id),
    hasDraftConfig: (id: string) => draftConfigsByKey.has(id),
    setDraftConfig: (id: string, draft: DraftThread) => { draftConfigsByKey.set(id, draft); },
    clearDraftConfig: (id: string) => { draftConfigsByKey.delete(id); draftUserModifiedKeys.delete(id); },
    isDraftModified: (id: string) => draftUserModifiedKeys.has(id),
    forgetProjectDraft, syncProjectDraftSettings, hasDraftContent, resolveNewAgent, buildFreshDraft,
    actions: {
      startDraftThread(projectId: string | null = null): DraftThread {
        const normalizedProjectId = projectId?.trim() || null;
        const draftKey = draftKeyForProject(normalizedProjectId);
        const proj = normalizedProjectId
          ? ctx.state.projects.find((p) => p.projectId === normalizedProjectId)
          : undefined;
        const cached = draftConfigsByKey.get(draftKey);
        const refresh = cached && !normalizedProjectId && !hasDraftContent(draftKey);
        if (refresh) draftUserModifiedKeys.delete(draftKey);
        const draft: DraftThread =
          cached && !refresh
            ? {
              ...cached,
              executionMode: clampExecutionMode(
                cached.executionMode,
                proj?.maxExecutionMode
              ),
            }
            : buildFreshDraft(normalizedProjectId);
        draftConfigsByKey.set(draftKey, draft);
        const scope = ctx.state.threadComputerScopes[draftKey] ?? loadDraftComputerScope(draftKey);
        ctx.setState((prev) => ({
          ...prev,
          threadComputerScopes: scope
            ? { ...prev.threadComputerScopes, [draftKey]: scope }
            : prev.threadComputerScopes,
          activeThreadId: null,
          draftThread: draft,
          activeTab: "chat",
          conversationView: "chat",
          liveTrajectoryByTurn: {},
          trajectoryVersionByThread: {},
          diffDrawerOpen: false,
          diffSelectedFile: null,
          scrollToTurnSeq: null,
          diffTurnSeq: null,
          composerFocusSeq: prev.composerFocusSeq + 1,
        }));
        return draft;
      },

      updateDraftThread(patch: UpdateDraftThreadPatch): boolean {
        const targetKey = patch.draftKey ?? ctx.state.draftThread?.draftKey;
        if (!targetKey) return false;
        const current =
          ctx.state.draftThread?.draftKey === targetKey
            ? ctx.state.draftThread
            : draftConfigsByKey.get(targetKey) ?? null;
        if (!current) return false;

        const project = current.projectId
          ? ctx.state.projects.find((p) => p.projectId === current.projectId)
          : undefined;
        const agentChanged =
          patch.activeAgentId !== undefined &&
          patch.activeAgentId !== current.activeAgentId;
        const nextAgentId = patch.activeAgentId ?? current.activeAgentId;
        const nextModelId =
          patch.activeModelId !== undefined
            ? patch.activeModelId
            : agentChanged
              ? null
              : current.activeModelId;
        const nextEffort =
          patch.reasoningEffort !== undefined
            ? patch.reasoningEffort
            : agentChanged
              ? null
              : current.reasoningEffort;
        const nextSpeed =
          patch.inferenceSpeed !== undefined
            ? patch.inferenceSpeed
            : agentChanged
              ? null
              : current.inferenceSpeed;
        const nextMode = clampExecutionMode(
          patch.executionMode ?? current.executionMode,
          project?.maxExecutionMode
        );

        const builtin = isBuiltinAgent(nextAgentId, ctx.state.customAgents);
        const nextDraft: DraftThread = {
          ...current,
          activeAgentId: nextAgentId,
          activeModelId: builtin
            ? nextModelId ?? builtinDefault(ctx.state.llmConfig, project) : nextModelId,
          reasoningEffort: builtin && !nextModelId ? builtinDefaultEffort(ctx.state.llmConfig, project) : nextEffort,
          inferenceSpeed: builtin ? null : nextSpeed,
          executionMode: nextMode,
        };

        if (patch.activeAgentId !== undefined || patch.activeModelId !== undefined) {
          draftUserModifiedKeys.add(targetKey);
        }
        draftConfigsByKey.set(targetKey, nextDraft);
        if (ctx.state.draftThread?.draftKey === targetKey) {
          ctx.setState((prev) =>
            prev.draftThread?.draftKey === targetKey
              ? { ...prev, draftThread: nextDraft }
              : prev
          );
        }
        return true;
      },

      prepareInterruptedTurn(turn: TurnRecord) {
        const id = turn.threadId;
        const thread = ctx.state.threads.find(item => item.threadId === id);
        if (ctx.state.activeThreadId !== id || !thread || ctx.state.preparingThreads[id] || ctx.state.messageQueues[id] ||
          isThreadRunning(thread, ctx.state.turnsByThread[id]?.at(-1)) || !isBuiltinAgent(thread.activeAgentId, ctx.state.customAgents) ||
          !turn.modelId || thread.activeModelId !== turn.modelId) return;
        const text = recoveryDraft(turn, ctx.state.settings.locale === "zh-CN");
        if (!text) return;
        const t = createTranslator(ctx.state.settings.locale);
        if (!ctx.currentComposerDraft(id).restoreIfEmpty(text, turn.attachments)) {
          ctx.pushToast(t("ollieExistingDraft"), "warn");
          return;
        }
        ctx.setState((prev) => ({ ...prev, composerFocusSeq: prev.composerFocusSeq + 1 }));
        ctx.pushToast(t("ollieResumeHint"));
      },

      prepareContinuation(turn: TurnRecord) {
        const { threadId } = turn;
        const thread = ctx.state.threads.find((th) => th.threadId === threadId);
        const latest = ctx.state.turnsByThread[threadId]?.at(-1);
        if (ctx.state.activeThreadId !== threadId || !thread || latest?.turnId !== turn.turnId ||
          !latest.footprint?.builtinContext?.builtin?.canContinue || isThreadRunning(thread, latest) ||
          ctx.state.preparingThreads[threadId] || ctx.state.messageQueues[threadId]) return;
        const t = createTranslator(ctx.state.settings.locale);
        if (!isBuiltinAgent(thread.activeAgentId, ctx.state.customAgents)) {
          ctx.pushToast(t("ollieReauthorize"), "warn");
          return;
        }
        if (!ctx.currentComposerDraft(threadId).restoreIfEmpty(t("ollieContinuePrompt"))) {
          ctx.pushToast(t("ollieExistingDraft"), "warn");
          return;
        }
        ctx.setState((prev) => ({ ...prev, composerFocusSeq: prev.composerFocusSeq + 1 }));
      },

      insertFromWorkbench(draftId: string, text: string) {
        if (!text || (ctx.state.activeThreadId ?? ctx.state.draftThread?.draftKey) !== draftId) return;
        const draft = ctx.currentComposerDraft(draftId);
        const before = draft.read();
        if (before.pending || before.reEdit) {
          ctx.pushToast(ctx.state.settings.locale === "zh-CN" ? "请先完成当前草稿操作" : "Finish editing the current draft first", "warn");
          return;
        }
        draft.setPrompt(before.prompt ? before.prompt + "\n" + text : text);
        ctx.setState((prev) => ({ ...prev, activeTab: "chat", composerFocusSeq: prev.composerFocusSeq + 1 }));
      },

      setLlmConfig(llmConfig: LlmConfig) {
        // An unconfigured draft can gain its first target when the user returns from
        // Settings. Already selected targets, including stale ones, must stay pinned.
        for (const [key, draft] of draftConfigsByKey) {
          if (draft.activeModelId || !isBuiltinAgent(draft.activeAgentId, ctx.state.customAgents)) continue;
          const project = ctx.state.projects.find((p) => p.projectId === draft.projectId);
          if (project?.ssh) continue;
          const activeModelId = builtinDefault(llmConfig, project);
          if (activeModelId) draftConfigsByKey.set(key, {
            ...draft, activeModelId, reasoningEffort: builtinDefaultEffort(llmConfig, project),
          });
        }
        ctx.setState((prev) => ({
          ...prev, llmConfig,
          draftThread: prev.draftThread && (draftConfigsByKey.get(prev.draftThread.draftKey) ?? prev.draftThread),
        }));
        for (const [id, queue] of Object.entries(ctx.state.messageQueues)) {
          const queueProjectId = ctx.state.threads.find((t) => t.threadId === id)?.projectId
            ?? (ctx.state.draftThread?.draftKey === id ? ctx.state.draftThread.projectId : undefined);
          const queueSsh = ctx.state.projects.find((p) => p.projectId === queueProjectId)?.ssh;
          if (queue.items.some(({ settings, input }) => {
            if (!isBuiltinAgent(settings.agentId, ctx.state.customAgents)) return false;
            const found = findBuiltinModel(llmConfig, settings.modelId);
            return !found || !!builtinInputIssue(found, input.attachments, input.reasoningEffort) ||
              !toolsAvailable(input, ctx.state.settings, found.model.tools, queueSsh) || (input.allowProjectRead && !found.model.tools);
          })) ctx.pauseMessageQueue(id);
        }
      }
    },
  };
}

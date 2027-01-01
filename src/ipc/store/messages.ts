import { createTranslator } from "../../i18n";
import {
  clampExecutionMode,
  configuredTurnModelId,
  isAgentEnabled,
  supportsQueuedSteering
} from "../../utils/agents";
import { builtinInputIssue, executionGrantMatches, findBuiltinModel, isBuiltinAgent, isBuiltinContextFull, isChatgptModel, PROJECT_EXECUTION_VERSION } from "../builtin";
import { clearPreparing, isThreadRunning, reviewerForTurn, type PendingTurn } from "../collaboration";
import {
  saveDraftComputerScope
} from "../computer";
import { createDraftCache } from "../drafts";
import { isCancelled } from "../errors";
import { STEER_BYTES } from "../ollieSteering";
import { toolsAvailable, toolStateIssue } from "../ollieTools";
import type {
  ApprovalDecision,
  QueueEntry,
  QueueMutation,
  SendMessageInput,
  ThreadRecord,
  TurnRecord
} from "../types";
import type { StoreContext } from './ports';
import { errorMessage, isDraftThreadId, queueContext, queueContextChanged, queueNeedsReview, upsertById } from './shared';
import type { DraftThread, MessageQueue, QueuedMessage, QueueSettings } from './state';

/** Per-store messages state and effects; no import of the public store singleton. */
export function createMessages(ctx: Pick<StoreContext, "actions" | "api" | "clearDraftConfig" | "composerDrafts" | "getDraftConfig" | "getLlmConfig" | "hasDraftConfig" | "isScopeSaving" | "pushToast" | "requestPage" | "setState" | "state" | "threadUpdates" | "touchThread">) {
  let nextMessageId = 0;

  const localPreparations = new WeakMap<PendingTurn, "waiting" | "cancelled">();

  const queueDrags = new Map<string, number>();

  const queueWrites = new Map<string, Promise<boolean>>();

  const deferredQueueSync = new Map<string, { entries: QueueEntry[]; paused: boolean }>();

  function queueSettings(thread: ThreadRecord | DraftThread, input?: SendMessageInput): QueueSettings {
    const project = ctx.state.projects.find((p) => p.projectId === thread.projectId);
    const agentId = input?.agentId ?? thread.activeAgentId;
    return {
      agentId,
      modelId: input?.modelId !== undefined ? input.modelId :
        agentId === thread.activeAgentId ? thread.activeModelId : null,
      executionMode: clampExecutionMode(input?.executionMode ?? thread.executionMode, project?.maxExecutionMode),
    };
  }

  function prepareMessage(input: SendMessageInput, thread?: ThreadRecord | DraftThread, queued = false) {
    const agentId = input.agentId ?? thread?.activeAgentId;
    if (!isBuiltinAgent(agentId, ctx.state.customAgents)) return input.toolGrants?.length || input.ollieSkill ? undefined : input;
    const project = ctx.state.projects.find((p) => p.projectId === thread?.projectId);
    const modelId = queued ? input.modelId : input.modelId ??
      (thread?.activeAgentId === agentId ? thread?.activeModelId : undefined);
    const target = findBuiltinModel(ctx.state.llmConfig, modelId);
    const t = createTranslator(ctx.state.settings.locale);
    if (!isAgentEnabled("ollie", ctx.state.settings)) {
      ctx.pushToast(t("savedAgentMissingHint"), "warn", { label: t("openAgentsManager"), onClick: () => ctx.actions.openSettings("agents") });
      return;
    }
    if (!executionGrantMatches(input, thread?.activeModelId, thread && queueSettings(thread).executionMode) ||
      ((input.projectReadVersion === PROJECT_EXECUTION_VERSION || input.toolGrants?.length || input.ollieSkill) && thread?.activeAgentId !== "ollie")) {
      ctx.pushToast(t("ollieReauthorize"), "warn");
      return;
    }
    if (!target || !modelId) {
      ctx.pushToast(t("ollieModelMissing"), "warn", { label: t("ollieConnect"), onClick: () => ctx.actions.openSettings("llm") });
      return;
    }
    const reasoningEffort = input.reasoningEffort !== undefined ? input.reasoningEffort :
      !queued && thread?.activeAgentId === agentId && thread?.activeModelId === modelId ? thread.reasoningEffort : null;
    const issue = builtinInputIssue(target, input.attachments, reasoningEffort);
    if (issue) {
      ctx.pushToast(t(issue), "warn");
      return;
    }
    if (!toolsAvailable(input, ctx.state.settings, target.model.tools, project?.ssh)) {
      ctx.pushToast(t("ollieToolsChanged"), "warn");
      return;
    }
    const toolIssue = toolStateIssue(input.toolGrants, ctx.state.chromeStatus, ctx.state.threadComputerScopes[input.threadId]);
    if (toolIssue) {
      ctx.pushToast(t(toolIssue), "warn");
      return;
    }
    if (input.autoReview || input.inferenceSpeed ||
      (input.allowProjectRead && (!project || !target.model.tools))) {
      ctx.pushToast(t("ollieUnsupported"), "warn");
      return;
    }
    return { ...input, agentId, modelId, reasoningEffort, inferenceSpeed: null };
  }

  function queuedMessage(thread: ThreadRecord | DraftThread, input: SendMessageInput): QueuedMessage {
    const project = ctx.state.projects.find((p) => p.projectId === thread.projectId);
    return {
      ...queueContext(thread, project), requestId: crypto.randomUUID(), uncertain: false,
      id: ++nextMessageId, input, settings: queueSettings(thread, input),
    };
  }

  function durableEntry({ id, settings, editDraft, steering, unsaved, ...entry }: QueuedMessage): QueueEntry {
    return { ...entry, input: { ...entry.input, ...settings } };
  }

  function restoreMessageQueues(entries: QueueEntry[]) {
    const queues: Record<string, MessageQueue> = {};
    for (const entry of entries) {
      const { threadId, agentId, modelId, executionMode } = entry.input;
      if (!agentId || !executionMode || modelId === undefined) throw new Error("Incomplete queued message");
      const queue = queues[threadId] ??= { items: [], paused: true, restored: true };
      queue.items.push({
        ...entry, id: ++nextMessageId,
        settings: { agentId, modelId, executionMode },
      });
    }
    return queues;
  }

  async function flushMessageQueue(threadId: string): Promise<boolean> {
    while (queueWrites.has(threadId)) {
      if (!await queueWrites.get(threadId)) return false;
    }
    return true;
  }

  function persistQueue(threadId: string, change: QueueMutation): Promise<boolean> {
    const previous = queueWrites.get(threadId);
    const write: Promise<boolean> = (async () => {
      if (previous && !await previous) return false;
      try {
        await ctx.api.mutateMessageQueue(threadId, change);
        return true;
      } catch (err) {
        if (change.kind === "add") {
          const saved = await ctx.api.listPendingMessages(threadId).catch(() => []);
          if (saved.some((entry) => entry.requestId === change.entry.requestId)) return true;
        }
        pauseMessageQueue(threadId);
        ctx.pushToast(createTranslator(ctx.state.settings.locale)("queueSaveFailed", { reason: errorMessage(err) }), "error");
        return false;
      }
    })().then(async (ok) => {
      if (queueWrites.get(threadId) !== write) return ok;
      if (!ok) {
        try {
          const saved = await ctx.api.listPendingMessages(threadId);
          if (isDraftThreadId(threadId) || ctx.state.threads.some((th) => th.threadId === threadId)) {
            setMessageQueue(threadId, restoreMessageQueues(saved)[threadId]?.items ?? [], true);
          }
        } catch {
          pauseMessageQueue(threadId);
        }
      }
      if (queueWrites.get(threadId) === write) {
        queueWrites.delete(threadId);
        const deferred = deferredQueueSync.get(threadId);
        deferredQueueSync.delete(threadId);
        if (ok) {
          if (deferred) syncMessageQueue(threadId, deferred.entries, deferred.paused);
          scheduleNextMessage(threadId);
        }
      }
      return ok;
    });
    queueWrites.set(threadId, write);
    return write;
  }

  async function retainFirstSubmission(item: QueuedMessage) {
    const { threadId } = item.input;
    const prepend = (head: QueuedMessage) => {
      const rest = ctx.state.messageQueues[threadId]?.items.filter((i) => i.requestId !== head.requestId) ?? [];
      setMessageQueue(threadId, [head, ...rest], true);
    };
    prepend({ ...item, unsaved: false });
    const saved = await persistQueue(threadId, { kind: "add", entry: durableEntry(item), front: true });
    if (!saved && (isDraftThreadId(threadId) ? ctx.hasDraftConfig(threadId)
      : ctx.state.threads.some((th) => th.threadId === threadId))) {
      prepend({ ...item, unsaved: true });
    }
    return saved;
  }

  function currentComposerDraft(threadId: string) {
    return ctx.state.messageQueues[threadId]?.items.find((item) => item.editDraft)?.editDraft
      ?? ctx.composerDrafts.forThread(threadId);
  }

  function setMessageQueue(threadId: string, items: MessageQueue["items"], paused: boolean) {
    ctx.setState((prev) => {
      const messageQueues = { ...prev.messageQueues };
      if (items.length) messageQueues[threadId] = { items, paused, restored: paused && messageQueues[threadId]?.restored };
      else delete messageQueues[threadId];
      return { ...prev, messageQueues };
    });
  }

  function syncMessageQueue(threadId: string, entries: QueueEntry[], paused: boolean) {
    if (queueDrags.has(threadId) || queueWrites.has(threadId)) {
      deferredQueueSync.set(threadId, { entries, paused });
      return;
    }
    const existing = ctx.state.messageQueues[threadId];
    const byRequestId = new Map(existing?.items.map((item) => [item.requestId, item]));
    const unsavedItems = existing?.items.filter((item) => item.unsaved) ?? [];
    const synced: QueuedMessage[] = [];
    for (const entry of entries) {
      const { agentId, modelId, executionMode } = entry.input;
      if (!agentId || !executionMode || modelId === undefined) continue;
      const prev = byRequestId.get(entry.requestId);
      synced.push({
        ...entry,
        id: prev?.id ?? ++nextMessageId,
        settings: { agentId, modelId, executionMode },
        ...(prev?.editDraft ? { editDraft: prev.editDraft } : {}),
        ...(prev?.steering ? { steering: prev.steering } : {}),
      });
    }
    const merged = [...unsavedItems, ...synced];
    const wasPaused = existing?.paused ?? false;
    const nextPaused = merged.length > 0 ? paused : false;
    const restored = nextPaused && Boolean(existing?.restored);
    ctx.setState((prev) => {
      const messageQueues = { ...prev.messageQueues };
      if (merged.length) {
        messageQueues[threadId] = { items: merged, paused: nextPaused, restored };
      } else {
        delete messageQueues[threadId];
      }
      return { ...prev, messageQueues };
    });
    if (wasPaused && !nextPaused && merged.length > 0) {
      scheduleNextMessage(threadId);
    }
  }

  function pauseMessageQueue(threadId: string) {
    const queue = ctx.state.messageQueues[threadId];
    if (queue && !queue.paused) setMessageQueue(threadId, queue.items, true);
  }

  function updateQueuedMessage(threadId: string, item: QueuedMessage) {
    const queue = ctx.state.messageQueues[threadId];
    if (!queue) return;
    const items = queue.items.map((entry) => entry.id === item.id ? item : entry);
    setMessageQueue(threadId, items, queue.paused);
  }

  function scheduleNextMessage(threadId: string) {
    if (!ctx.state.messageQueues[threadId] || ctx.state.preparingThreads[threadId] || ctx.state.turnSaveFailures[threadId]) return;
    const thread = ctx.state.threads.find((th) => th.threadId === threadId);
    if (!thread || isThreadRunning(thread, ctx.state.turnsByThread[threadId]?.at(-1))) return;
    queueMicrotask(async () => {
      const queue = ctx.state.messageQueues[threadId];
      if (!queue || queue.paused || queueDrags.has(threadId) || queueWrites.has(threadId) ||
        ctx.state.preparingThreads[threadId] || ctx.state.forkingThreads[threadId] || ctx.state.turnSaveFailures[threadId]) return;
      const current = ctx.state.threads.find((th) => th.threadId === threadId);
      if (!current || isThreadRunning(current, ctx.state.turnsByThread[threadId]?.at(-1))) return;
      const [head, ...rest] = queue.items;
      // Never send a half-edited message or race an outstanding steer acknowledgement.
      if (!head || head.editDraft || queue.items.some((item) => item.steering)) return;
      if (head.unsaved || head.uncertain || queueContextChanged(head, current, ctx.state.projects.find((p) => p.projectId === current.projectId))) {
        pauseMessageQueue(threadId);
        return;
      }
      setMessageQueue(threadId, rest, false);
      const sent = await ctx.actions.sendMessage(head.input, head.settings, head);
      if (!sent && ctx.state.threads.some((th) => th.threadId === threadId)) {
        const pending = ctx.state.messageQueues[threadId]?.items ?? [];
        if (pending.some((item) => item.requestId === head.requestId)) return;
        // Preserve follow-ups added while the native scheduler was preparing this turn.
        setMessageQueue(threadId, [head, ...pending], true);
      }
    });
  }

  async function sendPreparedMessage(input: SendMessageInput, requestId?: string) {
    try {
      return await ctx.api.sendMessage(input, requestId);
    } catch (error) {
      // A failed token refresh can invalidate the local account and model list
      // before a turn exists. Never overwrite a newer choice made in Settings.
      if (isChatgptModel(input.modelId)) {
        const previous = ctx.state.llmConfig;
        const current = await ctx.getLlmConfig().catch(() => null);
        if (current && ctx.state.llmConfig === previous) ctx.actions.setLlmConfig(current);
      }
      throw error;
    }
  }

  async function submitTurn(
    threadId: string,
    job: PendingTurn,
    invoke: () => Promise<TurnRecord> | undefined,
    requestId?: string,
  ): Promise<boolean> {
    if (ctx.state.preparingThreads[threadId] || ctx.state.forkingThreads[threadId]) return false;
    if (localPreparations.get(job) === "cancelled") return false;
    localPreparations.set(job, "waiting");
    ctx.setState((prev) => ({
      ...prev,
      preparingThreads: { ...prev.preparingThreads, [threadId]: job },
    }));
    let started: TurnRecord | undefined;
    try {
      const settings = ctx.threadUpdates.pending(threadId);
      if (settings && !(await settings)) return false;
      if (localPreparations.get(job) === "cancelled" || ctx.state.preparingThreads[threadId] !== job) return false;
      localPreparations.delete(job);
      started = await invoke();
      return !!started;
    } catch (err) {
      if (requestId && await ctx.api.queueReceipt(threadId, requestId).catch(() => null)) {
        // Keep follow-ups paused until the user can inspect the committed turn.
        if (ctx.state.threads.some((th) => th.threadId === threadId)) await ctx.requestPage(threadId, null, true);
        return true;
      }
      const reason = errorMessage(err);
      if (!isCancelled(err)) {
        const t = createTranslator(ctx.state.settings.locale);
        ctx.pushToast(t(job.kind === "review" ? "reviewFailed" : "sendFailed", {
          reason: isBuiltinContextFull(reason) ? t(requestId ? "ollieQueueContextFull" : "ollieContextFull") : reason,
        }), "error");
      }
      return false;
    } finally {
      ctx.setState((prev) => {
        const preparingThreads = clearPreparing(prev.preparingThreads, threadId, job);
        return preparingThreads === prev.preparingThreads ? prev : { ...prev, preparingThreads };
      });
      // A very short turn can finish before its start acknowledgement arrives.
      const last = ctx.state.turnsByThread[threadId]?.at(-1);
      if (!started) pauseMessageQueue(threadId);
      else if (last?.turnId === started.turnId && last.status === "completed") scheduleNextMessage(threadId);
    }
  }

  function updateOlliePause(threadId: string, turnId: string, paused: boolean, hydrate = false) {
    ctx.setState((prev) => {
      const turns = prev.turnsByThread[threadId];
      const last = turns?.at(-1);
      // A late reply cannot change a newer event, finished turn or queued successor.
      if (!turns || !last || last.turnId !== turnId || last.status !== "running" ||
        !isBuiltinAgent(last.agentId, prev.customAgents) || last.olliePaused === paused ||
        (hydrate && last.olliePaused !== undefined)) return prev;
      return {
        ...prev,
        turnsByThread: { ...prev.turnsByThread, [threadId]: [...turns.slice(0, -1), { ...last, olliePaused: paused }] },
      };
    });
  }

  return {
    forgetQueueDrag: (id: string) => { queueDrags.delete(id); deferredQueueSync.delete(id); },
    restoreMessageQueues, currentComposerDraft, setMessageQueue, syncMessageQueue, pauseMessageQueue, scheduleNextMessage, updateOlliePause,
    actions: {
      pauseMessageQueue(threadId: string) {
        pauseMessageQueue(threadId);
        if (!isDraftThreadId(threadId) && ctx.api.isTauriRuntime()) {
          void ctx.api.setMessageQueuePaused?.(threadId, true).catch(() => {});
        }
      },

      flushMessageQueue,

      async retryTurnSave(threadId: string) {
        const failure = ctx.state.turnSaveFailures[threadId];
        if (!failure) return;
        try {
          await ctx.api.retryTurnSave(threadId, failure.turn.turnId);
        } catch (error) {
          ctx.pushToast(errorMessage(error), "error");
        }
      },

      async sendDraftMessage(input: SendMessageInput, queued?: QueueSettings): Promise<boolean> {
        if (!isDraftThreadId(input.threadId)) {
          return ctx.actions.sendMessage(input);
        }
        const draftKey = input.threadId;
        if (ctx.state.preparingThreads[draftKey] || ctx.state.forkingThreads[draftKey]) {
          return false;
        }
        const draft =
          ctx.state.draftThread?.draftKey === draftKey
            ? ctx.state.draftThread
            : ctx.getDraftConfig(draftKey) ?? null;
        if (!draft) {
          return false;
        }

        const source = ctx.composerDrafts.forThread(draftKey);
        const retry = ctx.state.messageQueues[draftKey]?.items[0];
        if (retry) {
          if (retry.settings !== queued || retry.editDraft || retry.uncertain ||
            queueContextChanged(retry, draft, ctx.state.projects.find((p) => p.projectId === draft.projectId)) ||
            queueNeedsReview(retry.settings, queueSettings(draft), retry.input.projectReadVersion, retry.input.toolGrants)) {
            return false;
          }
          input = { ...retry.input, ...retry.settings };
        }
        const prepared = prepareMessage(input, draft, !!retry);
        if (!prepared) return false;
        input = prepared;
        // Retrying a failed creation must carry the new draft across untouched.
        const finishRetry = retry && source.begin(source.read(), "send");
        if (retry && !finishRetry) return false;
        const submitted = source.read();
        // Only the submitted files move with the first message. Edits made while
        // creating the conversation belong to the next draft, even on failure.
        const followUp = () => {
          const latest = source.read();
          if (latest.pending !== submitted.pending) return;
          const prompt = retry || latest.revision !== submitted.revision ? latest.prompt : "";
          const files = retry ? latest.attachments : latest.attachments.filter((file) =>
            !input.attachments?.some((sent) => sent.attachmentId === file.attachmentId));
          return { prompt, files, changed: latest.revision !== submitted.revision };
        };
        const job: PendingTurn = { kind: "message" };
        localPreparations.set(job, "waiting");
        if (retry) setMessageQueue(draftKey, [], false);
        ctx.setState((prev) => ({
          ...prev,
          preparingThreads: { ...prev.preparingThreads, [draftKey]: job },
        }));

        const project = draft.projectId
          ? ctx.state.projects.find((p) => p.projectId === draft.projectId)
          : undefined;
        const effectiveMode = clampExecutionMode(
          input.executionMode ?? draft.executionMode,
          project?.maxExecutionMode
        );

        const requestedScope = ctx.state.threadComputerScopes[draftKey];
        const pendingDraftScope = requestedScope?.mode === "locked_window" && !ctx.state.settings.computerUse?.enabled
          ? { mode: "paused" as const }
          : requestedScope;
        let created: ThreadRecord;
        try {
          created = await ctx.api.createThread({
            projectId: draft.projectId,
            agentId: input.agentId ?? draft.activeAgentId,
            modelId: input.modelId !== undefined ? input.modelId : draft.activeModelId,
            reasoningEffort:
              input.reasoningEffort !== undefined
                ? input.reasoningEffort
                : draft.reasoningEffort,
            inferenceSpeed:
              input.inferenceSpeed !== undefined
                ? input.inferenceSpeed
                : draft.inferenceSpeed,
            executionMode: effectiveMode,
          }, pendingDraftScope, retry?.requestId);
        } catch (err) {
          if (ctx.state.preparingThreads[draftKey] === job) {
            const edits = followUp();
            if (retry) {
              finishRetry?.(false);
              setMessageQueue(draftKey, [retry], true);
            } else if (edits && (edits.changed || edits.files.length)) {
              // No real thread exists yet. Separate the original submission
              // from the user's edits and expose the same explicit retry.
              ctx.composerDrafts.discard(draftKey);
              if (edits.prompt || edits.files.length) {
                source.restoreIfEmpty(edits.prompt, edits.files);
                await retainFirstSubmission(queuedMessage(draft, input));
              } else {
                source.restoreIfEmpty(input.prompt, input.attachments);
              }
            }
          }
          ctx.setState((prev) => {
            const preparingThreads = clearPreparing(prev.preparingThreads, draftKey, job);
            return preparingThreads === prev.preparingThreads
              ? prev
              : { ...prev, preparingThreads };
          });
          const t = createTranslator(ctx.state.settings.locale);
          ctx.pushToast(t("sendFailed", { reason: errorMessage(err) }), "error");
          return false;
        }

        if (ctx.state.preparingThreads[draftKey] !== job) return false;
        const target = ctx.composerDrafts.forThread(created.threadId);
        const edits = followUp();
        // Release the reusable draft key now, not when the CLI finally replies.
        if (edits) {
          const { prompt, files } = edits;
          ctx.composerDrafts.discard(draftKey);
          if ((prompt || files.length) && !target.restoreIfEmpty(prompt, files)) {
            source.restoreIfEmpty(prompt, files);
          }
        }
        ctx.touchThread(created.threadId);
        try { saveDraftComputerScope(draftKey); } catch { /* Keep the safer restriction on the next draft. */ }
        ctx.clearDraftConfig(draftKey);
        ctx.setState((prev) => {
          const stillOnDraft = prev.draftThread?.draftKey === draftKey;
          const preparingThreads = clearPreparing(prev.preparingThreads, draftKey, job);
          let threadComputerScopes = prev.threadComputerScopes;
          if (draftKey in prev.threadComputerScopes) {
            threadComputerScopes = { ...prev.threadComputerScopes };
            delete threadComputerScopes[draftKey];
            if (pendingDraftScope) {
              threadComputerScopes[created.threadId] = pendingDraftScope;
            }
          }
          return {
            ...prev,
            threads: upsertById(prev.threads, created, (t) => t.threadId),
            turnsByThread: {
              ...prev.turnsByThread,
              [created.threadId]: prev.turnsByThread[created.threadId] ?? [],
            },
            loadedTurnThreads: { ...prev.loadedTurnThreads, [created.threadId]: true },
            preparingThreads,
            threadComputerScopes,
            activeThreadId: stillOnDraft ? created.threadId : prev.activeThreadId,
            draftThread: stillOnDraft ? null : prev.draftThread,
            activeTab: stillOnDraft ? "chat" : prev.activeTab,
            scrollToTurnSeq: stillOnDraft ? null : prev.scrollToTurnSeq,
            diffTurnSeq: stillOnDraft ? null : prev.diffTurnSeq,
          };
        });

        const message = { ...input, threadId: created.threadId, executionMode: effectiveMode };
        const sent = await submitTurn(created.threadId, job, () => {
          const checked = prepareMessage(message, created, !!retry);
          return checked && sendPreparedMessage(checked, retry?.requestId);
        }, retry?.requestId);
        if (sent) return true;
        if (!ctx.state.threads.some((th) => th.threadId === created.threadId)) return false;
        const queue = ctx.state.messageQueues[created.threadId];
        if (retry) {
          const moved = { ...retry, ...queueContext(created, project), input: message };
          setMessageQueue(created.threadId, [moved, ...(queue?.items ?? [])], true);
          return false;
        }
        if (queue || !target.restoreIfEmpty(input.prompt, input.attachments)) {
          await retainFirstSubmission(queuedMessage(created, message));
        }
        return false;
      },

      async sendOrQueueMessage(input: SendMessageInput): Promise<boolean> {
        const { threadId } = input;
        if (isDraftThreadId(threadId)) return ctx.actions.sendMessage(input);
        const thread = ctx.state.threads.find((th) => th.threadId === threadId);
        if (!thread || ctx.state.forkingThreads[threadId]) return false;
        const queue = ctx.state.messageQueues[threadId];
        const busy = ctx.state.preparingThreads[threadId] || isThreadRunning(thread, ctx.state.turnsByThread[threadId]?.at(-1));
        if (!busy && !queue) return ctx.actions.sendMessage(input);
        // Replacing history must always be an explicit, immediate action.
        if (input.editFromSeq != null) return false;
        const prepared = prepareMessage(input, thread);
        if (!prepared) return false;
        const item = queuedMessage(thread, prepared);
        setMessageQueue(threadId, [...(queue?.items ?? []), item], queue?.paused ?? false);
        return persistQueue(threadId, { kind: "add", entry: durableEntry(item), front: false });
      },

      beginQueueReorder(threadId: string, id: number) {
        const items = ctx.state.messageQueues[threadId]?.items;
        if (!items || items.length < 2 || queueDrags.has(threadId) ||
          !items.some((item) => item.id === id) || items.some((item) => item.steering)) return false;
        queueDrags.set(threadId, id);
        return true;
      },

      finishQueueReorder(threadId: string, id: number, targetId?: number) {
        if (queueDrags.get(threadId) !== id) return;
        queueDrags.delete(threadId);
        const queue = ctx.state.messageQueues[threadId];
        if (!queue) return;
        const from = queue.items.findIndex((item) => item.id === id);
        const to = queue.items.findIndex((item) => item.id === targetId);
        if (from >= 0 && to >= 0 && from !== to) {
          const items = queue.items.slice();
          const [moved] = items.splice(from, 1);
          items.splice(to, 0, moved!);
          setMessageQueue(threadId, items, queue.paused);
          void persistQueue(threadId, { kind: "order", requestIds: items.map((item) => item.requestId) });
        } else {
          const deferred = deferredQueueSync.get(threadId);
          deferredQueueSync.delete(threadId);
          if (deferred) syncMessageQueue(threadId, deferred.entries, deferred.paused);
        }
        scheduleNextMessage(threadId);
      },

      removeQueuedMessage(threadId: string, id: number) {
        const queue = ctx.state.messageQueues[threadId];
        const item = queue?.items.find((item) => item.id === id);
        if (!queue || !item || item.steering) return;
        setMessageQueue(threadId, queue.items.filter((item) => item.id !== id), queue.paused);
        void persistQueue(threadId, { kind: "remove", requestId: item.requestId });
        if (queue.items[0]?.id === id) scheduleNextMessage(threadId);
      },

      beginQueuedEdit(threadId: string, id: number) {
        const items = ctx.state.messageQueues[threadId]?.items;
        const item = items?.find((entry) => entry.id === id);
        if (!item || item.unsaved || item.uncertain || item.steering || items?.some((entry) => entry.editDraft)) return;
        // Keep the edit alive across thread switches, but never persist it over
        // the regular draft. Late picker replies only reach this instance.
        const editDraft = createDraftCache(1, Infinity).forThread(threadId);
        editDraft.setPrompt(item.input.prompt);
        if (item.input.attachments?.length) {
          editDraft.begin(editDraft.read(), "stage")?.(true, item.input.attachments);
        }
        updateQueuedMessage(threadId, { ...item, editDraft });
        return editDraft;
      },

      finishQueuedEdit(threadId: string, id: number, save: boolean,
        read?: Pick<SendMessageInput, "allowProjectRead" | "projectReadVersion" | "toolGrants" | "ollieSkill">) {
        const item = ctx.state.messageQueues[threadId]?.items.find((entry) => entry.id === id);
        if (!item?.editDraft) return;
        const { prompt, attachments, pending } = item.editDraft.read();
        if (save && (pending || (!prompt.trim() && !attachments.length))) return;
        if (save && isBuiltinAgent(item.settings.agentId, ctx.state.customAgents)) {
          const target = findBuiltinModel(ctx.state.llmConfig, item.settings.modelId);
          const issue = builtinInputIssue(target, attachments, item.input.reasoningEffort);
          if (issue) {
            ctx.pushToast(createTranslator(ctx.state.settings.locale)(issue), "warn");
            return;
          }
        }
        const input = save ? {
          ...item.input,
          // Editing replaces the original grant. Only choices made in this editor survive.
          ...((item.input.toolGrants || read?.toolGrants) && { toolGrants: read?.toolGrants }),
          ...((item.input.ollieSkill || read?.ollieSkill) && { ollieSkill: read?.ollieSkill }),
          ...((read || item.input.projectReadVersion === PROJECT_EXECUTION_VERSION) && {
            allowProjectRead: !!read?.allowProjectRead,
            projectReadVersion: read?.allowProjectRead ? read.projectReadVersion : undefined,
          }),
          prompt: prompt.trim() ? prompt : "",
          attachments: attachments.length ? attachments : undefined,
        } : item.input;
        const updated = { ...item, input, editDraft: undefined };
        updateQueuedMessage(threadId, updated);
        if (save) void persistQueue(threadId, { kind: "replace", entry: durableEntry(updated) });
        scheduleNextMessage(threadId);
      },

      async steerQueuedMessage(threadId: string, id: number): Promise<boolean> {
        if (queueWrites.has(threadId) && !await flushMessageQueue(threadId)) return false;
        const queue = ctx.state.messageQueues[threadId];
        const item = queue?.items.find((entry) => entry.id === id);
        const turn = ctx.state.turnsByThread[threadId]?.at(-1);
        const thread = ctx.state.threads.find((th) => th.threadId === threadId);
        const project = thread ? ctx.state.projects.find((p) => p.projectId === thread.projectId) : undefined;
        const runningSettings = turn
          ? { agentId: turn.agentId, modelId: configuredTurnModelId(turn), executionMode: turn.executionMode }
          : null;
        if (!queue || !item || !thread || item.unsaved || item.uncertain || item.editDraft || queueDrags.has(threadId) ||
          isBuiltinAgent(item.settings.agentId, ctx.state.customAgents) ||
          queueContextChanged(item, thread, project) ||
          queueNeedsReview(item.settings, queueSettings(thread)) ||
          queue.items.some((entry) => entry.steering) ||
          !turn || !runningSettings || turn.status !== "running" || turn.reviewOfSeq != null ||
          ctx.state.preparingThreads[threadId] ||
          !supportsQueuedSteering(turn.agentId, ctx.state.customAgents, Boolean(project?.ssh)) ||
          queueNeedsReview(runningSettings, item.settings) ||
          item.input.attachments?.length || !item.input.prompt.trim()) return false;

        updateQueuedMessage(threadId, { ...item, steering: true });
        const accepted = await ctx.actions.steerTurn(threadId, item.input.prompt.trim(), item.requestId)
          || !!await ctx.api.queueReceipt(threadId, item.requestId).catch(() => null);
        const latest = ctx.state.messageQueues[threadId];
        if (!latest) return accepted;
        if (accepted) {
          setMessageQueue(threadId, latest.items.filter((entry) => entry.id !== id), latest.paused);
        } else {
          const saved = await ctx.api.listPendingMessages(threadId).catch(() => undefined);
          const uncertain = saved?.find((entry) => entry.requestId === item.requestId)?.uncertain ?? true;
          const current = ctx.state.turnsByThread[threadId]?.at(-1);
          if (uncertain || current?.turnId !== turn.turnId || current.status !== "running") pauseMessageQueue(threadId);
          updateQueuedMessage(threadId, { ...item, uncertain });
        }
        scheduleNextMessage(threadId);
        return accepted;
      },

      applyCurrentQueueSettings(threadId: string, id: number) {
        const queue = ctx.state.messageQueues[threadId];
        const head = queue?.items[0];
        const thread = ctx.getDraftConfig(threadId) ?? ctx.state.threads.find((th) => th.threadId === threadId);
        if (!queue?.paused || !head || head.id !== id || head.uncertain || head.editDraft || head.steering ||
          !thread || ctx.threadUpdates.pending(threadId) || ctx.state.preparingThreads[threadId] ||
          ("status" in thread && isThreadRunning(thread, ctx.state.turnsByThread[threadId]?.at(-1)))) return;
        const settings = queueSettings(thread);
        // Opting into a new recipient must not also elevate a stricter queued
        // permission or silently share the request with a different reviewer.
        settings.executionMode = clampExecutionMode(head.settings.executionMode, settings.executionMode);
        const input = prepareMessage({
          ...head.input, ...settings,
          reasoningEffort: thread.reasoningEffort,
          inferenceSpeed: thread.inferenceSpeed ?? null,
          autoReview: head.settings.agentId === settings.agentId && !!head.input.autoReview,
          // A new recipient or workspace needs fresh consent for reading files.
          allowProjectRead: false,
          projectReadVersion: undefined,
          toolGrants: undefined,
          ollieSkill: undefined,
        }, thread);
        if (!input) return;
        const project = ctx.state.projects.find((p) => p.projectId === thread.projectId);
        const updated = { ...head, ...queueContext(thread, project), input, settings };
        updateQueuedMessage(threadId, updated);
        void persistQueue(threadId, { kind: "replace", entry: durableEntry(updated) });
      },

      resumeMessageQueue(threadId: string) {
        const queue = ctx.state.messageQueues[threadId];
        if (!queue?.paused || ctx.state.preparingThreads[threadId] || ctx.state.forkingThreads[threadId] || ctx.state.turnSaveFailures[threadId]) return;
        if (queue.items[0]?.unsaved) {
          void retainFirstSubmission(queue.items[0]);
          return;
        }
        if (isDraftThreadId(threadId)) {
          if (queueWrites.has(threadId)) {
            void flushMessageQueue(threadId).then((ok) => { if (ok) ctx.actions.resumeMessageQueue(threadId); });
            return;
          }
          const head = queue.items[0];
          if (head) void ctx.actions.sendMessage(head.input, head.settings);
          return;
        }
        const thread = ctx.state.threads.find((th) => th.threadId === threadId);
        if (!thread || isThreadRunning(thread, ctx.state.turnsByThread[threadId]?.at(-1))) return;
        setMessageQueue(threadId, queue.items, false);
        if (ctx.api.isTauriRuntime()) {
          void ctx.api.setMessageQueuePaused?.(threadId, false).catch(() => {});
        }
        scheduleNextMessage(threadId);
      },

      async sendMessage(input: SendMessageInput, queued?: QueueSettings, item?: QueuedMessage) {
        if (ctx.state.turnSaveFailures[input.threadId]) {
          ctx.pushToast(ctx.state.settings.locale === "zh-CN" ? "请先重试保存上一轮结果。" : "Retry saving the previous turn first.", "error");
          return false;
        }
        if (ctx.isScopeSaving(input.threadId)) {
          ctx.pushToast(createTranslator(ctx.state.settings.locale)("computerScopeBusy"), "warn");
          return false;
        }
        const source = ctx.getDraftConfig(input.threadId) ?? ctx.state.threads.find((th) => th.threadId === input.threadId);
        const projectId = source?.projectId;
        const ssh = ctx.state.projects.find((p) => p.projectId === projectId)?.ssh;
        if (ssh && !ctx.state.connectedSsh.has(ssh.identity)) {
          ctx.pushToast(createTranslator(ctx.state.settings.locale)("sshOfflineDraft"), "warn");
          return false;
        }
        if (isDraftThreadId(input.threadId)) {
          return ctx.actions.sendDraftMessage(input, queued);
        }
        const prepared = prepareMessage(input, source, !!queued);
        if (!prepared) return false;
        return submitTurn(input.threadId, { kind: "message" }, () => {
          const thread = ctx.state.threads.find((th) => th.threadId === input.threadId);
          const checked = prepareMessage(prepared, thread, !!queued);
          if (!checked) return;
          if (!queued) return sendPreparedMessage(checked);
          // Re-read after pending preference writes, including on automatic
          // dispatch after a review, reorder or queue edit.
          if (!thread || !item || queueNeedsReview(queued, queueSettings(thread), item.input.projectReadVersion, item.input.toolGrants) ||
            queueContextChanged(item, thread, ctx.state.projects.find((p) => p.projectId === thread.projectId))) return;
          return sendPreparedMessage({ ...checked, ...queued }, item.requestId);
        }, item?.requestId);
      },

      async reviewTurn(source: TurnRecord) {
        const agentId = reviewerForTurn(source);
        if (!agentId) return false;
        const { threadId, seq } = source;
        return submitTurn(threadId, { kind: "review", turnSeq: seq, agentId },
          () => ctx.api.reviewTurn(threadId, seq));
      },

      async loadOlliePause(threadId: string, turnId: string) {
        try {
          const paused = await ctx.api.getOlliePaused(threadId, turnId);
          updateOlliePause(threadId, turnId, paused, true);
        } catch {
          // The runner may already have finished while the view was mounting.
        }
      },

      async setOlliePaused(threadId: string, turnId: string, paused: boolean) {
        const turn = ctx.state.turnsByThread[threadId]?.at(-1);
        if (!turn || turn.turnId !== turnId || turn.status !== "running" ||
          !isBuiltinAgent(turn.agentId, ctx.state.customAgents)) return false;
        try {
          await ctx.api.setOlliePaused(threadId, turnId, paused);
          updateOlliePause(threadId, turnId, paused);
          return true;
        } catch (err) {
          ctx.pushToast(errorMessage(err), "error");
          return false;
        }
      },

      async steerTurn(threadId: string, note: string, requestId?: string, expectedTurnId?: string) {
        try {
          const current = ctx.state.turnsByThread[threadId]?.at(-1);
          if (expectedTurnId && (current?.turnId !== expectedTurnId || current.status !== "running")) return false;
          if (isBuiltinAgent(current?.agentId, ctx.state.customAgents) &&
            (requestId || current?.status !== "running" || !note.trim() ||
              new TextEncoder().encode(note.trim()).length > STEER_BYTES ||
              ctx.state.pendingApprovals.some(gate => gate.turnId === current.turnId))) return false;
          await ctx.api.steerTurn(threadId, note, requestId, current?.turnId);
          // The native acknowledgement follows persistence. A final event may
          // already have arrived with the same note while awaiting the IPC call.
          ctx.setState((prev) => {
            const turns = prev.turnsByThread[threadId];
            const last = turns?.at(-1);
            if (!current || !turns || !last || last.turnId !== current.turnId ||
              last.status !== "running" || last.steeringNotes.length !== current.steeringNotes.length) return prev;
            const updated = { ...last, steeringNotes: [...last.steeringNotes, note.trim()] };
            return {
              ...prev,
              turnsByThread: { ...prev.turnsByThread, [threadId]: [...turns.slice(0, -1), updated] },
            };
          });
          return true;
        } catch (err) {
          ctx.pushToast(errorMessage(err), "error");
          return false;
        }
      },

      cancelLocalPreparation(threadId: string, job: PendingTurn) {
        if (ctx.state.preparingThreads[threadId] !== job || !localPreparations.has(job)) return false;
        localPreparations.set(job, "cancelled");
        pauseMessageQueue(threadId);
        return true;
      },

      async cancelTurn(threadId: string) {
        const preparing = ctx.state.preparingThreads[threadId];
        // Before submission, cancel only the local job. A thread-wide cancel
        // arriving late could otherwise stop the user's next attempt.
        if (preparing && ctx.actions.cancelLocalPreparation(threadId, preparing)) return;
        pauseMessageQueue(threadId);
        if (isDraftThreadId(threadId)) return;
        try {
          await ctx.api.cancelTurn(threadId);
        } catch (err) {
          ctx.pushToast(`Cancel failed: ${errorMessage(err)}`, "error");
        }
      },

      async resolveApproval(
        approvalId: string,
        decision: ApprovalDecision,
        reason?: string | null
      ) {
        try {
          await ctx.api.resolveApproval(approvalId, decision, reason);
        } catch (err) {
          ctx.pushToast(`Approval error: ${errorMessage(err)}`, "error");
        }
      },

      async answerQuestion(questionId: string, answer: string) {
        try {
          await ctx.api.answerQuestion(questionId, answer);
        } catch (err) {
          ctx.pushToast(`Answer error: ${errorMessage(err)}`, "error");
        }
      }
    },
  };
}

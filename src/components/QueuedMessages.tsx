import React, { useEffect, useRef } from "react";
import { Compass, GripVertical, ListOrdered, Loader2, Paperclip, Pencil, Play, X } from "lucide-react";
import { useI18n } from "../i18n";
import { browserAutoAvailable, computerAutoAvailable, TOOL_LABELS, toolStateIssue, toolsAvailable, webAutoAvailable } from "../ipc/ollieTools";
import { builtinInputIssue, builtinModelName, findBuiltinModel, isBuiltinAgent, PROJECT_EXECUTION_VERSION, PROJECT_READ_VERSION } from "../ipc/builtin";
import { queueContextChanged, queueNeedsReview, storeActions, useStoreSelector, type MessageQueue, type QueueSettings } from "../ipc/store";
import { configuredTurnModelId, formatEffortLabel, formatModeLabel, getAgentMeta } from "../utils/agents";

interface QueuedMessagesProps {
  threadId: string;
  queue: MessageQueue;
  current: QueueSettings;
  canSteer: boolean;
  canResume: boolean;
  canEdit: boolean;
}

function useQueueDrag(threadId: string) {
  const cancelDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelDrag.current?.(), [threadId]);

  return (event: React.PointerEvent<HTMLButtonElement>, id: number) => {
    if (event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
    const handle: HTMLButtonElement = event.currentTarget;
    const row = handle.closest("li");
    const list = row?.closest("ol");
    if (!row || !list) return;
    event.preventDefault();
    const { pointerId } = event;
    handle.setPointerCapture(pointerId);
    if (!storeActions.beginQueueReorder(threadId, id)) {
      handle.releasePointerCapture(pointerId);
      return;
    }
    const offset = event.clientY - row.getBoundingClientRect().top;
    const controller = new AbortController();
    const { signal } = controller;
    let pointerY = event.clientY;
    let frame = 0;
    let target = row;

    // Keep the DOM order stable under pointer capture. Only the preview moves
    // until drop, so Escape can restore the queue without a second write.
    const preview = () => {
      frame = 0;
      const bounds = list.getBoundingClientRect();
      const scroll = pointerY < bounds.top + 10 ? -6 : pointerY > bounds.bottom - 10 ? 6 : 0;
      if (scroll) {
        const previous = list.scrollTop;
        list.scrollTop += scroll;
        if (previous !== list.scrollTop) frame = requestAnimationFrame(preview);
      }
      const height = row.offsetHeight;
      const start = row.offsetTop;
      const top = Math.max(0, Math.min(list.scrollHeight - height, pointerY - bounds.top + list.scrollTop - offset));
      target = row;
      for (const other of list.querySelectorAll("li")) {
        if (other === row) continue;
        const middle = other.offsetTop + other.offsetHeight / 2;
        let shift = 0;
        if (middle < start && top < middle) {
          shift = height;
          if (target === row) target = other;
        } else if (middle > start && top + height > middle) {
          shift = -height;
          target = other;
        }
        other.style.transform = shift ? `translateY(${shift}px)` : "";
      }
      row.style.transform = `translateY(${top - start}px)`;
    };

    const end = (commit: boolean) => {
      controller.abort();
      cancelDrag.current = null;
      cancelAnimationFrame(frame);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      list.classList.remove("is-reordering");
      row.classList.remove("is-dragged");
      for (const item of list.querySelectorAll("li")) item.style.transform = "";
      storeActions.finishQueueReorder(threadId, id, commit ? Number(target.dataset.queueId) : undefined);
    };
    const cancel = () => end(false);
    cancelDrag.current = cancel;
    list.classList.add("is-reordering");
    row.classList.add("is-dragged");
    handle.addEventListener("pointermove", (ev) => {
      if (ev.pointerId !== pointerId) return;
      pointerY = ev.clientY;
      if (!frame) preview();
    }, { signal });
    handle.addEventListener("pointerup", (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (pointerY !== ev.clientY || frame) {
        cancelAnimationFrame(frame);
        pointerY = ev.clientY;
        preview();
      }
      end(true);
    }, { signal });
    handle.addEventListener("pointercancel", cancel, { signal });
    handle.addEventListener("lostpointercapture", cancel, { signal });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      }
    }, { capture: true, signal });
  };
}

export const QueuedMessages = React.memo(function QueuedMessages({
  threadId, queue, current, canSteer, canResume, canEdit,
}: QueuedMessagesProps) {
  const { t } = useI18n();
  const agents = useStoreSelector((s) => s.customAgents);
  const config = useStoreSelector((s) => s.llmConfig);
  const appSettings = useStoreSelector((s) => s.settings);
  const chromeStatus = useStoreSelector((s) => s.chromeStatus);
  const threadComputerScope = useStoreSelector((s) => s.threadComputerScopes[threadId]);
  const runningAgent = useStoreSelector((s) => s.turnsByThread[threadId]?.at(-1)?.agentId);
  const runningModel = useStoreSelector((s) => {
    const turn = s.turnsByThread[threadId]?.at(-1);
    return turn ? configuredTurnModelId(turn) : null;
  });
  const runningMode = useStoreSelector((s) => s.turnsByThread[threadId]?.at(-1)?.executionMode);
  const running = canSteer && runningAgent && runningMode
    ? { agentId: runningAgent, modelId: runningModel ?? null, executionMode: runningMode }
    : null;
  const first = queue.items[0];
  const toolIssue = useStoreSelector(s => queue.paused && first &&
    toolStateIssue(first.input.toolGrants, s.chromeStatus, s.threadComputerScopes[threadId]));
  const thread = useStoreSelector((s) => s.draftThread?.draftKey === threadId
    ? s.draftThread : s.threads.find((th) => th.threadId === threadId));
  const project = useStoreSelector((s) => s.projects.find((p) => p.projectId === thread?.projectId));
  const contextChanged = first && thread && queueContextChanged(first, thread, project);
  const savedTarget = first && isBuiltinAgent(first.settings.agentId, agents)
    ? findBuiltinModel(config, first.settings.modelId) : undefined;
  const lostCapability = savedTarget && first &&
    (!toolsAvailable(first.input, appSettings, savedTarget.model.tools, project?.ssh) || (first.input.allowProjectRead && !savedTarget.model.tools) ||
      builtinInputIssue(savedTarget, [], first.input.reasoningEffort));
  const settingsChanged = first && (lostCapability ||
    queueNeedsReview(first.settings, current, first.input.projectReadVersion, first.input.toolGrants));
  const conflict = first && queue.paused && !first.uncertain && !first.unsaved && (contextChanged || settingsChanged);
  const startDrag = useQueueDrag(threadId);
  const editingIndex = queue.items.findIndex((item) => item.editDraft);
  const canReorder = queue.items.length > 1 && !queue.items.some((item) => item.steering || item.unsaved);
  return (
    <section className="compose-queue" aria-label={t("messageQueue")}>
      <div className="compose-queue-header">
        <ListOrdered size={14} />
        <span role="status">
          {t(queue.paused ? "queuePaused" : "queuePending", { count: queue.items.length })}
        </span>
        {editingIndex >= 0 && (
          <span className="compose-queue-editing" role="status">
            <Pencil size={12} />
            {t("queueEditing", { index: editingIndex + 1 })}
          </span>
        )}
        {conflict && first ? (
          <button
            type="button"
            className="btn btn-xs"
            disabled={!canResume || editingIndex >= 0}
            onClick={() => storeActions.applyCurrentQueueSettings(threadId, first.id)}
          >
            {t("queueApplySettings")}
          </button>
        ) : queue.paused && (
          <button
            type="button"
            className="btn btn-xs"
            disabled={!canResume || first?.uncertain || editingIndex === 0 || (!!toolIssue && !first?.unsaved)}
            onClick={() => storeActions.resumeMessageQueue(threadId)}
          >
            <Play size={11} />
            {t(first?.unsaved ? "queueRetrySave" : "queueResume")}
          </button>
        )}
      </div>
      {(first?.unsaved || first?.uncertain || conflict || toolIssue || queue.restored) && (
        <div className="compose-queue-warning" role="status">
          {first?.unsaved ? t("queueUnsaved") : first?.uncertain ? t("queueUncertain") : conflict
            ? [contextChanged && t("queueContextChanged"), settingsChanged && t("queueSettingsChanged")].filter(Boolean).join(" ")
            : t(toolIssue || "queueRestored")}
        </div>
      )}
      <ol>
        {queue.items.map((item, index) => {
          const { id, input, settings, editDraft, steering, uncertain } = item;
          const files = input.attachments ?? [];
          const names = files.map((file) => file.name).join(", ");
          const preview = input.prompt.trim() || names;
          const position = { index: index + 1 };
          const editLabel = t("queueEdit", position);
          const removeLabel = t("queueRemove", position);
          const canSteerItem = running && thread && !item.unsaved && !uncertain && !queueContextChanged(item, thread, project)
            && !queueNeedsReview(settings, current) && !queueNeedsReview(running, settings);
          const agent = getAgentMeta(settings.agentId, agents).name;
          const builtin = isBuiltinAgent(settings.agentId, agents);
          const itemTarget = builtin ? findBuiltinModel(config, settings.modelId) : undefined;
          const explicitGrants = input.toolGrants ?? [];
          const autoWeb = builtin && webAutoAvailable(!!itemTarget?.model.tools) && !explicitGrants.includes("web");
          const autoBrowser = builtin && !!itemTarget?.model.tools && !explicitGrants.includes("browser") &&
            browserAutoAvailable(appSettings, settings.executionMode, chromeStatus, project?.ssh);
          const autoComputer = builtin && !!itemTarget?.model.tools && !explicitGrants.includes("computer") &&
            computerAutoAvailable(appSettings, settings.executionMode, threadComputerScope, project?.ssh);
          const effectiveGrants = [
            ...explicitGrants,
            ...(autoWeb ? ["web" as const] : []),
            ...(autoBrowser ? ["browser" as const] : []),
            ...(autoComputer ? ["computer" as const] : []),
          ];
          const model = builtin ? builtinModelName(config, settings.modelId) : settings.modelId;
          const readLabel = input.projectReadVersion === PROJECT_READ_VERSION ? "ollieRead" : "ollieReadLegacy";
          const mode = !builtin ? formatModeLabel(settings.executionMode, t)
            : input.allowProjectRead && input.projectReadVersion === PROJECT_EXECUTION_VERSION
              ? `${t("ollieExecute")} · ${formatModeLabel(settings.executionMode, t)}`
              : input.allowProjectRead ? t(readLabel)
                : files.length ? t("ollieFiles") : !effectiveGrants.length && !input.ollieSkill && t("ollieTextOnly");
          const grantSummary = builtin && effectiveGrants.length
            ? effectiveGrants.map(g => t(TOOL_LABELS[g])).join(" + ") : "";
          const visibleMode = mode || grantSummary;
          const details = [agent, model || t("modelDefault"), mode,
            grantSummary,
            builtin && input.ollieSkill?.name,
            builtin && input.reasoningEffort && formatEffortLabel(input.reasoningEffort, t),
            input.autoReview && t("reviewOnce")].filter(Boolean).join(" · ");
          return (
            <li key={id} data-queue-id={id} aria-current={editDraft ? "true" : undefined}>
              <button
                type="button"
                className="compose-queue-grip"
                title={t("queueReorder", position)}
                aria-label={t("queueReorder", position)}
                disabled={!canReorder}
                onPointerDown={(event) => startDrag(event, id)}
              >
                <GripVertical size={14} />
              </button>
              <span className="compose-queue-index">{index + 1}</span>
              <bdi title={uncertain ? t("queueUncertain") : preview}>{uncertain && "⚠ "}{preview}</bdi>
              <span className="compose-queue-config" title={details} aria-label={details}>
                <span>{agent}{model && " · " + model}</span>
                <span>{visibleMode}{builtin && input.ollieSkill && (visibleMode ? " · " : "") + input.ollieSkill.name}{input.autoReview && " · " + t("reviewOnce")}</span>
              </span>
              {files.length > 0 && (
                <span className="compose-queue-files" title={names}>
                  <Paperclip size={12} />{files.length}
                </span>
              )}
              <div className="compose-queue-actions">
                {!builtin && <button
                  type="button"
                  className="icon-btn compose-queue-steer"
                  aria-label={t("queueSteer", position)}
                  title={t(files.length ? "steerTextOnly" : canSteerItem ? "steer" : "queueSteerUnavailable")}
                  disabled={!!editDraft || !canSteerItem || !!files.length || !input.prompt.trim()}
                  onClick={() => void storeActions.steerQueuedMessage(threadId, id)}
                >
                  {steering ? <Loader2 size={14} className="spin" /> : <Compass size={14} />}
                </button>}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={editLabel}
                  title={t("reEdit")}
                  aria-pressed={!!editDraft}
                  disabled={!canEdit || item.unsaved || uncertain || steering || editingIndex >= 0}
                  onClick={() => storeActions.beginQueuedEdit(threadId, id)}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn compose-queue-remove"
                  aria-label={removeLabel}
                  title={removeLabel}
                  disabled={steering || !!editDraft}
                  onClick={() => storeActions.removeQueuedMessage(threadId, id)}
                >
                  <X size={13} />
                </button>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
});

import React, { useEffect, useRef } from "react";
import {
  Compass,
  GripVertical,
  ListOrdered,
  Loader2,
  Paperclip,
  Pause,
  Pencil,
  Play,
  X,
} from "lucide-react";
import type { ProjectRecord, QueueEntry, ThreadRecord, TurnRecord } from "../ipc/types.ts";
import { getAgentMeta } from "../utils/agents.ts";
import type { MobileCatalogContext } from "./MobileConfigSheet.tsx";
import {
  canSteerQueuedEntry,
  isMobileBuiltinAgent,
  mobileBuiltinModelName,
  mobileEntrySettings,
  mobileQueueContextChanged,
  mobileQueueNeedsReview,
  mobileQueueSettings,
  reorderQueueEntries,
  type ThreadQueueState,
} from "./model.ts";
import { MODE_META } from "./utils.ts";

export interface MobileQueuedMessagesProps {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  queue: ThreadQueueState;
  activeTurn: TurnRecord | null;
  catalog: MobileCatalogContext;
  sshConnected: boolean;
  canWrite: boolean;
  isRunning: boolean;
  editingRequestId: string | null;
  steeringRequestId: string | null;
  reordering: boolean;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onApplySettings: (targetRequestId: string) => Promise<void>;
  onReorder: (requestIds: string[]) => Promise<void>;
  onSteer: (targetRequestId: string) => Promise<void>;
  onBeginEdit: (entry: QueueEntry) => void;
  onRemove: (targetRequestId: string) => Promise<void>;
}

/**
 * Touch- and pointer-friendly drag reorder matching Desktop `QueuedMessages.tsx` (`useQueueDrag`).
 * Uses pointer capture + live `translateY` preview so DOM stays stable during drag and cancelling
 * restores cleanly without extra network writes.
 */
function useMobileQueueDrag(
  threadId: string,
  entries: readonly QueueEntry[],
  canReorder: boolean,
  onCommitOrder: (requestIds: string[]) => void
) {
  const cancelDrag = useRef<(() => void) | null>(null);
  const entriesRef = useRef(entries);
  const commitRef = useRef(onCommitOrder);
  entriesRef.current = entries;
  commitRef.current = onCommitOrder;

  useEffect(() => () => cancelDrag.current?.(), [threadId]);

  return (event: React.PointerEvent<HTMLButtonElement>, requestId: string) => {
    if (!canReorder || !event.isPrimary || cancelDrag.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    const handle = event.currentTarget;
    const row = handle.closest("li");
    const list = row?.closest("ol");
    if (!row || !list) return;

    event.preventDefault();
    const { pointerId } = event;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // Some WebViews may reject capture on synthetic events; proceed with window listeners.
    }

    const offset = event.clientY - row.getBoundingClientRect().top;
    const controller = new AbortController();
    const { signal } = controller;
    let pointerY = event.clientY;
    let frame = 0;
    let target: HTMLLIElement = row;

    const preview = () => {
      frame = 0;
      const bounds = list.getBoundingClientRect();
      const scroll = pointerY < bounds.top + 14 ? -6 : pointerY > bounds.bottom - 14 ? 6 : 0;
      if (scroll) {
        const previous = list.scrollTop;
        list.scrollTop += scroll;
        if (previous !== list.scrollTop) frame = requestAnimationFrame(preview);
      }
      const height = row.offsetHeight;
      const start = row.offsetTop;
      const top = Math.max(
        0,
        Math.min(list.scrollHeight - height, pointerY - bounds.top + list.scrollTop - offset)
      );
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
      if (handle.hasPointerCapture?.(pointerId)) {
        try {
          handle.releasePointerCapture(pointerId);
        } catch {
          // ignore
        }
      }
      list.classList.remove("is-reordering");
      row.classList.remove("is-dragged");
      for (const item of list.querySelectorAll("li")) item.style.transform = "";
      if (commit) {
        const targetId = target.dataset.queueId;
        if (targetId && targetId !== requestId) {
          const reordered = reorderQueueEntries(entriesRef.current, requestId, targetId);
          if (reordered) {
            commitRef.current(reordered.map((entry) => entry.requestId));
          }
        }
      }
    };

    const cancel = () => end(false);
    cancelDrag.current = cancel;
    list.classList.add("is-reordering");
    row.classList.add("is-dragged");

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      ev.preventDefault();
      pointerY = ev.clientY;
      if (!frame) preview();
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (pointerY !== ev.clientY || frame) {
        cancelAnimationFrame(frame);
        pointerY = ev.clientY;
        preview();
      }
      end(true);
    };

    window.addEventListener("pointermove", onMove, { signal, passive: false });
    window.addEventListener("pointerup", onUp, { signal });
    window.addEventListener("pointercancel", cancel, { signal });
    handle.addEventListener("lostpointercapture", cancel, { signal });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          cancel();
        }
      },
      { capture: true, signal }
    );
  };
}

export const MobileQueuedMessages: React.FC<MobileQueuedMessagesProps> = React.memo(
  ({
    thread,
    project,
    queue,
    activeTurn,
    catalog,
    sshConnected,
    canWrite,
    isRunning,
    editingRequestId,
    steeringRequestId,
    reordering,
    onPause,
    onResume,
    onApplySettings,
    onReorder,
    onSteer,
    onBeginEdit,
    onRemove,
  }) => {
    const entries = queue.entries;
    const current = mobileQueueSettings(thread, project);
    const first = entries[0];
    const firstSettings = first ? mobileEntrySettings(first, current) : null;
    const contextChanged = Boolean(first && mobileQueueContextChanged(first, thread, project));
    const settingsChanged = Boolean(
      first &&
        firstSettings &&
        mobileQueueNeedsReview(
          firstSettings,
          current,
          first.input.projectReadVersion,
          first.input.toolGrants
        )
    );
    const conflict = Boolean(
      first && queue.paused && !first.uncertain && (contextChanged || settingsChanged)
    );

    const editingIndex = editingRequestId
      ? entries.findIndex((entry) => entry.requestId === editingRequestId)
      : -1;
    const canReorder =
      canWrite &&
      entries.length > 1 &&
      !steeringRequestId &&
      !editingRequestId &&
      !reordering;

    const startDrag = useMobileQueueDrag(thread.threadId, entries, canReorder, (requestIds) => {
      void onReorder(requestIds);
    });

    if (entries.length === 0) return null;

    const moveByStep = (index: number, delta: -1 | 1) => {
      if (!canReorder) return;
      const targetIndex = index + delta;
      if (targetIndex < 0 || targetIndex >= entries.length) return;
      const from = entries[index];
      const to = entries[targetIndex];
      if (!from || !to) return;
      const next = reorderQueueEntries(entries, from.requestId, to.requestId);
      if (next) void onReorder(next.map((e) => e.requestId));
    };

    const sshOnline = !project?.ssh || sshConnected;

    return (
      <section className="om-queue" aria-label="消息队列">
        <div className={`om-queue-header${queue.paused || conflict ? " is-warn" : ""}`}>
          <span className="om-queue-title" role="status">
            <ListOrdered size={13.5} />
            <span>
              {queue.paused
                ? `已暂停 · ${entries.length} 条待发送`
                : `待发送 · ${entries.length}`}
            </span>
          </span>

          {editingIndex >= 0 && (
            <span className="om-queue-editing" role="status">
              <Pencil size={11} />
              <span>正在编辑第 {editingIndex + 1} 条</span>
            </span>
          )}

          <div className="om-queue-header-actions">
            {conflict && first ? (
              <button
                type="button"
                className="om-btn sm"
                disabled={
                  !canWrite || !sshOnline || isRunning || editingIndex >= 0 || Boolean(steeringRequestId)
                }
                onClick={() => void onApplySettings(first.requestId)}
              >
                更新首条设置
              </button>
            ) : queue.paused ? (
              <button
                type="button"
                className="om-btn sm"
                disabled={
                  !canWrite ||
                  !sshOnline ||
                  isRunning ||
                  Boolean(first?.uncertain) ||
                  editingIndex === 0 ||
                  Boolean(steeringRequestId)
                }
                onClick={() => void onResume()}
              >
                <Play size={11} />
                <span>继续发送</span>
              </button>
            ) : (
              <button
                type="button"
                className="om-btn ghost sm"
                disabled={!canWrite || Boolean(steeringRequestId)}
                onClick={() => void onPause()}
              >
                <Pause size={11} />
                <span>暂停</span>
              </button>
            )}
          </div>
        </div>

        {(first?.uncertain || conflict) && (
          <div className="om-queue-warning" role="status">
            {first?.uncertain
              ? "这条追加指令的送达状态未知，已禁止重发。请核对轮次记录后移除。"
              : [
                  contextChanged &&
                    "会话历史或工作区已变化。请核对首条消息，更新后将使用当前历史和工作区。",
                  settingsChanged &&
                    "首条消息的智能体或模型已变化，或原权限更高。更新后将使用当前智能体和模型，并保留更严格的权限。",
                ]
                  .filter(Boolean)
                  .join(" ")}
          </div>
        )}

        <ol className="om-queue-list">
          {entries.map((entry, index) => {
            const { requestId, input, uncertain } = entry;
            const files = input.attachments ?? [];
            const names = files.map((f) => f.name).join(", ");
            const preview = input.prompt.trim() || names || "[附件]";
            const isEditingThis = editingRequestId === requestId;
            const isSteeringThis = steeringRequestId === requestId;

            const entrySettings = mobileEntrySettings(entry, current);
            const agentName = getAgentMeta(entrySettings.agentId, catalog.customAgents).name;
            const builtin = isMobileBuiltinAgent(entrySettings.agentId, catalog.customAgents);
            const modelName = builtin
              ? mobileBuiltinModelName(catalog.llmConfig, entrySettings.modelId)
              : entrySettings.modelId;
            const modeLabel = MODE_META[entrySettings.executionMode].shortLabel;
            const metaText = [agentName, modelName, modeLabel].filter(Boolean).join(" · ");

            const steer = canSteerQueuedEntry({
              entry,
              activeTurn,
              thread,
              project,
              customAgents: catalog.customAgents,
              sshConnected,
              canWrite,
              steeringRequestId,
              editingRequestId,
            });
            const steerTitle =
              steer.reason === "attachments"
                ? "带附件的消息无法用于引导"
                : steer.enabled
                  ? `用第 ${index + 1} 条待发送消息引导当前任务`
                  : "当前无法使用引导";

            return (
              <li
                key={requestId}
                data-queue-id={requestId}
                className="om-queue-row"
                aria-current={isEditingThis ? "true" : undefined}
              >
                <button
                  type="button"
                  className="om-queue-grip"
                  aria-label={`上下拖动第 ${index + 1} 条消息调整顺序`}
                  title={`上下拖动第 ${index + 1} 条消息调整顺序`}
                  disabled={!canReorder}
                  onPointerDown={(ev) => startDrag(ev, requestId)}
                  onKeyDown={(ev) => {
                    if (ev.key === "ArrowUp") {
                      ev.preventDefault();
                      moveByStep(index, -1);
                    } else if (ev.key === "ArrowDown") {
                      ev.preventDefault();
                      moveByStep(index, 1);
                    }
                  }}
                >
                  <GripVertical size={14} />
                </button>

                <span className="om-queue-index">{index + 1}</span>

                <div className="om-queue-main">
                  <div className="om-queue-text" title={uncertain ? "送达状态未知" : preview}>
                    {uncertain && "⚠ "}
                    {preview}
                  </div>
                  <div className="om-queue-meta">
                    <span className="om-queue-meta-config">{metaText}</span>
                    {files.length > 0 && (
                      <span className="om-queue-files" title={names}>
                        <Paperclip size={11} />
                        <span>{files.length}</span>
                      </span>
                    )}
                  </div>
                </div>

                <div className="om-queue-actions">
                  {steer.supported && (
                    <button
                      type="button"
                      className="om-queue-action-btn steer"
                      aria-label={`用第 ${index + 1} 条待发送消息引导当前任务`}
                      title={steerTitle}
                      disabled={!steer.enabled || isSteeringThis}
                      onClick={() => void onSteer(requestId)}
                    >
                      {isSteeringThis ? (
                        <Loader2 size={14} className="om-spin" />
                      ) : (
                        <Compass size={14} />
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    className="om-queue-action-btn"
                    aria-label={`重编辑第 ${index + 1} 条待发送消息`}
                    aria-pressed={isEditingThis}
                    title="重编辑"
                    disabled={
                      !canWrite ||
                      uncertain ||
                      Boolean(steeringRequestId) ||
                      Boolean(editingRequestId) ||
                      reordering
                    }
                    onClick={() => onBeginEdit(entry)}
                  >
                    <Pencil size={13} />
                  </button>

                  <button
                    type="button"
                    className="om-queue-action-btn remove"
                    aria-label={`移除第 ${index + 1} 条待发送消息`}
                    title="移除"
                    disabled={!canWrite || isSteeringThis || isEditingThis || reordering}
                    onClick={() => void onRemove(requestId)}
                  >
                    <X size={13.5} />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    );
  }
);

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  GitBranch,
  GitCompareArrows,
  Image as ImageIcon,
  ListEnd,
  Loader2,
  Plus,
  Shield,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  AgentExecutionMode,
  AttachmentRef,
  ProjectRecord,
  QueueEntry,
  ThreadRecord,
  TurnRecord,
} from "../ipc/types.ts";
import { getAgentMeta } from "../utils/agents.ts";
import {
  isMobileDraftThreadId,
  resolveMobileSlashCommands,
  type ThreadQueueState,
} from "./model.ts";
import {
  formatMobileEffort,
  formatMobileSpeed,
  MobileAgentGlyph,
  MobileConfigSheet,
  resolveMobileModelChoices,
  resolveMobileSelectableAgents,
  type MobileCatalogContext,
} from "./MobileConfigSheet.tsx";
import { MobilePermissionSheet } from "./MobilePermissionSheet.tsx";
import { MobileQueuedMessages } from "./MobileQueuedMessages.tsx";
import { BottomSheet } from "./BottomSheet.tsx";
import { MODE_META } from "./utils.ts";

export interface MobileComposerProps {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  turns: readonly TurnRecord[];
  activeTurn: TurnRecord | null;
  queue: ThreadQueueState | null;
  isRunning: boolean;
  sshConnected: boolean;
  canWrite: boolean;
  allowElevation: boolean;
  canUploadImages: boolean;
  canManageThread: boolean;
  steeringRequestId: string | null;
  reorderingQueue: boolean;
  catalog: MobileCatalogContext;
  onSend: (prompt: string, attachments: AttachmentRef[]) => Promise<void>;
  onUploadImage: (file: File) => Promise<AttachmentRef>;
  onUpdateConfig: (patch: {
    agentId?: string;
    modelId?: string | null;
    reasoningEffort?: string | null;
    inferenceSpeed?: string | null;
    executionMode?: AgentExecutionMode;
  }) => Promise<void>;
  onRefreshModels: (agentId: string, force?: boolean) => Promise<void>;
  onPauseQueue: () => Promise<void>;
  onResumeQueue: () => Promise<void>;
  onRemoveQueued: (requestId: string) => Promise<void>;
  onReorderQueue: (requestIds: string[]) => Promise<void>;
  onSteerQueued: (requestId: string) => Promise<void>;
  onReplaceQueued: (
    requestId: string,
    prompt: string,
    attachments: AttachmentRef[]
  ) => Promise<void>;
  onApplyQueueSettings: (requestId: string) => Promise<void>;
  onOpenChangesTab: () => void;
  onCreateNewThread: () => void;
}

const MODE_ICONS = {
  plan: BookOpen,
  supervised: Shield,
  accept_edits: ShieldCheck,
  auto: ShieldAlert,
};

export const MobileComposer: React.FC<MobileComposerProps> = ({
  thread,
  project,
  turns,
  activeTurn,
  queue,
  isRunning,
  sshConnected,
  canWrite,
  allowElevation,
  canUploadImages,
  canManageThread,
  steeringRequestId,
  reorderingQueue,
  catalog,
  onSend,
  onUploadImage,
  onUpdateConfig,
  onRefreshModels,
  onPauseQueue,
  onResumeQueue,
  onRemoveQueued,
  onReorderQueue,
  onSteerQueued,
  onReplaceQueued,
  onApplyQueueSettings,
  onOpenChangesTab,
  onCreateNewThread,
}) => {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const [editingRequestId, setEditingRequestId] = useState<string | null>(null);
  const savedDraftRef = useRef<{ prompt: string; attachments: AttachmentRef[] } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef(draft);
  const attachmentsRef = useRef(attachments);
  const sendingRef = useRef(false);
  const prevThreadIdRef = useRef(thread.threadId);
  draftRef.current = draft;
  attachmentsRef.current = attachments;

  useEffect(() => {
    const prevId = prevThreadIdRef.current;
    prevThreadIdRef.current = thread.threadId;
    // Preserve in-flight draft prompt/attachments when a draft materializes into a real thread
    // mid-send so failed config/sendMessage calls never wipe user input.
    if (
      sendingRef.current &&
      isMobileDraftThreadId(prevId) &&
      !isMobileDraftThreadId(thread.threadId)
    ) {
      return;
    }
    setDraft("");
    setAttachments([]);
    setEditingRequestId(null);
    savedDraftRef.current = null;
  }, [thread.threadId]);

  // Exit queue edit gracefully if the target entry was dispatched or removed remotely.
  useEffect(() => {
    if (!editingRequestId) return;
    const stillPresent = queue?.entries.some((e) => e.requestId === editingRequestId) ?? false;
    if (!stillPresent) {
      setEditingRequestId(null);
      if (savedDraftRef.current) {
        setDraft(savedDraftRef.current.prompt);
        setAttachments(savedDraftRef.current.attachments);
        savedDraftRef.current = null;
      } else {
        setDraft("");
        setAttachments([]);
      }
    }
  }, [editingRequestId, queue?.entries]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(132, Math.max(26, el.scrollHeight))}px`;
  }, [draft]);

  const selectableAgents = useMemo(
    () => resolveMobileSelectableAgents(catalog, project, sshConnected, thread.activeAgentId),
    [catalog, project, sshConnected, thread.activeAgentId]
  );

  const activeAgent = selectableAgents.find((a) => a.id === thread.activeAgentId);
  const agentMeta = activeAgent ?? getAgentMeta(thread.activeAgentId, catalog.customAgents);
  const choices = useMemo(
    () => resolveMobileModelChoices(catalog, project, thread.activeAgentId, thread.activeModelId ?? ""),
    [catalog, project, thread.activeAgentId, thread.activeModelId]
  );

  const modelLabel =
    choices.current?.displayName ||
    (choices.builtin
      ? choices.missingName || "选择模型"
      : thread.activeModelId || "默认");

  const tierDetail = [
    thread.reasoningEffort &&
      choices.efforts.includes(thread.reasoningEffort) &&
      formatMobileEffort(thread.reasoningEffort),
    thread.inferenceSpeed &&
      choices.speeds.includes(thread.inferenceSpeed) &&
      formatMobileSpeed(thread.inferenceSpeed),
  ]
    .filter(Boolean)
    .join(" · ");

  const configWarn = Boolean(activeAgent?.unavailableReason || choices.unlisted);

  // Cross-agent handoff banner (matches Desktop Composer)
  const lastTurnAgentId = turns.length > 0 ? turns[turns.length - 1]!.agentId : null;
  const handoffNotice =
    !editingRequestId && lastTurnAgentId && lastTurnAgentId !== thread.activeAgentId
      ? {
          from: getAgentMeta(lastTurnAgentId, catalog.customAgents).name,
          to: agentMeta.name,
        }
      : null;

  // Leading `/` slash menu (disabled during queue edit, matching Desktop)
  const slashFilter =
    !editingRequestId &&
    draft.startsWith("/") &&
    !draft.includes("\n") &&
    !draft.includes(" ")
      ? draft.slice(1).toLowerCase()
      : null;

  const ModeIcon = MODE_ICONS[thread.executionMode];
  const interactive = !thread.archived && (!project?.ssh || sshConnected);
  const hasQueue = Boolean(queue && queue.entries.length > 0);
  const queueing = isRunning || hasQueue;
  const isEditingQueue = Boolean(editingRequestId);

  const slashItems = useMemo(() => {
    const allowed = resolveMobileSlashCommands({
      filter: slashFilter,
      thread,
      project,
      canWrite,
      interactive,
      canManageThread,
      isRunning,
      allowElevation,
    });
    return allowed.map((entry) => ({
      ...entry,
      run: () => {
        switch (entry.cmd) {
          case "/plan":
            void onUpdateConfig({ executionMode: "plan" }).catch(() => {});
            break;
          case "/supervised":
            void onUpdateConfig({ executionMode: "supervised" }).catch(() => {});
            break;
          case "/edits":
            void onUpdateConfig({ executionMode: "accept_edits" }).catch(() => {});
            break;
          case "/auto":
            void onUpdateConfig({ executionMode: "auto" }).catch(() => {});
            break;
          case "/diff":
            onOpenChangesTab();
            break;
          case "/git-diff":
            setDraft("@git:diff ");
            break;
          case "/git-branch":
            setDraft("@git:branch ");
            break;
          case "/new":
            onCreateNewThread();
            break;
        }
      },
    }));
  }, [
    slashFilter,
    thread,
    project,
    canWrite,
    interactive,
    canManageThread,
    isRunning,
    allowElevation,
    onUpdateConfig,
    onOpenChangesTab,
    onCreateNewThread,
  ]);

  const canSubmit =
    canWrite &&
    interactive &&
    !sending &&
    !uploading &&
    (draft.trim().length > 0 || attachments.length > 0);

  const beginQueuedEdit = useCallback((entry: QueueEntry) => {
    savedDraftRef.current = {
      prompt: draftRef.current,
      attachments: attachmentsRef.current.slice(),
    };
    setEditingRequestId(entry.requestId);
    setDraft(entry.input.prompt);
    setAttachments((entry.input.attachments ?? []).slice());
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

  const finishQueuedEditUi = useCallback(() => {
    setEditingRequestId(null);
    if (savedDraftRef.current) {
      setDraft(savedDraftRef.current.prompt);
      setAttachments(savedDraftRef.current.attachments);
      savedDraftRef.current = null;
    } else {
      setDraft("");
      setAttachments([]);
    }
  }, []);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const text = draft.trim();
    const files = attachments.slice();
    sendingRef.current = true;
    setSending(true);
    try {
      if (editingRequestId) {
        await onReplaceQueued(editingRequestId, text, files);
        finishQueuedEditUi();
      } else {
        await onSend(text, files);
        setDraft("");
        setAttachments([]);
      }
    } catch {
      // Parent notifies errors; keep draft/attachments intact so user can retry without losing text.
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const staged = await onUploadImage(file);
      setAttachments((prev) => [...prev, staged]);
    } catch {
      // Parent notifies errors; avoid unhandled promise rejection.
    } finally {
      setUploading(false);
    }
  };

  const insertToken = (token: string) => {
    setDraft((prev) => {
      const trimmedEnd = prev.trimEnd();
      return trimmedEnd ? `${trimmedEnd} ${token} ` : `${token} `;
    });
    textareaRef.current?.focus();
  };

  const placeholder = thread.archived
    ? "已归档会话（只读），恢复后可继续对话"
    : !interactive
      ? "SSH 项目离线，请在桌面重连后发送"
      : isEditingQueue
        ? "修改待发送的消息，或添加图片…"
        : queue?.paused && hasQueue
          ? "队列已暂停，点「发送」可继续添加消息…"
          : queueing
            ? "发送的消息将排队等候执行…"
            : "给 Agent 发送指令，或输入 / 快捷指令…";

  return (
    <div className="om-composer-wrap">
      {/* Leading Slash Command Popover */}
      {slashFilter !== null && slashItems.length > 0 && (
        <div className="om-slash-menu" role="listbox" aria-label="快捷斜杠指令">
          {slashItems.map((item) => (
            <button
              key={item.cmd}
              type="button"
              className="om-slash-item"
              onClick={() => {
                if (!item.cmd.startsWith("/git-")) setDraft("");
                item.run();
              }}
            >
              <span className="om-slash-cmd">{item.cmd}</span>
              <span className="om-slash-desc">{item.desc}</span>
            </button>
          ))}
        </div>
      )}

      {/* Cross-Agent Handoff Banner */}
      {handoffNotice && (
        <div className="om-handoff-banner">
          <span>
            已切换 Agent：下一条消息将由 <strong>{handoffNotice.to}</strong> 接力继续（原{" "}
            {handoffNotice.from}）
          </span>
        </div>
      )}

      {/* Desktop-Parity Queued Messages Panel (All items, drag reorder, direct steer, edit, remove) */}
      {queue && queue.entries.length > 0 && (
        <MobileQueuedMessages
          thread={thread}
          project={project}
          queue={queue}
          activeTurn={activeTurn}
          catalog={catalog}
          sshConnected={sshConnected}
          canWrite={canWrite}
          isRunning={isRunning}
          editingRequestId={editingRequestId}
          steeringRequestId={steeringRequestId}
          reordering={reorderingQueue}
          onPause={onPauseQueue}
          onResume={onResumeQueue}
          onApplySettings={onApplyQueueSettings}
          onReorder={onReorderQueue}
          onSteer={onSteerQueued}
          onBeginEdit={beginQueuedEdit}
          onRemove={onRemoveQueued}
        />
      )}

      {/* Staged Image Attachments */}
      {attachments.length > 0 && (
        <div className="om-att-strip">
          {attachments.map((att) => (
            <span key={att.attachmentId} className="om-att-chip">
              <ImageIcon size={12} />
              <span>{att.name}</span>
              <button
                type="button"
                style={{
                  border: 0,
                  background: "transparent",
                  color: "inherit",
                  padding: 0,
                  display: "inline-flex",
                  cursor: "pointer",
                }}
                aria-label={`移除 ${att.name}`}
                onClick={() =>
                  setAttachments((prev) => prev.filter((x) => x.attachmentId !== att.attachmentId))
                }
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Native Auto-Sizing Textarea + Send / Queue / Save Button */}
      <div className={`om-composer-box${isEditingQueue ? " is-editing-queue" : ""}`}>
        <textarea
          ref={textareaRef}
          rows={1}
          className="om-composer-textarea"
          disabled={!interactive || !canWrite}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && isEditingQueue) {
              e.preventDefault();
              finishQueuedEditUi();
              return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={placeholder}
        />
        {isEditingQueue && (
          <button
            type="button"
            className="om-btn sm ghost"
            style={{ minHeight: 34, padding: "0 8px", flexShrink: 0 }}
            disabled={sending}
            onClick={finishQueuedEditUi}
          >
            取消
          </button>
        )}
        <button
          type="button"
          className="om-send-btn"
          aria-label={isEditingQueue ? "保存修改" : queueing ? "加入待发队列" : "发送"}
          title={
            isEditingQueue
              ? "保存修改"
              : queueing
                ? "加入当前对话的消息队列，按顺序发送"
                : "发送"
          }
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
        >
          {sending || uploading ? (
            <Loader2 size={16} className="om-spin" />
          ) : isEditingQueue ? (
            <Check size={17} />
          ) : queueing ? (
            <ListEnd size={16} />
          ) : (
            <ArrowUp size={17} />
          )}
        </button>
      </div>

      {/* Desktop-Parity Compact Bottom Toolbar */}
      <div className="om-composer-toolbar">
        <div className="om-toolbar-left">
          <button
            type="button"
            className="om-pill-btn"
            style={{ padding: "0 8px" }}
            aria-label="添加附件或快捷引用"
            disabled={!interactive || !canWrite}
            onClick={() => setPlusOpen(true)}
          >
            <Plus size={14} />
          </button>

          {!isEditingQueue && (
            <button
              type="button"
              className={`om-pill-btn${configWarn ? " warn" : ""}`}
              style={{ maxWidth: "calc(100% - 40px)" }}
              disabled={!interactive || !canWrite || !canManageThread || isRunning}
              onClick={() => setConfigOpen(true)}
            >
              <MobileAgentGlyph
                agentId={thread.activeAgentId}
                customAgents={catalog.customAgents}
                size={11}
              />
              <span className="om-pill-btn-text">
                {agentMeta.name} · {modelLabel}
                {tierDetail ? ` · ${tierDetail}` : ""}
              </span>
              {configWarn ? (
                <AlertTriangle size={11} />
              ) : (
                <ChevronDown size={12} style={{ flexShrink: 0 }} />
              )}
            </button>
          )}
        </div>

        {!isEditingQueue && (
          <div className="om-toolbar-right">
            {/* Desktop 4-Mode Permission Pill */}
            <button
              type="button"
              className={`om-pill-btn mode-${thread.executionMode}`}
              disabled={!interactive || !canWrite || !canManageThread || isRunning}
              onClick={() => setPermOpen(true)}
            >
              <ModeIcon size={12} />
              <span>{MODE_META[thread.executionMode].shortLabel}</span>
            </button>
          </div>
        )}
      </div>

      {/* Hidden File Input for Camera / Photo Library */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        style={{ display: "none" }}
        onChange={(e) => void handleFileChange(e)}
      />

      {/* + Auxiliary Sheet */}
      <BottomSheet open={plusOpen} title="附件与快捷引用" onClose={() => setPlusOpen(false)}>
        <div className="om-option-list">
          {canUploadImages && (
            <button
              type="button"
              className="om-option-row"
              disabled={!canWrite || uploading}
              onClick={() => {
                setPlusOpen(false);
                fileInputRef.current?.click();
              }}
            >
              <div className="om-option-copy">
                <span className="om-option-name">
                  <ImageIcon size={15} />
                  <span>拍照或从相册上传图片</span>
                </span>
                <span className="om-option-desc">支持 PNG / JPEG / WebP / GIF，上传至桌面端附件库</span>
              </div>
            </button>
          )}
          <button
            type="button"
            className="om-option-row"
            onClick={() => {
              setPlusOpen(false);
              insertToken("@git:diff");
            }}
          >
            <div className="om-option-copy">
              <span className="om-option-name">
                <GitCompareArrows size={15} />
                <span>引用当前工作区变更 (@git:diff)</span>
              </span>
              <span className="om-option-desc">让 Agent 直接审查或基于当前未提交代码继续工作</span>
            </div>
          </button>
          <button
            type="button"
            className="om-option-row"
            onClick={() => {
              setPlusOpen(false);
              insertToken("@git:branch");
            }}
          >
            <div className="om-option-copy">
              <span className="om-option-name">
                <GitBranch size={15} />
                <span>引用分支提交上下文 (@git:branch)</span>
              </span>
              <span className="om-option-desc">注入当前分支相对主分支的提交历史与差异摘要</span>
            </div>
          </button>
        </div>
      </BottomSheet>

      <MobileConfigSheet
        open={configOpen}
        onClose={() => setConfigOpen(false)}
        thread={thread}
        project={project}
        sshConnected={sshConnected}
        catalog={catalog}
        disabled={!interactive || !canWrite || !canManageThread || isRunning}
        onRefreshModels={onRefreshModels}
        onUpdateConfig={onUpdateConfig}
      />

      <MobilePermissionSheet
        open={permOpen}
        onClose={() => setPermOpen(false)}
        thread={thread}
        project={project}
        allowElevation={allowElevation}
        disabled={!interactive || !canWrite || !canManageThread || isRunning}
        onChangeMode={(mode) => onUpdateConfig({ executionMode: mode })}
      />
    </div>
  );
};

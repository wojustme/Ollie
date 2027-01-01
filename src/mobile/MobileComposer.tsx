import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  BookOpen,
  ChevronDown,
  GitBranch,
  GitCompareArrows,
  Image as ImageIcon,
  ListEnd,
  Loader2,
  Pause,
  Play,
  Plus,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentExecutionMode,
  AttachmentRef,
  ProjectRecord,
  ThreadRecord,
  TurnRecord,
} from "../ipc/types.ts";
import { getAgentMeta } from "../utils/agents.ts";
import type { ThreadQueueState } from "./model.ts";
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
import { BottomSheet } from "./BottomSheet.tsx";
import { MODE_META } from "./utils.ts";

export interface MobileComposerProps {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  turns: readonly TurnRecord[];
  queue: ThreadQueueState | null;
  isRunning: boolean;
  sshConnected: boolean;
  canWrite: boolean;
  allowElevation: boolean;
  canUploadImages: boolean;
  canManageThread: boolean;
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
  queue,
  isRunning,
  sshConnected,
  canWrite,
  allowElevation,
  canUploadImages,
  canManageThread,
  catalog,
  onSend,
  onUploadImage,
  onUpdateConfig,
  onRefreshModels,
  onPauseQueue,
  onResumeQueue,
  onRemoveQueued,
  onOpenChangesTab,
  onCreateNewThread,
}) => {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft("");
    setAttachments([]);
  }, [thread.threadId]);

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
    lastTurnAgentId && lastTurnAgentId !== thread.activeAgentId
      ? {
          from: getAgentMeta(lastTurnAgentId, catalog.customAgents).name,
          to: agentMeta.name,
        }
      : null;

  // Leading `/` slash menu
  const slashFilter =
    draft.startsWith("/") && !draft.includes("\n") && !draft.includes(" ")
      ? draft.slice(1).toLowerCase()
      : null;

  const slashItems = useMemo(() => {
    const items = [
      {
        cmd: "/plan",
        desc: "切换至「仅规划（只读）」",
        run: () => void onUpdateConfig({ executionMode: "plan" }),
      },
      {
        cmd: "/supervised",
        desc: "切换至「每次确认」",
        run: () => void onUpdateConfig({ executionMode: "supervised" }),
      },
      {
        cmd: "/edits",
        desc: "切换至「自动编辑」",
        run: () => void onUpdateConfig({ executionMode: "accept_edits" }),
      },
      {
        cmd: "/auto",
        desc: "切换至「自动执行」",
        run: () => void onUpdateConfig({ executionMode: "auto" }),
      },
      {
        cmd: "/diff",
        desc: "切换到代码变更视图",
        run: () => onOpenChangesTab(),
      },
      {
        cmd: "/git-diff",
        desc: "插入 @git:diff 引用当前变更",
        run: () => setDraft("@git:diff "),
      },
      {
        cmd: "/git-branch",
        desc: "插入 @git:branch 引用分支上下文",
        run: () => setDraft("@git:branch "),
      },
      {
        cmd: "/new",
        desc: "在当前项目下新建会话",
        run: () => onCreateNewThread(),
      },
    ];
    if (slashFilter === null) return [];
    return items.filter(
      (i) => i.cmd.slice(1).includes(slashFilter) || i.desc.toLowerCase().includes(slashFilter)
    );
  }, [slashFilter, onUpdateConfig, onOpenChangesTab, onCreateNewThread]);

  const ModeIcon = MODE_ICONS[thread.executionMode];
  const interactive = !thread.archived && (!project?.ssh || sshConnected);
  const canSubmit =
    canWrite &&
    interactive &&
    !sending &&
    !uploading &&
    (draft.trim().length > 0 || attachments.length > 0);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const text = draft.trim();
    const files = attachments.slice();
    setSending(true);
    try {
      await onSend(text, files);
      setDraft("");
      setAttachments([]);
    } finally {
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

      {/* Queued Messages Bar */}
      {queue && queue.entries.length > 0 && (
        <div className="om-queue-bar">
          <div className="om-queue-head">
            <span>
              待发队列（{queue.entries.length}）{queue.paused ? " · 已暂停" : ""}
            </span>
            <button
              type="button"
              className="om-btn ghost sm"
              style={{ minHeight: 24, padding: "0 6px" }}
              disabled={!canWrite}
              onClick={() => void (queue.paused ? onResumeQueue() : onPauseQueue())}
            >
              {queue.paused ? <Play size={12} /> : <Pause size={12} />}
              <span>{queue.paused ? "继续" : "暂停"}</span>
            </button>
          </div>
          {queue.entries.slice(0, 3).map((entry) => (
            <div key={entry.requestId} className="om-queue-item">
              <span className="om-queue-item-text">
                {entry.input.prompt || "[图片附件]"}
              </span>
              <button
                type="button"
                className="om-icon-btn"
                style={{ width: 26, height: 26 }}
                aria-label="撤回排队消息"
                disabled={!canWrite}
                onClick={() => void onRemoveQueued(entry.requestId)}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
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

      {/* Native Auto-Sizing Textarea + Send/Queue Button */}
      <div className="om-composer-box">
        <textarea
          ref={textareaRef}
          rows={1}
          className="om-composer-textarea"
          disabled={!interactive || !canWrite}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={
            thread.archived
              ? "已归档会话（只读），恢复后可继续对话"
              : !interactive
                ? "SSH 项目离线，请在桌面重连后发送"
                : isRunning
                  ? "输入下一轮指令将自动加入待发队列（支持 / 指令）…"
                  : "给 Agent 发送指令，或输入 / 快捷指令…"
          }
        />
        <button
          type="button"
          className="om-send-btn"
          aria-label={isRunning ? "加入下一轮待发队列" : "发送"}
          title={isRunning ? "加入待发队列" : "发送"}
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
        >
          {sending || uploading ? (
            <Loader2 size={16} className="om-spin" />
          ) : isRunning ? (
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

          {/* Desktop ConversationConfig Parity Trigger */}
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
        </div>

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

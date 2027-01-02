import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronLeft,
  Loader2,
  Pin,
  RotateCcw,
  Trash2,
} from "lucide-react";
import type { DeletionEntry, ThreadRecord } from "../ipc/types.ts";
import { BottomSheet } from "./BottomSheet.tsx";
import { isDeletionEntryProtected, resolveEffectiveKeepWorkspaces } from "./model.ts";
import { formatMobileError } from "./utils.ts";

const DELETION_STATE_LABELS: Record<DeletionEntry["state"], string> = {
  clean: "独立工作树已合并且无未提交改动",
  dirty: "独立工作树有未提交修改（必须保留工作文件）",
  unmerged: "独立工作树有未合并提交（必须保留工作文件）",
  dirty_unmerged: "独立工作树有未提交修改和未合并提交（必须保留工作文件）",
  unknown: "无法确认独立工作树状态（必须保留工作文件）",
  shared: "共享项目目录，不会修改本地文件",
  remote: "远程 SSH 工作区，不会删除远程文件",
  chat_empty: "无额外本地文件",
  chat_files: "单聊工作区存在文件，删除后会自动移至恢复目录",
};

export interface ThreadMetaSheetProps {
  thread: ThreadRecord | null;
  isRunning: boolean;
  canWrite: boolean;
  canWorkspaceActions: boolean;
  busy: boolean;
  onClose: () => void;
  onRename: (threadId: string, title: string) => Promise<void>;
  onTogglePin: (threadId: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (threadId: string, archived: boolean) => Promise<void>;
  onPreviewDelete: (threadId: string) => Promise<DeletionEntry[]>;
  onDelete: (
    threadId: string,
    keepWorkspaces: boolean,
    recoveryPath?: string | null
  ) => Promise<void>;
}

export const ThreadMetaSheet: React.FC<ThreadMetaSheetProps> = ({
  thread,
  isRunning,
  canWrite,
  canWorkspaceActions,
  busy,
  onClose,
  onRename,
  onTogglePin,
  onToggleArchive,
  onPreviewDelete,
  onDelete,
}) => {
  const [title, setTitle] = useState("");
  const [view, setView] = useState<"manage" | "delete">("manage");
  const [previewEntry, setPreviewEntry] = useState<DeletionEntry | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRevision, setPreviewRevision] = useState(0);
  const [keepRequested, setKeepRequested] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setTitle(thread?.title ?? "");
    setView("manage");
    setPreviewEntry(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setKeepRequested(true);
    setDeleting(false);
    setDeleteError(null);
  }, [thread?.threadId]);

  useEffect(() => {
    setTitle(thread?.title ?? "");
  }, [thread?.title]);

  useEffect(() => {
    if (!thread || view !== "delete") return;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewEntry(null);
    setKeepRequested(true);
    void onPreviewDelete(thread.threadId)
      .then((items) => {
        if (cancelled) return;
        setPreviewEntry(items[0] ?? null);
        if (!items[0]) {
          setPreviewError("未找到该会话的删除预览信息");
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewError(formatMobileError(err));
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [thread?.threadId, view, previewRevision, onPreviewDelete]);

  if (!thread) return null;

  const trimmed = title.trim();
  const titleChanged = trimmed.length > 0 && trimmed !== thread.title;
  const anyBusy = busy || deleting;

  const { hasLocalWorktree, mustKeep, keepWorkspaces } = resolveEffectiveKeepWorkspaces({
    entry: previewEntry,
    requestedKeep: keepRequested,
    canWorkspaceActions,
  });
  const isProtected = previewEntry ? isDeletionEntryProtected(previewEntry) : false;
  const displayPath = previewEntry?.recoveryPath ?? previewEntry?.path ?? null;

  const confirmDelete = async () => {
    if (!previewEntry || anyBusy || !canWrite || isRunning) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete(thread.threadId, keepWorkspaces, previewEntry.recoveryPath);
      onClose();
    } catch (err) {
      setDeleteError(formatMobileError(err));
      setPreviewRevision((v) => v + 1);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <BottomSheet
      open={Boolean(thread)}
      title={view === "delete" ? "确认删除会话" : "管理会话"}
      onClose={() => {
        if (!anyBusy) onClose();
      }}
    >
      {view === "manage" ? (
        <>
          <form
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (titleChanged && canWrite && !anyBusy) {
                void onRename(thread.threadId, trimmed)
                  .then(onClose)
                  .catch(() => {});
              }
            }}
          >
            <label style={{ fontSize: 12, fontWeight: 650, color: "var(--om-ink-3)" }}>
              会话标题
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                type="text"
                className="om-input"
                value={title}
                disabled={!canWrite || anyBusy}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="输入新的会话标题"
              />
              <button
                type="submit"
                className="om-btn primary"
                disabled={!canWrite || anyBusy || !titleChanged}
              >
                <Check size={14} />
                <span>保存</span>
              </button>
            </div>
          </form>

          <div className="om-option-list">
            <button
              type="button"
              className="om-option-row"
              disabled={!canWrite || anyBusy}
              onClick={() =>
                void onTogglePin(thread.threadId, !thread.pinned)
                  .then(onClose)
                  .catch(() => {})
              }
            >
              <div className="om-option-copy">
                <span className="om-option-name">
                  <Pin size={14} />
                  <span>{thread.pinned ? "取消置顶" : "置顶会话"}</span>
                </span>
                <span className="om-option-desc">
                  {thread.pinned
                    ? "取消在项目与并行流顶部的优先固定"
                    : "固定到列表顶部便于随时盯盘"}
                </span>
              </div>
            </button>

            <button
              type="button"
              className="om-option-row"
              disabled={!canWrite || anyBusy || (!thread.archived && isRunning)}
              onClick={() =>
                void onToggleArchive(thread.threadId, !thread.archived)
                  .then(onClose)
                  .catch(() => {})
              }
            >
              <div className="om-option-copy">
                <span className="om-option-name">
                  {thread.archived ? <RotateCcw size={14} /> : <Archive size={14} />}
                  <span>{thread.archived ? "恢复至活跃列表" : "归档会话"}</span>
                </span>
                <span className="om-option-desc">
                  {!thread.archived && isRunning
                    ? "当前会话正在运行，请先停止任务后再归档"
                    : thread.archived
                      ? "重新显示在项目会话列表与并行流中"
                      : "收起至「已归档」，保留完整历史且不删除 Worktree 文件"}
                </span>
              </div>
            </button>

            <button
              type="button"
              className="om-option-row danger"
              disabled={!canWrite || anyBusy || isRunning}
              onClick={() => {
                setDeleteError(null);
                setView("delete");
              }}
            >
              <div className="om-option-copy">
                <span className="om-option-name">
                  <Trash2 size={14} />
                  <span>删除会话</span>
                </span>
                <span className="om-option-desc">
                  {isRunning
                    ? "当前会话正在运行，请先停止任务后再删除"
                    : "永久删除该会话的对话记录，支持保留本地工作树文件"}
                </span>
              </div>
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="om-delete-hint">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              此操作将永久删除该会话的对话记录，无法撤销。
              {previewEntry?.state === "remote" && " 不会删除 SSH 远程主机上的文件。"}
            </span>
          </div>

          {isRunning && (
            <div className="om-delete-error" role="alert">
              当前会话正在运行，请先停止任务后再删除。
            </div>
          )}

          {previewLoading ? (
            <div className="om-delete-loading" role="status">
              <Loader2 size={16} className="om-spin" />
              <span>正在检查会话工作树状态…</span>
            </div>
          ) : previewError ? (
            <div className="om-delete-error-row" role="alert">
              <span>{previewError}</span>
              <button
                type="button"
                className="om-btn sm"
                onClick={() => setPreviewRevision((v) => v + 1)}
              >
                重试
              </button>
            </div>
          ) : previewEntry ? (
            <>
              <div className="om-delete-card">
                <div className="om-delete-card-title">{previewEntry.title}</div>
                <div
                  className={`om-delete-card-state${isProtected ? " danger" : ""}`}
                >
                  {DELETION_STATE_LABELS[previewEntry.state]}
                </div>
                {displayPath && previewEntry.state !== "chat_empty" && (
                  <div className="om-delete-card-path om-mono">
                    {previewEntry.branch ? `${previewEntry.branch} · ` : ""}
                    {displayPath}
                  </div>
                )}
              </div>

              {hasLocalWorktree && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={keepWorkspaces}
                  className="om-toggle-row"
                  disabled={anyBusy || mustKeep}
                  onClick={() => setKeepRequested((prev) => !prev)}
                >
                  <div className="om-option-copy">
                    <span className="om-option-name">保留本地工作树文件</span>
                    <span className="om-option-desc">
                      {isProtected
                        ? "存在未提交或未合并改动，只能仅删除会话记录"
                        : !canWorkspaceActions
                          ? "当前设备未开启工作区操作权限，仅支持保留工作树文件"
                          : keepWorkspaces
                            ? "保留桌面端 Git worktree 与分支，仅移除对话记录"
                            : "将同时清理已合并的桌面端工作树与分支"}
                    </span>
                  </div>
                  <span className={`om-switch${keepWorkspaces ? " checked" : ""}`}>
                    <span className="om-switch-thumb" />
                  </span>
                </button>
              )}
            </>
          ) : null}

          {deleteError && (
            <div className="om-delete-error" role="alert">
              {deleteError}
            </div>
          )}

          <div className="om-delete-actions">
            <button
              type="button"
              className="om-btn"
              disabled={anyBusy}
              onClick={() => {
                setDeleteError(null);
                setView("manage");
              }}
            >
              <ChevronLeft size={14} />
              <span>返回</span>
            </button>
            <button
              type="button"
              className="om-btn danger-solid"
              style={{ flex: 1 }}
              disabled={anyBusy || !canWrite || isRunning || !previewEntry}
              onClick={() => void confirmDelete()}
            >
              {deleting ? (
                <Loader2 size={14} className="om-spin" />
              ) : (
                <Trash2 size={14} />
              )}
              <span>
                {hasLocalWorktree && keepWorkspaces ? "仅删除记录" : "确认删除"}
              </span>
            </button>
          </div>
        </>
      )}
    </BottomSheet>
  );
};

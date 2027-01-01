import React, { useEffect, useState } from "react";
import { Archive, Check, Pin, RotateCcw } from "lucide-react";
import type { ThreadRecord } from "../ipc/types.ts";
import { BottomSheet } from "./BottomSheet.tsx";

export interface ThreadMetaSheetProps {
  thread: ThreadRecord | null;
  isRunning: boolean;
  canWrite: boolean;
  busy: boolean;
  onClose: () => void;
  onRename: (threadId: string, title: string) => Promise<void>;
  onTogglePin: (threadId: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (threadId: string, archived: boolean) => Promise<void>;
}

export const ThreadMetaSheet: React.FC<ThreadMetaSheetProps> = ({
  thread,
  isRunning,
  canWrite,
  busy,
  onClose,
  onRename,
  onTogglePin,
  onToggleArchive,
}) => {
  const [title, setTitle] = useState("");

  useEffect(() => {
    setTitle(thread?.title ?? "");
  }, [thread?.threadId, thread?.title]);

  if (!thread) return null;

  const trimmed = title.trim();
  const titleChanged = trimmed.length > 0 && trimmed !== thread.title;

  return (
    <BottomSheet open={Boolean(thread)} title="管理会话" onClose={onClose}>
      <form
        style={{ display: "flex", flexDirection: "column", gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (titleChanged && canWrite && !busy) {
            void onRename(thread.threadId, trimmed).then(onClose);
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
            disabled={!canWrite || busy}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="输入新的会话标题"
          />
          <button
            type="submit"
            className="om-btn primary"
            disabled={!canWrite || busy || !titleChanged}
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
          disabled={!canWrite || busy}
          onClick={() => void onTogglePin(thread.threadId, !thread.pinned).then(onClose)}
        >
          <div className="om-option-copy">
            <span className="om-option-name">
              <Pin size={14} />
              <span>{thread.pinned ? "取消置顶" : "置顶会话"}</span>
            </span>
            <span className="om-option-desc">
              {thread.pinned ? "取消在项目与并行流顶部的优先固定" : "固定到列表顶部便于随时盯盘"}
            </span>
          </div>
        </button>

        <button
          type="button"
          className="om-option-row"
          disabled={!canWrite || busy || (!thread.archived && isRunning)}
          onClick={() => void onToggleArchive(thread.threadId, !thread.archived).then(onClose)}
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
      </div>
    </BottomSheet>
  );
};

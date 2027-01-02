import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  GitMerge,
  History,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type {
  LandingPreview,
  ProjectRecord,
  ThreadRecord,
  TurnRecord,
  WorktreeDiffResponse,
} from "../ipc/types.ts";
import { MOBILE_MAX_PATCH_LINES, slicePatchForDisplay } from "./model.ts";
import { remoteApi } from "./transport.ts";
import { BottomSheet } from "./BottomSheet.tsx";
import { formatMobileError } from "./utils.ts";

export interface MobileChangesViewProps {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  turns: readonly TurnRecord[];
  diff: WorktreeDiffResponse | null;
  loading: boolean;
  error: string | null;
  canWrite: boolean;
  canWorkspaceActions: boolean;
  isRunning: boolean;
  onRefresh: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

function renderUnifiedPatchLines(lines: readonly string[]) {
  return lines.map((line, i) => {
    const cls =
      line.startsWith("+") && !line.startsWith("+++")
        ? "om-diff-line-add"
        : line.startsWith("-") && !line.startsWith("---")
          ? "om-diff-line-del"
          : line.startsWith("@@")
            ? "om-diff-line-hunk"
            : undefined;
    return (
      <span key={i} className={cls}>
        {line}
        {i < lines.length - 1 ? "\n" : ""}
      </span>
    );
  });
}

type DiffFileEntry = WorktreeDiffResponse["files"][number];

const MobileDiffFileItem = React.memo(function MobileDiffFileItem({
  file,
  isOpen,
  onToggle,
}: {
  file: DiffFileEntry;
  isOpen: boolean;
  onToggle: (path: string, currentOpen: boolean) => void;
}) {
  const renderedPatch = useMemo(() => {
    if (!isOpen || !file.patch) return null;
    const { lines, truncated } = slicePatchForDisplay(file.patch, MOBILE_MAX_PATCH_LINES);
    return {
      nodes: renderUnifiedPatchLines(lines),
      truncated,
    };
  }, [isOpen, file.patch]);

  return (
    <div className="om-diff-file">
      <button
        type="button"
        className="om-diff-file-head"
        onClick={() => onToggle(file.path, isOpen)}
      >
        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span className="om-diff-path">{file.path}</span>
        <span className="om-diff-stat-add">+{file.additions}</span>
        <span className="om-diff-stat-del">-{file.deletions}</span>
      </button>
      {isOpen && (
        <>
          <pre className="om-diff-patch">
            {renderedPatch ? renderedPatch.nodes : "(二进制或空补丁)"}
          </pre>
          {renderedPatch?.truncated && (
            <div
              role="note"
              style={{
                padding: "6px 10px",
                borderTop: "1px solid var(--om-border)",
                fontSize: 11.5,
                color: "var(--om-amber)",
                background: "var(--om-surface)",
              }}
            >
              补丁内容过长，仅展示前 {MOBILE_MAX_PATCH_LINES.toLocaleString()} 行，请在桌面端查看完整变更。
            </div>
          )}
        </>
      )}
    </div>
  );
});

export const MobileChangesView: React.FC<MobileChangesViewProps> = ({
  thread,
  project,
  turns,
  diff,
  loading,
  error,
  canWrite,
  canWorkspaceActions,
  isRunning,
  onRefresh,
  onNotify,
}) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [landOpen, setLandOpen] = useState(false);

  // Reset per-file accordion state only when switching to another thread (never on refresh)
  useEffect(() => {
    setExpanded({});
  }, [thread.threadId]);
  const [targetBranch, setTargetBranch] = useState(project?.defaultBranch ?? "main");
  const [commitMessage, setCommitMessage] = useState("");
  const [landPreview, setLandPreview] = useState<LandingPreview | null>(null);
  const [landBusy, setLandBusy] = useState(false);

  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [recoveryPreview, setRecoveryPreview] = useState<{
    stamp: unknown;
    changes: Array<{ path: string; status: string }>;
  } | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);

  const files = diff?.files ?? [];
  const totalAdd = useMemo(() => files.reduce((s, f) => s + f.additions, 0), [files]);
  const totalDel = useMemo(() => files.reduce((s, f) => s + f.deletions, 0), [files]);

  const recoverableTurns = useMemo(
    () => turns.filter((t) => Boolean(t.preSnapshotRef || t.postSnapshotRef)).slice().reverse(),
    [turns]
  );

  const handleToggleFile = useCallback((path: string, currentOpen: boolean) => {
    setExpanded((prev) => ({ ...prev, [path]: !currentOpen }));
  }, []);

  const canAct = canWrite && canWorkspaceActions && !isRunning && !thread.archived;

  const handlePreviewLand = async () => {
    const branch = targetBranch.trim();
    if (!branch) return;
    setLandBusy(true);
    try {
      const preview = await remoteApi.previewLandWorktree(thread.threadId, branch);
      setLandPreview(preview);
    } catch (err) {
      onNotify(formatMobileError(err), true);
    } finally {
      setLandBusy(false);
    }
  };

  const handleApplyLand = async () => {
    if (!landPreview) return;
    setLandBusy(true);
    try {
      await remoteApi.landWorktree(thread.threadId, {
        targetBranch: landPreview.targetBranch,
        revision: landPreview.revision,
        selectedPaths: landPreview.diff.files.map((f) => f.path),
        commitMessage: commitMessage.trim() || `feat: land ${thread.title}`,
      });
      onNotify(`已成功合并到 ${landPreview.targetBranch}`);
      setLandOpen(false);
      setLandPreview(null);
      onRefresh();
    } catch (err) {
      onNotify(formatMobileError(err), true);
    } finally {
      setLandBusy(false);
    }
  };

  const handlePreviewRecovery = async (seq: number) => {
    setSelectedSeq(seq);
    setRecoveryBusy(true);
    try {
      const plan = await remoteApi.previewRecovery(thread.threadId, seq);
      setRecoveryPreview(plan);
    } catch (err) {
      onNotify(formatMobileError(err), true);
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleApplyRecovery = async () => {
    if (!recoveryPreview) return;
    setRecoveryBusy(true);
    try {
      await remoteApi.applyRecovery(thread.threadId, recoveryPreview.stamp);
      onNotify("工作区快照已回滚");
      setRecoveryOpen(false);
      setRecoveryPreview(null);
      onRefresh();
    } catch (err) {
      onNotify(formatMobileError(err), true);
    } finally {
      setRecoveryBusy(false);
    }
  };

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div
        style={{
          padding: "8px 14px",
          borderBottom: "1px solid var(--om-border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
          <span className="om-mono" style={{ color: "var(--om-ink-2)", fontWeight: 650 }}>
            {files.length} 文件
          </span>
          <span className="om-diff-stat-add">+{totalAdd}</span>
          <span className="om-diff-stat-del">-{totalDel}</span>
          {thread.worktreeBranch && (
            <span className="om-badge om-mono">{thread.worktreeBranch}</span>
          )}
        </div>
        <button
          type="button"
          className="om-btn ghost sm"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={13} className={loading ? "om-spin" : undefined} />
          <span>刷新</span>
        </button>
      </div>

      <div className="om-diff-list">
        {diff !== null && error && (
          <div
            className="om-conn-banner error"
            style={{ borderRadius: 10, marginBottom: 4 }}
            role="status"
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              刷新失败：{error}
            </span>
            <button
              type="button"
              className="om-btn sm ghost"
              style={{ minHeight: 24, padding: "0 8px", color: "inherit", flexShrink: 0 }}
              disabled={loading}
              onClick={onRefresh}
            >
              重试
            </button>
          </div>
        )}
        {diff === null && loading ? (
          <div className="om-empty-state">
            <Loader2 size={20} className="om-spin" />
            <div className="om-empty-sub">正在读取工作区代码变更…</div>
          </div>
        ) : diff === null && error ? (
          <div className="om-empty-state">
            <AlertCircle size={20} color="var(--om-red)" />
            <div className="om-empty-title">无法读取工作区变更</div>
            <div className="om-empty-sub">{error}</div>
            <button
              type="button"
              className="om-btn sm"
              disabled={loading || !canWrite}
              onClick={onRefresh}
            >
              <RefreshCw size={13} className={loading ? "om-spin" : undefined} />
              <span>重试</span>
            </button>
          </div>
        ) : files.length === 0 ? (
          <div className="om-empty-state">
            <div className="om-empty-title">当前工作区干净</div>
            <div className="om-empty-sub">Agent 修改代码后，这里将实时呈现文件级增删与补丁。</div>
          </div>
        ) : (
          files.map((file) => {
            const isOpen = expanded[file.path] ?? files.length <= 2;
            return (
              <MobileDiffFileItem
                key={file.path}
                file={file}
                isOpen={isOpen}
                onToggle={handleToggleFile}
              />
            );
          })
        )}
      </div>

      {/* Bottom Two-Step Action Dock: Snapshot Recovery + Merge Worktree */}
      {project && (
        <div className="om-diff-dock">
          <button
            type="button"
            className="om-btn full"
            disabled={!canAct || recoverableTurns.length === 0}
            onClick={() => {
              setRecoveryPreview(null);
              setSelectedSeq(null);
              setRecoveryOpen(true);
            }}
          >
            <History size={14} />
            <span>快照回滚</span>
          </button>
          <button
            type="button"
            className="om-btn primary full"
            disabled={!canAct || !thread.worktreeBranch}
            onClick={() => {
              setLandPreview(null);
              setTargetBranch(project.defaultBranch ?? "main");
              setLandOpen(true);
            }}
          >
            <GitMerge size={14} />
            <span>合并 Worktree</span>
          </button>
        </div>
      )}

      {/* Two-Step Land Worktree Sheet */}
      <BottomSheet open={landOpen} title="合并 Worktree 至目标分支" onClose={() => setLandOpen(false)}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label style={{ fontSize: 12, fontWeight: 650, color: "var(--om-ink-3)" }}>
            目标分支
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="om-input om-mono"
              value={targetBranch}
              onChange={(e) => {
                setTargetBranch(e.target.value);
                setLandPreview(null);
              }}
            />
            <button
              type="button"
              className="om-btn"
              disabled={landBusy || !targetBranch.trim()}
              onClick={() => void handlePreviewLand()}
            >
              {landBusy ? <Loader2 size={14} className="om-spin" /> : "预览合并"}
            </button>
          </div>
        </div>

        {landPreview && (
          <div className="om-card">
            <div className="om-card-head">
              <span className="om-card-title">合并预览就绪</span>
              <span className={`om-badge ${landPreview.hasUncommitted ? "amber" : "green"}`}>
                {landPreview.hasUncommitted ? "含未提交变更" : "工作区可合并"}
              </span>
            </div>
            <div style={{ fontSize: 12.2, color: "var(--om-ink-2)" }}>
              {thread.worktreeBranch ?? "worktree"} → {landPreview.targetBranch}（涉及{" "}
              {landPreview.diff.files.length} 个文件）
            </div>
            <input
              type="text"
              className="om-input"
              placeholder="合并提交说明（可选）"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
            />
            <button
              type="button"
              className="om-btn primary full"
              disabled={landBusy || landPreview.diff.files.length === 0}
              onClick={() => void handleApplyLand()}
            >
              {landBusy ? <Loader2 size={14} className="om-spin" /> : "确认合并至目标分支"}
            </button>
          </div>
        )}
      </BottomSheet>

      {/* Two-Step Snapshot Recovery Sheet */}
      <BottomSheet
        open={recoveryOpen}
        title="回滚至 Turn 快照"
        onClose={() => setRecoveryOpen(false)}
      >
        <div className="om-option-list">
          {recoverableTurns.map((t) => (
            <button
              key={t.turnId}
              type="button"
              className={`om-option-row${selectedSeq === t.seq ? " active" : ""}`}
              disabled={recoveryBusy}
              onClick={() => void handlePreviewRecovery(t.seq)}
            >
              <div className="om-option-copy">
                <span className="om-option-name">Turn #{t.seq}</span>
                <span className="om-option-desc">{t.prompt || "(无提示文本)"}</span>
              </div>
            </button>
          ))}
        </div>

        {recoveryPreview && (
          <div className="om-card">
            <div className="om-card-head">
              <span className="om-card-title">回滚影响预览</span>
              <span className="om-badge amber">{recoveryPreview.changes.length} 项文件变更</span>
            </div>
            <div style={{ maxHeight: 130, overflowY: "auto", fontSize: 12 }} className="om-mono">
              {recoveryPreview.changes.map((c) => (
                <div key={c.path}>
                  [{c.status}] {c.path}
                </div>
              ))}
            </div>
            <button
              type="button"
              className="om-btn danger-solid full"
              disabled={recoveryBusy}
              onClick={() => void handleApplyRecovery()}
            >
              {recoveryBusy ? <Loader2 size={14} className="om-spin" /> : "确认回滚工作区"}
            </button>
          </div>
        )}
      </BottomSheet>
    </div>
  );
};

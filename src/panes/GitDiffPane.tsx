import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  RefreshCw,
  RotateCcw,
  GitMerge,
  FileDiff,
  CheckCircle2,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { Select } from "../components/Select";
import * as cmd from "../ipc/commands";
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import type {
  DiffFileEntry,
  DiffFileStatus,
  LandWorktreeResult,
  TurnRecord,
  WorktreeDiffResponse,
} from "../ipc/types";

const EMPTY_TURNS: TurnRecord[] = [];

interface ParsedDiffRow {
  type: "hunk" | "add" | "del" | "ctx" | "meta";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

function parseUnifiedPatch(patch: string): ParsedDiffRow[] {
  if (!patch) return [];
  const lines = patch.split("\n");
  const rows: ParsedDiffRow[] = [];
  let oldNum = 0;
  let newNum = 0;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldNum = Number(m[1]);
        newNum = Number(m[2]);
      }
      rows.push({ type: "hunk", oldLine: null, newLine: null, text: line });
    } else if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      rows.push({ type: "meta", oldLine: null, newLine: null, text: line });
    } else if (line.startsWith("+")) {
      rows.push({ type: "add", oldLine: null, newLine: newNum++, text: line });
    } else if (line.startsWith("-")) {
      rows.push({ type: "del", oldLine: oldNum++, newLine: null, text: line });
    } else {
      rows.push({
        type: "ctx",
        oldLine: oldNum > 0 ? oldNum++ : null,
        newLine: newNum > 0 ? newNum++ : null,
        text: line,
      });
    }
  }
  return rows;
}

function statusLetter(status: DiffFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
  }
}

export const GitDiffPane: React.FC = () => {
  const { t } = useI18n();
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const threads = useStoreSelector((s) => s.threads);
  const projects = useStoreSelector((s) => s.projects);
  const diffTurnSeq = useStoreSelector((s) => s.diffTurnSeq);
  const turns = useStoreSelector((s) =>
    s.activeThreadId ? s.turnsByThread[s.activeThreadId] ?? EMPTY_TURNS : EMPTY_TURNS
  );

  const thread = threads.find((th) => th.threadId === activeThreadId) ?? null;
  const project = thread
    ? projects.find((p) => p.projectId === thread.projectId) ?? null
    : null;

  const [diff, setDiff] = useState<WorktreeDiffResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [confirmRevert, setConfirmRevert] = useState(false);

  // Land Worktree Modal State
  const [landOpen, setLandOpen] = useState(false);
  const [targetBranch, setTargetBranch] = useState(project?.defaultBranch ?? "main");
  const [commitMessage, setCommitMessage] = useState("");
  const [landing, setLanding] = useState(false);
  const [landResult, setLandResult] = useState<LandWorktreeResult | null>(null);

  useEffect(() => {
    setTargetBranch(project?.defaultBranch ?? "main");
  }, [project?.defaultBranch]);

  const loadDiff = useCallback(async () => {
    if (!activeThreadId) return;
    setLoading(true);
    try {
      const res = await cmd.getThreadDiff(activeThreadId, diffTurnSeq);
      setDiff(res);
      setSelectedPath((prev) =>
        prev && res.files.some((f) => f.path === prev)
          ? prev
          : res.files[0]?.path ?? null
      );
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Failed to load diff",
        "error"
      );
      setDiff(null);
    } finally {
      setLoading(false);
    }
  }, [activeThreadId, diffTurnSeq]);

  useEffect(() => {
    void loadDiff();
  }, [loadDiff]);

  const selectedFile: DiffFileEntry | null = useMemo(() => {
    if (!diff || !selectedPath) return diff?.files[0] ?? null;
    return diff.files.find((f) => f.path === selectedPath) ?? diff.files[0] ?? null;
  }, [diff, selectedPath]);

  const parsedRows = useMemo(
    () => (selectedFile ? parseUnifiedPatch(selectedFile.patch) : []),
    [selectedFile]
  );

  const handleRevert = async () => {
    if (!activeThreadId || diffTurnSeq == null) return;
    setConfirmRevert(false);
    await storeActions.revertToTurn(activeThreadId, diffTurnSeq);
    storeActions.setDiffTurnSeq(null);
    void loadDiff();
  };

  const handleLand = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!activeThreadId) return;
    setLanding(true);
    try {
      const res = await cmd.landWorktree(
        activeThreadId,
        targetBranch.trim() || null,
        commitMessage.trim() || null
      );
      setLandResult(res);
      void loadDiff();
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Failed to land worktree",
        "error"
      );
    } finally {
      setLanding(false);
    }
  };

  if (!thread) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <FileDiff size={22} />
        </div>
        <h3>{t("noThreadSelectedTitle")}</h3>
      </div>
    );
  }

  return (
    <div className="diff-pane">
      <div className="diff-toolbar">
        <div className="diff-toolbar-left">
          <Select
            size="compact"
            value={diffTurnSeq == null ? "live" : String(diffTurnSeq)}
            onChange={(val) => {
              storeActions.setDiffTurnSeq(val === "live" ? null : Number(val));
            }}
            ariaLabel="Diff Scope"
            menuMinWidth={240}
            options={[
              { value: "live", label: t("liveWorkingTree") },
              ...turns.map((turn) => ({
                value: String(turn.seq),
                label: t("turnSnapshot", { seq: turn.seq }),
                badge:
                  turn.preSnapshotRef && turn.postSnapshotRef
                    ? `${turn.preSnapshotRef.slice(-6)}..${turn.postSnapshotRef.slice(-6)}`
                    : undefined,
              })),
            ]}
          />

          {diff && (
            <>
              <span className="badge badge-neutral mono">
                {diff.baseRef.slice(-14)} → {diff.headRef.slice(-14)}
              </span>
              <span className="badge badge-ok mono">+{diff.totalAdditions}</span>
              <span className="badge badge-danger mono">-{diff.totalDeletions}</span>
              <span className="badge badge-neutral">
                {t("filesChanged", { count: diff.files.length })}
              </span>
            </>
          )}
        </div>

        <div className="diff-toolbar-right">
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading}
            onClick={() => void loadDiff()}
          >
            <RefreshCw size={13} />
            <span>{t("refreshDiff")}</span>
          </button>

          {diffTurnSeq != null &&
            (confirmRevert ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ fontSize: 12, color: "var(--status-danger)" }}>
                  {t("confirmRevert")}
                </span>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void handleRevert()}
                >
                  {t("confirm")}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setConfirmRevert(false)}
                >
                  {t("cancel")}
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => setConfirmRevert(true)}
              >
                <RotateCcw size={13} />
                <span>
                  {t("revertToTurn")} #{diffTurnSeq}
                </span>
              </button>
            ))}

          {thread.worktreePath && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setLandResult(null);
                setCommitMessage(`ollie: ${thread.title}`);
                setLandOpen(true);
              }}
            >
              <GitMerge size={13} />
              <span>{t("landWorktree")}</span>
            </button>
          )}
        </div>
      </div>

      {!diff || diff.files.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">
            <CheckCircle2 size={22} />
          </div>
          <h3>{t("noDiffChanges")}</h3>
          <p>{t("noDiffSubtitle")}</p>
        </div>
      ) : (
        <div className="diff-split">
          <aside className="diff-files-sidebar">
            {diff.files.map((file) => {
              const active = selectedFile?.path === file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  className={`diff-file-btn${active ? " active" : ""}`}
                  onClick={() => setSelectedPath(file.path)}
                >
                  <span className={`diff-status-char ${file.status}`}>
                    {statusLetter(file.status)}
                  </span>
                  <span
                    className="mono"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontSize: 11.8,
                    }}
                    title={file.path}
                  >
                    {file.path}
                  </span>
                  <span
                    className="mono"
                    style={{ fontSize: 11, color: "var(--status-ok)" }}
                  >
                    +{file.additions}
                  </span>
                  <span
                    className="mono"
                    style={{ fontSize: 11, color: "var(--status-danger)" }}
                  >
                    -{file.deletions}
                  </span>
                </button>
              );
            })}
          </aside>

          <div className="diff-viewer-wrap">
            {selectedFile && (
              <>
                <div
                  style={{
                    padding: "8px 14px",
                    borderBottom: "1px solid var(--border-subtle)",
                    background: "var(--bg-surface)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    position: "sticky",
                    top: 0,
                  }}
                >
                  <span className="mono" style={{ fontWeight: 600, fontSize: 12.5 }}>
                    {selectedFile.oldPath
                      ? `${selectedFile.oldPath} → ${selectedFile.path}`
                      : selectedFile.path}
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                    +{selectedFile.additions} / -{selectedFile.deletions}
                  </span>
                </div>

                <table className="diff-table">
                  <tbody>
                    {parsedRows.map((row, idx) => (
                      <tr
                        key={idx}
                        className={
                          row.type === "add"
                            ? "diff-row-add"
                            : row.type === "del"
                              ? "diff-row-del"
                              : row.type === "hunk"
                                ? "diff-row-hunk"
                                : undefined
                        }
                      >
                        <td className="diff-line-num">{row.oldLine ?? ""}</td>
                        <td className="diff-line-num">{row.newLine ?? ""}</td>
                        <td className="diff-line-code">{row.text}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </div>
        </div>
      )}

      {/* Land Worktree Modal */}
      {landOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setLandOpen(false);
          }}
        >
          <div className="modal-dialog" style={{ maxWidth: 480 }}>
            <div className="modal-header">
              <h3 className="modal-title">
                <GitMerge size={16} />
                <span>{t("landWorktreeTitle")}</span>
              </h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setLandOpen(false)}
              >
                <X size={15} />
              </button>
            </div>

            <form onSubmit={(e) => void handleLand(e)}>
              <div className="modal-body">
                {landResult ? (
                  <div className="card-item">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--status-ok)", fontWeight: 600 }}>
                      <CheckCircle2 size={16} />
                      <span>
                        Merged into <code>{landResult.targetBranch}</code>
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                      Commit: {landResult.mergedCommit} · {landResult.filesChanged} files
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="field-group">
                      <label className="field-label">{t("targetBranch")}</label>
                      <input
                        className="input mono"
                        value={targetBranch}
                        onChange={(e) => setTargetBranch(e.target.value)}
                        required
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">{t("commitMessage")}</label>
                      <textarea
                        className="textarea"
                        rows={3}
                        value={commitMessage}
                        onChange={(e) => setCommitMessage(e.target.value)}
                      />
                    </div>
                  </>
                )}
              </div>

              <div className="modal-footer">
                <span className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                  {thread.worktreeBranch}
                </span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setLandOpen(false)}
                  >
                    {t("cancel")}
                  </button>
                  {!landResult && (
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={landing}
                    >
                      <GitMerge size={13} />
                      <span>{t("landAction")}</span>
                    </button>
                  )}
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

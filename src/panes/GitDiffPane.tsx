import React, { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Virtuoso } from "react-virtuoso";
import {
  RefreshCw,
  RotateCcw,
  GitMerge,
  FileDiff,
  MessageSquare,
  CheckCircle2,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { Select } from "../components/Select";
import { SshLocation, SshOffline, useSshOnline } from "../components/SshStatus";
import * as cmd from "../ipc/commands";
import { createPatchLoader, parseUnifiedPatch, patchWindow, ROW_HEIGHT, type ParsedDiffRow } from "../ipc/patches";
import { pushToast, storeActions, useStoreSelector } from "../ipc/store";
import { effectiveMode, foreground, patchBudget } from "../ipc/performance";
import { useForeground } from "../usePerformance";
import type {
  DiffFileEntry,
  DiffFileStatus,
  LandWorktreeResult,
  WorktreeDiffResponse,
} from "../ipc/types";

const PatchRow = React.memo(({ row, index }: { row: ParsedDiffRow; index: number }) => (
  <tr className={`diff-row-${row.type}`} aria-rowindex={index + 1}>
    <td className="diff-line-num">{row.oldLine ?? ""}</td>
    <td className="diff-line-num">{row.newLine ?? ""}</td>
    <td className="diff-line-code">{row.text}</td>
  </tr>
));

const PatchTable = React.memo(({ text }: { text: string }) => {
  const { rows, width } = useMemo(() => parseUnifiedPatch(text), [text]);
  const viewport = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(640);
  const [scroll, setScroll] = useState(0);
  const scrolled = useRef(false);
  const range = patchWindow(rows.length, scroll, height);
  useLayoutEffect(() => {
    const pane = viewport.current!;
    // Avoid forcing a synchronous WebKit layout on every cached file switch.
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setHeight(entry.contentRect.height);
    });
    const measure = () => {
      scrolled.current = true;
      setScroll(Math.floor(pane.scrollTop / (8 * ROW_HEIGHT)) * 8 * ROW_HEIGHT);
    };
    observer.observe(pane);
    pane.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      pane.removeEventListener("scroll", measure);
    };
  }, []);
  useLayoutEffect(() => {
    if (!scrolled.current) return;
    scrolled.current = false;
    viewport.current!.scrollTo(0, 0);
    setScroll(0);
  }, [rows]);
  return (
    <div ref={viewport} className="diff-viewer-wrap">
      <table className="diff-table" aria-rowcount={rows.length} style={{ minWidth: `calc(118px + ${width}ch)` }}>
        <tbody>
          <tr aria-hidden="true" style={{ height: range.first * ROW_HEIGHT }} />
          {rows.slice(range.first, range.end).map((row, slot) => (
            <PatchRow key={(range.first + slot) % (range.end - range.first)} row={row} index={range.first + slot} />
          ))}
          <tr aria-hidden="true" style={{ height: Math.max(0, rows.length - range.end) * ROW_HEIGHT }} />
        </tbody>
      </table>
    </div>
  );
});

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
  const mode = useStoreSelector(effectiveMode);
  const budget = patchBudget(mode, useForeground());
  const lastSnapshot = useStoreSelector((s) =>
    s.activeThreadId ? s.turnsByThread[s.activeThreadId]?.at(-1)?.postSnapshotRef : null
  );
  const thread = threads.find((th) => th.threadId === activeThreadId) ?? null;
  const project =
    thread && thread.projectId
      ? projects.find((p) => p.projectId === thread.projectId) ?? null
      : null;
  const online = useSshOnline(project?.ssh);
  const hasProject = !!project && online;
  const remoteSnapshot = project?.ssh ? lastSnapshot : null;

  const [snapshotSeqs, setSnapshotSeqs] = useState<number[]>([]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!activeThreadId || !hasProject) {
      setSnapshotSeqs([]);
      return;
    }
    let live = true;
    void cmd.listSnapshotSeqs(activeThreadId).then((seqs) => {
      if (live) setSnapshotSeqs(seqs.reverse());
    }).catch((err) => {
      if (live) pushToast(String(err), "error");
    });
    return () => { live = false; };
  }, [activeThreadId, hasProject, lastSnapshot, refresh]);

  const scopeOptions = useMemo(() => [
    { value: "live", label: t("liveWorkingTree") },
    ...snapshotSeqs.map((seq) => ({
      value: String(seq),
      label: t("turnSnapshot", { seq }),
    })),
  ], [snapshotSeqs, t]);

  const [summary, setSummary] = useState<{
    seq: number | null;
    diff: WorktreeDiffResponse;
  } | null>(null);
  const [patch, setPatch] = useState<{ file: DiffFileEntry; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const diff = summary?.seq === diffTurnSeq ? summary.diff : null;
  const loading = !diff && !loadError;
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const previewPath = useEffectEvent(() => selectedPath ?? "");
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

  useEffect(() => {
    if (!activeThreadId || !hasProject) {
      setConfirmRevert(false);
      setLoadError(null);
      setSummary(null);
      setPatch(null);
      return;
    }
    let live = true;
    setConfirmRevert(false);
    setLoadError(null);
    setSummary(null);
    setPatch(null);
    void cmd.getThreadDiffSummary(activeThreadId, diffTurnSeq, previewPath())
      .then((response) => {
        if (!live) return;
        setSummary({ seq: diffTurnSeq, diff: response });
        if (diffTurnSeq == null) {
          storeActions.setDiffCount(activeThreadId, response.files.length);
        }
      })
      .catch((err) => {
        if (live) setLoadError(String(err));
      });
    return () => { live = false; };
  }, [activeThreadId, hasProject, diffTurnSeq, refresh, remoteSnapshot]);

  const selectedFile = useMemo(
    () => diff?.files.find((f) => f.path === selectedPath) ?? diff?.files[0] ?? null,
    [diff, selectedPath]
  );

  const selectPatch = useMemo(() => {
    if (!activeThreadId || !diff || !online) return null;
    return createPatchLoader(async (file) => {
      const response = await cmd.getThreadFileDiff(
        activeThreadId, diffTurnSeq, file.path, file.oldPath,
        diffTurnSeq == null ? diff.headRef : null, true
      );
      return response.files.find((f) => f.path === file.path)?.patch ?? "";
    });
  }, [activeThreadId, diff, diffTurnSeq, online]);

  useEffect(() => {
    selectPatch?.setCapacity(budget.files);
  }, [selectPatch, budget.files]);

  // A warm patch should never pass through a blank loading state. Commit
  // the selection and its bounded viewport together in the click handler.
  // Cold reads remain asynchronous, and never block the file list.
  const chooseFile = React.useCallback((file: DiffFileEntry) => {
    const text = file.patch || selectPatch?.cached(file);
    if (text === undefined) {
      setPatch(null);
      setSelectedPath(file.path);
      return;
    }
    flushSync(() => {
      setSelectedPath(file.path);
      setPatch({ file, text });
    });
  }, [selectPatch]);

  useEffect(() => {
    if (import.meta.env.VITE_OLLIE_BENCH !== "1" || !selectPatch || !diff) return;
    window.ollieBenchSelect = (path) => chooseFile(diff.files.find((f) => f.path === path)!);
    window.ollieBenchCached = (index) => selectPatch.peek(diff.files[index]!) !== undefined;
    return () => {
      delete window.ollieBenchSelect;
      delete window.ollieBenchCached;
    };
  }, [selectPatch, diff, chooseFile]);

  useEffect(() => {
    if (!selectPatch || !selectedFile || selectedFile.patch || patch?.file === selectedFile) return;
    return selectPatch({
      file: selectedFile,
      show: (text) => setPatch({ file: selectedFile, text }),
      fail: (err) => {
        pushToast(String(err), "error");
        setPatch({ file: selectedFile, text: "" });
      },
    });
  }, [selectPatch, selectedFile, patch?.file]);

  const patchText = selectedFile?.patch || (patch?.file === selectedFile ? patch.text : null);

  useEffect(() => {
    if (!budget.preload || !diff || !selectedFile || !selectPatch || patchText === null) return;
    const next = diff.files[diff.files.indexOf(selectedFile) + 1];
    if (!next) return;
    // Give explicit selections priority. Speculative reads use this exact
    // snapshot and can never populate the next summary's cache.
    const timer = window.setTimeout(() => {
      if (foreground()) selectPatch.preload(next);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [budget.preload, diff, selectedFile, selectPatch, patchText]);

  const copyPatch = async () => {
    if (!patchText) return;
    try {
      await navigator.clipboard.writeText(patchText);
      pushToast(t("copied"));
    } catch (error) {
      pushToast(String(error), "error");
    }
  };

  const handleRevert = async () => {
    if (!activeThreadId || diffTurnSeq == null) return;
    setConfirmRevert(false);
    if (await storeActions.revertToTurn(activeThreadId, diffTurnSeq)) {
      storeActions.setDiffTurnSeq(null);
    }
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
      setRefresh((n) => n + 1);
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

  if (!thread.projectId) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <MessageSquare size={22} />
        </div>
        <h3>{t("directChatNoDiffTitle")}</h3>
        <p>{t("directChatNoDiffSubtitle")}</p>
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginTop: 8 }}
          onClick={() => storeActions.setActiveTab("chat")}
        >
          <MessageSquare size={14} />
          <span>{t("backToChat")}</span>
        </button>
      </div>
    );
  }

  if (!online) {
    return <div className="empty-state"><SshOffline projectId={thread.projectId} diff /></div>;
  }

  return (
    <div className="diff-pane">
      {project?.ssh && <SshLocation ssh={project.ssh} path={thread.worktreePath} branch={thread.worktreeBranch} />}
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
            options={scopeOptions}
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
            onClick={() => setRefresh((n) => n + 1)}
          >
            <RefreshCw size={13} />
            <span>{t("refreshDiff")}</span>
          </button>

          {!project?.ssh && diffTurnSeq != null && diff &&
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

          {!project?.ssh && thread.worktreePath && (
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

      {loading || loadError ? (
        <div className="empty-state">
          <p>{loadError ?? t("loadingDiff")}</p>
        </div>
      ) : !diff || diff.files.length === 0 ? (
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
            <Virtuoso data={diff.files} fixedItemHeight={34} itemContent={(_, file) => {
              const active = selectedFile?.path === file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  className={`diff-file-btn${active ? " active" : ""}`}
                  onClick={() => chooseFile(file)}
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
            }} />
          </aside>

          {selectedFile && (
            <div className="diff-viewer">
              <div className="diff-file-header">
                <span className="mono diff-file-path" title={selectedFile.path}>
                  {selectedFile.oldPath
                    ? `${selectedFile.oldPath} → ${selectedFile.path}`
                    : selectedFile.path}
                </span>
                <span className="mono">
                  +{selectedFile.additions} / -{selectedFile.deletions}
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!patchText}
                  onClick={() => void copyPatch()}
                >
                  {t("copyCode")}
                </button>
              </div>
              {patchText ? (
                <PatchTable text={patchText} />
              ) : (
                <div className="empty-state">
                  <p>{patchText === null ? t("loadingDiff") : t("unrenderablePatch")}</p>
                </div>
              )}
            </div>
          )}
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

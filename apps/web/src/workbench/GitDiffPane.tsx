/**
 * Git Hidden Ref 代码差异审阅与 Worktree 落地闭环面板组件。
 *
 * 核心能力：
 * 1. **Worktree 收口动作栏**：展示隔离分支、脏文件数及领先/落后主分支提交数，支持一键
 *    `Apply to Main`（应用补丁到主工作区）、`Commit`（原地提交）与 `Merge / Squash`（合并回主分支）；
 * 2. **按轮次细粒度审阅**：支持在 `All Turns` 累计差异与单轮 `Turn #N` 精确 `pre -> post` 差异间切换；
 * 3. **文件树 + Unified / Split 双视图 + 轻量语法高亮**：支持折叠/展开文件树、点击代码行引用至输入框、
 *    桌面端点击文件直达外部 IDE（`file:line`）以及单文件级 `Revert` 回退。
 */

import { useMemo, useState } from "react";
import type {
  DesktopBridge,
  ExternalEditorId,
  ThreadDiffView,
  ThreadRecord,
  TurnRecord,
  WorktreeStatusView,
} from "@ollie/contracts";
import {
  CodeIcon,
  FolderGitIcon,
  GitCompareIcon,
  RefreshCwIcon,
} from "../components/index.ts";
import { useI18n } from "../i18n/index.tsx";
import {
  buildDiffLineQuote,
  buildSplitDiffRows,
  formatDiffStatusShort,
  parseUnifiedPatch,
  tokenizeCodeLine,
} from "./diffUtils.ts";

export interface GitDiffPaneProps {
  activeThread: ThreadRecord | null;
  turns: readonly TurnRecord[];
  diffView: ThreadDiffView | null;
  loadingDiff: boolean;
  diffTurnSeq: number | null;
  selectedFilePath: string | null;
  worktreeStatus: WorktreeStatusView | null;
  bridge: DesktopBridge | null;
  onSelectDiffTurnSeq: (turnSeq: number | null) => void;
  onSelectFilePath: (filePath: string | null) => void;
  onQuoteDiffLine: (markdownQuote: string) => void;
  onOpenFileInIde?: (editor: ExternalEditorId, filePath: string, line?: number) => void;
  onWorktreeApply: () => Promise<string>;
  onWorktreeCommit: (message: string) => Promise<string>;
  onWorktreeMerge: (strategy: "merge" | "squash") => Promise<string>;
  onRevertFile: (filePath: string, targetTurnSeq?: number) => Promise<string>;
  onOpenCreateProject: () => void;
}

function HighlightedCode({ content }: { content: string }) {
  const tokens = useMemo(() => tokenizeCodeLine(content), [content]);
  if (tokens.length === 0) return <>&nbsp;</>;
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === "plain" ? (
          <span key={i}>{tok.text}</span>
        ) : (
          <span key={i} className={`code-tok-${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
    </>
  );
}

export function GitDiffPane({
  activeThread,
  turns,
  diffView,
  loadingDiff,
  diffTurnSeq,
  selectedFilePath,
  worktreeStatus,
  bridge,
  onSelectDiffTurnSeq,
  onSelectFilePath,
  onQuoteDiffLine,
  onOpenFileInIde,
  onWorktreeApply,
  onWorktreeCommit,
  onWorktreeMerge,
  onRevertFile,
  onOpenCreateProject,
}: GitDiffPaneProps) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [showFileTree, setShowFileTree] = useState(true);
  const [commitMessage, setCommitMessage] = useState("");
  const [showCommitInput, setShowCommitInput] = useState(false);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const turnsWithDiff = useMemo(
    () => turns.filter((t) => Boolean(t.preGitRef && t.postGitRef)),
    [turns],
  );

  const files = diffView?.files ?? [];
  const displayedFiles = useMemo(() => {
    if (!selectedFilePath) return files;
    const match = files.filter((f) => f.path === selectedFilePath);
    return match.length > 0 ? match : files;
  }, [files, selectedFilePath]);

  const isThreadBusy = Boolean(activeThread?.runningTurnId);
  const hasIsolatedWorktree = Boolean(worktreeStatus?.worktree);

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyOp(key);
    setFeedback(null);
    try {
      const msg = await fn();
      setFeedback({ tone: "ok", text: msg });
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyOp(null);
    }
  };

  if (loadingDiff && !diffView) {
    return (
      <div className="empty-panel-card">
        <div className="empty-panel-icon">
          <GitCompareIcon size={20} />
        </div>
        <h3>{t("diff.computing")}</h3>
        <p>{t("diff.computingDesc")}</p>
      </div>
    );
  }

  const isUnboundScratch = Boolean(activeThread && !activeThread.projectId);

  return (
    <div className="diff-workbench">
      {/* 顶部控制栏：Worktree 状态、收口操作、按轮次切换与视图模式 */}
      {!isUnboundScratch && activeThread && (
        <div className="diff-toolbar">
          <div className="diff-toolbar-row">
            <div className="diff-turn-pills" role="group" aria-label="Diff turn scope">
              <button
                type="button"
                className={`diff-scope-pill${diffTurnSeq === null ? " active" : ""}`}
                onClick={() => onSelectDiffTurnSeq(null)}
              >
                {t("diff.allTurns")}
              </button>
              {turnsWithDiff.map((turn) => (
                <button
                  key={turn.turnId}
                  type="button"
                  className={`diff-scope-pill${diffTurnSeq === turn.seq ? " active" : ""}`}
                  onClick={() => onSelectDiffTurnSeq(turn.seq)}
                >
                  {t("conv.turnLabel", { seq: turn.seq })}
                </button>
              ))}
            </div>

            <div className="diff-view-controls">
              <button
                type="button"
                className={`btn btn-secondary diff-ctrl-btn${showFileTree ? " is-active" : ""}`}
                onClick={() => setShowFileTree((v) => !v)}
              >
                {t("diff.filesCount", { count: files.length })}
              </button>
              <button
                type="button"
                className={`btn btn-secondary diff-ctrl-btn${viewMode === "unified" ? " is-active" : ""}`}
                onClick={() => setViewMode("unified")}
              >
                {t("diff.unified")}
              </button>
              <button
                type="button"
                className={`btn btn-secondary diff-ctrl-btn${viewMode === "split" ? " is-active" : ""}`}
                onClick={() => setViewMode("split")}
              >
                {t("diff.split")}
              </button>
            </div>
          </div>

          {worktreeStatus && (
            <div className="diff-worktree-bar">
              <div className="diff-wt-meta">
                <FolderGitIcon size={13} />
                <code className="diff-wt-branch">
                  {worktreeStatus.branchName ?? t("diff.workingTree")}
                </code>
                <span className="diff-wt-stat">
                  {t("diff.wtStats", {
                    dirty: worktreeStatus.dirtyFiles,
                    ahead: worktreeStatus.aheadCount,
                    behind: worktreeStatus.behindCount,
                  })}
                </span>
              </div>

              <div className="diff-wt-actions">
                {hasIsolatedWorktree && (
                  <button
                    type="button"
                    className="btn btn-secondary diff-ctrl-btn"
                    disabled={Boolean(busyOp) || isThreadBusy}
                    title={t("diff.applyTitle")}
                    onClick={() => void runAction("apply", onWorktreeApply)}
                  >
                    {busyOp === "apply" ? t("diff.applying") : t("diff.applyToMain")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary diff-ctrl-btn"
                  disabled={Boolean(busyOp) || isThreadBusy || worktreeStatus.dirtyFiles === 0}
                  onClick={() => setShowCommitInput((v) => !v)}
                >
                  {t("diff.commit")}
                </button>
                {hasIsolatedWorktree && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary diff-ctrl-btn"
                      disabled={Boolean(busyOp) || isThreadBusy || worktreeStatus.dirtyFiles > 0}
                      title={t("diff.mergeTitle")}
                      onClick={() => void runAction("merge", () => onWorktreeMerge("merge"))}
                    >
                      {busyOp === "merge" ? t("diff.merging") : t("diff.merge")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary diff-ctrl-btn"
                      disabled={Boolean(busyOp) || isThreadBusy || worktreeStatus.dirtyFiles > 0}
                      title={t("diff.squashTitle")}
                      onClick={() => void runAction("squash", () => onWorktreeMerge("squash"))}
                    >
                      {busyOp === "squash" ? t("diff.squashing") : t("diff.squash")}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {showCommitInput && (
            <form
              className="diff-commit-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!commitMessage.trim()) return;
                void runAction("commit", async () => {
                  const res = await onWorktreeCommit(commitMessage.trim());
                  setCommitMessage("");
                  setShowCommitInput(false);
                  return res;
                });
              }}
            >
              <input
                type="text"
                className="project-config-input"
                placeholder={t("diff.commitPlaceholder")}
                value={commitMessage}
                disabled={busyOp === "commit"}
                onChange={(e) => setCommitMessage(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary diff-ctrl-btn"
                disabled={busyOp === "commit" || !commitMessage.trim()}
              >
                {busyOp === "commit" ? t("diff.committing") : t("diff.commitChanges")}
              </button>
            </form>
          )}

          {feedback && (
            <div className={`diff-feedback is-${feedback.tone}`} role="status">
              {feedback.text}
            </div>
          )}
        </div>
      )}

      {/* 空状态 */}
      {files.length === 0 ? (
        <div className="empty-panel-card">
          <div className="empty-panel-icon">
            <GitCompareIcon size={20} />
          </div>
          <h3>{t("diff.noChanges")}</h3>
          <p>
            {isUnboundScratch
              ? t("diff.scratchHint")
              : diffTurnSeq !== null
                ? t("diff.turnEmpty", { seq: diffTurnSeq })
                : t("diff.defaultEmpty")}
          </p>
          {isUnboundScratch && (
            <button
              type="button"
              className="btn btn-primary"
              style={{ marginTop: 8 }}
              onClick={onOpenCreateProject}
            >
              <FolderGitIcon size={14} />
              <span>{t("diff.bindProject")}</span>
            </button>
          )}
        </div>
      ) : (
        <div className={`diff-body-layout${showFileTree ? " has-tree" : ""}`}>
          {showFileTree && (
            <aside className="diff-file-tree" aria-label="Changed files">
              <button
                type="button"
                className={`diff-tree-item${selectedFilePath === null ? " active" : ""}`}
                onClick={() => onSelectFilePath(null)}
              >
                <span className="diff-tree-path">
                  {t("diff.allChangedFiles", { count: files.length })}
                </span>
              </button>
              {files.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  className={`diff-tree-item${selectedFilePath === file.path ? " active" : ""}`}
                  title={file.path}
                  onClick={() =>
                    onSelectFilePath(selectedFilePath === file.path ? null : file.path)
                  }
                >
                  <span className={`diff-status-badge is-${file.status}`}>
                    {formatDiffStatusShort(file.status)}
                  </span>
                  <span className="diff-tree-path">{file.path}</span>
                  <span className="diff-tree-stats">
                    <em className="diff-stat-add">+{file.insertions}</em>
                    <em className="diff-stat-del">-{file.deletions}</em>
                  </span>
                </button>
              ))}
            </aside>
          )}

          <div className="diff-cards-column">
            {displayedFiles.map((file) => {
              const parsed = parseUnifiedPatch(file.patch);
              const splitRows = viewMode === "split" ? buildSplitDiffRows(parsed) : [];

              return (
                <div key={file.path} className="diff-file-card">
                  <div className="diff-file-header">
                    <span className="diff-file-title">
                      <span className={`diff-status-badge is-${file.status}`}>
                        {formatDiffStatusShort(file.status)}
                      </span>
                      <code>{file.path}</code>
                    </span>
                    <div className="diff-file-header-actions">
                      <span className="diff-file-counts">
                        <span className="diff-stat-add">+{file.insertions}</span> /{" "}
                        <span className="diff-stat-del">-{file.deletions}</span>
                      </span>
                      {bridge && onOpenFileInIde && (
                        <button
                          type="button"
                          className="btn btn-secondary diff-file-btn"
                          title={t("header.openPathInCursor", { path: file.path })}
                          onClick={() => onOpenFileInIde("cursor", file.path)}
                        >
                          <CodeIcon size={12} />
                          <span>{t("diff.openFile")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary diff-file-btn"
                        disabled={Boolean(busyOp) || isThreadBusy}
                        title={t("diff.revertFileTitle", { path: file.path })}
                        onClick={() =>
                          void runAction(`rv:${file.path}`, () =>
                            onRevertFile(file.path, diffTurnSeq ?? undefined),
                          )
                        }
                      >
                        <RefreshCwIcon size={11} />
                        <span>{busyOp === `rv:${file.path}` ? "…" : t("diff.revertFile")}</span>
                      </button>
                    </div>
                  </div>

                  {viewMode === "unified" ? (
                    <div className="diff-patch diff-unified-table">
                      {parsed.map((line) => {
                        const cls =
                          line.type === "hunk"
                            ? "diff-line diff-line-hunk"
                            : line.type === "add"
                              ? "diff-line diff-line-add"
                              : line.type === "del"
                                ? "diff-line diff-line-del"
                                : line.type === "meta"
                                  ? "diff-line diff-line-meta"
                                  : "diff-line";
                        const canQuote =
                          line.type === "add" || line.type === "del" || line.type === "context";
                        const targetLine = line.newLine ?? line.oldLine;
                        return (
                          <div
                            key={line.index}
                            className={`${cls}${canQuote ? " is-quotable" : ""}`}
                            title={canQuote ? t("diff.quoteLine") : undefined}
                            onClick={
                              canQuote
                                ? () =>
                                    onQuoteDiffLine(
                                      buildDiffLineQuote(file.path, targetLine, line.content),
                                    )
                                : undefined
                            }
                          >
                            <span className="diff-gutter">{line.oldLine ?? ""}</span>
                            <span className="diff-gutter">{line.newLine ?? ""}</span>
                            <span className="diff-code-cell">
                              {line.type === "meta" || line.type === "hunk" ? (
                                line.raw
                              ) : (
                                <>
                                  <span className="diff-sign">
                                    {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                                  </span>
                                  <HighlightedCode content={line.content} />
                                </>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="diff-patch diff-split-table">
                      {splitRows.map((row) => {
                        if (row.kind === "hunk" || row.kind === "meta") {
                          return (
                            <div
                              key={row.index}
                              className={`diff-split-banner diff-line-${row.kind}`}
                            >
                              {row.raw}
                            </div>
                          );
                        }
                        return (
                          <div key={row.index} className="diff-split-row">
                            <div
                              className={`diff-split-cell is-${row.left.type}`}
                              onClick={
                                row.left.type !== "empty"
                                  ? () =>
                                      onQuoteDiffLine(
                                        buildDiffLineQuote(
                                          file.path,
                                          row.left.lineNumber,
                                          row.left.content,
                                        ),
                                      )
                                  : undefined
                              }
                            >
                              <span className="diff-gutter">{row.left.lineNumber ?? ""}</span>
                              <span className="diff-code-cell">
                                <HighlightedCode content={row.left.content} />
                              </span>
                            </div>
                            <div
                              className={`diff-split-cell is-${row.right.type}`}
                              onClick={
                                row.right.type !== "empty"
                                  ? () =>
                                      onQuoteDiffLine(
                                        buildDiffLineQuote(
                                          file.path,
                                          row.right.lineNumber,
                                          row.right.content,
                                        ),
                                      )
                                  : undefined
                              }
                            >
                              <span className="diff-gutter">{row.right.lineNumber ?? ""}</span>
                              <span className="diff-code-cell">
                                <HighlightedCode content={row.right.content} />
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

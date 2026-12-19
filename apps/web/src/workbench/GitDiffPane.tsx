/**
 * Git Hidden Ref 代码差异审阅面板组件。
 *
 * 展示由守护进程通过无侵入 Git 隐藏引用（`refs/ollie/threads/<id>/turns/<seq>/*`）
 * 生成的按文件统一 Patch：
 * - 加载中给出明确提示；
 * - 未绑定仓库的 Scratch 会话提供一键绑定本地项目的引导按钮；
 * - 逐行高亮 Hunk 头部（`@@`）、新增行（`+`）与删除行（`-`）。
 */

import type { ThreadDiffView, ThreadRecord } from "@ollie/contracts";
import { FolderGitIcon, GitCompareIcon } from "../components/index.ts";

export interface GitDiffPaneProps {
  activeThread: ThreadRecord | null;
  diffView: ThreadDiffView | null;
  loadingDiff: boolean;
  onOpenCreateProject: () => void;
}

export function GitDiffPane({
  activeThread,
  diffView,
  loadingDiff,
  onOpenCreateProject,
}: GitDiffPaneProps) {
  if (loadingDiff) {
    return (
      <div className="empty-panel-card">
        <div className="empty-panel-icon">
          <GitCompareIcon size={20} />
        </div>
        <h3>Computing diff…</h3>
        <p>Inspecting recorded changes for this thread.</p>
      </div>
    );
  }

  if (!diffView || diffView.files.length === 0) {
    const isUnboundScratch = Boolean(activeThread && !activeThread.projectId);
    return (
      <div className="empty-panel-card">
        <div className="empty-panel-icon">
          <GitCompareIcon size={20} />
        </div>
        <h3>No code changes yet</h3>
        <p>
          {isUnboundScratch
            ? "This scratch session is not bound to a Git repository. Bind a local project to track worktree diffs."
            : "Modified files from agent turns will appear here with line-by-line diffs."}
        </p>
        {isUnboundScratch && (
          <button
            type="button"
            className="btn btn-primary"
            style={{ marginTop: 8 }}
            onClick={onOpenCreateProject}
          >
            <FolderGitIcon size={14} />
            <span>Bind a Local Project</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <>
      {diffView.files.map((file) => (
        <div key={file.path} className="diff-file-card">
          <div className="diff-file-header">
            <span>
              {file.path} ({file.status})
            </span>
            <span>
              <span className="diff-stat-add">+{file.insertions}</span> /{" "}
              <span className="diff-stat-del">-{file.deletions}</span>
            </span>
          </div>
          <pre className="diff-patch">
            {file.patch.split("\n").map((line, i) => {
              const cls = line.startsWith("@@")
                ? "diff-line diff-line-hunk"
                : line.startsWith("+") && !line.startsWith("+++")
                  ? "diff-line diff-line-add"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "diff-line diff-line-del"
                    : "diff-line";
              return (
                <div key={i} className={cls}>
                  {line}
                </div>
              );
            })}
          </pre>
        </div>
      ))}
    </>
  );
}

import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, GitMerge, RefreshCw } from "lucide-react";
import { Virtuoso } from "react-virtuoso";
import { useI18n } from "../../i18n";
import { landingFilePatch, landWorktree, previewLandWorktree } from "../../ipc/commands";
import { createPatchLoader, parseUnifiedPatch } from "../../ipc/patches";
import { storeActions } from "../../ipc/store";
import type { DiffFileEntry, LandingPreview, LandWorktreeResult, SshBinding, ThreadRecord } from "../../ipc/types";
import { checkLabel, kindLabel, latestChecks } from "../../workbench/model";
import { useTasks } from "../../workbench/tasks";
import { SshLocation } from "../SshStatus";
import { ModalShell } from "./ModalShell";
import "./landing.css";

const STATUS = { added: "A", modified: "M", renamed: "R", deleted: "D" };

function LandingChecks({ projectId, threadId, tree, partial, busy, onClose }: {
  projectId: string; threadId: string; tree: string; partial: boolean; busy: boolean; onClose: () => void;
}) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const { tasks, loaded, error } = useTasks({ projectId, threadId }, false);
  const checks = latestChecks(tasks);
  return (
    <div className="landing-checks">
      <strong>{zh ? "合并前检查" : "Pre-merge checks"}</strong>
      <div role="status">
        {partial ? (zh ? "部分合并，所选文件组合未经验证" : "Partial selection has not been verified") :
          error ? <span title={error}>{zh ? "无法读取检查记录" : "Checks unavailable"}</span> :
          !loaded ? "…" : !checks.length ? (zh ? "本次启动后暂无检查记录" : "No checks recorded this session") :
          checks.map((task) => (
            <span key={task.kind} title={task.command}
              data-result={tree && task.revision === tree ? task.status : undefined}>
              {kindLabel(task.kind, zh)} · {checkLabel(task, tree, zh)}
            </span>
          ))}
      </div>
      <button type="button" className="btn btn-xs" disabled={busy}
        onClick={() => { onClose(); storeActions.openWorkbench("checks"); }}>
        {zh ? "打开测试中心" : "Open checks"}
      </button>
    </div>
  );
}

export const LandingModal: React.FC<{
  thread: ThreadRecord;
  ssh?: SshBinding | null;
  defaultBranch: string;
  onClose: () => void;
  onLanded: () => void;
}> = ({ thread, ssh, defaultBranch, onClose, onLanded }) => {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const [branch, setBranch] = useState(defaultBranch);
  const [message, setMessage] = useState(`ollie: ${thread.title}`);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<LandingPreview | null>(null);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [file, setFile] = useState<DiffFileEntry | null>(null);
  const [patch, setPatch] = useState<{ file: DiffFileEntry; text: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LandWorktreeResult | null>(null);
  const target = branch.trim();
  const files = preview?.diff.files ?? [];
  const all = files.length > 0 && checked.size === files.length;
  const mergeHistory = all && !preview?.preserveSource;
  const hasPatch = file && (file.patch || patch?.file === file);
  const canSubmit = preview && target === preview.targetBranch && !error && checked.size && !busy && hasPatch;

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!busy) onClose();
    };
    document.addEventListener("keydown", onEscape, true);
    return () => document.removeEventListener("keydown", onEscape, true);
  }, [busy, onClose]);

  function reload() {
    setPreview(null);
    setChecked(new Set());
    setFile(null);
    setPatch(null);
    setError("");
    setRevision((n) => n + 1);
  }

  useEffect(() => {
    if (!target) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void previewLandWorktree(thread.threadId, target).then((response) => {
        if (!live) return;
        setPreview(response);
        setFile(response.diff.files[0] ?? null);
      }).catch((e) => {
        if (live) setError(String(e));
      });
    }, 220);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [thread.threadId, target, revision]);

  const load = useMemo(() => preview && createPatchLoader(
    (entry) => landingFilePatch(preview.diff, entry.path, entry.oldPath)
  ), [preview]);

  useEffect(() => {
    if (!load || !file || file.patch) return;
    return load({
      file,
      show: (text) => setPatch({ file, text }),
      fail: (e) => {
        setChecked(new Set());
        setError(file.path + " · " + String(e));
      },
    });
  }, [file, load]);
  const text = file?.patch || (patch?.file === file ? patch?.text : null);
  const rows = useMemo(() => text ? parseUnifiedPatch(text).rows : [], [text]);

  async function land() {
    if (!preview || !canSubmit) return;
    setBusy(true);
    try {
      const response = await landWorktree(thread.threadId, {
        targetBranch: preview.targetBranch,
        revision: preview.revision,
        selectedPaths: [...checked],
        commitMessage: message.trim() || null,
      });
      setResult(response);
      onLanded();
    } catch (e) {
      // A failed attempt can change the source branch (e.g. a commit hook).
      // Never let a second click retry without generating a fresh preview.
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <ModalShell
      wide
      title={<><GitMerge size={16} />{zh ? "预览并合并工作树" : "Preview and land worktree"}</>}
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <span className="landing-source mono" title={thread.worktreeBranch ?? undefined}>{thread.worktreeBranch}</span>
          <div className="landing-actions">
            <button type="button" className="btn" disabled={busy} onClick={onClose}>
              {result ? t("done") : t("cancel")}
            </button>
            {!result && (
              <button type="button" className="btn btn-primary" disabled={!canSubmit} onClick={() => void land()}>
                <GitMerge size={14} />
                {busy ? (zh ? "合并中…" : "Landing…") :
                  zh ? `合并所选 ${checked.size} 个文件` : `Land selected files (${checked.size})`}
              </button>
            )}
          </div>
        </>
      }
    >
      {ssh && <SshLocation ssh={ssh} path={thread.worktreePath} branch={thread.worktreeBranch} />}
      {result ? (
        <div className="card-item">
          <div className="landing-actions" style={{ color: "var(--status-ok)" }}>
            <CheckCircle2 size={16} />
            {t("landMergedInto", { branch: result.targetBranch })}
          </div>
          <span className="mono">{t("landCommitSummary", { commit: result.mergedCommit.slice(0, 10), count: result.filesChanged })}</span>
        </div>
      ) : (
        <>
          <div className="landing-fields">
            <label className="field-group">
              <span className="field-label">{t("targetBranch")}</span>
              <input className="input mono" value={branch} disabled={busy}
                onChange={(e) => { setBranch(e.target.value); reload(); }} />
            </label>
            <label className="field-group">
              <span className="field-label">{t("commitMessage")}</span>
              <input className="input" value={message} disabled={busy} onChange={(e) => setMessage(e.target.value)} />
            </label>
            <button type="button" className="btn" disabled={busy || !target} onClick={reload}>
              <RefreshCw size={14} />{zh ? "刷新预览" : "Refresh"}
            </button>
          </div>
          <div className="landing-note">
            {zh ? "预览包含当前工作树所有轮次的提交和未提交改动。请选择要合入目标分支的文件。"
                : "Preview includes committed and pending changes across all turns in this worktree. Select files to land."}
          </div>
          {error ? (
            <div role="alert" className="landing-error">
              <strong>{zh ? "请检查以下问题并刷新预览" : "Check the following and refresh the preview"}</strong>
              <div>{error}</div>
            </div>
          ) : !preview ? (
            <div role="status" className="landing-note">
              {!target ? (zh ? "请输入目标分支" : "Enter the target branch") :
                (zh ? "正在计算最终合并结果…" : "Computing merge result…")}
            </div>
          ) : files.length === 0 ? (
            <div role="status" className="landing-note">{zh ? "没有可合并的文件变更。" : "No file changes to land."}</div>
          ) : (
            <>
              {!ssh && thread.projectId &&
                <LandingChecks projectId={thread.projectId} threadId={thread.threadId}
                  tree={preview.diff.headRef} partial={checked.size > 0 && !all} busy={busy} onClose={onClose} />}
              <div className="landing-summary">
                <label className="landing-actions">
                  <input type="checkbox" checked={all} disabled={busy}
                    ref={(node) => { if (node) node.indeterminate = checked.size > 0 && !all; }}
                    onChange={() => setChecked(new Set(all ? [] : files.map((f) => f.path)))} />
                  {zh ? "全选" : "Select all"} · {checked.size} / {files.length}
                </label>
                <span className="mono">
                  {preview.diff.baseRef.slice(0, 9)} → {preview.diff.headRef.slice(0, 9)}
                  <span className="landing-add"> +{preview.diff.totalAdditions}</span>
                  <span className="landing-del"> −{preview.diff.totalDeletions}</span>
                </span>
              </div>
              <div className="landing-review">
                <Virtuoso data={files} className="landing-files" itemContent={(_, entry) => {
                  const label = entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path;
                  return (
                    <div className={entry === file ? "landing-entry current" : "landing-entry"}>
                      <input type="checkbox" checked={checked.has(entry.path)} aria-label={label} disabled={busy}
                        onChange={() => setChecked((selected) => {
                          const next = new Set(selected);
                          if (next.has(entry.path)) next.delete(entry.path);
                          else next.add(entry.path);
                          return next;
                        })} />
                      <button type="button" className="mono" title={label} onClick={() => setFile(entry)}>
                        <span className="landing-status">{STATUS[entry.status]}</span>
                        <span>{label}</span>
                      </button>
                    </div>
                  );
                }} />
                <div className="landing-patch">
                  <div className="landing-path mono">{file?.path}</div>
                  <pre key={file?.path} className="mono">
                    {text == null ? "…" :
                      rows.length ? rows.map((line, i) => (
                        <span className={`landing-line ${line.type}`} key={i}>{line.text}{"\n"}</span>
                      )) : zh ? "无文本补丁" : "No textual patch"}
                  </pre>
                </div>
              </div>
              <div role="status" className={`landing-note${preview.preserveSource ? " warning" : ""}`}>
                {preview.preserveSource
                  ? (zh ? "部分文件另有暂存版本。所选工作区内容会作为单独提交合入，原分支和暂存区保持不变。"
                      : "Some staged versions differ. Selected working files will land in a separate commit, preserving the source branch and index.")
                  : mergeHistory
                    ? preview.hasUncommitted
                      ? (zh ? "全选会提交工作树中的全部待提交改动，再合并整个分支。" : "Selecting all commits pending edits, then merges the entire branch.")
                      : (zh ? "全选会合并整个分支，保留原提交历史。" : "Selecting all merges the entire branch with its commit history.")
                    : (zh ? "只选部分文件会在目标分支创建单独提交，原工作树和分支保持不变。"
                        : "A partial selection creates one commit on the target and leaves the source worktree and branch unchanged.")}
              </div>
            </>
          )}
        </>
      )}
    </ModalShell>,
    document.body
  );
};

import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, Copy, ExternalLink, GitMerge, GitPullRequest, RefreshCw, Upload } from "lucide-react";
import { Virtuoso } from "react-virtuoso";
import { useI18n } from "../../i18n";
import {
  createPullRequest,
  landingFilePatch,
  landWorktree,
  listProjectBranches,
  openExternalUrl,
  previewLandWorktree,
  pushProjectBranch,
  type GitBranchesInfo,
  type GitPushResult,
  type PullRequestResult,
} from "../../ipc/commands";
import { createPatchLoader, parseUnifiedPatch } from "../../ipc/patches";
import { pushToast } from "../../ipc/store";
import type { DiffFileEntry, LandingPreview, LandWorktreeResult, SshBinding, ThreadRecord } from "../../ipc/types";
import { LandingChecks } from "./LandingChecks";
import { SshLocation } from "../SshStatus";
import { ModalShell } from "./ModalShell";
import "./landing.css";

const STATUS = { added: "A", modified: "M", renamed: "R", deleted: "D" };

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
  const [branchesInfo, setBranchesInfo] = useState<GitBranchesInfo | null>(null);
  const [remoteName, setRemoteName] = useState("origin");
  const [pushing, setPushing] = useState(false);
  const [pushResult, setPushResult] = useState<GitPushResult | null>(null);
  const [pushError, setPushError] = useState("");
  const [prOpen, setPrOpen] = useState(false);
  const [prBase, setPrBase] = useState(defaultBranch);
  const [prTitle, setPrTitle] = useState(thread.title);
  const [prBody, setPrBody] = useState("");
  const [prBusy, setPrBusy] = useState(false);
  const [prResult, setPrResult] = useState<PullRequestResult | null>(null);
  const [prError, setPrError] = useState("");
  const target = branch.trim();

  useEffect(() => {
    if (ssh || !thread.projectId) return;
    let live = true;
    void listProjectBranches(thread.projectId)
      .then((info) => {
        if (!live) return;
        setBranchesInfo(info);
        if (info.remotes.length > 0 && !info.remotes.includes("origin")) {
          setRemoteName(info.remotes[0]!);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [ssh, thread.projectId]);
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
      setPrTitle(message.trim() || thread.title);
      setPrBody(
        zh
          ? `合并提交：\`${response.mergedCommit.slice(0, 10)}\`（涉及 ${response.filesChanged} 个文件）\n\n来源会话：${thread.title}`
          : `Landed commit \`${response.mergedCommit.slice(0, 10)}\` (${response.filesChanged} files changed)\n\nSource thread: ${thread.title}`
      );
      const suggestedBase =
        response.targetBranch !== defaultBranch
          ? defaultBranch
          : branchesInfo?.branches.find((b) => b !== response.targetBranch) ?? defaultBranch;
      setPrBase(suggestedBase);
      onLanded();
    } catch (e) {
      // A failed attempt can change the source branch (e.g. a commit hook).
      // Never let a second click retry without generating a fresh preview.
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function pushLanded() {
    if (!result || !thread.projectId || pushing) return;
    setPushing(true);
    setPushError("");
    try {
      const pushed = await pushProjectBranch(thread.projectId, result.targetBranch, remoteName);
      setPushResult(pushed);
      pushToast(
        zh
          ? `已推送 ${pushed.branch} 到 ${pushed.remote}`
          : `Pushed ${pushed.branch} to ${pushed.remote}`,
        "info"
      );
    } catch (e) {
      setPushError(String(e));
    } finally {
      setPushing(false);
    }
  }

  async function submitPr() {
    if (!result || !thread.projectId || prBusy) return;
    setPrBusy(true);
    setPrError("");
    try {
      const created = await createPullRequest({
        projectId: thread.projectId,
        headBranch: result.targetBranch,
        baseBranch: prBase.trim() || defaultBranch,
        title: prTitle.trim() || thread.title,
        body: prBody,
      });
      setPrResult(created);
      pushToast(zh ? "Pull Request 已创建" : "Pull Request created", "info");
    } catch (e) {
      setPrError(String(e));
    } finally {
      setPrBusy(false);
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
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="card-item">
            <div className="landing-actions" style={{ color: "var(--status-ok)" }}>
              <CheckCircle2 size={16} />
              {t("landMergedInto", { branch: result.targetBranch })}
            </div>
            <span className="mono">{t("landCommitSummary", { commit: result.mergedCommit.slice(0, 10), count: result.filesChanged })}</span>
          </div>
          {!ssh && thread.projectId && (
            <div className="card-item" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {(branchesInfo?.remotes.length ?? 0) > 1 && (
                  <select
                    className="select mono"
                    value={remoteName}
                    disabled={pushing}
                    onChange={(e) => setRemoteName(e.target.value)}
                    aria-label={zh ? "远端仓库" : "Git remote"}
                  >
                    {branchesInfo!.remotes.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={pushing || (branchesInfo !== null && branchesInfo.remotes.length === 0)}
                  onClick={() => void pushLanded()}
                >
                  <Upload size={13} />
                  <span>
                    {pushing
                      ? (zh ? "推送中…" : "Pushing…")
                      : zh
                        ? `推送 ${result.targetBranch} 到 ${remoteName}`
                        : `Push ${result.targetBranch} to ${remoteName}`}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={prBusy}
                  onClick={() => setPrOpen((open) => !open)}
                >
                  <GitPullRequest size={13} />
                  <span>{zh ? "创建 Pull Request" : "Create Pull Request"}</span>
                </button>
              </div>
              {pushResult && (
                <div className="landing-note" style={{ color: "var(--status-ok)" }}>
                  {zh ? `已推送至 ${pushResult.remote}/${pushResult.branch}` : `Pushed to ${pushResult.remote}/${pushResult.branch}`}
                  {pushResult.summary ? ` · ${pushResult.summary.split("\n")[0]}` : ""}
                </div>
              )}
              {pushError && (
                <div role="alert" className="landing-error">{pushError}</div>
              )}
              {prOpen && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 4, borderTop: "1px solid var(--border-subtle)" }}>
                  <div className="landing-fields">
                    <label className="field-group">
                      <span className="field-label">{zh ? "PR 标题" : "PR title"}</span>
                      <input
                        className="input"
                        value={prTitle}
                        disabled={prBusy}
                        onChange={(e) => setPrTitle(e.target.value)}
                      />
                    </label>
                    <label className="field-group">
                      <span className="field-label">{zh ? "目标基线分支" : "Base branch"}</span>
                      <input
                        className="input mono"
                        list="landing-branches-list"
                        value={prBase}
                        disabled={prBusy}
                        onChange={(e) => setPrBase(e.target.value)}
                      />
                    </label>
                  </div>
                  <label className="field-group">
                    <span className="field-label">{zh ? "PR 描述" : "PR description"}</span>
                    <textarea
                      className="textarea"
                      rows={3}
                      value={prBody}
                      disabled={prBusy}
                      onChange={(e) => setPrBody(e.target.value)}
                    />
                  </label>
                  {prError && <div role="alert" className="landing-error">{prError}</div>}
                  {prResult ? (
                    <div className="landing-actions" style={{ color: "var(--status-ok)", gap: 8, flexWrap: "wrap" }}>
                      <CheckCircle2 size={14} />
                      <span className="mono">{prResult.url}</span>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => void openExternalUrl(prResult.url)}
                      >
                        <ExternalLink size={12} />
                        <span>{zh ? "打开 PR" : "Open PR"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => {
                          void navigator.clipboard.writeText(prResult.url);
                          pushToast(t("copied"));
                        }}
                      >
                        <Copy size={12} />
                        <span>{zh ? "复制链接" : "Copy URL"}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="landing-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={prBusy || !prTitle.trim() || !prBase.trim()}
                        onClick={() => void submitPr()}
                      >
                        <GitPullRequest size={13} />
                        <span>{prBusy ? (zh ? "创建中…" : "Creating…") : (zh ? "通过 gh 创建 PR" : "Create PR via gh")}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="landing-fields">
            <label className="field-group">
              <span className="field-label">{t("targetBranch")}</span>
              <input
                className="input mono"
                list="landing-branches-list"
                value={branch}
                disabled={busy}
                onChange={(e) => { setBranch(e.target.value); reload(); }}
              />
              {branchesInfo && branchesInfo.branches.length > 0 && (
                <datalist id="landing-branches-list">
                  {branchesInfo.branches
                    .filter((b) => !b.startsWith("ollie/"))
                    .map((b) => (
                      <option key={b} value={b} />
                    ))}
                </datalist>
              )}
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
                <LandingChecks key={preview.revision} projectId={thread.projectId} threadId={thread.threadId}
                  preview={preview} checked={checked} busy={busy} onClose={onClose} onStale={setError} />}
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

import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Files, GitMerge, RefreshCw } from "lucide-react";
import { Virtuoso } from "react-virtuoso";
import { LandingModal } from "../../components/modals/LandingModal";
import { useI18n } from "../../i18n";
import { getThreadFileDiff } from "../../ipc/commands";
import { effectiveMode, patchBudget } from "../../ipc/performance";
import { createPatchLoader, parseUnifiedPatch } from "../../ipc/patches";
import { storeActions, useStoreSelector } from "../../ipc/store";
import type { DiffFileEntry, WorktreeDiffResponse } from "../../ipc/types";
import { useForeground } from "../../usePerformance";
import { canCompare, checkedPatch, pairFiles } from "./model";
import type { Side } from "./useSide";

export function Changes({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="mono arena-counts">
    <span>+{additions}</span> <span>−{deletions}</span>
  </span>;
}

function FilePatch({ diff, file }: { diff: WorktreeDiffResponse; file?: DiffFileEntry }) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const [patch, setPatch] = useState<{ file: DiffFileEntry; text?: string; error?: string }>();
  const mode = useStoreSelector(effectiveMode);
  const { files } = patchBudget(mode, useForeground());
  const loader = useMemo(() => createPatchLoader(async entry => {
    const result = await getThreadFileDiff(diff.threadId, null, entry.path, entry.oldPath, diff.headRef, true);
    const text = checkedPatch(diff, entry, result);
    if (text == null) throw new Error(zh ? "文件版本已变化，请刷新对比。" : "The file changed. Refresh the comparison.");
    return text;
  }), [diff, zh]);
  useEffect(() => { loader.setCapacity(files); }, [files, loader]);
  useEffect(() => {
    if (!file || file.patch) return;
    setPatch(undefined);
    return loader({
      file,
      show: text => setPatch({ file, text }),
      fail: e => setPatch({ file, error: String(e) }),
    });
  }, [file, loader]);
  const current = patch?.file === file ? patch : undefined;
  const text = file?.patch || current?.text;
  const parsed = useMemo(() => text ? parseUnifiedPatch(text) : null, [text]);
  const label = file && (file.oldPath ? file.oldPath + " → " + file.path : file.path);
  const status = {
    added: zh ? "新增" : "Added", modified: zh ? "修改" : "Modified",
    deleted: zh ? "删除" : "Deleted", renamed: zh ? "重命名" : "Renamed",
  };
  if (!file) return <div className="empty-state">{zh ? "此侧没有该路径的变更" : "No change at this path"}</div>;
  return <>
    <div className="arena-file-head">
      <strong>{status[file.status]}</strong>
      <bdi title={label} className="mono">{label}</bdi>
      <Changes additions={file.additions} deletions={file.deletions} />
      <button type="button" className="icon-btn icon-btn-sm" title={zh ? "打开完整 Diff" : "Open full diff"}
        aria-label={zh ? "打开完整 Diff" : "Open full diff"} onClick={() => {
          storeActions.selectThread(diff.threadId, { tab: "diff" });
          storeActions.setDiffSelectedFile(file.path);
        }}>
        <ArrowUpRight size={14} />
      </button>
    </div>
    {current?.error ? <div className="arena-error" role="alert">{current.error}</div> :
      !parsed ? <div className="empty-state" role="status">{text == null ? t("loadingDiff") :
        zh ? "没有文本补丁" : "No textual patch"}</div> :
      <Virtuoso key={file.path} className="arena-patch mono" data={parsed.rows} fixedItemHeight={22}
        style={{ flex: 1, minHeight: 0 }}
        itemContent={(_, line) => <div className={"arena-line " + line.type} style={{ minWidth: (parsed.width + 14) + "ch" }}>
          <span>{line.oldLine ?? ""}</span><span>{line.newLine ?? ""}</span>{line.text}
        </div>} />}
  </>;
}

function PatchColumn({ side, file, label, onRefresh }: {
  side: Side; file?: DiffFileEntry; label: string; onRefresh: () => void;
}) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const [landing, setLanding] = useState<"review" | "landed">();
  const { thread, project, snapshot } = side;
  const diff = snapshot?.diff;
  if (!diff || !thread?.worktreePath || !project || side.busy || !side.online) return null;
  return <div className="arena-patch-column">
    <FilePatch diff={diff} file={file} />
    <div className="arena-landing">
      <bdi className="mono" title={thread.worktreePath}>{thread.worktreeBranch ?? thread.worktreePath}</bdi>
      <button type="button" className="btn btn-sm" disabled={!diff.files.length}
        onClick={() => {
          // The modal's local checks link follows the active thread.
          storeActions.selectThread(thread.threadId, { tab: "arena" });
          setLanding("review");
        }}>
        <GitMerge size={14} />{zh ? "预览合并 " : "Preview merge "}{label}
      </button>
    </div>
    {landing && <LandingModal thread={thread} ssh={project.ssh} defaultBranch={project.defaultBranch ?? "main"}
      onClose={() => {
        setLanding(undefined);
        if (landing === "landed") onRefresh();
      }} onLanded={() => setLanding("landed")} />}
  </div>;
}

export function Comparison({ left, right, onRefresh, children }: {
  left: Side; right: Side; onRefresh: () => void; children: React.ReactNode;
}) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const [showFiles, setShowFiles] = useState(false);
  const [path, setPath] = useState("");
  const a = left.snapshot?.diff;
  const b = right.snapshot?.diff;
  const git = left.project?.isGitRepo || right.project?.isGitRepo;
  const compatible = left.project?.isGitRepo && right.project?.isGitRepo && canCompare(left.thread, right.thread);
  const enabled = compatible && left.online && right.online && !left.busy && !right.busy;
  useEffect(() => {
    setShowFiles(false);
    setPath("");
  }, [enabled, left.thread?.threadId, right.thread?.threadId]);
  const pairs = useMemo(() => enabled && a && b ? pairFiles(a.files, b.files) : [], [enabled, a, b]);
  const file = pairs.find(f => f.path === path) ?? pairs[0];
  const visible = showFiles && !!file;
  const hint = !compatible ? (zh ? "请选择同一 Git 项目的两个独立工作树" : "Select separate worktrees in one Git project") :
    !left.online || !right.online ? t("sshOffline") :
    left.busy || right.busy ? (zh ? "双方任务结束后可对比变更" : "Compare changes after both tasks finish") :
    left.snapshot?.error || right.snapshot?.error || (!a || !b ? t("loadingDiff") :
      !file ? t("noDiffChanges") : "");
  return <>
    {git && <div className="arena-compare-tools">
      <button type="button" className="btn btn-sm" disabled={!file} aria-pressed={visible}
        onClick={() => setShowFiles(!visible)}>
        <Files size={14} />{visible ? (zh ? "返回对话" : "Back to chats") : (zh ? "文件对比" : "Compare files")}
      </button>
      {visible && file ?
        <select className="select mono" aria-label={zh ? "对比文件" : "File to compare"}
          value={file.path} onChange={e => setPath(e.currentTarget.value)}>
          {pairs.map(f => <option key={f.path} value={f.path}>
            {f.a && f.b ? "A+B" : f.a ? "A" : "B"} · {f.path}
          </option>)}
        </select> :
        <span role="status" className="arena-compare-note" title={hint}>
          {hint || (zh ? "按路径查看双方相对各自基准的变更" : "Inspect each worktree against its base by file")}
        </span>}
      {compatible && <button type="button" className="icon-btn" aria-label={t("refreshDiff")}
        title={t("refreshDiff")} disabled={!left.online || !right.online || left.busy || right.busy ||
          (!left.snapshot && !right.snapshot)} onClick={onRefresh}><RefreshCw size={14} /></button>}
    </div>}
    {showFiles && enabled && (!a || !b) && !left.snapshot?.error && !right.snapshot?.error ?
      <div className="empty-state" style={{ gridColumn: "1 / -1" }}>{t("loadingDiff")}</div> :
    visible && file ? <>
      <PatchColumn side={left} file={file.a} label="A" onRefresh={onRefresh} />
      <PatchColumn side={right} file={file.b} label="B" onRefresh={onRefresh} />
    </> : children}
  </>;
}

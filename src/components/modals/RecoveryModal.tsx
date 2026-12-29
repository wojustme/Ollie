import { useEffect, useState } from "react";
import { History, RefreshCw, RotateCcw } from "lucide-react";
import { useI18n } from "../../i18n";
import { listRescues } from "../../ipc/commands";
import type { RecoveryChange, RecoveryPreview, RecoveryTarget, Rescue } from "../../ipc/recovery";
import { getState, pushToast, storeActions, useStoreSelector } from "../../ipc/store";
import { ModalShell } from "./ModalShell";
import "./recovery.css";

function Changes({ title, items }: { title: string; items: RecoveryChange[] }) {
  const { locale } = useI18n();
  const labels: Record<string, string> = locale === "zh-CN"
    ? { A: "新增", D: "删除", M: "修改", T: "类型变更" }
    : { A: "Add", D: "Delete", M: "Modify", T: "Change type" };
  return (
    <section className="recovery-section">
      <strong>{title} · {items.length}</strong>
      {!!items.length && <ul className="recovery-files">
        {items.map(({ status, path }) => (
          <li key={path}>
            <span data-status={status}>{labels[status] ?? status}</span>
            <bdi dir="ltr" className="mono">{JSON.stringify(path).slice(1, -1)}</bdi>
          </li>
        ))}
      </ul>}
    </section>
  );
}

export default function RecoveryModal({ threadId, seq, undoFiles }: { threadId: string; seq?: number; undoFiles?: boolean }) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const thread = useStoreSelector((s) => s.threads.find((th) => th.threadId === threadId));
  const project = useStoreSelector((s) => s.projects.find((p) => p.projectId === thread?.projectId));
  const queue = useStoreSelector((s) => s.messageQueues[threadId]?.items);
  const [target, setTarget] = useState<RecoveryTarget | null>(
    seq == null ? null : { kind: undoFiles ? "before_turn" : "turn", seq }
  );
  const [rescues, setRescues] = useState<Rescue[] | null>(null);
  const [plan, setPlan] = useState<RecoveryPreview | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    const load = async () => {
      if (target) {
        const preview = await storeActions.previewRecovery(threadId, target);
        if (live) setPlan(preview);
      } else {
        const items = await listRescues(threadId);
        if (live) setRescues(items);
      }
    };
    // Strict Mode can immediately unmount the first effect. Only start a
    // native workspace reservation once this effect is still live.
    void Promise.resolve().then(() => live ? load() : undefined).catch((e) => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [threadId, target, revision]);

  const load = (next: RecoveryTarget | null) => {
    setPlan(null);
    setRescues(null);
    setError("");
    setTarget(next);
    setRevision((r) => r + 1);
  };

  const mismatch = plan && (plan.pendingRequestIds.length !== (queue?.length ?? 0) ||
    plan.pendingRequestIds.some((id, i) => id !== queue?.[i]?.requestId));
  const confirm = async () => {
    if (!plan || mismatch || plan.blocked || busy) return;
    const modal = getState().activeModal;
    setBusy(true);
    try {
      await storeActions.applyRecovery(plan.stamp);
      if (getState().activeModal === modal) storeActions.closeModal();
      pushToast(target?.kind === "turn"
        ? zh ? "已回滚会话" : "Conversation rolled back"
        : zh ? "已恢复工作区文件" : "Worktree files restored");
    } catch (e) {
      if (getState().activeModal !== modal) pushToast(String(e), "error");
      setError(String(e));
      setPlan(null);
      setBusy(false);
    }
  };

  const drop = plan?.removedTurns ?? 0;
  return (
    <ModalShell
      title={<><History size={16} />{target?.kind === "before_turn"
        ? `${t("ollieUndoFiles")} · #${target.seq}`
        : target?.kind === "turn"
        ? target.seq === 0 ? zh ? "回滚预览 · 首轮之前" : "Rollback preview · Before the first turn"
          : zh ? `回滚预览 · 第 ${target.seq} 轮` : `Rollback preview · Turn #${target.seq}`
        : zh ? "Git 救援快照" : "Git rescue snapshots"}</>}
      onClose={() => { if (!busy) storeActions.closeModal(); }}
      footer={<>
        {target?.kind === "rescue" && (
          <button className="btn btn-sm" disabled={busy} onClick={() => load(null)}>
            {zh ? "返回列表" : "Back to list"}
          </button>
        )}
        <button className="btn btn-sm" disabled={busy} onClick={storeActions.closeModal}>{t("cancel")}</button>
        {(error || mismatch || plan?.blocked) ? (
          <button className="btn btn-sm" disabled={busy} onClick={() => load(target)}>
            <RefreshCw size={13} />{t("retryLoad")}
          </button>
        ) : target && (
          <button className="btn btn-danger btn-sm" disabled={busy || !plan || !thread || (undoFiles && !plan.changes.length)}
            onClick={() => void confirm()}>
            <RotateCcw size={13} />
            {target.kind === "turn" ? zh ? "确认回滚" : "Roll back" : zh ? "恢复文件" : "Restore files"}
          </button>
        )}
      </>}
    >
      <div className="recovery-details">
        <strong><bdi>{thread?.title}</bdi></strong>
        {project?.ssh && <span>SSH · <bdi>{project.ssh.address}</bdi></span>}
        {(thread?.worktreePath || project?.repoRootPath) &&
          <bdi className="mono">{thread?.worktreePath ?? project?.repoRootPath}</bdi>}
      </div>
      {error ? <div role="alert" className="agent-error-text">{error}</div>
        : !plan && !rescues ? <span role="status">{zh ? "正在检查…" : "Checking…"}</span>
        : rescues ? <>
          <div>{zh ? "以下是整个仓库的快照。选择后可预览恢复到当前工作区的文件。" :
            "These snapshots cover the repository. Choose one to preview restoring files into this worktree."}</div>
          {!rescues.length && <div>{zh ? "暂无救援快照。" : "No rescue snapshots yet."}</div>}
          {rescues.map((item) => (
            <button key={item.commit} className="card-item recovery-details recovery-choice"
              onClick={() => load({ kind: "rescue", commit: item.commit })}>
              <strong>{new Date(item.createdAt * 1000).toLocaleString(locale)}</strong>
              <bdi className="mono">{item.commit}</bdi>
              <bdi className="mono">{item.destination}</bdi>
            </button>
          ))}
        </> : plan && <>
          <div className="recovery-details">
            {target?.kind === "rescue" && <bdi className="mono">{target.commit}</bdi>}
            {undoFiles && <span>{zh
              ? "仅将下列文件恢复到本轮开始前的状态。Git 忽略的文件等快照外的内容和命令产生的其他影响无法撤销。"
              : "Restore the files below to their state before this turn. This cannot undo changes outside the snapshot, including Git-ignored files, or other command effects."}</span>}
            <strong>{drop > 0 && target?.kind === "turn"
              ? zh ? `将移除 ${drop} 轮记录（#${target.seq + 1}–#${plan.latestSeq}）`
                : `Remove ${drop} turn(s) (#${target.seq + 1}–#${plan.latestSeq})`
              : zh ? "保留所有聊天记录" : "Keep all messages"}</strong>
            {drop > 0 && <span>{zh
              ? "完整会话会保存到侧栏的「已归档」中，可取消归档继续对话。"
              : "A full copy will be saved in Archived in the sidebar. Unarchive it to continue the conversation."}</span>}
            <span>{plan.stamp.trees
              ? zh ? "改写文件前会保存 Git 救援快照。暂存区保持不变。"
                : "A Git rescue snapshot is saved before files change. Staged changes stay intact."
              : zh ? "仅回滚会话，工作区文件保持不变。" : "Only chat history will change. Files are untouched."}</span>
          </div>
          {plan.stamp.trees && <>
            <Changes title={zh ? "将改写的文件" : "Files to change"} items={plan.changes} />
            {plan.stamp.trees.latest ? (
              <Changes title={zh ? "最新快照后的改动" : "Edits since the latest snapshot"} items={plan.sinceLatest} />
            ) : (
              <span>{zh ? "当前会话没有可对比的最新快照，请核对全部文件改动。"
                : "No latest snapshot is available. Review all file changes."}</span>
            )}
          </>}
          {plan.blocked && <div role="alert" className="agent-error-text">
            {undoFiles ? zh ? "本轮结束后工作区又有改动。为避免覆盖，已阻止撤销。"
              : "The worktree has changed since this turn. Undo is blocked to protect those edits."
              : zh ? "远端工作区有额外改动。请先另存并还原，再刷新预览。" :
              "Save and undo the extra edits in the remote worktree, then refresh this preview."}
          </div>}
          {seq === 1 && target?.kind === "turn" && (
            <button className="btn btn-sm" disabled={busy}
              onClick={() => load({ kind: "turn", seq: target.seq === 1 ? 0 : 1 })}>
              {target.seq === 1 ? zh ? "预览回滚到首轮之前" : "Preview before the first turn"
                : zh ? "预览保留首轮" : "Preview keeping the first turn"}
            </button>
          )}
          <section className="recovery-section">
            <strong>{zh ? "待发消息" : "Pending messages"} · {plan.pendingRequestIds.length}</strong>
            {mismatch ? <div role="alert" className="agent-error-text">
              {zh ? "待发队列已变化，请刷新预览。" : "Pending messages changed. Refresh the preview."}
            </div> : !!queue?.length && <>
              <span>{zh ? "消息已保留并暂停。回滚或恢复后请重新核实，再继续发送。"
                : "These messages are paused and kept. Review them before resuming."}</span>
              <ol className="recovery-queue">
                {queue.map((entry) => <li key={entry.requestId}>
                  <bdi>{entry.input.prompt}</bdi>
                  {!!entry.input.attachments?.length && <span> · {entry.input.attachments.length} {zh ? "个附件" : "attachments"}</span>}
                </li>)}
              </ol>
            </>}
          </section>
        </>}
    </ModalShell>
  );
}

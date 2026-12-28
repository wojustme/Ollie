import { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight, Bot, ClipboardCheck, Inbox, ListTodo, MessagesSquare,
  Pause, Radio, RefreshCw, Search, Square, SquareTerminal,
} from "lucide-react";
import { ModalShell } from "../components/modals/ModalShell";
import { useI18n } from "../i18n";
import { draftKeyForProject, getState, storeActions, subscribe } from "../ipc/store";
import { loadOverview, locate, perform } from "./actions";
import { taskRows, type Overview, type TaskRow } from "./model";
import "./overview.css";

function useOverview(zh: boolean) {
  const [rows, setRows] = useState<TaskRow[]>();
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    let live = true;
    let timer: number;
    let data: Overview = { chatsDir: "", scheduled: [], workbench: [], terminals: [] };
    const update = () => setRows(taskRows(getState(), data, zh, draftKeyForProject));
    const poll = async () => {
      try {
        const result = await loadOverview();
        if (!live) return;
        data = result;
        setError("");
      } catch (e) {
        if (!live) return;
        setError(String(e));
      }
      update();
      timer = window.setTimeout(poll, 1500);
    };
    void poll();
    // Text deltas update turnsByThread on every frame. Refresh immediately
    // for status/queue changes, without retaining a snapshot of the output.
    const metadata = () => {
      const s = getState();
      return [s.projects, s.threads, s.messageQueues, s.preparingThreads, s.forkingThreads,
        s.connectedSsh, s.pendingApprovals, s.pendingQuestions];
    };
    let previous = metadata();
    const unsubscribe = subscribe(() => {
      const next = metadata();
      if (next.some((part, i) => part !== previous[i])) {
        previous = next;
        update();
      }
    });
    window.addEventListener("focus", reload);
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", reload);
      unsubscribe();
    };
  }, [zh, version, reload]);
  return { rows, error, reload };
}

function TaskItem({ row, busy, onAction, onLocate }: {
  row: TaskRow; busy: boolean; onAction: (row: TaskRow) => void; onLocate: (row: TaskRow) => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [confirm, setConfirm] = useState<TaskRow>();
  const terminal = row.type === "process" && row.kind === "terminal";
  const Icon = row.type === "agent" ? Bot : row.type === "queue" ? MessagesSquare :
    terminal ? SquareTerminal : row.kind === "server" ? Radio : ClipboardCheck;
  const open = row.type === "process" ? (zh ? "查看输出" : "View output") :
    row.type === "queue" && row.paused ? (zh ? "前往核对" : "Check in chat") : (zh ? "前往对话" : "Open chat");
  const stop = terminal ? (zh ? "关闭终端" : "Close shell") : (zh ? "停止" : "Stop");
  return <li className="overview-row" data-attention={row.attention}>
    <Icon size={17} aria-hidden />
    <div className="overview-info">
      <div className="overview-name">
        <strong>{row.label}</strong>
        <span>{row.reason}</span>
      </div>
      <div className="overview-scope"><bdi>{row.project}</bdi> / <bdi>{row.title}</bdi></div>
      <bdi className="overview-path mono" dir="ltr" title={row.cwd}>{row.cwd}</bdi>
    </div>
    <div className="overview-actions">
      {row.type === "queue" && !row.paused && <button className="btn btn-sm" disabled={busy}
        onClick={() => onAction(row)}><Pause size={12}/>{zh ? "暂停队列" : "Pause queue"}</button>}
      {row.canStop && <button className="btn btn-sm" disabled={busy || !!confirm}
        onClick={() => setConfirm(row)}><Square size={12}/>{stop}</button>}
      <button className="btn btn-sm" disabled={busy} onClick={() => onLocate(row)}>
        {open}<ArrowUpRight size={13}/>
      </button>
    </div>
    {confirm && row.canStop && <div className="overview-confirm" role="alert">
      <span>{terminal ? (zh ? "关闭此终端会中断其中运行的命令。" : "Closing this shell may interrupt running commands.") :
        row.type === "agent" ? (zh ? "停止此任务并暂停该对话的待发队列？" : "Stop this task and pause its message queue?") :
        (zh ? "停止此工作台任务？" : "Stop this workbench task?")}</span>
      <button className="btn btn-sm" disabled={busy} onClick={() => setConfirm(undefined)}>{zh ? "取消" : "Cancel"}</button>
      <button className="btn btn-sm btn-danger" disabled={busy}
        onClick={() => { setConfirm(undefined); onAction(confirm); }}>{stop}</button>
    </div>}
  </li>;
}

export default function TaskOverview() {
  const zh = useI18n().locale === "zh-CN";
  const { rows, error, reload } = useOverview(zh);
  const [query, setQuery] = useState("");
  const [needsAttention, setNeedsAttention] = useState(false);
  const attentionCount = rows?.filter(row => row.attention).length ?? 0;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const stale = zh ? "任务状态已变化，请重新选择。" : "The task changed. Select it again.";
  const action = async (row: TaskRow) => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      if (!await perform(row, getState(), storeActions)) setFailure(stale);
    } catch (e) { setFailure(String(e)); }
    finally { setBusy(false); reload(); }
  };
  const open = (row: TaskRow) => {
    if (!locate(row, getState(), storeActions)) { setFailure(stale); reload(); }
  };
  const term = query.trim().toLocaleLowerCase();
  const visible = rows?.filter((row) => (!needsAttention || row.attention) && (!term || [row.label, row.reason, row.project, row.title, row.cwd]
    .some((text) => text.toLocaleLowerCase().includes(term))));
  const hint = zh ? "查找项目、对话、目录或任务" : "Find a project, conversation, folder or task";
  return <ModalShell wide title={<><ListTodo size={17}/>{zh ? "全局任务" : "All tasks"}
    {rows && <span className="badge badge-neutral">{rows.length}</span>}</>} onClose={storeActions.closeModal}>
    <div className="overview-toolbar">
      <label><Search size={15} /><input autoFocus type="search" placeholder={hint} aria-label={hint}
        value={query} onChange={(e) => setQuery(e.target.value)} /></label>
      <button className={`btn btn-sm${needsAttention ? " btn-primary" : ""}`} aria-pressed={needsAttention}
        onClick={() => setNeedsAttention(v => !v)}>
        {zh ? "待我处理" : "Needs attention"} {attentionCount}
      </button>
      <button className="icon-btn" disabled={busy} onClick={() => { setFailure(""); reload(); }}
        aria-label={zh ? "刷新" : "Refresh"}><RefreshCw size={15}/></button>
    </div>
    {(error || failure) && <div role="alert" className="overview-error">{failure || error}</div>}
    {visible?.length ? <ul className="overview-list">
      {visible.map((row) => <TaskItem key={row.key} row={row} busy={busy} onAction={action} onLocate={open}/>)}
    </ul> : <div className="overview-empty"><Inbox size={26} strokeWidth={1.5}/>
      {!rows ? (zh ? "正在加载…" : "Loading…") : term || needsAttention ? (zh ? "没有匹配的任务" : "No matching tasks") :
        error ? (zh ? "未能加载完整列表" : "Some tasks could not be loaded") : (zh ? "暂无进行中或等待中的任务" : "No active or waiting tasks")}
    </div>}
  </ModalShell>;
}

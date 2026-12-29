import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ArrowDown, Blocks, Check, CheckCircle2, Circle, CircleSlash, Copy,
  ExternalLink, FlaskConical, History, Loader2, MessageSquarePlus, Play, Plus, Radio, Trash2,
  RefreshCw, RotateCcw, Save, ScanLine, Search, Square, Terminal, Wrench, XCircle,
} from "lucide-react";
import { useI18n } from "../i18n";
import { isTauriRuntime } from "../ipc/commands";
import { pushToast, type WorkbenchTarget } from "../ipc/store";
import {
  active, checkRun, cleanLog, duration, failedCases, filterLog, kindLabel, kinds,
  statusLabel, taskExcerpt, testCounts, validCheckName, validCommand,
  type NamedTest, type Scope, type TaskKind, type WorkbenchTask,
} from "./model";
import { useCommandSettings } from "./projectChecks";
import { openPort, revision, startTask, stopTask, useTaskLog, type useTasks } from "./tasks";

const icons = { test: FlaskConical, lint: ScanLine, build: Blocks, setup: Wrench, server: Radio };
const checks = kinds.filter((k) => k !== "server");

type Props = {
  initialTask?: WorkbenchTarget;
  scope: Scope;
  path: string;
  services: boolean;
  history: ReturnType<typeof useTasks>;
  onInsert: (text: string) => void;
};

function StatusIcon({ task }: { task?: WorkbenchTask }) {
  if (!task) return <Circle size={11} className="wb-idle"/>;
  const Icon = active(task) ? Loader2 : task.status === "passed" ? CheckCircle2 :
    task.status === "cancelled" ? CircleSlash : XCircle;
  return <Icon size={14} className={active(task) ? "spin" : ""} />;
}

function stamp(task: WorkbenchTask) {
  return new Date(task.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function TasksPanel({ scope, path, services, history, onInsert, initialTask }: Props) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const settings = useCommandSettings(scope);
  const { saved, edits, detected, discovering } = settings;
  const { tasks, loaded, error, reload } = history;
  const relevant = tasks.filter((t) => (t.kind === "server") === services);
  const [kind, setKind] = useState<TaskKind>(initialTask && initialTask.kind !== "terminal"
    ? initialTask.kind : services ? "server" : "test");
  const [selectedId, setSelectedId] = useState(initialTask?.id ?? "");
  const [draft, setDraft] = useState<(NamedTest & { previous?: string }) | null>(null);
  const [removing, setRemoving] = useState(false);
  const name = draft?.name.trim();
  const duplicate = draft && settings.tests.some((test) => test.name === name && test.name !== draft.previous);
  const original = draft && settings.tests.find((test) => test.name === draft.previous);
  const command = draft?.command ?? edits[kind] ?? saved[kind] ?? detected[kind] ?? "";
  const validName = !draft || (validCheckName(name) && !duplicate);
  const valid = validCommand(command) && validName;
  const canSave = valid && (draft ? original?.command !== command.trim() || draft.previous !== name :
    saved[kind] !== command.trim());
  const latest = checkRun(relevant, kind, name);
  const selected = selectedId ? relevant.find((t) => t.taskId === selectedId) :
    latest && latest.command === command.trim() ? latest : undefined;
  const allowsConcurrent = kind === "server" || kind === "test";
  const sameCommandRunning = relevant.find(
    (t) =>
      t.kind === kind &&
      active(t) &&
      (t.taskId === selectedId || (!t.landing && (t.command === command.trim() || (name && t.checkName === name))))
  );
  const occupied = allowsConcurrent
    ? sameCommandRunning
    : relevant.find((t) => t.kind === kind && active(t));
  const running = sameCommandRunning
    ?? (!allowsConcurrent && occupied && (occupied.taskId === selectedId || (!occupied.landing && occupied.checkName === name))
      ? occupied
      : undefined);
  const activeServers = relevant.filter((t) => t.kind === "server" && t.status === "running");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [tree, setTree] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const statusKey = selected && !selected.landing && !active(selected) && selected.revision ? selected.taskId : "";
  useEffect(() => {
    let live = true;
    setTree(null);
    if (statusKey && !services) {
      void revision(scope).then((result) => { if (live) setTree(result); })
        .catch(() => { if (live) setTree(null); });
    }
    return () => { live = false; };
  }, [scope, services, statusKey, refresh]);

  const select = (next: TaskKind, id = "", test?: NamedTest) => {
    setKind(next);
    setSelectedId(id);
    setDraft(test ? { ...test, previous: test.name || undefined } : null);
    setRemoving(false);
    setFailure("");
  };
  const editCommand = (text: string) => {
    setSelectedId("");
    setRemoving(false);
    if (draft) setDraft({ ...draft, command: text });
    else settings.setEdits({ ...edits, [kind]: text });
  };
  function save() {
    if (!draft) return settings.save(kind, command.trim());
    if (!canSave || !name) return;
    const test = { name, command: command.trim() };
    if (settings.updateTest(draft.previous, test)) select("test", "", test);
  }
  const run = async () => {
    if (pending) return;
    setPending(true);
    setFailure("");
    try {
      if (running) await stopTask(scope, running.taskId);
      else if (valid) {
        const started = await startTask(scope, kind, command.trim(), path, name);
        setSelectedId(started.taskId);
      }
    } catch (err) { setFailure(String(err)); }
    finally { setPending(false); }
  };
  const saveLabel = zh ? "保存为该项目的命令" : "Save command for this project";
  const resetLabel = zh ? "恢复自动识别的命令" : "Restore detected command";
  const title = kindLabel(kind, zh);
  const onPort = (taskId: string, port: number) => {
    void openPort(scope, taskId, port).catch((e) => pushToast(String(e), "error"));
  };
  return (
    <div className="wb-tasks">
      <aside className="wb-rail">
        <h3>{services ? (zh ? "服务管理" : "Services") : (zh ? "项目命令" : "Project commands")}</h3>
        {(services ? (["server"] as const) : checks).map((entry) => {
          const Icon = icons[entry];
          const recent = checkRun(relevant, entry);
          const last = recent && recent.command === (edits[entry] ?? saved[entry] ?? detected[entry])?.trim()
            ? recent : undefined;
          return (
            <button key={entry} className="wb-choice" aria-pressed={entry === kind && !selectedId && !draft}
              disabled={pending} onClick={() => select(entry)}>
              <Icon size={15}/><span>{kindLabel(entry, zh)}</span>
              <span className="wb-status" data-status={last?.status} title={last && statusLabel(last.status, zh)}>
                <StatusIcon task={last}/>
              </span>
            </button>
          );
        })}
        {!services && <>
          <h3>{zh ? "具名测试" : "Named tests"}</h3>
          {settings.tests.map((test) => {
            const recent = checkRun(relevant, "test", test.name);
            const last = recent?.command === test.command ? recent : undefined;
            return (
              <button key={test.name} className="wb-choice wb-test" disabled={pending}
                title={test.name + " · " + test.command} onClick={() => select("test", "", test)}
                aria-pressed={draft?.previous === test.name && !selectedId}>
                <span>{test.name}<small className="mono">{test.command}</small></span>
                <span className="wb-status" data-status={last?.status} title={last && statusLabel(last.status, zh)}>
                  <StatusIcon task={last}/>
                </span>
              </button>
            );
          })}
          <button className="wb-choice" disabled={pending} aria-pressed={!!draft && !draft.previous && !selectedId}
            onClick={() => select("test", "", { name: "", command: "" })}>
            <Plus size={14}/>{zh ? "新增测试" : "Add test"}
          </button>
        </>}
        {services && (
          <>
            <h3>{zh ? "本地端口" : "Local ports"}</h3>
            {activeServers.some((srv) => srv.ports.length > 0) ? (
              activeServers.flatMap((srv) =>
                srv.ports.map((port) => (
                  <button
                    key={`${srv.taskId}:${port}`}
                    type="button"
                    className="wb-choice wb-port"
                    onClick={() => onPort(srv.taskId, port)}
                    disabled={!isTauriRuntime()}
                    title={`${srv.command} — ${zh ? "在浏览器中预览" : "Preview in browser"}`}
                  >
                    <span className="wb-live" />
                    <span className="mono">localhost:{port}</span>
                    <ExternalLink size={13} />
                  </button>
                ))
              )
            ) : (
              <p>
                {activeServers.length > 0
                  ? (zh ? "等待本地端口…" : "Waiting for a port…")
                  : (zh ? "服务启动后可在这里打开预览。" : "Start a server to open a preview here.")}
              </p>
            )}
          </>
        )}
        <h3><History size={13}/>{zh ? "最近运行" : "Recent runs"}</h3>
        {relevant.length === 0 && <p>{zh ? "本次启动后暂无记录" : "No runs this session"}</p>}
        {relevant.map((task) => (
          <button className="wb-choice wb-recent" key={task.taskId} title={task.command}
            disabled={pending} aria-pressed={selectedId === task.taskId} onClick={() => select(task.kind, task.taskId,
              settings.tests.find((test) => test.name === task.checkName))}>
            <span className="wb-status" data-status={task.status}><StatusIcon task={task}/></span>
            <span>{task.landing && (zh ? "合并 · " : "Merge · ")}{task.checkName ?? kindLabel(task.kind, zh)}</span>
            <time>{stamp(task)}</time>
          </button>
        ))}
      </aside>
      <section className="wb-main">
        <div className="wb-command">
          {selected?.landing ? (
            <div className="wb-flex">
              <strong>{zh ? "临时合并检查" : "Temporary merge check"}</strong>
              <span className="wb-hint mono" title={selected.cwd}>
                {selected.landing.targetBranch} · {selected.landing.fileCount} {zh ? "个文件" : "files"} · {selected.cwd}
              </span>
              {active(selected) && <button type="button" className="btn btn-danger wb-push" onClick={() => void run()}
                disabled={pending || selected.status === "stopping"}>{zh ? "停止" : "Stop"}</button>}
            </div>
          ) : <>
          <div className="wb-flex">
            {draft ? <>
              <label htmlFor="wb-test-name">{zh ? "测试名称" : "Test name"}</label>
              <input id="wb-test-name" className="input" value={draft.name} disabled={pending} autoComplete="off"
                placeholder={zh ? "如前端单元测试" : "e.g. Web unit tests"} onChange={(e) => {
                  setSelectedId(""); setRemoving(false); setDraft({ ...draft, name: e.target.value });
                }} />
              <small>{canSave ? (zh ? "未保存" : "Unsaved") : original ? (zh ? "已保存" : "Saved") : ""}</small>
            </> : <>
            <label htmlFor="wb-command-input">{title}</label>
            <small>{edits[kind] !== undefined ? (zh ? "临时命令" : "Unsaved") :
              saved[kind] ? (zh ? "已保存到项目" : "Saved for project") :
              detected[kind] ? (zh ? "自动识别" : "Detected") : ""}</small>
            </>}
            <button type="button" className="icon-btn wb-push" disabled={!canSave || pending}
              title={saveLabel} aria-label={saveLabel} onClick={save}>
              {(draft ? original : saved[kind]) && !canSave && valid ? <Check size={15}/> : <Save size={15}/>}
            </button>
            {draft ? original && <button type="button" className="icon-btn" disabled={pending}
              title={zh ? "移除测试" : "Remove test"} aria-label={zh ? "移除测试" : "Remove test"}
              onClick={() => setRemoving(true)}><Trash2 size={14}/></button> :
            <button type="button" className="icon-btn" title={resetLabel} aria-label={resetLabel}
              disabled={pending || (saved[kind] === undefined && edits[kind] === undefined)}
              onClick={() => settings.save(kind)}><RotateCcw size={14}/></button>}
          </div>
          <div className="wb-flex">
            <input id="wb-command-input" className="input mono" value={command} spellCheck={false}
              autoComplete="off" disabled={pending} placeholder={discovering ? "…" : (zh ? "输入要运行的本地命令" : "Enter a local command")}
              aria-label={title} onChange={(e) => editCommand(e.target.value)} />
            <button type="button" className={running ? "btn btn-danger" : "btn btn-primary"} onClick={() => void run()}
              disabled={!loaded || pending || running?.status === "stopping" || (!running && (!valid || !!error || !!occupied))}>
              {pending || running?.status === "stopping" ? <Loader2 size={14} className="spin"/> :
                running ? <Square size={12} fill="currentColor"/> : <Play size={14} fill="currentColor"/>}
              {running ? (zh ? "停止" : "Stop") :
                services ? (zh ? "启动服务" : "Start server") : (zh ? "运行" : "Run")}
            </button>
          </div>
          <div className="wb-hint mono" title={path}>{path}</div>
          {occupied && (!running || occupied.command !== command.trim()) && <div className="wb-hint">
            {zh ? "运行中" : "Running"} · {occupied.checkName ?? kindLabel(occupied.kind, zh)} · {occupied.command}</div>}
          {draft && draft.name && !validName && <div className="wb-error" role="alert">
            {duplicate ? (zh ? "该名称已存在" : "Name already in use") :
              (zh ? "请输入不超过 128 字节的名称" : "Enter a name of up to 128 bytes")}
          </div>}
          {removing && draft?.previous && <div className="wb-flex">
            <span>{zh ? "从项目移除此测试？" : "Remove this test from the project?"}</span>
            <button type="button" className="btn" onClick={() => setRemoving(false)}>{zh ? "取消" : "Cancel"}</button>
            <button type="button" className="btn btn-danger" onClick={() => {
              if (settings.updateTest(draft.previous)) select("test");
            }}>{zh ? "移除" : "Remove"}</button>
          </div>}
          </>}
          {(error || failure || settings.error) && (
            <div className="wb-error" role="alert"><AlertCircle size={14}/>{error || failure || settings.error}
              {error && <button className="btn btn-xs" onClick={reload}>{zh ? "重试" : "Retry"}</button>}
            </div>
          )}
        </div>
        {selected ? (
          <TaskOutput key={selected.taskId} scope={scope} task={selected} onInsert={onInsert} tree={tree} refresh={() => {
            reload(); setRefresh((n) => n + 1);
          }} onReuse={!selected.landing && selected.command !== command ? () => editCommand(selected.command) : undefined}/>
        ) : <div className="wb-empty">
          <Terminal size={26} strokeWidth={1.5}/>
          <strong>{zh ? "等待运行" : "Ready to run"}</strong>
          <span>{services ? (zh ? "启动服务后，这里会显示日志。请保持服务在前台运行。" : "Start a foreground server to stream its logs here.") :
            (zh ? "确认目录和命令后点击运行。输出可加入当前对话草稿。" : "Check the folder and command, then run. You can add output to the chat draft.")}</span>
        </div>}
      </section>
    </div>
  );
}

function TaskOutput({ scope, task, tree, refresh, onInsert, onReuse }: {
  scope: Scope;
  task: WorkbenchTask;
  tree: string | null;
  refresh: () => void;
  onInsert: (text: string) => void;
  onReuse?: () => void;
}) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const view = useRef<HTMLPreElement>(null);
  const [tail, setTail] = useState(true);
  const [query, setQuery] = useState("");
  const { current, expanded, reading, error, retry, loadMore } = useTaskLog(scope, task);
  const truncated = current.start > 0;
  const filtering = !!query.trim();
  const command = task.command;
  const log = useMemo(() => cleanLog(current.log), [current.log]);
  const failed = useMemo(() => task.kind === "test" ? failedCases(log) : [], [log, task.kind]);
  const canSummarize = task.kind === "test" && !active(task) && !truncated && !reading;
  const counts = useMemo(() => canSummarize ? testCounts(log) : null, [canSummarize, log]);
  const filtered = useMemo(() => filterLog(log, query), [query, log]);
  useEffect(() => {
    const el = view.current;
    if (tail && el && !filtering) el.scrollTop = el.scrollHeight;
  }, [tail, filtered, filtering]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(filtered);
      pushToast(zh ? "已复制日志" : "Log copied");
    } catch (e) { pushToast(String(e), "error"); }
  };
  const inspect = !task.landing && !active(task) && task.status !== "cancelled" && task.kind !== "server" && task.kind !== "setup";
  const matches = !!tree && tree === task.revision;
  const check = !tree || !task.revision ? (zh ? "版本未核实" : "Unverified") :
    matches ? (zh ? "当前版本" : "Current version") : (zh ? "代码已变化" : "Out of date");
  return (
    <div className="wb-output">
      <div className="wb-flex wb-result">
        <span className="wb-status" data-status={task.status}>
          <StatusIcon task={task}/>
          {task.kind === "server" && task.status === "passed" ? (zh ? "已退出" : "Exited") : statusLabel(task.status, zh)}
        </span>
        <span>{stamp(task)} · {duration((task.finishedAt ?? Date.now()) - task.startedAt)}</span>
        {task.exitCode != null && <span>{zh ? "退出码" : "Exit"} {task.exitCode}</span>}
        {inspect && <button className="btn btn-ghost btn-xs wb-push" title={zh ? "重新核对代码版本" : "Recheck workspace version"}
          onClick={refresh}><RefreshCw size={12}/>{check}</button>}
      </div>
      <div className="wb-flex wb-ran">
        <bdi className="mono" title={command} dir="ltr">{task.checkName && task.checkName + " · "}$ {command}</bdi>
        {onReuse && <button className="btn btn-xs" onClick={onReuse}>{zh ? "填入命令" : "Use command"}</button>}
      </div>
      {counts && <div className="wb-flex wb-counts">
        {counts.passed + counts.failed > 0 && <strong>
          {zh ? "通过率" : "Pass rate"} {Math.round(100 * counts.passed / (counts.passed + counts.failed))}%
        </strong>}
        <span>{counts.passed} {zh ? "通过" : "passed"}</span>
        <span data-failed={!!counts.failed}>{counts.failed} {zh ? "失败" : "failed"}</span>
        <span>{counts.skipped} {zh ? "跳过" : "skipped"}</span>
      </div>}
      {failed.length > 0 && <details className="wb-failures">
        <summary>{zh ? "失败用例" : "Failures"} · {failed.length}{failed.length === 30 && "+"}</summary>
        {failed.map((name) => <button className="mono" key={name} onClick={() => setQuery(name)}>{name}</button>)}
      </details>}
      <div className="wb-flex wb-output-bar">
        <label className="wb-filter">
          <Search size={13}/>
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
            aria-label={zh ? "筛选日志" : "Filter log"} placeholder={zh ? "筛选日志" : "Filter log"}/>
        </label>
        <button className="icon-btn wb-push" title={zh ? "复制可见日志" : "Copy displayed log"}
          aria-label={zh ? "复制可见日志" : "Copy displayed log"} disabled={!filtered}
          onClick={() => void copy()}><Copy size={14}/></button>
        {filtering && <button type="button" className="btn btn-sm" disabled={!filtered}
          onClick={() => onInsert(taskExcerpt(task, current, zh, query))}
          title={zh ? "将匹配行的最后 12,000 个字符放入草稿，发送前请检查敏感信息" : "Add up to 12,000 trailing characters from matching lines. Review for secrets before sending."}>
          <MessageSquarePlus size={14}/>{zh ? "加入可见日志" : "Add matching lines"}
        </button>}
        <button type="button" className="btn btn-sm" disabled={!log} onClick={() => onInsert(taskExcerpt(task, current, zh))}
          title={zh ? "将未筛选日志的最后 12,000 个字符放入草稿，发送前请检查敏感信息" : "Add up to 12,000 trailing characters from the unfiltered log. Review for secrets before sending."}>
          <MessageSquarePlus size={14}/>{zh ? "加入末尾日志" : "Add log tail"}
        </button>
      </div>
      {error && <div className="wb-error wb-log-note" role="alert">
        <AlertCircle size={14}/>{error}
        <button className="btn btn-xs" onClick={retry}>{zh ? "重试" : "Retry"}</button>
      </div>}
      {truncated && <div className="wb-flex wb-log-note">
        {expanded ? (zh ? "仅保留最近 1 MiB 输出。" : "Showing the last 1 MiB.") :
          (zh ? "仅显示最近 128 KiB 输出。" : "Showing the last 128 KiB.")}
        {!expanded && !active(task) && <button type="button" className="btn btn-xs" disabled={reading}
          onClick={loadMore}>{zh ? "查看更多" : "Show more"}</button>}
      </div>}
      <pre className="wb-log" ref={view} tabIndex={0} onScroll={(e) => {
        const el = e.currentTarget;
        setTail(el.scrollHeight - el.clientHeight - el.scrollTop < 28);
      }}>{filtered || (reading && !error ? (zh ? "读取日志…" : "Loading output…") :
        filtering ? (zh ? "无匹配日志" : "No matching lines") :
        active(task) ? (zh ? "正在等待输出…" : "Waiting for output…") : (zh ? "无输出" : "No output"))}</pre>
      {!tail && !filtering && <button className="btn btn-sm wb-latest" onClick={() => setTail(true)}>
        <ArrowDown size={14}/>{zh ? "最新输出" : "Latest"}
      </button>}
    </div>
  );
}

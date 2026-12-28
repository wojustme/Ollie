import { lazy, Suspense, useMemo, useState } from "react";
import { ArrowLeft, ClipboardCheck, Copy, FolderGit2, Folders, GitBranch, Radio, SquareTerminal } from "lucide-react";
import { useI18n } from "../i18n";
import { isTauriRuntime } from "../ipc/commands";
import { pushToast, storeActions, useStoreSelector, type WorkbenchTool } from "../ipc/store";
import type { Scope } from "./model";
import { active, kindLabel } from "./model";
import { stopTask, useTasks } from "./tasks";
import { TasksPanel } from "./TasksPanel";
import "./workbench.css";

const Files = lazy(() => import("./FilesPanel").then((mod) => ({ default: mod.FilesPanel })));
const Terminal = lazy(() => import("./TerminalPanel").then((mod) => ({ default: mod.TerminalPanel })));
const tools = [
  ["files", Folders, "文件浏览", "Files"],
  ["terminal", SquareTerminal, "终端", "Terminal"],
  ["checks", ClipboardCheck, "测试中心", "Checks"],
  ["services", Radio, "开发服务器", "Dev server"],
] as const;

function Workspace({ scope, draftId, path, branch, selectProject }: {
  scope: Scope; draftId: string; path: string | null; branch?: string | null;
  selectProject?: (value: boolean) => void;
}) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const tool = useStoreSelector((s) => s.workbenchTool);
  const target = useStoreSelector((s) => s.workbenchTarget);
  const focus = target?.projectId === scope.projectId && target.threadId === scope.threadId ? target : undefined;
  const history = useTasks(scope, tool === "checks" || tool === "services");
  const busy = (tab: WorkbenchTool) => history.tasks.some((task) =>
    active(task) && (task.kind === "server" ? tab === "services" : tab === "checks"));
  const onInsert = (text: string) => {
    // A quote from the project folder can refer to a different version than the thread's files.
    const origin = selectProject && !scope.threadId
      ? (zh ? "来源为项目目录" : "From the project folder") + " " + path + "\n" : "";
    storeActions.insertFromWorkbench(draftId, origin + text);
  };
  const copy = async () => {
    if (!path) return;
    try {
      await navigator.clipboard.writeText(path);
      pushToast(zh ? "已复制目录路径" : "Path copied", "info");
    } catch (e) { pushToast(String(e), "error"); }
  };
  const waiting = <div className="wb-empty">
    <FolderGit2 size={28}/>
    {zh ? "当前会话的独立工作树尚未就绪。" : "This conversation’s worktree is not ready."}
    <button className="btn btn-sm" onClick={() => selectProject?.(true)}>
      {zh ? "打开项目目录" : "Open project folder"}
    </button>
  </div>;
  return (
    <div className="wb">
      <div className="wb-bar">
        <nav aria-label={t("tabWorkbench")}>
          {tools.map(([id, Icon, cn, en]) => (
            <button key={id} className="wb-tab" aria-pressed={tool === id}
              onClick={() => storeActions.openWorkbench(id)}>
              <Icon size={15} />{zh ? cn : en}
              {busy(id) && <span className="wb-live" aria-label={zh ? "运行中" : "Running"} />}
            </button>
          ))}
        </nav>
        <button className="btn btn-ghost btn-sm" onClick={() => storeActions.setActiveTab("chat")}>
          <ArrowLeft size={14} />{zh ? "返回对话" : "Back to chat"}
        </button>
      </div>
      {!!history.staleTasks.length && <div className="wb-stale-tasks">
        {history.staleTasks.map((task) => (
          <div className="wb-flex" key={task.taskId}>
            <span>{zh ? "原目录" : "Previous workspace"} · {kindLabel(task.kind, zh)}</span>
            <bdi className="mono" dir="ltr" title={task.cwd}>{task.cwd}</bdi>
            <button className="btn btn-xs" disabled={task.status === "stopping"} title={task.command}
              onClick={() => void stopTask(scope, task.taskId).catch((e) => pushToast(String(e), "error"))}>
              {zh ? "停止" : "Stop"}
            </button>
          </div>
        ))}
      </div>}
      <div className="wb-panel">
        <Suspense fallback={<div className="wb-empty">{zh ? "正在加载…" : "Loading…"}</div>}>
          {tool === "terminal" ? <Terminal {...scope} initialId={focus?.id} onInsert={onInsert} unavailable={!path}>{waiting}</Terminal> :
            !path ? waiting : tool === "files" ? <Files {...scope} onInsert={onInsert} /> :
              <TasksPanel key={tool} scope={scope} path={path} services={tool === "services"}
                initialTask={focus} history={history} onInsert={onInsert} />}
        </Suspense>
      </div>
      <footer className="wb-path">
        {branch ? <GitBranch size={13}/> : <FolderGit2 size={14}/>}
        {selectProject && (
          <select aria-label={zh ? "工作目录" : "Working directory"} value={scope.threadId ? "thread" : "project"}
            onChange={(e) => selectProject(e.target.value === "project")}>
            <option value="thread">{zh ? "当前会话" : "Conversation"}</option>
            <option value="project">{zh ? "项目目录" : "Project folder"}</option>
          </select>
        )}
        {branch ? <strong title={branch}>{branch}</strong> :
          !selectProject && <strong>{zh ? "项目目录" : "Project folder"}</strong>}
        {path && <>
          <bdi className="mono" title={path} dir="ltr">{path}</bdi>
          <button className="icon-btn" onClick={() => void copy()} title={zh ? "复制目录路径" : "Copy path"}><Copy size={13}/></button>
        </>}
        {!isTauriRuntime() && <span className="wb-demo">{zh ? "模拟预览 · 不执行本机命令" : "Preview · No local execution"}</span>}
      </footer>
    </div>
  );
}

export default function Workbench() {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const threadId = useStoreSelector((s) => s.activeThreadId);
  const thread = useStoreSelector((s) => s.threads.find((item) => item.threadId === s.activeThreadId));
  const draft = useStoreSelector((s) => s.draftThread);
  const projectId = threadId ? thread?.projectId : draft?.projectId;
  const project = useStoreSelector((s) => s.projects.find((item) => item.projectId === projectId));
  const draftId = threadId ?? draft?.draftKey;
  const [useProject, setUseProject] = useState(false);
  const scope = useMemo(() => projectId ? { projectId, threadId: useProject ? undefined : threadId ?? undefined } : null,
    [projectId, threadId, useProject]);
  const waiting = !useProject && thread && !thread.worktreePath && (thread.worktreeBranch ||
    (project?.isGitRepo && project.worktreePolicy === "isolated_worktree"));
  if (!scope || !project || project.ssh || !draftId) {
    return (
      <div className="wb-empty">
        <FolderGit2 size={28}/>
        {zh ? "请先选择本地项目。" : "Select a local project first."}
        <button className="btn btn-sm" onClick={() => storeActions.setActiveTab("chat")}>{zh ? "返回对话" : "Back to chat"}</button>
      </div>
    );
  }
  const path = waiting ? null : (!useProject && thread?.worktreePath || project.repoRootPath);
  return <Workspace key={JSON.stringify([draftId, scope.threadId, projectId, path])} scope={scope} draftId={draftId}
    path={path} branch={useProject ? null : thread?.worktreeBranch}
    selectProject={threadId ? setUseProject : undefined} />;
}

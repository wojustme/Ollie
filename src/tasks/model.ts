import { isThreadRunning, type PendingTurn } from "../ipc/collaboration.ts";
import { sshLabel } from "../ipc/ssh.ts";
import type { OllieState } from "../ipc/store";
import type { ThreadRecord } from "../ipc/types";
import { kindLabel, type Scope, type TaskKind } from "../workbench/model.ts";

interface ScheduledTask {
  threadId: string;
  taskId: string;
  waiting: boolean;
  autoReview: boolean;
  stopping: boolean;
}

type ProcessScope = { projectId: string; threadId: string | null; cwd: string };
export interface Overview {
  chatsDir: string;
  scheduled: ScheduledTask[];
  terminals: (ProcessScope & { id: string; shell: string })[];
  workbench: (ProcessScope & {
    taskId: string; kind: TaskKind; stopping: boolean; ports: number[];
    checkName?: string | null; landingTarget?: string | null;
  })[];
}

type Source = Pick<OllieState, "projects" | "threads" | "turnsByThread" | "preparingThreads" |
  "messageQueues" | "forkingThreads" | "connectedSsh" | "pendingApprovals" | "pendingQuestions" | "isPreviewMode">;

export type TaskRow = {
  key: string;
  projectId: string | null;
  threadId?: string;
  project: string;
  title: string;
  cwd: string;
  label: string;
  reason: string;
  attention: boolean;
  canStop: boolean;
} & (
  | { type: "queue"; threadKey: string; paused: boolean; head: number }
  | { type: "agent"; threadKey: string; job?: PendingTurn; taskId?: string; turnId?: string; turnSeq?: number }
  | { type: "process"; scope: Scope; kind: "terminal" | TaskKind; id: string }
);

function pendingByThread(items: { threadId: string; status: string }[]) {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.status === "pending") counts.set(item.threadId, (counts.get(item.threadId) ?? 0) + 1);
  }
  return counts;
}

// Never request history or enumerate a turn's output. The scheduler knows
// about queued jobs even before the first turn has been inserted in SQLite.
export function taskRows(state: Source, data: Overview, zh: boolean,
  draftKey: (projectId: string | null) => string): TaskRow[] {
  const rows: TaskRow[] = [];
  const projects = new Map(state.projects.map((p) => [p.projectId, p]));
  const threads = new Map(state.threads.map((t) => [t.threadId, t]));
  const scheduled = new Map(data.scheduled.map((job) => [job.threadId, job]));
  const approvals = pendingByThread(state.pendingApprovals);
  const questions = pendingByThread(state.pendingQuestions);
  const running = zh ? "运行中" : "Running";
  const stopping = zh ? "正在停止" : "Stopping";
  const preparing = zh ? "准备中" : "Preparing";

  function addThread(key: string, projectId: string | null, thread?: ThreadRecord) {
    const queue = state.messageQueues[key];
    const job = state.preparingThreads[key];
    const fork = state.forkingThreads[key];
    const scheduledTask = scheduled.get(key);
    const last = state.turnsByThread[key]?.at(-1);
    const turn = last?.status === "running" || last?.status === "pending" ? last : undefined;
    const approval = approvals.get(key) ?? Number(thread?.status === "awaiting_approval");
    const question = questions.get(key) ?? Number(thread?.status === "awaiting_question");
    const busy = job || scheduledTask || fork || approval || question || (thread && isThreadRunning(thread, last));
    if (!busy && !queue?.items.length) return;
    const project = projectId ? projects.get(projectId) : undefined;
    const offline = !!project?.ssh && !state.connectedSsh.has(project.ssh.identity);
    const pendingTree = thread?.worktreeBranch || (project?.isGitRepo && project.worktreePolicy === "isolated_worktree");
    const chat = data.chatsDir && thread ? data.chatsDir + (data.chatsDir.includes("\\") ? "\\" : "/") + key : "";
    const cwd = thread?.worktreePath || (projectId ? !pendingTree && project?.repoRootPath : chat);
    const location = {
      projectId, threadId: thread?.threadId,
      project: (project?.name ?? projectId ?? (zh ? "独立对话" : "Direct chat")) +
        (project?.ssh ? " · " + sshLabel(project.ssh.target) : ""),
      title: thread?.title || (zh ? "新对话" : "New chat"),
      cwd: cwd || (zh ? "工作目录尚未就绪" : "Workspace not ready"),
    };
    const review = scheduledTask?.autoReview || job?.kind === "review" || turn?.reviewOfSeq != null;
    const gates = [
      approval && ((zh ? "等待审批" : "Awaiting approval") + (approval > 1 ? " × " + approval : "")),
      question && ((zh ? "等待回答" : "Awaiting answer") + (question > 1 ? " × " + question : "")),
    ].filter(Boolean).join(" · ");
    const disconnected = offline ? (zh ? "SSH 未连接" : "SSH disconnected") : "";
    if (busy) {
      const agent = job?.kind === "review" ? job.agentId : turn?.agentId ?? thread?.activeAgentId;
      const kind = fork ? (zh ? "分叉对话" : "Fork conversation") :
        scheduledTask?.autoReview ? (zh ? "自动审查" : "Auto review") :
        review ? (zh ? "代码审查" : "Review") : (zh ? "对话" : "Conversation");
      const reason = scheduledTask?.stopping ? stopping : gates || disconnected ||
        (scheduledTask?.waiting ? (zh ? "排队等待执行名额" : "Waiting for an execution slot") :
          fork || (!turn && (job || !thread || thread.status === "idle")) ? preparing : running);
      rows.push({
        ...location, type: "agent", threadKey: key, taskId: scheduledTask?.taskId,
        key: "agent:" + key + ":" + (scheduledTask?.taskId ?? turn?.turnId ?? "preparing"),
        turnId: turn?.turnId, turnSeq: turn?.seq, job,
        label: agent && !fork ? kind + " · " + agent : kind,
        reason, attention: !!gates || offline,
        canStop: !fork && !scheduledTask?.stopping && !!(scheduledTask || job || (turn && state.isPreviewMode)),
      });
    }
    const head = queue?.items[0];
    if (head) {
      const paused = head.uncertain ? (zh ? "发送结果未知，等待核对" : "Delivery uncertain · Check in chat") :
        queue.restored ? (zh ? "重启后已暂停，等待核对" : "Paused after restart · Check in chat") :
        (zh ? "已暂停，前往对话核对" : "Paused · Check in chat");
      const wait = head.editDraft ? (zh ? "队首消息正在编辑" : "Editing the first message") :
        queue.items.some((item) => item.steering) ? (zh ? "等待追加指令回执" : "Waiting for steering confirmation") :
        disconnected || gates || (review ? (zh ? "等待审查完成" : "Waiting for review") :
          busy ? (zh ? "等待当前任务结束" : "Waiting for the current task") : (zh ? "等待发送" : "Waiting to send"));
      rows.push({
        ...location, type: "queue", threadKey: key, key: "queue:" + key, paused: queue.paused,
        head: head.id, label: (zh ? "待发消息" : "Queued messages") + " · " + queue.items.length,
        cwd: head.worktreePath || location.cwd, reason: queue.paused ? paused : wait,
        attention: queue.paused || !!head.editDraft || offline, canStop: false,
      });
    }
  }

  for (const thread of threads.values()) addThread(thread.threadId, thread.projectId, thread);
  // First sends and failed draft retries have no durable thread yet.
  for (const id of [null, ...projects.keys()]) addThread(draftKey(id), id);

  function process(item: ProcessScope, id: string, kind: TaskKind | "terminal", label: string, reason: string, canStop: boolean) {
    const { projectId, threadId, cwd } = item;
    const scope = { projectId, threadId: threadId ?? undefined };
    rows.push({
      type: "process", key: "process:" + id, ...scope, scope, kind, id, cwd, label, reason, canStop,
      attention: false, project: projects.get(projectId)?.name ?? projectId,
      title: threadId ? threads.get(threadId)?.title ?? threadId : (zh ? "项目目录" : "Project folder"),
    });
  }
  for (const task of data.workbench) {
    const label = [kindLabel(task.kind, zh), task.checkName, task.landingTarget && "→ " + task.landingTarget].filter(Boolean);
    const ports = task.ports.length ? " · " + task.ports.map((port) => ":" + port).join(", ") : "";
    process(task, task.taskId, task.kind, label.join(" · "), task.stopping ? stopping : running + ports, !task.stopping);
  }
  for (const tab of data.terminals) {
    process(tab, tab.id, "terminal", (zh ? "终端" : "Terminal") + " · " + tab.shell,
      (zh ? "已打开" : "Open") + " · " + tab.id.slice(-6), true);
  }
  return rows.sort((a, b) => Number(b.attention) - Number(a.attention));
}

// A confirmation can stay open across a turn boundary or queue dispatch.
// Re-read the exact identity before applying any local action.
export function isCurrent(row: TaskRow, state: Source) {
  if (row.type === "process") return true; // Native operations validate the full scope and process ID.
  if (row.type === "queue") {
    const queue = state.messageQueues[row.threadKey];
    return !queue?.paused && queue?.items[0]?.id === row.head;
  }
  if (row.job && state.preparingThreads[row.threadKey] !== row.job) return false;
  if (row.turnId) {
    const last = state.turnsByThread[row.threadKey]?.at(-1);
    if (last?.turnId !== row.turnId || !["running", "pending"].includes(last.status)) return false;
  }
  return !!(row.taskId || row.job || row.turnId);
}

export function taskDestination(row: TaskRow, state: Pick<Source, "projects" | "threads">) {
  if (row.threadId && !state.threads.some((t) => t.threadId === row.threadId && t.projectId === row.projectId)) return;
  const project = state.projects.find((p) => p.projectId === row.projectId);
  if (row.projectId && !project) return;
  if (row.type === "process") {
    if (!project || project.ssh) return;
    return {
      tool: row.kind === "terminal" ? "terminal" : row.kind === "server" ? "services" : "checks",
      target: { id: row.id, kind: row.kind },
    } as const;
  }
  return { tool: "chat", turnSeq: row.type === "agent" ? row.turnSeq : undefined } as const;
}

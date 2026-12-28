import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { isTauriRuntime } from "../ipc/commands";
import { active, type Scope, type TaskKind, type WorkbenchTask } from "./model";

// The browser-only preview cannot launch processes or open ports.
const demo = new Map<string, WorkbenchTask[]>();
let counter = 0;
function preview(scope: Scope) {
  const key = JSON.stringify([scope.projectId, scope.threadId]);
  if (!demo.has(key)) demo.set(key, []);
  return demo.get(key)!;
}

export function listTasks(scope: Scope, includeLogs: boolean): Promise<WorkbenchTask[]> {
  if (isTauriRuntime()) return invoke("list_workbench_tasks", { ...scope, includeLogs });
  return Promise.resolve(preview(scope).map((task) => ({ ...task, log: includeLogs ? task.log : "" })));
}

export function readLog(scope: Scope, task: WorkbenchTask): Promise<WorkbenchTask> {
  return isTauriRuntime() ? invoke("read_workbench_log", { ...scope, taskId: task.taskId }) : Promise.resolve(task);
}

export function revision(scope: Scope): Promise<string | null> {
  return isTauriRuntime() ? invoke("workbench_revision", { ...scope }) : Promise.resolve("WORKTREE");
}

export function openPort(scope: Scope, taskId: string, port: number) {
  return invoke<void>("open_workbench_port", { ...scope, taskId, port });
}

const updated = new EventTarget();
function refresh() {
  updated.dispatchEvent(new Event("change"));
}

export async function startTask(scope: Scope, kind: TaskKind, command: string, cwd: string) {
  try {
    if (isTauriRuntime()) return await invoke<WorkbenchTask>("start_workbench_task", { ...scope, kind, command });
    const tasks = preview(scope);
    const task: WorkbenchTask = {
      taskId: "example-" + ++counter, kind, command, cwd, status: "running", exitCode: null,
      startedAt: Date.now(), finishedAt: null, log: "[Preview]\n", truncated: false, ports: [], revision: "WORKTREE", stale: false,
    };
    tasks.unshift(task);
    setTimeout(() => {
      if (!active(task)) return;
      if (kind === "server") {
        task.ports = [5173];
        task.log += "Local  http://localhost:5173/\n";
      } else {
        task.status = "passed";
        task.exitCode = 0;
        task.finishedAt = Date.now();
        task.log += kind === "test" ? "Tests  12 passed (12)\n" : "Done\n";
      }
      refresh();
    }, 1250);
    return task;
  } finally {
    refresh();
  }
}

export async function stopTask(scope: Scope, taskId: string) {
  try {
    if (isTauriRuntime()) return await invoke<void>("stop_workbench_task", { ...scope, taskId });
    const task = preview(scope).find((item) => item.taskId === taskId);
    if (task && active(task)) {
      task.status = "cancelled";
      task.finishedAt = Date.now();
      task.ports = [];
    }
  } finally {
    refresh();
  }
}

// Subscribe only while a panel is mounted. Poll active jobs serially, and
// fence off old responses when a user refreshes, switches tools or navigates.
export function useTasks({ projectId, threadId }: Scope, includeLogs: boolean) {
  const [tasks, setTasks] = useState<WorkbenchTask[]>([]);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    async function load() {
      try {
        const data = await listTasks({ projectId, threadId }, includeLogs);
        if (!live) return;
        setError("");
        setTasks(data);
        if (data.some(active)) timer = window.setTimeout(load, includeLogs ? 750 : 1800);
      } catch (err) {
        if (live) setError(String(err));
      } finally {
        if (live) setLoaded(true);
      }
    }
    void load();
    updated.addEventListener("change", reload);
    window.addEventListener("focus", reload);
    return () => {
      live = false;
      window.clearTimeout(timer);
      updated.removeEventListener("change", reload);
      window.removeEventListener("focus", reload);
    };
  }, [projectId, threadId, includeLogs, nonce, reload]);
  return {
    tasks: tasks.filter((task) => !task.stale),
    staleTasks: tasks.filter((task) => task.stale && active(task)),
    error, reload, loaded,
  };
}

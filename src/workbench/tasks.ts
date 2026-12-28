import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { isTauriRuntime } from "../ipc/commands.ts";
import type { LandingRequest } from "../ipc/types";
import { active, mergeTaskLog, nextLogCursor, type Scope, type TaskKind, type TaskLog, type WorkbenchTask } from "./model.ts";

// The browser-only preview cannot launch processes or open ports.
type DemoTask = Omit<WorkbenchTask, "logCursor"> & { log: string };
const demo = new Map<string, DemoTask[]>();
let counter = 0;
function preview(scope: Scope) {
  const key = JSON.stringify([scope.projectId, scope.threadId]);
  if (!demo.has(key)) demo.set(key, []);
  return demo.get(key)!;
}

function metadata({ log, ...task }: DemoTask): WorkbenchTask {
  return { ...task, logCursor: new TextEncoder().encode(log).length };
}

export function listTasks(scope: Scope): Promise<WorkbenchTask[]> {
  if (isTauriRuntime()) return invoke("list_workbench_tasks", { ...scope });
  return Promise.resolve(preview(scope).map(metadata));
}

export function previewTasks() {
  return Array.from(demo, ([key, tasks]) => {
    const [projectId, threadId] = JSON.parse(key);
    return tasks.filter(active).map(({ taskId, kind, cwd, ports, status, checkName, landing }) => ({
      projectId, threadId, taskId, kind, cwd, ports, checkName,
      landingTarget: landing?.targetBranch, stopping: status === "stopping",
    }));
  }).flat();
}

async function readLog(scope: Scope, taskId: string, cursor: number | null): Promise<TaskLog> {
  if (isTauriRuntime()) return invoke("read_workbench_log", { ...scope, taskId, cursor });
  const task = preview(scope).find((item) => item.taskId === taskId);
  if (!task) throw new Error("Unknown preview task");
  const bytes = new TextEncoder().encode(task.log);
  const start = cursor ?? 0;
  return { taskId, start, cursor: bytes.length, log: new TextDecoder().decode(bytes.subarray(start)) };
}

// Mounted only for the selected task and keyed by its ID. While a read is
// pending, newer metadata advances the target without restarting that read.
export function useTaskLog({ projectId, threadId }: Scope, task: WorkbenchTask) {
  const { taskId } = task;
  const [current, setCurrent] = useState<TaskLog>({ taskId, start: 0, cursor: 0, log: "" });
  const [mode, setMode] = useState<"tail" | "expanding" | "expanded">("tail");
  const [error, setError] = useState("");
  const cursor = nextLogCursor(task, current, mode === "expanding");
  useEffect(() => {
    if (cursor === undefined || error) return;
    let live = true;
    void readLog({ projectId, threadId }, taskId, cursor).then((chunk) => {
      if (!live || chunk.taskId !== taskId) return;
      if (cursor === null) {
        setCurrent(chunk);
        setMode("expanded");
      } else {
        setCurrent((prev) => mergeTaskLog(prev, chunk));
      }
    }).catch((err) => { if (live) setError(String(err)); });
    return () => { live = false; };
  }, [projectId, threadId, taskId, cursor, error]);
  return {
    current, reading: cursor !== undefined, expanded: mode === "expanded", error,
    loadMore: () => setMode("expanding"), retry: () => setError(""),
  };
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

export async function startTask(
  scope: Scope, kind: TaskKind, command: string, cwd: string, name?: string, landing?: LandingRequest,
) {
  try {
    if (isTauriRuntime()) {
      if (name || landing) return await invoke<WorkbenchTask>("start_project_check", {
        ...scope, check: { name, command, kind, landing },
      });
      return await invoke<WorkbenchTask>("start_workbench_task", { ...scope, kind, command });
    }
    if (landing) throw new Error("Landing checks require the desktop app");
    const tasks = preview(scope);
    const task: DemoTask = {
      taskId: "example-" + ++counter, kind, command, cwd, checkName: name, status: "running", exitCode: null,
      startedAt: Date.now(), finishedAt: null, log: "[Preview]\n", ports: [], revision: "WORKTREE", stale: false,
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
    return metadata(task);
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
export function useTasks({ projectId, threadId }: Scope, watchOutput: boolean) {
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
        const data = await listTasks({ projectId, threadId });
        if (!live) return;
        setError("");
        setTasks(data);
        if (data.some(active)) timer = window.setTimeout(load, watchOutput ? 750 : 1800);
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
  }, [projectId, threadId, watchOutput, nonce, reload]);
  return {
    tasks: tasks.filter((task) => !task.stale),
    staleTasks: tasks.filter((task) => task.stale && active(task)),
    error, reload, loaded,
  };
}

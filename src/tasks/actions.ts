import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../ipc/commands.ts";
import type { OllieState, storeActions } from "../ipc/store";
import { previewTasks, stopTask } from "../workbench/tasks.ts";
import { closeTerminal, previewTerminals } from "../workbench/terminals.ts";
import { isCurrent, taskDestination, type Overview, type TaskRow } from "./model.ts";

type Actions = Pick<typeof storeActions, "selectThread" | "startDraftThread" | "openWorkbench" | "closeModal" |
  "pauseMessageQueue" | "cancelLocalPreparation" | "cancelTurn">;

export function loadOverview(): Promise<Overview> {
  if (isTauriRuntime()) return invoke("list_global_tasks");
  return Promise.resolve({
    chatsDir: "~/preview/chats", scheduled: [], workbench: previewTasks(), terminals: previewTerminals(),
  });
}

export function locate(row: TaskRow, state: OllieState, actions: Actions) {
  const dest = taskDestination(row, state);
  if (!dest) return false;
  if (row.threadId) {
    actions.selectThread(row.threadId, { tab: "chat", turnSeq: dest.tool === "chat" ? dest.turnSeq : undefined });
  } else actions.startDraftThread(row.projectId);
  if (dest.tool === "chat") actions.closeModal();
  else actions.openWorkbench(dest.tool, dest.target);
  return true;
}

export async function perform(row: TaskRow, state: OllieState, actions: Actions) {
  if (row.type !== "queue" && !row.canStop) return false;
  if (!isCurrent(row, state)) return false;
  if (row.type === "process") {
    if (row.kind === "terminal") await closeTerminal(row.scope, row.id);
    else await stopTask(row.scope, row.id);
  } else if (row.type === "queue") {
    actions.pauseMessageQueue(row.threadKey);
  } else if (row.taskId) {
    const stopped = await invoke<boolean>("stop_scheduled_task", { threadId: row.threadKey, taskId: row.taskId });
    if (!stopped) return false;
    actions.pauseMessageQueue(row.threadKey);
  } else if (!isTauriRuntime()) {
    await actions.cancelTurn(row.threadKey);
  } else {
    return !!row.job && actions.cancelLocalPreparation(row.threadKey, row.job);
  }
  return true;
}

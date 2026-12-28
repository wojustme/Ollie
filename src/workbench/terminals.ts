import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../ipc/commands.ts";
import type { Scope, TerminalTab } from "./model.ts";

// Kept outside TerminalPanel so the overview never imports xterm or attaches
// to a PTY just to list or close it.
export const scopeKey = (scope: Scope) => JSON.stringify([scope.projectId, scope.threadId]);
export const previews = new Map<string, TerminalTab[]>();
export const selected = new Map<string, string>();
export const rendered = new Map<string, number>();
export const terminalChanges = new EventTarget();

export function previewTerminals() {
  return Array.from(previews, ([key, tabs]) => {
    const [projectId, threadId] = JSON.parse(key);
    return tabs.map(({ id, cwd, shell }) => ({ projectId, threadId, id, cwd, shell }));
  }).flat();
}

export async function closeTerminal(scope: Scope, id: string) {
  const key = scopeKey(scope);
  if (isTauriRuntime()) await invoke("close_terminal", { ...scope, id });
  else previews.set(key, (previews.get(key) ?? []).filter((tab) => tab.id !== id));
  rendered.delete(id);
  if (selected.get(key) === id) selected.delete(key);
  terminalChanges.dispatchEvent(new CustomEvent(key, { detail: id }));
}

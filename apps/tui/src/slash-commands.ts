/**
 * @fileoverview TUI 输入栏斜杠指令解析器。
 *
 * 将交互式终端输入统一映射为本地视图动作（`/detach`、`/diff`、`/threads`、`/projects`、`/attach`）、
 * 守护进程控制命令（`/new`、`/agent`、`/mode`、`/stop`、`/retry`、`/rename`、`/delete`、
 * `/rollback`、`/approve`、`/deny`、`/apply`、`/commit`、`/merge`、`/allowlist`）
 * 或普通对话/运行中插话纠偏文本（`message`）。
 */
import type { AgentId } from "@ollie/contracts";

/** 供 TUI 输入栏 Tab 自动补全使用的内置斜杠指令清单。 */
export const SLASH_COMMAND_COMPLETIONS: readonly string[] = [
  "/agent ",
  "/mode ",
  "/stop",
  "/cancel",
  "/retry",
  "/new ",
  "/threads",
  "/projects",
  "/rename ",
  "/delete",
  "/diff",
  "/rollback",
  "/apply",
  "/commit ",
  "/merge",
  "/attach ",
  "/approve",
  "/deny",
  "/allowlist",
  "/detach",
];

/**
 * TUI 输入栏解析产出的结构化动作联合类型。
 */
export type TuiSlashAction =
  | { kind: "new_thread"; title: string | null }
  | { kind: "switch_thread"; threadId: string | null }
  | { kind: "switch_agent"; agentId: AgentId; modelId: string | null; reasoningEffort: string | null }
  | { kind: "switch_mode"; mode: string }
  | { kind: "cancel_turn" }
  | { kind: "retry_turn" }
  | { kind: "rename_thread"; title: string }
  | { kind: "delete_thread" }
  | { kind: "projects"; projectId: string | null }
  | { kind: "toggle_diff"; turnSeq: number | null }
  | { kind: "rollback"; targetTurnId: string | null }
  | { kind: "approve"; shortCode: string | null; rememberForSession: boolean }
  | { kind: "deny"; shortCode: string | null }
  | { kind: "attach_file"; filePath: string }
  | { kind: "worktree_apply" }
  | { kind: "worktree_commit"; message: string }
  | { kind: "worktree_merge"; strategy: "merge" | "squash" }
  | { kind: "allowlist"; subcommand: "list" | "add" | "clear"; pattern: string | null }
  | { kind: "detach" }
  | { kind: "message"; text: string };

/**
 * 解析 TUI 输入栏单行文本。
 */
export function parseTuiComposerInput(rawInput: string): TuiSlashAction | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (trimmed === "/detach" || trimmed === "/quit" || trimmed === "/q") {
    return { kind: "detach" };
  }

  if (trimmed === "/stop" || trimmed === "/cancel") {
    return { kind: "cancel_turn" };
  }

  if (trimmed === "/retry") {
    return { kind: "retry_turn" };
  }

  if (trimmed === "/delete" || trimmed === "/rm") {
    return { kind: "delete_thread" };
  }

  const renameMatch = /^\/rename\s+(.+)$/i.exec(trimmed);
  if (renameMatch && renameMatch[1]) {
    return { kind: "rename_thread", title: renameMatch[1].trim() };
  }

  const modeMatch = /^\/mode\s+(\S+)$/i.exec(trimmed);
  if (modeMatch && modeMatch[1]) {
    return { kind: "switch_mode", mode: modeMatch[1].trim() };
  }

  const projectsMatch = /^\/projects?(?:\s+(\S+))?$/i.exec(trimmed);
  if (projectsMatch) {
    return { kind: "projects", projectId: projectsMatch[1]?.trim() ?? null };
  }

  const attachMatch = /^\/attach\s+(.+)$/i.exec(trimmed);
  if (attachMatch && attachMatch[1]) {
    return { kind: "attach_file", filePath: attachMatch[1].trim().replace(/^["']|["']$/g, "") };
  }

  if (trimmed === "/apply") {
    return { kind: "worktree_apply" };
  }

  const commitMatch = /^\/commit\s+(.+)$/i.exec(trimmed);
  if (commitMatch && commitMatch[1]) {
    return { kind: "worktree_commit", message: commitMatch[1].trim() };
  }

  const mergeMatch = /^\/merge(?:\s+(squash|merge))?$/i.exec(trimmed);
  if (mergeMatch) {
    return {
      kind: "worktree_merge",
      strategy: mergeMatch[1]?.toLowerCase() === "squash" ? "squash" : "merge",
    };
  }

  const allowlistMatch = /^\/allowlist(?:\s+(add|clear)(?:\s+(.+))?)?$/i.exec(trimmed);
  if (allowlistMatch) {
    const sub = (allowlistMatch[1]?.toLowerCase() as "add" | "clear" | undefined) ?? "list";
    return {
      kind: "allowlist",
      subcommand: sub,
      pattern: allowlistMatch[2]?.trim() ?? null,
    };
  }

  const newMatch = /^\/new(?:\s+(.+))?$/i.exec(trimmed);
  if (newMatch) {
    return { kind: "new_thread", title: newMatch[1]?.trim() ?? null };
  }

  const threadMatch = /^\/threads?(?:\s+(\S+))?$/i.exec(trimmed);
  if (threadMatch) {
    return { kind: "switch_thread", threadId: threadMatch[1] ?? null };
  }

  const agentMatch = /^\/agent\s+([a-z0-9-]+)(?:\s+(\S+))?(?:\s+(\S+))?$/i.exec(trimmed);
  if (agentMatch && agentMatch[1]) {
    return {
      kind: "switch_agent",
      agentId: agentMatch[1].toLowerCase(),
      modelId: agentMatch[2] ?? null,
      reasoningEffort: agentMatch[3]?.toLowerCase() ?? null,
    };
  }

  const diffMatch = /^\/diff(?:\s+(\d+))?$/i.exec(trimmed);
  if (diffMatch) {
    return {
      kind: "toggle_diff",
      turnSeq: diffMatch[1] ? Number.parseInt(diffMatch[1], 10) : null,
    };
  }

  const rollbackMatch = /^\/rollback(?:\s+(\S+))?$/i.exec(trimmed);
  if (rollbackMatch) {
    return { kind: "rollback", targetTurnId: rollbackMatch[1] ?? null };
  }

  const approveMatch = /^\/approve(?:\s+(.*))?$/i.exec(trimmed);
  if (approveMatch) {
    const tokens = (approveMatch[1] ?? "").trim().split(/\s+/).filter(Boolean);
    let rememberForSession = false;
    let shortCode: string | null = null;
    for (const tok of tokens) {
      if (tok === "--remember" || tok === "--session" || tok === "-r") {
        rememberForSession = true;
      } else if (!shortCode) {
        shortCode = tok.replace(/^#/, "").toUpperCase();
      }
    }
    return { kind: "approve", shortCode, rememberForSession };
  }

  const denyMatch = /^\/(?:deny|reject)(?:\s+#?([A-Za-z0-9_-]+))?$/i.exec(trimmed);
  if (denyMatch) {
    return { kind: "deny", shortCode: denyMatch[1]?.toUpperCase() ?? null };
  }

  return { kind: "message", text: trimmed };
}

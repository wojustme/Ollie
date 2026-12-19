/**
 * @fileoverview TUI 输入栏斜杠指令解析器。
 *
 * 将交互式终端输入统一映射为本地视图动作与守护进程控制命令：
 * 支持统一 4 档执行模式（`/mode`、`/plan`、`/execute`）、会话白名单（`/allowlist`）、
 * Worktree 交付（`/apply`、`/commit`、`/merge`、`/worktree commit|merge|apply`）、
 * 带记忆/原因反馈的审批（`/approve`、`/deny`）、结构化追问作答（`/answer`）及全部原有基础指令。
 */
import { normalizeAgentExecutionMode, type AgentExecutionMode, type AgentId } from "@ollie/contracts";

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
  | { kind: "switch_mode"; mode: AgentExecutionMode }
  | { kind: "plan"; prompt: string | null }
  | { kind: "execute_plan" }
  | { kind: "cancel_turn" }
  | { kind: "retry_turn" }
  | { kind: "rename_thread"; title: string }
  | { kind: "delete_thread" }
  | { kind: "projects"; projectId: string | null }
  | { kind: "toggle_diff"; turnSeq: number | null }
  | { kind: "rollback"; targetTurnId: string | null }
  | { kind: "approve"; shortCode: string | null; rememberForSession?: boolean }
  | { kind: "deny"; shortCode: string | null; reason?: string }
  | { kind: "answer_question"; text: string }
  | { kind: "attach_file"; filePath: string }
  | { kind: "worktree_apply" }
  | { kind: "worktree_commit"; message: string }
  | { kind: "worktree_merge"; strategy: "merge" | "squash" }
  | {
      kind: "worktree";
      action: "commit" | "merge" | "apply";
      message?: string;
      strategy?: "merge" | "squash";
    }
  | { kind: "allowlist"; op: "list" | "add" | "remove" | "clear"; pattern: string | null }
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

  const modeMatch = /^\/mode\s+(\S+)\s*$/i.exec(trimmed);
  if (modeMatch && modeMatch[1]) {
    return {
      kind: "switch_mode",
      mode: normalizeAgentExecutionMode(modeMatch[1], "supervised"),
    };
  }

  const planMatch = /^\/plan(?:\s+(.+))?$/i.exec(trimmed);
  if (planMatch) {
    return { kind: "plan", prompt: planMatch[1]?.trim() ?? null };
  }

  if (/^\/execute(?:\s+plan)?$/i.test(trimmed)) {
    return { kind: "execute_plan" };
  }

  const allowlistMatch = /^\/allowlist(?:\s+(add|rm|remove|clear)(?:\s+(.+))?)?$/i.exec(trimmed);
  if (allowlistMatch) {
    const rawOp = allowlistMatch[1]?.toLowerCase();
    const op =
      rawOp === "add"
        ? "add"
        : rawOp === "rm" || rawOp === "remove"
          ? "remove"
          : rawOp === "clear"
            ? "clear"
            : "list";
    return { kind: "allowlist", op, pattern: allowlistMatch[2]?.trim() ?? null };
  }

  const worktreeCommitMatch = /^\/worktree\s+commit\s+(.+)$/i.exec(trimmed);
  if (worktreeCommitMatch && worktreeCommitMatch[1]) {
    return { kind: "worktree", action: "commit", message: worktreeCommitMatch[1].trim() };
  }
  const worktreeMergeMatch = /^\/worktree\s+merge(?:\s+(merge|squash))?$/i.exec(trimmed);
  if (worktreeMergeMatch) {
    return {
      kind: "worktree",
      action: "merge",
      strategy: worktreeMergeMatch[1]?.toLowerCase() === "squash" ? "squash" : "merge",
    };
  }
  if (/^\/worktree\s+apply$/i.test(trimmed)) {
    return { kind: "worktree", action: "apply" };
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

  const approveMatch = /^\/approve(?:\s+(.+))?$/i.exec(trimmed);
  if (approveMatch) {
    const tokens = (approveMatch[1] ?? "").trim().split(/\s+/).filter(Boolean);
    const rememberForSession = tokens.some(
      (t) => t === "--remember" || t === "--session" || t === "-r",
    );
    const codeToken = tokens.find((t) => !t.startsWith("-"));
    return {
      kind: "approve",
      shortCode: codeToken ? codeToken.replace(/^#/, "").toUpperCase() : null,
      ...(rememberForSession ? { rememberForSession: true } : {}),
    };
  }

  const denyMatch = /^\/(?:deny|reject)(?:\s+(.+))?$/i.exec(trimmed);
  if (denyMatch) {
    const rest = (denyMatch[1] ?? "").trim();
    if (!rest) {
      return { kind: "deny", shortCode: null };
    }
    const codePrefix = /^#?(A\d+)(?:\s+(.+))?$/i.exec(rest);
    if (codePrefix) {
      return {
        kind: "deny",
        shortCode: codePrefix[1]!.toUpperCase(),
        ...(codePrefix[2]?.trim() ? { reason: codePrefix[2].trim() } : {}),
      };
    }
    const singleToken = /^#?([A-Za-z0-9_-]+)$/.exec(rest);
    if (singleToken) {
      return { kind: "deny", shortCode: singleToken[1]!.toUpperCase() };
    }
    return { kind: "deny", shortCode: null, reason: rest };
  }

  const answerMatch = /^\/answer\s+(.+)$/i.exec(trimmed);
  if (answerMatch && answerMatch[1]) {
    return { kind: "answer_question", text: answerMatch[1].trim() };
  }

  return { kind: "message", text: trimmed };
}

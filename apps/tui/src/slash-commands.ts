/**
 * @fileoverview TUI 输入栏斜杠指令解析器。
 *
 * 将交互式终端输入统一映射为本地视图动作（`/detach`、`/diff`、`/threads`）、
 * 守护进程控制命令（`/new`、`/agent`、`/rollback`、`/approve`、`/deny`）
 * 或普通对话/运行中插话纠偏文本（`message`）。
 */
import type { AgentId } from "@ollie/contracts";

/**
 * TUI 输入栏解析产出的结构化动作联合类型。
 */
export type TuiSlashAction =
  | { kind: "new_thread"; title: string | null }
  | { kind: "switch_thread"; threadId: string | null }
  | { kind: "switch_agent"; agentId: AgentId; modelId: string | null; reasoningEffort: string | null }
  | { kind: "toggle_diff"; turnSeq: number | null }
  | { kind: "rollback"; targetTurnId: string | null }
  | { kind: "approve"; shortCode: string | null }
  | { kind: "deny"; shortCode: string | null }
  | { kind: "detach" }
  | { kind: "message"; text: string };

/**
 * 解析 TUI 输入栏单行文本：
 * - `/detach` | `/quit` | `/q`: 脱离 TUI（后台 `ollied` 继续运行）
 * - `/new [title]`: 新建会话
 * - `/thread[s] [threadId]`: 切换指定会话或折叠/展开会话侧栏
 * - `/agent <id> [model] [effort]`: 会话中热切换 CLI Agent、模型与推理强度
 * - `/diff [turnSeq]`: 切换 Git Hidden Refs 差异视口
 * - `/rollback [turnId]`: 回滚工作树与对话历史到目标轮次
 * - `/approve [shortCode]` / `/deny [shortCode]` (`/reject`): 处理待审批工具请求
 * - 其余非空输入：作为对话指令（空闲时）或 Live Steer 实时插话（运行中）提交
 */
export function parseTuiComposerInput(rawInput: string): TuiSlashAction | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (trimmed === "/detach" || trimmed === "/quit" || trimmed === "/q") {
    return { kind: "detach" };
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

  const approveMatch = /^\/approve(?:\s+#?([A-Za-z0-9_-]+))?$/i.exec(trimmed);
  if (approveMatch) {
    return { kind: "approve", shortCode: approveMatch[1]?.toUpperCase() ?? null };
  }

  const denyMatch = /^\/(?:deny|reject)(?:\s+#?([A-Za-z0-9_-]+))?$/i.exec(trimmed);
  if (denyMatch) {
    return { kind: "deny", shortCode: denyMatch[1]?.toUpperCase() ?? null };
  }

  return { kind: "message", text: trimmed };
}

import type { AgentId } from "@ollie/contracts";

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
 * Parses interactive TUI composer input into local view toggles, daemon commands,
 * or conversational prompts / mid-run live steering.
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

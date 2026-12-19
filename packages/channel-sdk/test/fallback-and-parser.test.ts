import assert from "node:assert/strict";
import test from "node:test";
import { parseInboundBotText, renderFallbackTextFrame } from "../src/index.ts";

test("Channel SDK Phase 2 extension port parses approval commands and renders fallback text", () => {
  assert.deepEqual(parseInboundBotText("允许 A104"), { kind: "approve", shortCode: "A104" });
  assert.deepEqual(parseInboundBotText("/deny #a104"), { kind: "deny", shortCode: "A104" });
  assert.deepEqual(parseInboundBotText("/agent codex"), { kind: "switch_agent", agentId: "codex" });

  const fallback = renderFallbackTextFrame({
    kind: "approval_prompt",
    turnId: "t_1",
    approvalId: "apr_1",
    shortCode: "A104",
    toolName: "bash",
    targetSummary: "git push",
    expiresAt: "2026-12-19T09:00:00Z",
    status: "pending",
  });
  assert.ok(fallback);
  assert.match(fallback, /待审批 #A104/);
});

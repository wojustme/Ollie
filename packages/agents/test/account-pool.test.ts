import assert from "node:assert/strict";
import test from "node:test";
import { BUILTIN_AGENT_MANIFESTS, ByosAccountPool } from "../src/index.ts";

test("ByosAccountPool preserves sticky account affinity and rotates on rate-limit cooldown", () => {
  assert.deepEqual(Object.keys(BUILTIN_AGENT_MANIFESTS).sort(), [
    "antigravity",
    "claude",
    "codex",
    "dsh",
    "traex",
  ]);

  const pool = new ByosAccountPool();
  pool.register({
    accountId: "claude_acc_1",
    agentId: "claude",
    label: "Personal Max 1",
    isolatedHomePath: "/tmp/ollie/accounts/claude/1",
    status: "healthy",
    cooldownUntil: null,
    priority: 10,
    updatedAt: "2026-12-19T08:00:00Z",
  });
  pool.register({
    accountId: "claude_acc_2",
    agentId: "claude",
    label: "Backup Max 2",
    isolatedHomePath: "/tmp/ollie/accounts/claude/2",
    status: "healthy",
    cooldownUntil: null,
    priority: 20,
    updatedAt: "2026-12-19T08:00:00Z",
  });

  // Sticky selection prefers claude_acc_2 even though claude_acc_1 has higher priority
  const sticky = pool.selectAccount("claude", "claude_acc_2", "2026-12-19T08:10:00Z");
  assert.equal(sticky?.accountId, "claude_acc_2");

  // Rate limit claude_acc_2 until 09:00 -> automatically rotates to claude_acc_1!
  pool.markRateLimited("claude_acc_2", "2026-12-19T09:00:00Z", "2026-12-19T08:15:00Z");
  const rotated = pool.selectAccount("claude", "claude_acc_2", "2026-12-19T08:20:00Z");
  assert.equal(rotated?.accountId, "claude_acc_1");

  // Once cooldown expires after 09:00, claude_acc_2 becomes eligible again
  const recovered = pool.selectAccount("claude", "claude_acc_2", "2026-12-19T09:05:00Z");
  assert.equal(recovered?.accountId, "claude_acc_2");
});

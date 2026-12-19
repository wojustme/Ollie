import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AgentAccountRecord } from "@ollie/contracts";
import { SqliteStateStore } from "../src/index.ts";

test("SqliteStateStore supports BYOS agent_accounts CRUD, filtering, and status updates", () => {
  const store = new SqliteStateStore(":memory:");
  try {
    const accB: AgentAccountRecord = {
      accountId: "codex_b",
      agentId: "codex",
      label: "Codex Backup",
      isolatedHomePath: "/tmp/ollie/accounts/codex/codex_b",
      status: "healthy",
      cooldownUntil: null,
      priority: 20,
      updatedAt: "2026-12-20T01:00:00.000Z",
    };
    const accA: AgentAccountRecord = {
      accountId: "codex_a",
      agentId: "codex",
      label: "Codex Primary",
      isolatedHomePath: "/tmp/ollie/accounts/codex/codex_a",
      status: "healthy",
      cooldownUntil: null,
      priority: 5,
      updatedAt: "2026-12-20T01:00:00.000Z",
    };
    const accClaude: AgentAccountRecord = {
      accountId: "claude_1",
      agentId: "claude",
      label: "Claude Max",
      isolatedHomePath: "/tmp/ollie/accounts/claude/claude_1",
      status: "healthy",
      cooldownUntil: null,
      priority: 10,
      updatedAt: "2026-12-20T01:00:00.000Z",
    };

    store.upsertAccount(accB);
    store.upsertAccount(accA);
    store.upsertAccount(accClaude);

    // Ordered by priority ASC, account_id ASC
    assert.deepEqual(
      store.listAccounts().map((a) => a.accountId),
      ["codex_a", "claude_1", "codex_b"],
    );
    assert.deepEqual(
      store.listAccounts("codex").map((a) => a.accountId),
      ["codex_a", "codex_b"],
    );
    assert.deepEqual(store.getAccount("claude_1"), accClaude);
    assert.equal(store.getAccount("nonexistent"), null);

    // Status update (429 cooldown)
    const cooled = store.updateAccountStatus(
      "codex_a",
      "cooldown",
      "2026-12-20T05:00:00.000Z",
      "2026-12-20T01:05:00.000Z",
    );
    assert.equal(cooled?.status, "cooldown");
    assert.equal(cooled?.cooldownUntil, "2026-12-20T05:00:00.000Z");
    assert.equal(store.getAccount("codex_a")?.status, "cooldown");
    assert.equal(
      store.updateAccountStatus("missing_id", "disabled", null),
      null,
    );

    // Delete account
    assert.equal(store.deleteAccount("codex_b"), true);
    assert.equal(store.deleteAccount("codex_b"), false);
    assert.deepEqual(
      store.listAccounts("codex").map((a) => a.accountId),
      ["codex_a"],
    );
  } finally {
    store.close();
  }
});

test("SqliteStateStore idempotently migrates legacy database missing agent_accounts table", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ollie-legacy-accounts-"));
  const dbPath = join(dir, "ollie.db");

  try {
    // Simulate a legacy DB created before agent_accounts existed
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (
        user_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        repo_root_path TEXT NOT NULL,
        worktree_policy TEXT NOT NULL,
        default_agent TEXT NOT NULL,
        default_model TEXT NOT NULL,
        approval_policy TEXT NOT NULL,
        system_prompt TEXT NOT NULL DEFAULT '',
        compaction_json TEXT NOT NULL,
        auto_claim_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.close();

    // First open applies migration and persists an account
    const store1 = new SqliteStateStore(dbPath);
    store1.upsertAccount({
      accountId: "acc_migrated",
      agentId: "codex",
      label: "Migrated Account",
      isolatedHomePath: "/tmp/migrated",
      status: "healthy",
      cooldownUntil: null,
      priority: 1,
      updatedAt: "2026-12-20T01:00:00.000Z",
    });
    store1.close();

    // Second open runs migration idempotently without data loss
    const store2 = new SqliteStateStore(dbPath);
    try {
      const reloaded = store2.getAccount("acc_migrated");
      assert.equal(reloaded?.label, "Migrated Account");
      assert.equal(reloaded?.priority, 1);
    } finally {
      store2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { OllieError, type AgentAccountRecord } from "@ollie/contracts";
import {
  decideAccountDelete,
  decideAccountRegister,
  decideAccountUpdate,
} from "../src/index.ts";

test("decideAccountRegister validates inputs, defaults priority/status, and rejects conflicts or path traversal", () => {
  const events = decideAccountRegister(
    null,
    {
      idempotencyKey: "k-reg-1",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-20T01:00:00.000Z",
      command: {
        type: "account.register",
        accountId: "codex_main",
        agentId: "codex",
        label: "  Primary Pro  ",
      },
    },
    "/home/user/.ollie/accounts/codex/codex_main",
  );

  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "account.registered");
  if (events[0]?.type === "account.registered") {
    assert.deepEqual(events[0].account, {
      accountId: "codex_main",
      agentId: "codex",
      label: "Primary Pro",
      isolatedHomePath: "/home/user/.ollie/accounts/codex/codex_main",
      status: "healthy",
      cooldownUntil: null,
      priority: 100,
      updatedAt: "2026-12-20T01:00:00.000Z",
    });
  }

  // Rejects duplicate registration with conflict
  const existing: AgentAccountRecord = {
    accountId: "codex_main",
    agentId: "codex",
    label: "Primary Pro",
    isolatedHomePath: "/home/user/.ollie/accounts/codex/codex_main",
    status: "healthy",
    cooldownUntil: null,
    priority: 100,
    updatedAt: "2026-12-20T01:00:00.000Z",
  };
  assert.throws(
    () =>
      decideAccountRegister(
        existing,
        {
          idempotencyKey: "k-reg-dup",
          actorUserId: "usr_local_owner",
          issuedAt: "2026-12-20T01:01:00.000Z",
          command: {
            type: "account.register",
            accountId: "codex_main",
            agentId: "codex",
            label: "Duplicate",
          },
        },
        "/tmp/dup",
      ),
    (err: unknown) => err instanceof OllieError && err.code === "conflict",
  );

  // Rejects path-traversal accountId and invalid priority
  assert.throws(
    () =>
      decideAccountRegister(
        null,
        {
          idempotencyKey: "k-reg-bad",
          actorUserId: "usr_local_owner",
          issuedAt: "2026-12-20T01:02:00.000Z",
          command: {
            type: "account.register",
            accountId: "../escape",
            agentId: "codex",
            label: "Evil",
          },
        },
        "/tmp/escape",
      ),
    (err: unknown) => err instanceof OllieError && err.code === "invalid_input",
  );

  assert.throws(
    () =>
      decideAccountRegister(
        null,
        {
          idempotencyKey: "k-reg-float",
          actorUserId: "usr_local_owner",
          issuedAt: "2026-12-20T01:02:00.000Z",
          command: {
            type: "account.register",
            accountId: "acc_1",
            agentId: "codex",
            label: "Float priority",
            priority: 1.5,
          },
        },
        "/tmp/acc_1",
      ),
    (err: unknown) => err instanceof OllieError && err.code === "invalid_input",
  );
});

test("decideAccountUpdate and decideAccountDelete enforce invariants and clear cooldown when re-enabled", () => {
  const existing: AgentAccountRecord = {
    accountId: "claude_1",
    agentId: "claude",
    label: "Claude Max",
    isolatedHomePath: "/tmp/ollie/accounts/claude/claude_1",
    status: "cooldown",
    cooldownUntil: "2026-12-20T05:00:00.000Z",
    priority: 10,
    updatedAt: "2026-12-20T01:00:00.000Z",
  };

  // Re-enabling to healthy automatically clears stale cooldownUntil
  const recoveredEvents = decideAccountUpdate(existing, {
    idempotencyKey: "k-upd-1",
    actorUserId: "usr_local_owner",
    issuedAt: "2026-12-20T01:10:00.000Z",
    command: {
      type: "account.update",
      accountId: "claude_1",
      status: "healthy",
      label: "Claude Max (Primary)",
      priority: 5,
    },
  });

  assert.equal(recoveredEvents.length, 1);
  assert.equal(recoveredEvents[0]?.type, "account.updated");
  if (recoveredEvents[0]?.type === "account.updated") {
    assert.equal(recoveredEvents[0].account.status, "healthy");
    assert.equal(recoveredEvents[0].account.cooldownUntil, null);
    assert.equal(recoveredEvents[0].account.label, "Claude Max (Primary)");
    assert.equal(recoveredEvents[0].account.priority, 5);
  }

  // Missing account throws not_found on update and delete
  assert.throws(
    () =>
      decideAccountUpdate(null, {
        idempotencyKey: "k-upd-missing",
        actorUserId: "usr_local_owner",
        issuedAt: "2026-12-20T01:11:00.000Z",
        command: { type: "account.update", accountId: "missing", status: "disabled" },
      }),
    (err: unknown) => err instanceof OllieError && err.code === "not_found",
  );

  assert.throws(
    () =>
      decideAccountDelete(null, {
        idempotencyKey: "k-del-missing",
        actorUserId: "usr_local_owner",
        issuedAt: "2026-12-20T01:11:00.000Z",
        command: { type: "account.delete", accountId: "missing" },
      }),
    (err: unknown) => err instanceof OllieError && err.code === "not_found",
  );

  const deletedEvents = decideAccountDelete(existing, {
    idempotencyKey: "k-del-1",
    actorUserId: "usr_local_owner",
    issuedAt: "2026-12-20T01:12:00.000Z",
    command: { type: "account.delete", accountId: "claude_1" },
  });
  assert.deepEqual(deletedEvents, [{ type: "account.deleted", accountId: "claude_1" }]);
});

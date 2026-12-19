import assert from "node:assert/strict";
import test from "node:test";
import type { AgentAccountRecord, DomainEvent, EventEnvelope } from "@ollie/contracts";
import {
  buildDeleteAccountCommand,
  buildRegisterAccountCommand,
  buildUpdateAccountCommand,
  OllieClientSyncStore,
} from "../src/index.ts";

function makeEnvelope(
  seq: number,
  event: DomainEvent,
  createdAt = "2026-12-20T02:00:00.000Z",
): EventEnvelope {
  return {
    seq,
    eventId: `evt_acc_${seq}`,
    streamScope: "account:test",
    actorId: "usr_local_owner",
    causationKey: `cmd_${seq}`,
    createdAt,
    event,
  };
}

test("Client account command builders construct typed account.register / update / delete envelopes", () => {
  const reg = buildRegisterAccountCommand({
    idempotencyKey: "k-reg",
    accountId: "codex_1",
    agentId: "codex",
    label: "Personal Pro",
    priority: 10,
    now: "2026-12-20T02:00:00.000Z",
  });
  assert.deepEqual(reg, {
    idempotencyKey: "k-reg",
    actorUserId: "",
    issuedAt: "2026-12-20T02:00:00.000Z",
    command: {
      type: "account.register",
      accountId: "codex_1",
      agentId: "codex",
      label: "Personal Pro",
      priority: 10,
    },
  });

  const upd = buildUpdateAccountCommand({
    idempotencyKey: "k-upd",
    accountId: "codex_1",
    status: "disabled",
    cooldownUntil: null,
    now: "2026-12-20T02:01:00.000Z",
  });
  assert.deepEqual(upd.command, {
    type: "account.update",
    accountId: "codex_1",
    status: "disabled",
    cooldownUntil: null,
  });

  const del = buildDeleteAccountCommand({
    idempotencyKey: "k-del",
    accountId: "codex_1",
    now: "2026-12-20T02:02:00.000Z",
  });
  assert.deepEqual(del.command, {
    type: "account.delete",
    accountId: "codex_1",
  });
});

test("OllieClientSyncStore hydrates accounts from bootstrap and reduces account.* events idempotently", () => {
  const store = new OllieClientSyncStore("web");
  let notifications = 0;
  store.subscribe(() => {
    notifications += 1;
  });

  const acc1: AgentAccountRecord = {
    accountId: "acc_1",
    agentId: "codex",
    label: "Codex #1",
    isolatedHomePath: "/tmp/ollie/accounts/codex/acc_1",
    status: "healthy",
    cooldownUntil: null,
    priority: 10,
    updatedAt: "2026-12-20T02:00:00.000Z",
  };
  const acc2: AgentAccountRecord = {
    accountId: "acc_2",
    agentId: "claude",
    label: "Claude #1",
    isolatedHomePath: "/tmp/ollie/accounts/claude/acc_2",
    status: "healthy",
    cooldownUntil: null,
    priority: 20,
    updatedAt: "2026-12-20T02:00:00.000Z",
  };

  // Bootstrap with accounts
  store.applyBootstrap({
    currentSeq: 10,
    projects: [],
    recentThreads: [],
    pendingApprovals: [],
    bots: [],
    accounts: [acc1],
  });
  assert.equal(store.accounts.size, 1);
  assert.equal(store.accounts.get("acc_1")?.label, "Codex #1");

  // Backward-compatible bootstrap without accounts field does not throw
  store.applyBootstrap({
    currentSeq: 10,
    projects: [],
    recentThreads: [],
    pendingApprovals: [],
    bots: [],
  });
  assert.equal(store.accounts.size, 1);

  // account.registered event
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(11, { type: "account.registered", account: acc2 }),
  });
  assert.equal(store.accounts.size, 2);
  assert.equal(store.accounts.get("acc_2")?.agentId, "claude");

  // account.updated event (cooldown status)
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(12, {
      type: "account.updated",
      account: {
        ...acc1,
        status: "cooldown",
        cooldownUntil: "2026-12-20T03:00:00.000Z",
        updatedAt: "2026-12-20T02:05:00.000Z",
      },
    }),
  });
  assert.equal(store.accounts.get("acc_1")?.status, "cooldown");
  assert.equal(store.accounts.get("acc_1")?.cooldownUntil, "2026-12-20T03:00:00.000Z");

  // Duplicate seq <= cursorSeq is ignored
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(12, {
      type: "account.updated",
      account: { ...acc1, status: "disabled" },
    }),
  });
  assert.equal(store.accounts.get("acc_1")?.status, "cooldown");

  // account.deleted event
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(13, { type: "account.deleted", accountId: "acc_2" }),
  });
  assert.equal(store.accounts.has("acc_2"), false);
  assert.equal(store.accounts.size, 1);

  // applyAccountsList replaces map cleanly
  store.applyAccountsList([acc2]);
  assert.deepEqual([...store.accounts.keys()], ["acc_2"]);
  assert.ok(notifications >= 5);

  // Store-level command builder delegates work
  const built = store.buildRegisterAccountCommand({
    idempotencyKey: "store-k1",
    accountId: "acc_3",
    agentId: "traex",
    label: "Traex Team",
  });
  assert.equal(built.command.type, "account.register");
  assert.equal(built.command.accountId, "acc_3");
});

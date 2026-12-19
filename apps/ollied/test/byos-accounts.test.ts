import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentDriver } from "@ollie/agent-sdk";
import { BUILTIN_AGENT_MANIFESTS } from "@ollie/agents";
import type {
  AgentAccountRecord,
  RpcClientFrame,
  RpcServerFrame,
  WorkbenchBootstrapView,
} from "@ollie/contracts";
import { OllieClientSyncStore } from "../../../packages/client/src/index.ts";
import { OllieDaemon } from "../src/index.ts";

function sendRpcSync(daemon: OllieDaemon, frame: RpcClientFrame): RpcServerFrame {
  let response: RpcServerFrame | null = null;
  daemon.handleRpcFrame(frame, (srv) => {
    response = srv;
  });
  assert.ok(response, `Expected synchronous RPC response for ${frame.type}`);
  return response;
}

test("OllieDaemon handles BYOS account RPC CRUD, auto-creates isolated HOME dirs, and persists across restart", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-byos-daemon-"));
  const homeDir = join(workDir, "ollie-home");
  const dbPath = join(workDir, "ollie.db");

  const daemon1 = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });
  const syncStore = new OllieClientSyncStore("web");
  daemon1.subscribe((envelope) => syncStore.applyServerFrame({ type: "evt", envelope }));

  try {
    // 1. Register account with omitted isolatedHomePath -> auto-creates <homeDir>/accounts/codex/codex_p1
    const regRes1 = sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "reg-1",
      envelope: {
        idempotencyKey: "idem-reg-1",
        actorUserId: "",
        issuedAt: "2026-12-20T03:00:00.000Z",
        command: {
          type: "account.register",
          accountId: "codex_p1",
          agentId: "codex",
          label: "Codex Personal #1",
          priority: 10,
        },
      },
    });
    assert.equal(regRes1.type, "res");
    assert.equal(regRes1.ok, true);

    const expectedAutoDir = join(homeDir, "accounts", "codex", "codex_p1");
    assert.equal(existsSync(expectedAutoDir), true);
    assert.equal(statSync(expectedAutoDir).isDirectory(), true);

    // 2. Register second account with explicit isolatedHomePath
    const explicitPath = join(workDir, "custom-claude-home");
    const regRes2 = sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "reg-2",
      envelope: {
        idempotencyKey: "idem-reg-2",
        actorUserId: "",
        issuedAt: "2026-12-20T03:00:05.000Z",
        command: {
          type: "account.register",
          accountId: "claude_p1",
          agentId: "claude",
          label: "Claude Max #1",
          isolatedHomePath: explicitPath,
          priority: 5,
        },
      },
    });
    assert.equal(regRes2.type, "res");
    assert.equal(regRes2.ok, true);
    // Explicit path is NOT auto-created when provided
    assert.equal(existsSync(explicitPath), false);

    // 3. Rejects path-traversal accountId without creating directories
    const badRes = sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "reg-bad",
      envelope: {
        idempotencyKey: "idem-reg-bad",
        actorUserId: "",
        issuedAt: "2026-12-20T03:00:06.000Z",
        command: {
          type: "account.register",
          accountId: "../pwn",
          agentId: "codex",
          label: "Bad",
        },
      },
    });
    assert.equal(badRes.type, "res");
    assert.equal(badRes.ok, false);
    if (badRes.type === "res" && !badRes.ok) {
      assert.equal(badRes.error.code, "invalid_input");
    }

    // 4. Query accounts.list and workbench.bootstrap
    const listAll = sendRpcSync(daemon1, {
      type: "qry",
      requestId: "qry-all",
      query: { type: "accounts.list" },
    });
    assert.equal(listAll.type, "res");
    assert.equal(listAll.ok, true);
    if (listAll.type === "res" && listAll.ok) {
      const accounts = listAll.data as AgentAccountRecord[];
      assert.deepEqual(
        accounts.map((a) => a.accountId),
        ["claude_p1", "codex_p1"],
      );
      assert.equal(accounts[1]?.isolatedHomePath, expectedAutoDir);
    }

    const listCodex = sendRpcSync(daemon1, {
      type: "qry",
      requestId: "qry-codex",
      query: { type: "accounts.list", agentId: "codex" },
    });
    assert.equal(listCodex.type, "res");
    assert.equal(listCodex.ok, true);
    if (listCodex.type === "res" && listCodex.ok) {
      assert.deepEqual(
        (listCodex.data as AgentAccountRecord[]).map((a) => a.accountId),
        ["codex_p1"],
      );
    }

    const bootRes = sendRpcSync(daemon1, {
      type: "qry",
      requestId: "qry-boot",
      query: { type: "workbench.bootstrap" },
    });
    assert.equal(bootRes.type, "res");
    assert.equal(bootRes.ok, true);
    if (bootRes.type === "res" && bootRes.ok) {
      const boot = bootRes.data as WorkbenchBootstrapView;
      assert.equal(boot.accounts?.length, 2);
    }

    // Client sync store received live account.registered broadcasts
    assert.equal(syncStore.accounts.size, 2);

    // 5. Update account to disabled -> pool skips disabled account
    const updRes = sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "upd-1",
      envelope: {
        idempotencyKey: "idem-upd-1",
        actorUserId: "",
        issuedAt: "2026-12-20T03:01:00.000Z",
        command: {
          type: "account.update",
          accountId: "claude_p1",
          status: "disabled",
        },
      },
    });
    assert.equal(updRes.type, "res");
    assert.equal(updRes.ok, true);
    assert.equal(daemon1.accountPool.selectAccount("claude", null), null);
    assert.equal(syncStore.accounts.get("claude_p1")?.status, "disabled");

    // 6. Restart daemon on same SQLite DB -> accounts and pool hydrate cleanly!
    daemon1.close();
    const daemon2 = new OllieDaemon({
      mode: "local_solo",
      databasePath: dbPath,
      homeDir,
      autoStartReactor: false,
    });
    try {
      assert.equal(daemon2.accountPool.selectAccount("codex", null)?.accountId, "codex_p1");
      assert.equal(daemon2.accountPool.selectAccount("claude", null), null);
      assert.equal(daemon2.store.listAccounts().length, 2);

      // Delete claude_p1 on restarted daemon
      const delRes = sendRpcSync(daemon2, {
        type: "cmd",
        requestId: "del-1",
        envelope: {
          idempotencyKey: "idem-del-1",
          actorUserId: "",
          issuedAt: "2026-12-20T03:02:00.000Z",
          command: { type: "account.delete", accountId: "claude_p1" },
        },
      });
      assert.equal(delRes.type, "res");
      assert.equal(delRes.ok, true);
      assert.equal(daemon2.accountPool.get("claude_p1"), null);
      assert.equal(daemon2.store.getAccount("claude_p1"), null);
    } finally {
      daemon2.close();
    }
  } finally {
    daemon1.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("AgentRunReactor persists 429 rate-limit cooldown to SQLite, broadcasts update, rotates account, and preserves cooldown across restart", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-byos-429-"));
  const homeDir = join(workDir, "ollie-home");
  const dbPath = join(workDir, "ollie.db");
  const futureResetIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  const daemon1 = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });

  const usedAccounts: string[] = [];
  const sessionAccountMap = new Map<string, string>();
  const stubDriver: AgentDriver = {
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    async probe() {
      return { installedPath: "/mock/codex", version: "1.0.0" };
    },
    async ensureSession(_existing, opts) {
      const accId = opts.account?.accountId ?? "none";
      const ref = `sess_${accId}_${usedAccounts.length}`;
      sessionAccountMap.set(ref, accId);
      return ref;
    },
    async runTurn(sessionRef) {
      const accId = sessionAccountMap.get(sessionRef) ?? "none";
      usedAccounts.push(accId);
      if (accId === "codex_primary") {
        return {
          status: "rate_limited",
          answerText: "",
          rateLimitResetAt: futureResetIso,
          failureReason: "429 usage limit reached",
        };
      }
      return {
        status: "completed",
        answerText: `Completed via ${accId}`,
      };
    },
    async abort() {},
  };
  daemon1.registerDriver(stubDriver);

  const webStore = new OllieClientSyncStore("web");
  daemon1.subscribe((envelope) => webStore.applyServerFrame({ type: "evt", envelope }));

  try {
    // Register primary (priority 10) and backup (priority 20)
    sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "r1",
      envelope: {
        idempotencyKey: "k-r1",
        actorUserId: "",
        issuedAt: "2026-12-20T04:00:00.000Z",
        command: {
          type: "account.register",
          accountId: "codex_primary",
          agentId: "codex",
          label: "Codex Primary",
          priority: 10,
        },
      },
    });
    sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "r2",
      envelope: {
        idempotencyKey: "k-r2",
        actorUserId: "",
        issuedAt: "2026-12-20T04:00:01.000Z",
        command: {
          type: "account.register",
          accountId: "codex_backup",
          agentId: "codex",
          label: "Codex Backup",
          priority: 20,
        },
      },
    });

    // Create scratch thread & submit turn
    sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "th1",
      envelope: {
        idempotencyKey: "k-th1",
        actorUserId: "",
        issuedAt: "2026-12-20T04:00:02.000Z",
        command: {
          type: "thread.create",
          threadId: "th_rate",
          projectId: null,
          title: "Rate limit rotation test",
          sourceSurface: "web",
          preferredAgent: "codex",
          preferredModel: "default",
        },
      },
    });
    sendRpcSync(daemon1, {
      type: "cmd",
      requestId: "turn1",
      envelope: {
        idempotencyKey: "k-turn1",
        actorUserId: "",
        issuedAt: "2026-12-20T04:00:03.000Z",
        command: {
          type: "turn.submit",
          turnId: "turn_rate_1",
          threadId: "th_rate",
          promptText: "Trigger 429 and rotate",
        },
      },
    });

    await daemon1.pumpReactor();
    await daemon1.waitForIdle();

    // Verify rotation occurred and turn completed via backup
    assert.deepEqual(usedAccounts, ["codex_primary", "codex_backup"]);
    const turn = webStore.turnsByThread.get("th_rate")?.[0];
    assert.equal(turn?.state, "completed");
    assert.equal(turn?.answerText, "Completed via codex_backup");

    // Verify cooldown was persisted to SQLite AND pushed to connected client store
    const persistedPrimary = daemon1.store.getAccount("codex_primary");
    assert.equal(persistedPrimary?.status, "cooldown");
    assert.equal(persistedPrimary?.cooldownUntil, futureResetIso);
    assert.equal(webStore.accounts.get("codex_primary")?.status, "cooldown");
    assert.equal(webStore.accounts.get("codex_primary")?.cooldownUntil, futureResetIso);

    // Restart daemon and verify cooldown persists in SQLite & hydrated ByosAccountPool!
    daemon1.close();
    const daemon2 = new OllieDaemon({
      mode: "local_solo",
      databasePath: dbPath,
      homeDir,
      autoStartReactor: false,
    });
    try {
      const hydratedPrimary = daemon2.accountPool.get("codex_primary");
      assert.equal(hydratedPrimary?.status, "cooldown");
      assert.equal(hydratedPrimary?.cooldownUntil, futureResetIso);
      // Even with sticky preference for codex_primary, pool skips it and selects codex_backup
      const selected = daemon2.accountPool.selectAccount("codex", "codex_primary");
      assert.equal(selected?.accountId, "codex_backup");
    } finally {
      daemon2.close();
    }
  } finally {
    daemon1.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

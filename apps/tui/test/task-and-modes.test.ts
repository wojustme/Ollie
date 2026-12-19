import assert from "node:assert/strict";
import test from "node:test";
import {
  parseOllieCliArgs,
  parseTuiComposerInput,
  runAccountsCliCommand,
  runTaskCliCommand,
} from "../src/index.ts";

test("parseTuiComposerInput parses unified mode, plan, execute, allowlist, worktree, approve --remember, deny reason, and answer", () => {
  assert.deepEqual(parseTuiComposerInput("/mode accept_edits"), {
    kind: "switch_mode",
    mode: "accept_edits",
  });
  assert.deepEqual(parseTuiComposerInput("/mode acceptEdits"), {
    kind: "switch_mode",
    mode: "accept_edits",
  });
  assert.deepEqual(parseTuiComposerInput("/plan design the auth layer"), {
    kind: "plan",
    prompt: "design the auth layer",
  });
  assert.deepEqual(parseTuiComposerInput("/execute"), { kind: "execute_plan" });
  assert.deepEqual(parseTuiComposerInput("/allowlist add shell:pnpm test"), {
    kind: "allowlist",
    op: "add",
    pattern: "shell:pnpm test",
  });
  assert.deepEqual(parseTuiComposerInput("/worktree commit feat: ship v2"), {
    kind: "worktree",
    action: "commit",
    message: "feat: ship v2",
  });
  assert.deepEqual(parseTuiComposerInput("/worktree merge squash"), {
    kind: "worktree",
    action: "merge",
    strategy: "squash",
  });
  assert.deepEqual(parseTuiComposerInput("/approve A102 --remember"), {
    kind: "approve",
    shortCode: "A102",
    rememberForSession: true,
  });
  assert.deepEqual(parseTuiComposerInput("/deny A102 do not touch prod"), {
    kind: "deny",
    shortCode: "A102",
    reason: "do not touch prod",
  });
  assert.deepEqual(parseTuiComposerInput("/answer Use PostgreSQL"), {
    kind: "answer_question",
    text: "Use PostgreSQL",
  });
});

test("parseOllieCliArgs & CLI runners handle `ollie accounts probe` and `ollie task spawn|list|status|cancel`", async () => {
  const probeRoute = parseOllieCliArgs(["accounts", "probe", "acc_1", "--json"]);
  assert.equal(probeRoute.mode, "accounts");
  assert.equal(probeRoute.action, "probe");
  assert.equal(probeRoute.accountId, "acc_1");
  assert.equal(probeRoute.json, true);

  let probeOut = "";
  const probeExit = await runAccountsCliCommand(probeRoute, {
    stdout: (c) => {
      probeOut += c;
    },
    client: {
      async sendQuery(q) {
        assert.deepEqual(q, { type: "account.probe", accountId: "acc_1" });
        return [
          {
            accountId: "acc_1",
            agentId: "codex",
            status: "healthy",
            authenticated: true,
            detail: "Local credential file found (auth.json)",
            checkedAt: "2026-12-20T00:00:00Z",
          },
        ] as never;
      },
      async sendCommand() {
        return {};
      },
    },
  });
  assert.equal(probeExit, 0);
  assert.ok(probeOut.includes('"authenticated": true'));

  const spawnRoute = parseOllieCliArgs([
    "task",
    "spawn",
    "--agent",
    "claude",
    "--mode",
    "accept_edits",
    "--json",
    "Fix",
    "lint",
    "errors",
  ]);
  assert.equal(spawnRoute.mode, "task");
  assert.equal(spawnRoute.action, "spawn");
  assert.equal(spawnRoute.agentId, "claude");
  assert.equal(spawnRoute.execMode, "accept_edits");
  assert.equal(spawnRoute.prompt, "Fix lint errors");

  const sentCommands: string[] = [];
  let spawnOut = "";
  const spawnExit = await runTaskCliCommand(spawnRoute, {
    stdout: (c) => {
      spawnOut += c;
    },
    client: {
      async sendQuery() {
        return {
          currentSeq: 1,
          projects: [],
          recentThreads: [],
          pendingApprovals: [],
          bots: [],
        } as never;
      },
      async sendCommand(env) {
        sentCommands.push(env.command.type);
        return {};
      },
    },
  });
  assert.equal(spawnExit, 0);
  assert.deepEqual(sentCommands, ["thread.create", "turn.submit"]);
  assert.ok(spawnOut.includes('"mode": "accept_edits"'));
});

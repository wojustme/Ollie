import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentAccountRecord, RpcClientFrame, RpcServerFrame } from "@ollie/contracts";
import { OllieDaemon } from "../../ollied/src/index.ts";
import {
  buildAccountLoginCommandSpec,
  buildWebLaunchUrl,
  computeComposerTabCompletion,
  parseOllieCliArgs,
  parseTuiComposerInput,
  runAccountsCliCommand,
  TuiWorkbenchSession,
  type TuiRpcConnection,
} from "../src/index.ts";

function createLoopbackTuiConnection(daemon: OllieDaemon): TuiRpcConnection {
  const listeners = new Set<(frame: RpcServerFrame) => void>();
  const unsubDaemon = daemon.subscribe((envelope) => {
    for (const listener of listeners) {
      listener({ type: "evt", envelope });
    }
  });
  return {
    send(frame: RpcClientFrame) {
      daemon.handleRpcFrame(frame, (serverFrame) => {
        for (const listener of listeners) {
          listener(serverFrame);
        }
      });
    },
    onFrame(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
        if (listeners.size === 0) unsubDaemon();
      };
    },
  };
}

test("parseOllieCliArgs supports ollie run, web --thread, logs -f, and accounts login/probe", () => {
  const runRoute = parseOllieCliArgs(
    ["run", "review", "this", "diff", "--agent", "claude", "--model", "sonnet", "--json", "--dir", "./sub"],
    "/repo",
  );
  assert.equal(runRoute.mode, "run");
  if (runRoute.mode === "run") {
    assert.equal(runRoute.prompt, "review this diff");
    assert.equal(runRoute.agentOverride, "claude");
    assert.equal(runRoute.modelOverride, "sonnet");
    assert.equal(runRoute.json, true);
    assert.equal(runRoute.projectDir, "/repo/sub");
  }

  const webRoute = parseOllieCliArgs(["web", ".", "--thread", "th_42", "--port", "4001"], "/repo");
  assert.equal(webRoute.mode, "web");
  if (webRoute.mode === "web") {
    assert.equal(webRoute.threadId, "th_42");
    assert.equal(webRoute.port, 4001);
  }

  const logsFollow = parseOllieCliArgs(["logs", "-f"]);
  assert.equal(logsFollow.mode, "daemon");
  if (logsFollow.mode === "daemon") {
    assert.equal(logsFollow.action, "logs");
    assert.equal(logsFollow.follow, true);
  }

  const loginRoute = parseOllieCliArgs(["accounts", "login", "acc_claude_1"]);
  assert.equal(loginRoute.mode, "accounts");
  if (loginRoute.mode === "accounts") {
    assert.equal(loginRoute.action, "login");
    assert.equal(loginRoute.accountId, "acc_claude_1");
  }

  const probeRoute = parseOllieCliArgs(["accounts", "probe", "--json"]);
  assert.equal(probeRoute.mode, "accounts");
  if (probeRoute.mode === "accounts") {
    assert.equal(probeRoute.action, "probe");
    assert.equal(probeRoute.json, true);
  }
});

test("buildWebLaunchUrl builds secure fragment handoff URLs with token and thread deep-link", () => {
  assert.equal(
    buildWebLaunchUrl("http://127.0.0.1:41234/", { token: "tok_abc", threadId: "th_99" }),
    "http://127.0.0.1:41234/#token=tok_abc&thread=th_99",
  );
  assert.equal(
    buildWebLaunchUrl("http://127.0.0.1:3410", { token: null, threadId: "th_99" }),
    "http://127.0.0.1:3410/#thread=th_99",
  );
  assert.equal(buildWebLaunchUrl("http://127.0.0.1:3410"), "http://127.0.0.1:3410/");
});

test("parseTuiComposerInput and TuiWorkbenchSession support full parity slash commands, per-turn /diff, /stop, /mode, /allowlist, and thinking/tool snapshot rendering", () => {
  assert.deepEqual(parseTuiComposerInput("/stop"), { kind: "cancel_turn" });
  assert.deepEqual(parseTuiComposerInput("/mode plan"), { kind: "switch_mode", mode: "plan" });
  assert.deepEqual(parseTuiComposerInput("/rename Refactored Auth"), {
    kind: "rename_thread",
    title: "Refactored Auth",
  });
  assert.deepEqual(parseTuiComposerInput("/approve A104 --remember"), {
    kind: "approve",
    shortCode: "A104",
    rememberForSession: true,
  });
  assert.deepEqual(parseTuiComposerInput("/commit feat: ship it"), {
    kind: "worktree_commit",
    message: "feat: ship it",
  });
  assert.deepEqual(parseTuiComposerInput("/merge squash"), {
    kind: "worktree_merge",
    strategy: "squash",
  });
  assert.deepEqual(parseTuiComposerInput("/attach ./diagram.png"), {
    kind: "attach_file",
    filePath: "./diagram.png",
  });

  const daemon = new OllieDaemon({ mode: "local_solo", databasePath: ":memory:" });
  try {
    const tui = new TuiWorkbenchSession();
    tui.attach(createLoopbackTuiConnection(daemon));

    tui.submitComposerLine("/new Parity Check", "2026-12-20T01:10:00Z");
    const threadId = tui.store.activeThreadId!;
    tui.submitComposerLine("/mode plan", "2026-12-20T01:10:01Z");
    assert.equal(tui.store.threads.get(threadId)?.preferredAgentMode, "plan");

    tui.submitComposerLine("/rename Updated Parity Title", "2026-12-20T01:10:02Z");
    assert.equal(tui.store.threads.get(threadId)?.title, "Updated Parity Title");

    tui.submitComposerLine("/diff 2", "2026-12-20T01:10:03Z");
    assert.equal(tui.viewportMode, "diff");
    assert.equal(tui.diffTurnSeq, 2);

    tui.submitComposerLine("/allowlist add bash:pnpm test*", "2026-12-20T01:10:04Z");
    assert.deepEqual(tui.store.threads.get(threadId)?.approvalAllowlist, ["bash:pnpm test*"]);

    // Submit turn & stream thinking + tool activity -> verify renderSnapshot includes both
    tui.submitComposerLine("Check status", "2026-12-20T01:10:05Z");
    const turnId = tui.store.turnsByThread.get(threadId)![0]!.turnId;
    tui.store.applyServerFrame({
      type: "evt",
      envelope: {
        seq: tui.store.lastSeenSeq + 1,
        eventId: "ev_think",
        streamScope: `thread:${threadId}`,
        actorId: "usr_local_owner",
        causationKey: "test",
        createdAt: "2026-12-20T01:10:06Z",
        event: {
          type: "turn.thinking_delta",
          threadId,
          turnId,
          deltaText: "Inspecting auth middleware",
        },
      },
    });
    tui.store.applyServerFrame({
      type: "evt",
      envelope: {
        seq: tui.store.lastSeenSeq + 1,
        eventId: "ev_tool",
        streamScope: `thread:${threadId}`,
        actorId: "usr_local_owner",
        causationKey: "test",
        createdAt: "2026-12-20T01:10:07Z",
        event: {
          type: "turn.tool_activity",
          threadId,
          turnId,
          activity: {
            callId: "c1",
            toolName: "read",
            status: "completed",
            summary: "src/auth.ts",
            startedAt: "2026-12-20T01:10:06Z",
            finishedAt: "2026-12-20T01:10:07Z",
          },
        },
      },
    });

    const snap = tui.renderSnapshot();
    assert.match(snap, /read: src\/auth\.ts/);
    assert.match(snap, /Inspecting auth middleware/);
  } finally {
    daemon.close();
  }
});

test("computeComposerTabCompletion completes slash commands and @file references", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ollie-tui-comp-"));
  try {
    writeFileSync(join(tmp, "readme.md"), "# hi\n", "utf8");
    const slashComp = computeComposerTabCompletion("/roll", tmp);
    assert.equal(slashComp?.completed, "/rollback");

    const fileComp = computeComposerTabCompletion("please inspect @read", tmp);
    assert.equal(fileComp?.completed, "please inspect @readme.md ");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runAccountsCliCommand supports login with isolated env and probe output", async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "ollie-acc-login-"));
  try {
    const mockAccount: AgentAccountRecord = {
      accountId: "acc_claude_work",
      agentId: "claude",
      label: "Claude Work",
      isolatedHomePath: tmpHome,
      status: "auth_expired",
      cooldownUntil: null,
      priority: 10,
      updatedAt: "2026-12-20T00:00:00Z",
    };

    const spec = buildAccountLoginCommandSpec(mockAccount);
    assert.equal(spec.command, "claude");
    assert.equal(spec.env.HOME, tmpHome);
    assert.equal(spec.env.CLAUDE_CONFIG_DIR, join(tmpHome, ".claude"));

    let updatedToHealthy = false;
    let spawnedCmd = "";
    const out: string[] = [];

    const code = await runAccountsCliCommand(
      {
        mode: "accounts",
        action: "login",
        agentId: null,
        accountId: "acc_claude_work",
        label: null,
        homePath: null,
        priority: null,
        status: null,
        serverUrl: null,
        json: false,
      },
      {
        client: {
          async sendQuery() {
            return [mockAccount];
          },
          async sendCommand(env) {
            if (env.command.type === "account.update" && env.command.status === "healthy") {
              updatedToHealthy = true;
            }
          },
        },
        stdout: (s) => out.push(s),
        spawnLogin: async (s) => {
          spawnedCmd = s.command;
          return 0;
        },
      },
    );

    assert.equal(code, 0);
    assert.equal(spawnedCmd, "claude");
    assert.equal(updatedToHealthy, true);
    assert.match(out.join(""), /Launching isolated login/);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

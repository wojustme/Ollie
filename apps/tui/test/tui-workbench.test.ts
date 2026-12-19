import assert from "node:assert/strict";
import test from "node:test";
import { OllieClientSyncStore } from "@ollie/client";
import type { RpcClientFrame, RpcServerFrame } from "@ollie/contracts";
import { OllieDaemon } from "../../ollied/src/index.ts";
import {
  parseOllieCliArgs,
  probeInstalledAgents,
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
        if (listeners.size === 0) {
          unsubDaemon();
        }
      };
    },
  };
}

test("parseOllieCliArgs defaults bare `ollie` to interactive TUI and routes web/daemon/doctor subcommands", () => {
  const tuiDefault = parseOllieCliArgs([], "/workspace/demo");
  assert.equal(tuiDefault.mode, "tui");
  if (tuiDefault.mode === "tui") {
    assert.equal(tuiDefault.projectDir, "/workspace/demo");
  }

  const tuiFlags = parseOllieCliArgs(["./pkg", "--agent", "codex", "--thread", "th_9"], "/workspace");
  assert.equal(tuiFlags.mode, "tui");
  if (tuiFlags.mode === "tui") {
    assert.equal(tuiFlags.projectDir, "/workspace/pkg");
    assert.equal(tuiFlags.agentOverride, "codex");
    assert.equal(tuiFlags.threadId, "th_9");
  }

  const webRoute = parseOllieCliArgs(["web", ".", "--port", "3555"], "/workspace/demo");
  assert.equal(webRoute.mode, "web");
  if (webRoute.mode === "web") {
    assert.equal(webRoute.port, 3555);
  }

  const daemonRoute = parseOllieCliArgs(["start", "--foreground"]);
  assert.equal(daemonRoute.mode, "daemon");
  if (daemonRoute.mode === "daemon") {
    assert.equal(daemonRoute.action, "start");
    assert.equal(daemonRoute.foreground, true);
  }

  assert.equal(parseOllieCliArgs(["doctor"]).mode, "doctor");
});

test("TuiWorkbenchSession supports hot agent switch, [Y] approval hotkey, Web co-sync, and tmux-style detach/re-attach", async () => {
  const daemon = new OllieDaemon({ mode: "local_solo", databasePath: ":memory:" });
  const webStore = new OllieClientSyncStore("web");
  daemon.subscribe((envelope) => webStore.applyServerFrame({ type: "evt", envelope }));

  try {
    // Seed a local project
    daemon.handleRpcFrame(
      {
        type: "cmd",
        requestId: "seed-prj",
        envelope: {
          idempotencyKey: "idem-seed-prj",
          actorUserId: "",
          issuedAt: "2026-12-19T09:00:00Z",
          command: {
            type: "project.create",
            projectId: "prj_core",
            slug: "payment-core",
            name: "Payment Core",
            repoRootPath: "/tmp/payment-core",
            worktreePolicy: "isolated_worktree",
            defaultAgent: "claude",
            defaultModel: "sonnet",
          },
        },
      },
      () => {},
    );

    const tui = new TuiWorkbenchSession();
    tui.attach(createLoopbackTuiConnection(daemon));

    // 1. Create thread & submit prompt from TUI
    tui.submitComposerLine("/new Fix token race", "2026-12-19T09:01:00Z");
    const activeThreadId = tui.store.activeThreadId;
    assert.ok(activeThreadId);

    tui.submitComposerLine("Check refresh mutex logic", "2026-12-19T09:01:05Z");
    assert.equal(tui.store.turnsByThread.get(activeThreadId)?.length, 1);
    // Web surface sees the exact same TUI-created thread & turn in real time!
    assert.equal(webStore.threads.get(activeThreadId)?.sourceSurface, "tui");

    // 2. Mid-conversation hot agent switch (`/agent codex o3`)
    tui.submitComposerLine("/agent codex o3", "2026-12-19T09:01:10Z");
    assert.equal(tui.store.threads.get(activeThreadId)?.preferredAgent, "codex");
    assert.equal(webStore.threads.get(activeThreadId)?.preferredAgent, "codex");

    // 3. Approval prompt arrives -> TUI renders inline banner & approves via single-key `y`
    const firstTurnId = tui.store.turnsByThread.get(activeThreadId)![0]!.turnId;
    daemon.handleRpcFrame(
      {
        type: "cmd",
        requestId: "req-apr",
        envelope: {
          idempotencyKey: "idem-apr-205",
          actorUserId: "",
          issuedAt: "2026-12-19T09:01:15Z",
          command: {
            type: "turn.request_approval",
            approvalId: "apr_205",
            shortCode: "A205",
            threadId: activeThreadId,
            turnId: firstTurnId,
            toolName: "bash",
            targetSummary: "pnpm test --filter auth",
            riskDetail: {},
            expiresAt: "2026-12-19T09:06:15Z",
          },
        },
      },
      () => {},
    );

    const frameWithApproval = tui.renderSnapshot();
    assert.match(frameWithApproval, /待审批 #A205/);
    assert.equal(tui.handleApprovalHotkey("y", "2026-12-19T09:01:20Z"), true);
    assert.equal(tui.getActiveThreadPendingApproval(), null);
    assert.equal(webStore.pendingApprovals.size, 0);

    // 4. Detach TUI (`/detach`), emit a background turn while detached, then re-attach and verify cursor catch-up!
    const seqBeforeDetach = tui.store.lastSeenSeq;
    tui.submitComposerLine("/detach");
    assert.equal(tui.attached, false);

    daemon.handleRpcFrame(
      {
        type: "cmd",
        requestId: "bg-turn",
        envelope: {
          idempotencyKey: "idem-bg-turn-2",
          actorUserId: "",
          issuedAt: "2026-12-19T09:02:00Z",
          command: {
            type: "turn.submit",
            turnId: "turn_bg_2",
            threadId: activeThreadId,
            promptText: "Follow-up submitted from Web while TUI was detached",
          },
        },
      },
      () => {},
    );
    assert.equal(tui.store.lastSeenSeq, seqBeforeDetach);

    // Re-attach TUI -> immediately catches up missed event!
    tui.attach(createLoopbackTuiConnection(daemon));
    assert.ok(tui.store.lastSeenSeq > seqBeforeDetach);
    assert.equal(tui.store.turnsByThread.get(activeThreadId)?.length, 2);
    assert.match(tui.renderSnapshot(), /Follow-up submitted from Web while TUI was detached/);

    // 5. Verify doctor probe lists all 5 built-in agents
    const probes = await probeInstalledAgents("");
    assert.equal(probes.length, 5);
  } finally {
    daemon.close();
  }
});

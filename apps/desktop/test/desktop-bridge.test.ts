import assert from "node:assert/strict";
import test from "node:test";
import { OllieClientSyncStore } from "@ollie/web";
import type { CommandEnvelope, OllieCommand } from "@ollie/contracts";
import {
  bootstrapTauriDesktopBridge,
  createTauriDesktopBridge,
  resolveExternalEditorCommand,
} from "../src/index.ts";
import { syncDesktopApprovalNotifications } from "../../web/src/hooks/useOllieConnection.ts";

test("bootstrapTauriDesktopBridge wires Sidecar profile, tray, keychain, approval notifications, and external IDEs", async () => {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];

  const bridge = await bootstrapTauriDesktopBridge({
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      calls.push(args ? { cmd, args } : { cmd });
      if (cmd === "ollie_get_sidecar_profile") {
        return { platform: "macos", port: 41234, token: "tok_sidecar_1" } as T;
      }
      if (cmd === "ollie_pick_directory") {
        return "/Users/dev/my-repo" as T;
      }
      if (cmd === "ollie_notify_approval") {
        return "allowed" as T;
      }
      return undefined as T;
    },
  });

  const profile = await bridge.getActiveProfile();
  assert.equal(profile.httpBaseUrl, "http://127.0.0.1:41234");
  assert.equal(profile.wsRpcUrl, "ws://127.0.0.1:41234/v2/rpc");
  assert.equal(profile.authTokenRef, "tok_sidecar_1");

  const picked = await bridge.pickLocalDirectory("/Users/dev");
  assert.equal(picked, "/Users/dev/my-repo");

  await bridge.setKeychainSecret("bot:feishu", "secret-val");
  await bridge.deleteKeychainSecret("bot:feishu");
  await bridge.updateTrayStatus({
    runningTurns: 1,
    pendingApprovals: 2,
    connectedBots: 0,
    totalEnabledBots: 0,
    preventSleepActive: true,
  });

  let decided: string | null = null;
  await bridge.notifyApprovalRequired(
    {
      approvalId: "apr_1",
      shortCode: "A101",
      threadTitle: "Fix race",
      agentName: "claude",
      toolName: "bash",
      targetSummary: "pnpm test",
    },
    (d) => {
      decided = d;
    },
  );
  assert.equal(decided, "allowed");

  assert.deepEqual(resolveExternalEditorCommand("terminal", "/tmp/wt", "macos"), {
    program: "open",
    args: ["-a", "Terminal", "/tmp/wt"],
  });
  assert.deepEqual(resolveExternalEditorCommand("terminal", "C:\\wt", "windows"), {
    program: "wt.exe",
    args: ["-d", "C:\\wt"],
  });
  assert.deepEqual(resolveExternalEditorCommand("vscode", "/tmp/wt", "linux"), {
    program: "code",
    args: ["/tmp/wt"],
  });
  assert.ok(calls.some((c) => c.cmd === "ollie_update_tray"));
});

test("createTauriDesktopBridge deduplicates concurrent approval notifications and ignores null/non-action responses", async () => {
  let invokeCount = 0;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const bridge = createTauriDesktopBridge({
    platform: "macos",
    sidecarPort: 41235,
    host: {
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (cmd === "ollie_notify_approval") {
          invokeCount += 1;
          const notif = (args?.notification as { approvalId?: string } | undefined)?.approvalId;
          if (notif === "apr_inflight") {
            await firstPending;
            return "denied" as T;
          }
          if (notif === "apr_focused") {
            return null as T;
          }
        }
        return undefined as T;
      },
    },
  });

  const actions: string[] = [];
  const p1 = bridge.notifyApprovalRequired(
    {
      approvalId: "apr_inflight",
      shortCode: "A201",
      threadTitle: "Deploy",
      agentName: "claude",
      toolName: "Bash",
      targetSummary: "rm -rf build",
    },
    (d) => actions.push(d),
  );
  // Concurrent duplicate for same approvalId is ignored while in flight
  const p2 = bridge.notifyApprovalRequired(
    {
      approvalId: "apr_inflight",
      shortCode: "A201",
      threadTitle: "Deploy",
      agentName: "claude",
      toolName: "Bash",
      targetSummary: "rm -rf build",
    },
    (d) => actions.push(d),
  );
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.equal(invokeCount, 1);
  assert.deepEqual(actions, ["denied"]);

  // Focused window returns null -> onAction must not be called
  await bridge.notifyApprovalRequired(
    {
      approvalId: "apr_focused",
      shortCode: "A202",
      threadTitle: "Inspect",
      agentName: "dsh",
      toolName: "shell",
      targetSummary: "ls",
    },
    (d) => actions.push(d),
  );
  assert.deepEqual(actions, ["denied"]);
});

test("syncDesktopApprovalNotifications deduplicates by approvalId and dispatches approval.decide via desktop_toast", async () => {
  const store = new OllieClientSyncStore("desktop");
  store.applyBootstrap({
    currentSeq: 10,
    projects: [],
    recentThreads: [
      {
        threadId: "th_desk_1",
        projectId: null,
        worktreeId: null,
        title: "Fix auth race",
        sourceSurface: "desktop",
        activeTurnId: "turn_1",
        runningTurnId: "turn_1",
        preferredAgent: "claude",
        preferredModel: "claude-sonnet-4-6",
        historyEpoch: 1,
        nativeSessionRef: null,
        nativeSessionKey: null,
        version: 1,
        createdBy: "usr_local_owner",
        createdAt: "2026-12-19T10:00:00Z",
        updatedAt: "2026-12-19T10:00:00Z",
      },
    ],
    pendingApprovals: [
      {
        approvalId: "apr_desk_1",
        shortCode: "A301",
        threadId: "th_desk_1",
        turnId: "turn_1",
        toolName: "Bash",
        targetSummary: "pnpm test",
        riskDetail: {},
        status: "pending",
        decidedBy: null,
        decisionSurface: null,
        decisionReason: null,
        expiresAt: "2026-12-19T10:05:00Z",
        createdAt: "2026-12-19T10:00:01Z",
        decidedAt: null,
      },
    ],
  });

  const sentCommands: CommandEnvelope<OllieCommand>[] = [];
  const notifiedIds = new Set<string>();
  const notifications: Array<{ approvalId: string; threadTitle: string; agentName: string }> = [];

  const bridge = createTauriDesktopBridge({
    platform: "macos",
    sidecarPort: 41236,
    host: {
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (cmd === "ollie_notify_approval") {
          const n = args?.notification as { approvalId: string; threadTitle: string; agentName: string };
          notifications.push(n);
          return "allowed" as T;
        }
        return undefined as T;
      },
    },
  });

  const fakeClient = {
    async sendCommand(envelope: CommandEnvelope<OllieCommand>) {
      sentCommands.push(envelope);
    },
  };

  // First sync notifies once & dispatches approval.decide
  syncDesktopApprovalNotifications({
    bridge,
    store,
    notifiedApprovalIds: notifiedIds,
    getClient: () => fakeClient,
  });
  // Second sync while still pending must deduplicate
  syncDesktopApprovalNotifications({
    bridge,
    store,
    notifiedApprovalIds: notifiedIds,
    getClient: () => fakeClient,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.approvalId, "apr_desk_1");
  assert.equal(notifications[0]?.threadTitle, "Fix auth race");
  assert.equal(notifications[0]?.agentName, "claude");

  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0]?.command.type, "approval.decide");
  if (sentCommands[0]?.command.type === "approval.decide") {
    assert.equal(sentCommands[0].command.approvalRef, "apr_desk_1");
    assert.equal(sentCommands[0].command.decision, "allowed");
    assert.equal(sentCommands[0].command.surface, "desktop_toast");
  }

  // Once resolved in store, dedup set cleans up cleanly
  store.applyServerFrame({
    type: "evt",
    envelope: {
      seq: 11,
      eventId: "ev_11",
      threadId: "th_desk_1",
      actorId: "usr_local_owner",
      createdAt: "2026-12-19T10:00:05Z",
      event: {
        type: "turn.approval_decided",
        approvalId: "apr_desk_1",
        threadId: "th_desk_1",
        turnId: "turn_1",
        decision: "allowed",
        surface: "desktop_toast",
        reason: "Allowed via desktop notification",
      },
    },
  });
  syncDesktopApprovalNotifications({
    bridge,
    store,
    notifiedApprovalIds: notifiedIds,
    getClient: () => fakeClient,
  });
  assert.equal(notifiedIds.size, 0);
});

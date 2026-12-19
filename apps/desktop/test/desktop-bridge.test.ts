import assert from "node:assert/strict";
import test from "node:test";
import {
  bootstrapTauriDesktopBridge,
  resolveExternalEditorCommand,
} from "../src/index.ts";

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

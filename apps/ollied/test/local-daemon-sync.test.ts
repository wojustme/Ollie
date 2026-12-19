import assert from "node:assert/strict";
import test from "node:test";
import type { RpcServerFrame } from "@ollie/contracts";
import { createTauriDesktopBridge, resolveExternalEditorCommand } from "../../desktop/src/index.ts";
import { OllieClientSyncStore } from "../../web/src/index.ts";
import { OllieDaemon } from "../src/index.ts";

test("Local Solo Mode: OllieDaemon + shared Web SyncStore + Tauri DesktopBridge work end-to-end without external auth", async () => {
  const daemon = new OllieDaemon({ mode: "local_solo", databasePath: ":memory:" });
  const clientStore = new OllieClientSyncStore();
  const outboundFrames: RpcServerFrame[] = [];

  try {
    // 1. Create a local project & thread via RPC commands
    daemon.handleRpcFrame(
      {
        type: "cmd",
        requestId: "req-1",
        envelope: {
          idempotencyKey: "cmd-prj-local",
          actorUserId: "",
          issuedAt: "2026-12-19T08:00:00Z",
          command: {
            type: "project.create",
            projectId: "prj_local",
            slug: "local-app",
            name: "Local App",
            repoRootPath: "/home/dev/local-app",
            worktreePolicy: "isolated_worktree",
            defaultAgent: "antigravity",
            defaultModel: "gemini-pro",
          },
        },
      },
      (f) => outboundFrames.push(f),
    );

    daemon.handleRpcFrame(
      {
        type: "cmd",
        requestId: "req-2",
        envelope: {
          idempotencyKey: "cmd-th-local",
          actorUserId: "",
          issuedAt: "2026-12-19T08:01:00Z",
          command: {
            type: "thread.create",
            threadId: "th_local",
            projectId: "prj_local",
            title: "Build Local Desktop UI",
            sourceSurface: "desktop",
            preferredAgent: "antigravity",
            preferredModel: "gemini-pro",
          },
        },
      },
      (f) => outboundFrames.push(f),
    );

    // 2. Client connects/reconnects from afterSeq=0 and catches up full state via event stream
    const subFrame = clientStore.buildSubscribeFrame("sub-1");
    daemon.handleRpcFrame(subFrame, (serverFrame) => {
      clientStore.applyServerFrame(serverFrame);
    });

    assert.equal(clientStore.lastSeenSeq, 2);
    assert.equal(clientStore.projects.get("prj_local")?.name, "Local App");
    assert.equal(clientStore.threads.get("th_local")?.preferredAgent, "antigravity");

    // 3. Tauri v2 DesktopBridge resolves local sidecar profile & launches external IDE in worktree
    const invokedCalls: { cmd: string; args?: Record<string, unknown> }[] = [];
    const bridge = createTauriDesktopBridge({
      platform: "linux",
      sidecarPort: 3410,
      host: {
        async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
          invokedCalls.push(args ? { cmd, args } : { cmd });
          return undefined as T;
        },
      },
    });

    const profile = await bridge.getActiveProfile();
    assert.equal(profile.mode, "local_sidecar");
    assert.equal(profile.wsRpcUrl, "ws://127.0.0.1:3410/v2/rpc");

    await bridge.openInExternalEditor("/home/dev/.ollie/worktrees/th_local", "antigravity");
    assert.deepEqual(
      resolveExternalEditorCommand("cursor", "/home/dev/.ollie/worktrees/th_local", "linux"),
      { program: "cursor", args: ["/home/dev/.ollie/worktrees/th_local"] },
    );
    assert.equal(invokedCalls[0]?.cmd, "ollie_spawn_detached");
  } finally {
    daemon.close();
  }
});

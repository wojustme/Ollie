import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DaemonControlSocketServer,
  OllieDaemon,
  OllieHttpServer,
} from "../../ollied/src/index.ts";
import {
  getDaemonStatus,
  stopRunningDaemon,
} from "../src/index.ts";

test("TUI daemon-client prefers run/ollied.sock for status and stop, and falls back to HTTP/PID when socket is absent", async () => {
  const prevHome = process.env.OLLIE_HOME;
  const homeDir = await mkdtemp(join(tmpdir(), "ol-tui-"));
  const runDir = join(homeDir, "run");
  const socketPath = join(runDir, "ollied.sock");
  process.env.OLLIE_HOME = homeDir;

  try {
    await mkdir(runDir, { recursive: true });

    // 1. Neither socket nor runtime meta -> stopped
    assert.equal(await getDaemonStatus(), null);
    assert.equal(await stopRunningDaemon(), false);

    // 2. Socket active -> prefers ollied.sock for both status and stop
    let stoppedViaSocket = false;
    const sockServer = new DaemonControlSocketServer({
      socketPath,
      getStatus: () => ({
        pid: process.pid,
        host: "127.0.0.1",
        port: 4999,
        source: "control_socket",
      }),
      onStop: () => {
        stoppedViaSocket = true;
      },
    });
    await sockServer.listen();

    try {
      const sockStatus = await getDaemonStatus();
      assert.equal(sockStatus?.source, "control_socket");
      assert.equal(sockStatus?.port, 4999);

      const stopped = await stopRunningDaemon();
      assert.equal(stopped, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(stoppedViaSocket, true);
    } finally {
      await sockServer.close();
    }

    // 3. Socket absent -> falls back to run/ollied.json + HTTP /healthz
    const daemon = new OllieDaemon({ mode: "local_solo", databasePath: ":memory:" });
    const httpServer = new OllieHttpServer(daemon, { host: "127.0.0.1", port: 0 });
    const bound = await httpServer.listen();
    try {
      await writeFile(
        join(runDir, "ollied.json"),
        JSON.stringify({
          pid: process.pid,
          host: bound.host,
          port: bound.port,
          httpBaseUrl: bound.httpBaseUrl,
          wsRpcUrl: bound.wsRpcUrl,
          token: null,
          databasePath: ":memory:",
          startedAt: new Date().toISOString(),
        }),
        "utf8",
      );

      const fallbackStatus = await getDaemonStatus();
      assert.ok(fallbackStatus);
      assert.equal(fallbackStatus.port, bound.port);
      assert.equal((fallbackStatus.health as Record<string, unknown>)?.status, "ok");
    } finally {
      await httpServer.close();
      daemon.close();
    }
  } finally {
    if (prevHome === undefined) {
      delete process.env.OLLIE_HOME;
    } else {
      process.env.OLLIE_HOME = prevHome;
    }
    await rm(homeDir, { recursive: true, force: true });
  }
});

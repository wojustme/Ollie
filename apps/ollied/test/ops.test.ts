import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCliDaemon } from "../src/cli.ts";
import {
  DaemonControlSocketServer,
  DailyRotatingLogger,
  DEFAULT_LOG_RETENTION_DAYS,
  formatUtcDateKey,
  loadOllieConfig,
  parseLightweightToml,
  parseOllieConfigToml,
  sendControlSocketCommand,
} from "../src/index.ts";

test("config.toml loader supports zero-config missing file, flat keys, sections, comments, and validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ol-cfg-"));
  try {
    // Missing config.toml -> zero-config empty object
    const empty = await loadOllieConfig(join(dir, "config.toml"));
    assert.deepEqual(empty, {});

    // Sectioned TOML with comments and string escapes
    const sectioned = parseOllieConfigToml(`
      # Ollie daemon configuration
      [server]
      host = "0.0.0.0" # bind address
      port = 3_520

      [logging]
      retention_days = 7

      [defaults]
      default_agent = "claude"
      default_model = 'claude-sonnet-4-6'
    `);
    assert.deepEqual(sectioned, {
      host: "0.0.0.0",
      port: 3520,
      logRetentionDays: 7,
      defaultAgent: "claude",
      defaultModel: "claude-sonnet-4-6",
    });

    // Flat top-level keys + inline `#` inside quoted string
    const cfgPath = join(dir, "config.toml");
    await writeFile(
      cfgPath,
      [
        'host = "127.0.0.1"',
        "port = 4100",
        "log_retention_days = 30",
        'default_agent = "dsh"',
        'default_model = "deepseek-v3#preview"',
      ].join("\n"),
      "utf8",
    );
    const loaded = await loadOllieConfig(cfgPath);
    assert.deepEqual(loaded, {
      host: "127.0.0.1",
      port: 4100,
      logRetentionDays: 30,
      defaultAgent: "dsh",
      defaultModel: "deepseek-v3#preview",
    });

    const rawParsed = parseLightweightToml(`
      enabled = true
      tags = ["alpha", "beta"]
    `);
    assert.equal(rawParsed.enabled, true);
    assert.deepEqual(rawParsed.tags, ["alpha", "beta"]);

    assert.throws(() => parseLightweightToml("not a valid line"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DailyRotatingLogger writes ollied-YYYY-MM-DD.log, rotates daily, and prunes expired logs", async () => {
  const logsDir = await mkdtemp(join(tmpdir(), "ol-log-"));
  try {
    // Seed old and unrelated files
    await writeFile(join(logsDir, "ollied-2026-12-10.log"), "old-1\n", "utf8");
    await writeFile(join(logsDir, "ollied-2026-12-16.log"), "old-2\n", "utf8");
    await writeFile(join(logsDir, "ollied-2026-12-17.log"), "keep-1\n", "utf8");
    await writeFile(join(logsDir, "other.log"), "unrelated\n", "utf8");

    let currentDate = new Date("2026-12-19T10:00:00.000Z");
    const logger = new DailyRotatingLogger({
      logsDir,
      retentionDays: 3, // keeps 12-17, 12-18, 12-19
      now: () => currentDate,
    });

    await logger.info("daemon booted", { port: 3410 });
    await logger.flush();

    let files = (await readdir(logsDir)).sort();
    assert.deepEqual(files, [
      "ollied-2026-12-17.log",
      "ollied-2026-12-19.log",
      "other.log",
    ]);

    const day1Content = await readFile(join(logsDir, "ollied-2026-12-19.log"), "utf8");
    assert.match(day1Content, /\[INFO\] daemon booted \{"port":3410\}/);

    // Advance clock across midnight -> creates 2026-12-20 and prunes 2026-12-17
    currentDate = new Date("2026-12-20T00:05:00.000Z");
    await logger.warn("rotated day", { day: formatUtcDateKey(currentDate) });
    await logger.flush();

    files = (await readdir(logsDir)).sort();
    assert.deepEqual(files, [
      "ollied-2026-12-19.log",
      "ollied-2026-12-20.log",
      "other.log",
    ]);
    const day2Content = await readFile(join(logsDir, "ollied-2026-12-20.log"), "utf8");
    assert.match(day2Content, /\[WARN\] rotated day/);
  } finally {
    await rm(logsDir, { recursive: true, force: true });
  }
});

test("DaemonControlSocketServer binds 0o600 socket, serves status/stop, recovers stale socket, and cleans up on close", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "ol-sk-"));
  const socketPath = join(runDir, "ollied.sock");
  try {
    // Plant a stale socket placeholder file to verify automatic recovery
    await writeFile(socketPath, "stale", "utf8");

    let stopTriggered = false;
    const server = new DaemonControlSocketServer({
      socketPath,
      getStatus: () => ({ pid: process.pid, port: 3410, runningTurns: 1 }),
      onStop: () => {
        stopTriggered = true;
      },
    });
    await server.listen();

    if (process.platform !== "win32") {
      const info = await stat(socketPath);
      assert.equal(info.mode & 0o777, 0o600);
    }

    const statusRes = await sendControlSocketCommand(socketPath, "status");
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.status?.port, 3410);
    assert.equal(statusRes.status?.runningTurns, 1);

    const stopRes = await sendControlSocketCommand(socketPath, "stop");
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopping, true);

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopTriggered, true);

    await server.close();
    await assert.rejects(() => stat(socketPath));
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("startCliDaemon integrates config.toml, daily rotating logs, and run/ollied.sock graceful stop", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "ol-hm-"));
  try {
    await writeFile(
      join(homeDir, "config.toml"),
      [
        "[server]",
        'host = "127.0.0.1"',
        "port = 0",
        "",
        "[logging]",
        "retention_days = 5",
        "",
        "[defaults]",
        'default_agent = "claude"',
        'default_model = "claude-sonnet-4-6"',
      ].join("\n"),
      "utf8",
    );

    let gracefulStopped = false;
    const running = await startCliDaemon(["--home", homeDir], {
      onGracefulStop: () => {
        gracefulStopped = true;
      },
    });

    try {
      assert.equal(running.fileConfig.logRetentionDays, 5);
      assert.equal(running.fileConfig.defaultAgent, "claude");
      assert.equal(running.fileConfig.defaultModel, "claude-sonnet-4-6");
      assert.equal(running.logger.retentionDays, 5);
      assert.ok(running.controlSocket, "Expected control socket to bind");

      const sockPath = join(homeDir, "run", "ollied.sock");
      const statusRes = await sendControlSocketCommand(sockPath, "status");
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.status?.port, running.server.port);
      assert.equal((statusRes.status?.config as Record<string, unknown>)?.defaultAgent, "claude");
      assert.equal(DEFAULT_LOG_RETENTION_DAYS, 14);

      // Verify daily rotating log file was created on startup
      const logFiles = (await readdir(join(homeDir, "logs"))).filter((f) => f.endsWith(".log"));
      assert.equal(logFiles.length, 1);
      const logText = await readFile(join(homeDir, "logs", logFiles[0]!), "utf8");
      assert.match(logText, /ollied started/);

      // Trigger graceful stop via control socket
      const stopRes = await sendControlSocketCommand(sockPath, "stop");
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopping, true);

      for (let i = 0; i < 30 && !gracefulStopped; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(gracefulStopped, true);

      // Verify socket & runtime metadata were cleaned up on exit
      await assert.rejects(() => stat(sockPath));
      await assert.rejects(() => stat(join(homeDir, "run", "ollied.json")));
    } finally {
      await running.stop();
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

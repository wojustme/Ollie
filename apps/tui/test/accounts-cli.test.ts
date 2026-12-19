import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentAccountRecord } from "@ollie/contracts";
import { OllieDaemon, OllieHttpServer } from "../../ollied/src/index.ts";
import { parseOllieCliArgs, runAccountsCliCommand } from "../src/index.ts";

test("parseOllieCliArgs routes `ollie accounts list | add | remove` and options accurately", () => {
  const bare = parseOllieCliArgs(["accounts"]);
  assert.equal(bare.mode, "accounts");
  if (bare.mode === "accounts") {
    assert.equal(bare.action, "list");
    assert.equal(bare.agentId, null);
    assert.equal(bare.json, false);
  }

  const listFiltered = parseOllieCliArgs(["accounts", "list", "--agent", "codex", "--json"]);
  assert.equal(listFiltered.mode, "accounts");
  if (listFiltered.mode === "accounts") {
    assert.equal(listFiltered.action, "list");
    assert.equal(listFiltered.agentId, "codex");
    assert.equal(listFiltered.json, true);
  }

  const addRoute = parseOllieCliArgs([
    "accounts",
    "add",
    "claude",
    "Work Max",
    "--id",
    "claude_work",
    "--priority",
    "10",
    "--home",
    "/tmp/claude-work",
    "--server",
    "ws://127.0.0.1:3410/v2/rpc",
  ]);
  assert.equal(addRoute.mode, "accounts");
  if (addRoute.mode === "accounts") {
    assert.equal(addRoute.action, "add");
    assert.equal(addRoute.agentId, "claude");
    assert.equal(addRoute.label, "Work Max");
    assert.equal(addRoute.accountId, "claude_work");
    assert.equal(addRoute.priority, 10);
    assert.equal(addRoute.homePath, "/tmp/claude-work");
    assert.equal(addRoute.serverUrl, "ws://127.0.0.1:3410/v2/rpc");
  }

  const rmRoute = parseOllieCliArgs(["accounts", "remove", "claude_work", "--json"]);
  assert.equal(rmRoute.mode, "accounts");
  if (rmRoute.mode === "accounts") {
    assert.equal(rmRoute.action, "remove");
    assert.equal(rmRoute.accountId, "claude_work");
    assert.equal(rmRoute.json, true);
  }
});

test("runAccountsCliCommand manages BYOS accounts strictly over WS RPC (add, list, remove)", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "ollie-accounts-cli-"));
  const homeDir = join(workDir, "ollie-home");
  const dbPath = join(workDir, "ollie.db");

  const daemon = new OllieDaemon({
    mode: "local_solo",
    databasePath: dbPath,
    homeDir,
    autoStartReactor: false,
  });
  const server = new OllieHttpServer(daemon, {
    host: "127.0.0.1",
    port: 0,
    authToken: null,
    blobsDir: join(homeDir, "blobs"),
  });

  try {
    const bound = await server.listen();

    // 1. Missing required args returns exit code 1 without touching server
    const missingErr: string[] = [];
    const badAddRoute = parseOllieCliArgs(["accounts", "add"]);
    assert.equal(badAddRoute.mode, "accounts");
    if (badAddRoute.mode === "accounts") {
      const code = await runAccountsCliCommand(badAddRoute, {
        stderr: (chunk) => missingErr.push(chunk),
      });
      assert.equal(code, 1);
      assert.match(missingErr.join(""), /Usage: ollie accounts add/);
    }

    // 2. Add account via WS RPC (omitting --home so daemon auto-creates isolated dir)
    const addOut: string[] = [];
    const addRoute = parseOllieCliArgs([
      "accounts",
      "add",
      "codex",
      "Personal Pro",
      "--id",
      "codex_cli_1",
      "--priority",
      "15",
      "--server",
      bound.wsRpcUrl,
    ]);
    assert.equal(addRoute.mode, "accounts");
    if (addRoute.mode === "accounts") {
      const code = await runAccountsCliCommand(addRoute, {
        stdout: (chunk) => addOut.push(chunk),
      });
      assert.equal(code, 0);
      assert.match(addOut.join(""), /codex_cli_1/);
      assert.match(addOut.join(""), /Personal Pro/);
    }
    assert.equal(existsSync(join(homeDir, "accounts", "codex", "codex_cli_1")), true);

    // 3. List accounts as JSON via WS RPC
    const listOut: string[] = [];
    const listRoute = parseOllieCliArgs([
      "accounts",
      "list",
      "--json",
      "--server",
      bound.wsRpcUrl,
    ]);
    assert.equal(listRoute.mode, "accounts");
    if (listRoute.mode === "accounts") {
      const code = await runAccountsCliCommand(listRoute, {
        stdout: (chunk) => listOut.push(chunk),
      });
      assert.equal(code, 0);
      const parsed = JSON.parse(listOut.join("")) as AgentAccountRecord[];
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]?.accountId, "codex_cli_1");
      assert.equal(parsed[0]?.priority, 15);
    }

    // 4. Filter list by another agent returns empty
    const filteredOut: string[] = [];
    const filteredRoute = parseOllieCliArgs([
      "accounts",
      "list",
      "--agent",
      "claude",
      "--json",
      "--server",
      bound.wsRpcUrl,
    ]);
    assert.equal(filteredRoute.mode, "accounts");
    if (filteredRoute.mode === "accounts") {
      const code = await runAccountsCliCommand(filteredRoute, {
        stdout: (chunk) => filteredOut.push(chunk),
      });
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(filteredOut.join("")), []);
    }

    // 5. Remove account via WS RPC
    const rmOut: string[] = [];
    const rmRoute = parseOllieCliArgs([
      "accounts",
      "remove",
      "codex_cli_1",
      "--server",
      bound.wsRpcUrl,
    ]);
    assert.equal(rmRoute.mode, "accounts");
    if (rmRoute.mode === "accounts") {
      const code = await runAccountsCliCommand(rmRoute, {
        stdout: (chunk) => rmOut.push(chunk),
      });
      assert.equal(code, 0);
      assert.match(rmOut.join(""), /Removed BYOS account 'codex_cli_1'/);
    }

    assert.equal(daemon.store.listAccounts().length, 0);
  } finally {
    await server.close();
    daemon.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

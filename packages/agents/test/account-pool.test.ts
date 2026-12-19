import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSanitizedAgentEnv,
  BUILTIN_AGENT_MANIFESTS,
  ByosAccountPool,
  CliProcessAgentDriver,
  createDefaultDriverRegistry,
  parseCliProtocolLine,
  parseCodexModelListResponse,
  resolveCodexTurnModelAndEffort,
} from "../src/index.ts";

test("ByosAccountPool preserves sticky account affinity and rotates on rate-limit cooldown", () => {
  assert.deepEqual(Object.keys(BUILTIN_AGENT_MANIFESTS).sort(), [
    "antigravity",
    "claude",
    "codex",
    "dsh",
    "traex",
  ]);

  const pool = new ByosAccountPool();
  pool.register({
    accountId: "codex_acc_1",
    agentId: "codex",
    label: "Personal Pro 1",
    isolatedHomePath: "/tmp/ollie/accounts/codex/1",
    status: "healthy",
    cooldownUntil: null,
    priority: 10,
    updatedAt: "2026-12-19T08:00:00Z",
  });
  pool.register({
    accountId: "codex_acc_2",
    agentId: "codex",
    label: "Backup Pro 2",
    isolatedHomePath: "/tmp/ollie/accounts/codex/2",
    status: "healthy",
    cooldownUntil: null,
    priority: 20,
    updatedAt: "2026-12-19T08:00:00Z",
  });

  // Sticky selection prefers codex_acc_2 even though codex_acc_1 has higher priority
  const sticky = pool.selectAccount("codex", "codex_acc_2", "2026-12-19T08:10:00Z");
  assert.equal(sticky?.accountId, "codex_acc_2");

  // Rate limit codex_acc_2 until 09:00 -> automatically rotates to codex_acc_1!
  pool.markRateLimited("codex_acc_2", "2026-12-19T09:00:00Z", "2026-12-19T08:15:00Z");
  const rotated = pool.selectAccount("codex", "codex_acc_2", "2026-12-19T08:20:00Z");
  assert.equal(rotated?.accountId, "codex_acc_1");

  // Once cooldown expires after 09:00, codex_acc_2 becomes eligible again
  const recovered = pool.selectAccount("codex", "codex_acc_2", "2026-12-19T09:05:00Z");
  assert.equal(recovered?.accountId, "codex_acc_2");
});

test("buildSanitizedAgentEnv strips secrets and isolates BYOS account directories", () => {
  const env = buildSanitizedAgentEnv(
    BUILTIN_AGENT_MANIFESTS.codex,
    {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-openai-ok",
      FEISHU_APP_SECRET: "top-secret-must-not-leak",
      ANTHROPIC_API_KEY: "unrelated-key",
    },
    {
      accountId: "acc_1",
      agentId: "codex",
      label: "Work",
      isolatedHomePath: "/tmp/ollie-byos/codex/acc_1",
      status: "healthy",
      cooldownUntil: null,
      priority: 1,
      updatedAt: "2026-12-19T08:00:00Z",
    },
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.OPENAI_API_KEY, "sk-openai-ok");
  assert.equal(env.FEISHU_APP_SECRET, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CODEX_HOME, "/tmp/ollie-byos/codex/acc_1");
  // BYOS isolation must NOT override $HOME (preserves ~/.gitconfig, ~/.ssh, caches)
  assert.equal(env.HOME, undefined);
});

test("parseCliProtocolLine normalizes Claude stream-json and Codex/ACP JSON-RPC frames", () => {
  const ready = parseCliProtocolLine(JSON.stringify({ type: "system", session_id: "sess_abc" }));
  assert.equal(ready.kind, "session_ready");
  assert.equal(ready.sessionRef, "sess_abc");

  const delta = parseCliProtocolLine(
    JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } }),
  );
  assert.equal(delta.kind, "text_delta");
  assert.equal(delta.text, "Hello ");

  const perm = parseCliProtocolLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "perm_1",
      method: "item/commandExecution/requestApproval",
      params: { toolName: "bash", command: "pnpm test" },
    }),
  );
  assert.equal(perm.kind, "permission_request");
  assert.equal(perm.toolName, "bash");
  assert.equal(perm.summary, "pnpm test");

  const rateLimit = parseCliProtocolLine(
    JSON.stringify({ type: "result", is_error: true, result: "429 usage limit reached", reset_at: "2026-12-19T12:00:00Z" }),
  );
  assert.equal(rateLimit.kind, "rate_limited");
  assert.equal(rateLimit.resetAt, "2026-12-19T12:00:00Z");

  // Real ACP v1 `session/update` chunk from `agy acp`
  const acpChunk = parseCliProtocolLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "OK_AGY" },
        },
      },
    }),
  );
  assert.equal(acpChunk.kind, "text_delta");
  assert.equal(acpChunk.text, "OK_AGY");

  // Real `codex app-server` agentMessage completed item
  const codexMsg = parseCliProtocolLine(
    JSON.stringify({
      method: "item/completed",
      params: {
        item: { type: "agentMessage", id: "m1", text: "OK_CODEX" },
      },
    }),
  );
  assert.equal(codexMsg.kind, "final_answer");
  assert.equal(codexMsg.text, "OK_CODEX");
});

test("CliProcessAgentDriver spawns child process, streams deltas, and enforces Fail-Closed permissions", async () => {
  const registry = createDefaultDriverRegistry();
  assert.equal(registry.size, 5);

  // Use a real Node subprocess simulating JSON-RPC handshake + streaming + permission request
  const mockScript = `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (raw) => {
      const incoming = JSON.parse(raw);
      if (incoming.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: incoming.id, result: {} }));
        return;
      }
      if (incoming.method === "turn/start") {
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/ready", params: { sessionId: "real-sess-1" } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "text/delta", params: { delta: "Checking files... " } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "permission/request", params: { toolName: "bash", command: "rm -rf /tmp/foo" } }));
        return;
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "text/delta", params: { delta: "Decision=" + incoming.result.decision } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "tool/completed", params: { callId: "c1", toolName: "read", filesRead: ["src/index.ts"] } }));
      process.exit(0);
    });
  `;

  const driver = new CliProcessAgentDriver({
    ...BUILTIN_AGENT_MANIFESTS.codex,
    command: [process.execPath, "-e", mockScript],
    protocol: "generic-stdio",
  });
  const ref = await driver.ensureSession(null, {
    threadId: "th_proc",
    projectId: "prj_1",
    workspaceRoot: process.cwd(),
    modelId: "o3",
    purpose: "coding",
  });

  const emitted: string[] = [];
  const outcome = await driver.runTurn(
    ref,
    { turnId: "t_1", promptText: "Run diagnostic", modelId: "o3" },
    [],
    {
      async emit(ev) {
        emitted.push(ev.type);
      },
      async requestPermission() {
        throw new Error("Simulated transport disconnect");
      },
    },
  );

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.answerText, "Checking files... Decision=deny");
  assert.ok(emitted.includes("session.ready"));
  assert.ok(emitted.includes("text.delta"));
  assert.ok(emitted.includes("tool.completed"));
});

test("parseCodexModelListResponse filters hidden models and resolves accessible defaults", () => {
  const models = parseCodexModelListResponse({
    data: [
      {
        id: "gpt-6.1-sol",
        model: "gpt-6.1-sol",
        displayName: "GPT-6.1-Sol",
        hidden: false,
        isDefault: true,
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
        ],
        defaultReasoningEffort: "low",
      },
      {
        id: "codex-auto-review",
        model: "codex-auto-review",
        displayName: "Codex Auto Review",
        hidden: true,
        isDefault: false,
      },
      {
        id: "gpt-6-astra",
        model: "gpt-6-astra",
        displayName: "GPT-6-Astra",
        visibility: "list",
        isDefault: false,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        defaultReasoningEffort: "medium",
      },
      {
        id: "gpt-reserve",
        model: "gpt-reserve",
        visibility: "hide",
      },
    ],
  });

  assert.deepEqual(
    models.map((m) => m.id),
    ["gpt-6.1-sol", "gpt-6-astra"],
  );
  assert.equal(models[0]?.isDefault, true);
  assert.deepEqual(models[0]?.supportedReasoningEfforts, ["low", "medium", "high"]);
  assert.equal(models[0]?.defaultReasoningEffort, "low");

  // Stale inaccessible model (e.g. gpt-6.3-astra) falls back to accessible default
  const fallback = resolveCodexTurnModelAndEffort("gpt-6.3-astra", "persistent", models);
  assert.equal(fallback.modelId, "gpt-6.1-sol");
  assert.equal(fallback.reasoningEffort, "low");

  // Accessible model + supported effort passes through unchanged
  const valid = resolveCodexTurnModelAndEffort("gpt-6-astra", "xhigh", models);
  assert.equal(valid.modelId, "gpt-6-astra");
  assert.equal(valid.reasoningEffort, "xhigh");

  // Omitted / "default" model resolves explicitly to accessible default (preventing stale config.toml)
  const explicitDefault = resolveCodexTurnModelAndEffort("default", "medium", models);
  assert.equal(explicitDefault.modelId, "gpt-6.1-sol");
  assert.equal(explicitDefault.reasoningEffort, "medium");
});

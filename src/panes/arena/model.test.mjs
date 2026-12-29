import assert from "node:assert/strict";
import test from "node:test";
import {
  arenaAgentModels,
  arenaPhase,
  canCompare,
  canFollowUpBoth,
  checkedPatch,
  currentTest,
  pairFiles,
  resolveArenaModel,
} from "./model.ts";

test("Arena reflects blocked, cancelled and failed turns even without a reply", () => {
  const thread = { status: "idle" };
  assert.equal(arenaPhase(thread, "failed"), "failed");
  assert.equal(arenaPhase(thread, "cancelled"), "cancelled");
  assert.equal(arenaPhase(thread, "completed", false, false, true), "preparing");
  assert.equal(arenaPhase(thread, "pending"), "pending");
  assert.equal(arenaPhase({status:"awaiting_question"}, "running"), "question");
  assert.equal(arenaPhase(thread, "running", true, false), "approval");
  assert.equal(arenaPhase(thread, "running", true, true), "both");
  assert.equal(arenaPhase({status:"error"}, "completed"), "failed");
});

test("Arena never compares different projects or a shared checkout", () => {
  const a = { threadId: "a", projectId: "p", worktreePath: "/p/a" };
  const b = { ...a, threadId: "b", worktreePath: "/p/b" };
  assert.ok(canCompare(a, b));
  assert.equal(canCompare(a, a), false);
  for (const invalid of [{ worktreePath: null }, { worktreePath: "/p/a" }, { projectId: "q" },
                         { projectId: null }, { archived: true }, { threadId: "a" }]) {
    assert.equal(canCompare(a, { ...b, ...invalid }), false);
  }
});

test("Arena pairs destination paths without conflating renamed, deleted or untouched files", () => {
  const left = [{ path: "src/x", status: "renamed", oldPath: "old" }, { path: "x", status: "deleted" }];
  const right = [{ path: "src/x", status: "added" }, { path: "old", status: "modified" }];
  assert.deepEqual(pairFiles(left, right), [
    { path: "src/x", a: left[0], b: right[0] },
    { path: "x", a: left[1] },
    { path: "old", b: right[1] },
  ]);
  assert.deepEqual(pairFiles([], []), []);
});

test("Arena rejects patches from changed references, changes or threads", () => {
  const file = { path: "a", oldPath: null, reviewKey: "A", patch: "diff", status: "added" };
  const summary = { threadId: "a", baseRef: "main", headRef: "T", files: [file] };
  assert.equal(checkedPatch(summary, file, summary), "diff");
  for (const change of [{ baseRef: "dev" }, { headRef: "U" }, { threadId: "b" }, { files: [] },
                        { files: [{ ...file, reviewKey: "B" }] }, { files: [{ ...file, oldPath: "c" }] }]) {
    assert.equal(checkedPatch(summary, file, {...summary, ...change}), null);
  }
});

test("Arena only shows results for the latest completed test on this exact workspace tree", () => {
  const first = { kind: "test", startedAt: 1, finishedAt: 2, revision: "tree", status: "passed" };
  const last = { ...first, startedAt: 3, finishedAt: 4, status: "failed" };
  assert.equal(currentTest([last, first], "tree"), last);
  assert.equal(currentTest([first, last], "tree"), last);
  assert.equal(currentTest([first, { ...last, status: "running" }], "tree"), undefined);
  for (const bad of [{ stale: true }, { kind: "build" }, { landing: {} }, { finishedAt: null },
                     { revision: null }, { revision: "old" }, { status: "cancelled" }]) {
    assert.equal(currentTest([{ ...first, ...bad }], "tree"), undefined);
  }
});

test("Arena resolves Ollie and CLI models and picks distinct default for cross-model Ollie runs", () => {
  const llmConfig = {
    primary: JSON.stringify(["deepseek", "v1", "deepseek-flash"]),
    reasoningEffort: null,
    providers: [
      {
        id: "deepseek",
        name: "DeepSeek",
        protocol: "openai-completions",
        url: "https://api.deepseek.com",
        connected: true,
        version: "v1",
        models: [
          { id: "deepseek-flash", name: "DeepSeek Flash", context: 1000000, tools: true, enabled: true, vision: true, efforts: [] },
          { id: "deepseek-v4-pro", name: "DeepSeek Pro", context: 1000000, tools: true, enabled: true, vision: false, efforts: [] },
        ],
      },
    ],
  };
  const ollieModels = arenaAgentModels("ollie", [], llmConfig, [], {});
  assert.equal(ollieModels.length, 2);
  const modelA = resolveArenaModel("ollie", "", ollieModels, []);
  assert.equal(modelA, llmConfig.primary);
  const modelB = resolveArenaModel("ollie", "", ollieModels, [], modelA);
  assert.equal(modelB, JSON.stringify(["deepseek", "v1", "deepseek-v4-pro"]));

  const cliModels = arenaAgentModels(
    "codex",
    [],
    llmConfig,
    [{ agentId: "codex", models: [{ id: "gpt-5.4", displayName: "GPT-5.4" }] }],
    { codex: [{ id: "o3", displayName: "o3" }] }
  );
  assert.deepEqual(cliModels.map((m) => m.id), ["o3"]);
  assert.equal(resolveArenaModel("codex", "", cliModels, []), "");
  assert.equal(resolveArenaModel("codex", "o3", cliModels, []), "o3");
  assert.equal(resolveArenaModel("codex", "removed", cliModels, []), "");
});

test("Arena synchronized follow-up requires two distinct active online threads", () => {
  const a = { threadId: "a", archived: false };
  const b = { threadId: "b", archived: false };
  assert.equal(canFollowUpBoth(a, b, true, true), true);
  assert.equal(canFollowUpBoth(a, a, true, true), false);
  assert.equal(canFollowUpBoth(a, { ...b, archived: true }, true, true), false);
  assert.equal(canFollowUpBoth(a, b, false, true), false);
  assert.equal(canFollowUpBoth(a, undefined, true, true), false);
});

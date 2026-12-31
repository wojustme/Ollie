import assert from "node:assert/strict";
import test from "node:test";
import { buildTrajectoryViewModel, exportTrajectoryJson } from "./model.ts";
import { mergeTrajectoryPage, turnsInTrajectoryPage } from "./paging.ts";

function fixture(seq, status = "completed") {
  return {
    turnId: `turn-${seq}`, threadId: "chat", seq, agentId: "ollie", modelId: "fixture",
    executionMode: "supervised", contextMode: "replay_folded", status,
    prompt: `fixture-${seq}`, attachments: [], steeringNotes: [], toolCalls: [],
    assistantText: "answer", reasoningText: "", planItems: [], usage: null,
    errorMessage: null, hasSnapshot: false, startedAt: "2026-12-31T00:00:00Z",
    completedAt: status === "completed" ? "2026-12-31T00:00:01Z" : null,
    steps: [{ kind: "assistant", id: `a-${seq}`, phase: "text", text: `answer-${seq}`,
      startedAt: "2026-12-31T00:00:00Z", completedAt: "2026-12-31T00:00:01Z" }],
  };
}
const summary = {
  activeDurationMs: 100_000, turnCount: 100, callCount: 0, subCallCount: 0,
  modelSteps: 100, errorCount: 0, totalInputTokens: 1000, totalOutputTokens: 2000, totalCacheReadTokens: 0,
};

test("paged trajectory keeps full totals while live updates reuse completed row identities", () => {
  const page = { threadId: "chat", historyEpoch: 0, hasMore: true, summary,
    turns: Array.from({ length: 40 }, (_, i) => fixture(61 + i)) };
  const a = buildTrajectoryViewModel(page, [fixture(101, "running")], {});
  const b = buildTrajectoryViewModel(page, [{ ...fixture(101, "running"), assistantText: "new delta" }], {});
  assert.equal(a.summary.turnCount, 101);
  assert.equal(a.summary.totalInputTokens, 1000);
  assert.equal(a.summary.activeDurationMs, 100_000);
  assert.equal(a.summary.modelSteps, 101);
  assert.equal(a.rows[0], b.rows[0], "completed display/search text is not rebuilt on each delta");
  assert.notEqual(a.rows.at(-1), b.rows.at(-1));
  const same = mergeTrajectoryPage(page, structuredClone(page));
  assert.equal(same.turns[0], page.turns[0]);
  const reedited = mergeTrajectoryPage(page, { ...structuredClone(page), historyEpoch: 1 });
  assert.notEqual(reedited.turns[0], page.turns[0], "edits invalidate the canonical projection");
});

test("older pages do not pull the live tail or unloaded chat pages into their rows", () => {
  const page = { threadId: "chat", historyEpoch: 0, hasMore: true, summary,
    turns: Array.from({ length: 40 }, (_, i) => fixture(21 + i)) };
  const live = [fixture(10), fixture(35), fixture(101, "running")];
  assert.deepEqual(turnsInTrajectoryPage(page, live, false).map((t) => t.seq), [35]);
  assert.deepEqual(turnsInTrajectoryPage(page, live, true).map((t) => t.seq), [35, 101]);
  assert.deepEqual(turnsInTrajectoryPage({ ...page, turns: [fixture(35)] }, live, true, true).map((t) => t.seq), [35]);
  const vm = buildTrajectoryViewModel(page, turnsInTrajectoryPage(page, live, false), {});
  assert.equal(vm.turns.length, 40);
  assert.equal(vm.summary.turnCount, 100);
  assert.equal(vm.rows.length, 40);
  // Explicit full exports still project and include every canonical turn.
  const full = { threadId: "chat", summary, turns: Array.from({ length: 100 }, (_, i) => fixture(i + 1)) };
  const exported = JSON.parse(exportTrajectoryJson(buildTrajectoryViewModel(full, [], {}), "Fixture"));
  assert.equal(exported.steps.length, 100);
});

test("a just-finished live result replaces a stale running projection without duplicating metrics", () => {
  const persisted = fixture(100, "running");
  persisted.steps = [];
  const page = { threadId: "chat", historyEpoch: 0, hasMore: true,
    summary: { ...summary, activeDurationMs: 99_000, modelSteps: 99 }, turns: [persisted] };
  const vm = buildTrajectoryViewModel(page, [fixture(100)], {});
  assert.equal(vm.summary.turnCount, 100);
  assert.equal(vm.summary.activeDurationMs, 100_000);
  assert.ok(vm.rows.some((row) => row.detailText === "answer"));
});

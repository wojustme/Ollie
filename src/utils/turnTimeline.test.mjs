import { test } from "node:test";
import assert from "node:assert/strict";
import { timelineChanges, timelineToolRows, turnWaitLabel, turnWaitState } from "./turnTimeline.ts";

test("waiting indicators belong only to the active turn and distinguish both kinds of input", () => {
  const turn = { threadId: "one", turnId: "A", status: "running" };
  const gate = { ...turn, status: "pending" };
  assert.equal(turnWaitState(turn, [{ ...gate, threadId: "two" }], [{ ...gate, turnId: "B" }]), null);
  assert.equal(turnWaitState(turn, [{ ...gate, status: "allowed" }], [{ ...gate, status: "answered" }]), null);
  assert.equal(turnWaitState(turn, [gate], [gate]), "both");
  assert.equal(turnWaitState(turn, [], [gate]), "question");
  assert.equal(turnWaitState(turn, [gate], []), "approval");
  assert.equal(turnWaitState({ ...turn, status: "failed" }, [gate], [gate]), null);
  assert.equal(turnWaitLabel("both", "zh-CN"), "待审批与回答");
  assert.equal(turnWaitLabel("approval", "en-US"), "Awaiting approval");
  assert.equal(turnWaitLabel(null, "en-US"), null);
});

test("compact timeline preserves parallel calls, latest failure and denial, and recent history in order", () => {
  const calls = ["running", "failed", "running", "denied", "completed", "completed", "completed"]
    .map((status, i) => ({ status, callId: i }));
  const ids = (live) => timelineToolRows(calls, live, false, 2).map(call => call.callId);
  assert.deepEqual(ids(true), [0, 1, 2, 3, 5, 6]);
  assert.deepEqual(ids(false), [1, 3, 5, 6]);
  assert.equal(timelineToolRows(calls, false, true), calls);
  assert.deepEqual(timelineToolRows([], true, false), []);
});

test("timeline keeps full snapshot totals but only a small patch-free preview", () => {
  const files = Array.from({ length: 60 }, (_, i) => ({ path: "src/" + i, additions: 3, deletions: 1, patch: "body" }));
  const summary = timelineChanges({ files, totalAdditions: 180, totalDeletions: 60 });
  assert.equal(summary.count, 60);
  assert.equal(summary.additions, 180);
  assert.equal(summary.deletions, 60);
  assert.equal(summary.files.length, 5);
  assert.deepEqual(summary.files[0], { path: "src/0", additions: 3, deletions: 1 });
});

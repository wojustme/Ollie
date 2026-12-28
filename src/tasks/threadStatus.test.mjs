import test from "node:test";
import assert from "node:assert/strict";
import { pendingByThread, threadStatus } from "./threadStatus.ts";
import { approvalShortcut, TURN_PERMISSIONS } from "../ipc/approvals.ts";

test("sidebar separates pending actions and gives them priority over automatic work", () => {
  const thread = { threadId: "one", status: "running" };
  const waiting = { threadId: "one", status: "pending" };
  const approvals = pendingByThread([waiting, waiting, { ...waiting, status: "expired" }]);
  const questions = pendingByThread([waiting, { ...waiting, threadId: "two" }]);
  const result = threadStatus(thread, approvals, questions, undefined, true, true);
  assert.equal(result.label, "待审批 2 · 待回答 1");
  assert.ok(result.attention);
  assert.equal(threadStatus(thread, approvals, questions, undefined, false, false).label,
    "Approvals 2 · Questions 1");
});

test("sidebar keeps queue pauses distinct from execution, review and failure", () => {
  const get = (status, paused = false, job) => threadStatus(
    { status, threadId: "one" }, new Map(), new Map(), job, paused, true);
  assert.equal(get("idle", true).attention, true);
  assert.equal(get("running").kind, "running");
  assert.equal(get("error").kind, "error");
  assert.equal(get("idle", false, { kind: "review" }).label, "审查排队中");
  assert.equal(get("awaiting_question").label, "待回答 1");
  assert.equal(get("idle").attention, false);
});

test("approval shortcuts require a live request, an offered grant and a deliberate keystroke", () => {
  const request = { status: "pending", toolName: "Bash", detail: {}, riskLevel: "medium" };
  const key = { key: "a" };
  for (const modifier of ["altKey","ctrlKey","metaKey","isComposing","repeat","defaultPrevented","shiftKey"]) {
    assert.equal(approvalShortcut(request, { ...key, [modifier]: true }), null);
  }
  assert.equal(approvalShortcut(request, key), "allow");
  assert.equal(approvalShortcut(request, { key: "t" }), "allow_turn");
  assert.equal(approvalShortcut({ ...request, status: "expired" }, key), null);
  const remember = { key: "A", shiftKey: true };
  assert.equal(approvalShortcut(request, remember), null);
  const onlyRemember = { ...request, detail: { options: [{kind: "allow_always"}] } };
  assert.equal(approvalShortcut(onlyRemember, remember), "allow_always");
  assert.equal(approvalShortcut(onlyRemember, key), null);
  for (const option of [{ riskLevel: "high" }, { toolName: TURN_PERMISSIONS }]) {
    for (const event of [key, remember, { key: "t" }]) {
      assert.equal(approvalShortcut({ ...request, ...option }, event), null);
    }
    assert.equal(approvalShortcut({ ...request, ...option }, { key: "d" }), "deny");
  }
});

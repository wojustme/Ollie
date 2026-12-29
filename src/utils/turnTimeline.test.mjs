import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranslator } from "../i18n/index.ts";
import {
  resolveTurnHeaderStatus,
  timelineChanges,
  timelineToolRows,
  turnWaitLabel,
  turnWaitState,
} from "./turnTimeline.ts";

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

test("resolveTurnHeaderStatus maps every turn lifecycle state cleanly without changing shared status keys", () => {
  const tZh = createTranslator("zh-CN");
  const tEn = createTranslator("en-US");
  const baseTurn = {
    startedAt: "2026-12-29T13:38:12Z",
    completedAt: "2026-12-29T13:38:31Z",
    errorMessage: null,
    olliePaused: false,
    toolCalls: [],
    planItems: [],
  };

  // Running with active tool (non-clickable to avoid accidental stops)
  const running = resolveTurnHeaderStatus(
    {
      ...baseTurn,
      status: "running",
      completedAt: null,
      toolCalls: [{ callId: "1", name: "read_file", status: "running" }],
    },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: null, displayError: null }
  );
  assert.equal(running.tone, "running");
  assert.equal(running.label, "运行中");
  assert.equal(running.action, null);
  assert.match(running.tooltip, /当前执行 读取文件/);

  // Pending maps to 运行中 and prioritizes active plan step when present
  const pending = resolveTurnHeaderStatus(
    {
      ...baseTurn,
      status: "pending",
      completedAt: null,
      planItems: [{ id: "p1", title: "检查测试覆盖率", status: "in_progress" }],
    },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: null, displayError: null }
  );
  assert.equal(pending.tone, "running");
  assert.equal(pending.label, "运行中");
  assert.match(pending.tooltip, /检查测试覆盖率/);

  // Running + awaiting approval -> clickable jump_pending
  const waitingApproval = resolveTurnHeaderStatus(
    { ...baseTurn, status: "running", completedAt: null },
    "approval",
    { locale: "zh-CN", builtin: true, t: tZh, durationText: null, displayError: null }
  );
  assert.equal(waitingApproval.tone, "waiting");
  assert.equal(waitingApproval.label, "运行中 · 待审批");
  assert.equal(waitingApproval.action, "jump_pending");
  assert.match(waitingApproval.tooltip, /点击定位下方待处理卡片/);

  // Running + pause requested -> non-clickable waiting
  const paused = resolveTurnHeaderStatus(
    { ...baseTurn, status: "running", completedAt: null, olliePaused: true },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: null, displayError: null }
  );
  assert.equal(paused.tone, "waiting");
  assert.equal(paused.label, "运行中 · 已暂停");
  assert.equal(paused.action, null);

  // Completed with recovered intermediate tool failures + denial
  const completedRecovered = resolveTurnHeaderStatus(
    {
      ...baseTurn,
      status: "completed",
      toolCalls: [
        { callId: "1", name: "invalid_tool", status: "denied" },
        { callId: "2", name: "computer_type", status: "failed" },
        { callId: "3", name: "computer_click", status: "failed" },
      ],
    },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: "19 秒", displayError: null }
  );
  assert.equal(completedRecovered.tone, "completed");
  assert.equal(completedRecovered.label, "运行成功");
  assert.equal(completedRecovered.action, null);
  assert.match(completedRecovered.tooltip, /耗时 19 秒/);
  assert.match(completedRecovered.tooltip, /中途 2 项工具失败，本轮已完成/);
  assert.match(completedRecovered.tooltip, /1 项已拒绝/);

  // Failed with banner -> clickable jump_error; without banner -> non-clickable
  const failed = resolveTurnHeaderStatus(
    { ...baseTurn, status: "failed", errorMessage: "HTTP 429 rate limited" },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: "19 秒", displayError: "触发速率限制" }
  );
  assert.equal(failed.tone, "failed");
  assert.equal(failed.label, "运行失败");
  assert.equal(failed.action, "jump_error");
  assert.match(failed.tooltip, /触发速率限制/);
  assert.match(failed.tooltip, /点击定位底部错误详情/);

  const failedNoBanner = resolveTurnHeaderStatus(
    { ...baseTurn, status: "failed", errorMessage: null },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: "5 秒", displayError: null }
  );
  assert.equal(failedNoBanner.tone, "failed");
  assert.equal(failedNoBanner.label, "运行失败");
  assert.equal(failedNoBanner.action, null);

  // Cancelled stays 已取消
  const cancelled = resolveTurnHeaderStatus(
    { ...baseTurn, status: "cancelled" },
    null,
    { locale: "zh-CN", builtin: true, t: tZh, durationText: "7 秒", displayError: null }
  );
  assert.equal(cancelled.tone, "cancelled");
  assert.equal(cancelled.label, "已取消");
  assert.equal(cancelled.action, null);
  assert.match(cancelled.tooltip, /本轮已手动中止/);

  // English labels and preservation of shared status keys used elsewhere
  assert.equal(
    resolveTurnHeaderStatus({ ...baseTurn, status: "completed" }, null, {
      locale: "en-US", builtin: false, t: tEn, durationText: "14s", displayError: null,
    }).label,
    "Succeeded"
  );
  assert.equal(
    resolveTurnHeaderStatus({ ...baseTurn, status: "running", completedAt: null }, "approval", {
      locale: "en-US", builtin: false, t: tEn, durationText: null, displayError: null,
    }).label,
    "Running · Awaiting approval"
  );
  assert.equal(tZh("turnStatusRunning"), "执行中");
  assert.equal(tZh("turnStatusCompleted"), "已完成");
  assert.equal(tZh("turnStatusFailed"), "失败");
  assert.equal(tZh("turnStatusCancelled"), "已取消");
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

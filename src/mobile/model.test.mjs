import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCoalescedDeltasToTurns,
  applyControlEvent,
  applyStreamEventsToTurns,
  applyStreamEventToTurns,
  batchTurnDeltas,
  buildMobileDraftThread,
  canLowerModeTo,
  canSelectModeOnMobile,
  canWriteToDesktop,
  computePullRefreshOffset,
  createStreamingDeltaBuffer,
  doesEventMutateSnapshot,
  isDeletionEntryProtected,
  isEventFreshForSnapshot,
  isGenerationCurrent,
  isMobileDraftThreadId,
  isProjectInteractive,
  mergeFetchedTurns,
  mergeOlderTurnsPage,
  mergeReceiptStage,
  mobileDraftKey,
  PULL_REFRESH_MAX_PX,
  PULL_REFRESH_THRESHOLD_PX,
  resolveEffectiveKeepWorkspaces,
} from "./model.ts";

function makeTurn(overrides = {}) {
  return {
    reviewOfSeq: null,
    handoffFromAgentId: null,
    turnId: "turn-1",
    threadId: "th-1",
    seq: 1,
    agentId: "codex",
    modelId: null,
    reasoningEffort: null,
    inferenceSpeed: null,
    executionMode: "supervised",
    prompt: "Implement LAN streaming",
    attachments: [],
    steeringNotes: [],
    assistantText: "",
    reasoningText: "",
    toolCalls: [],
    planItems: [],
    status: "running",
    errorMessage: null,
    preSnapshotRef: null,
    postSnapshotRef: null,
    footprint: null,
    usage: null,
    contextMode: "default",
    startedAt: "2027-01-01T08:00:00Z",
    completedAt: null,
    ...overrides,
  };
}

function makeToolCall(overrides = {}) {
  return {
    parentCallId: null,
    callId: "call-1",
    name: "read_file",
    kind: "read",
    inputSummary: "src-tauri/src/engine.rs",
    outputPreview: "",
    status: "running",
    startedAt: "2027-01-01T08:00:01Z",
    completedAt: null,
    ...overrides,
  };
}

function makeSnapshot(overrides = {}) {
  return {
    serverEpoch: "epoch-1",
    cursor: 10,
    authVersion: 1,
    host: { hostPubkeyB64: "pk", fingerprint: "ollie:11", displayName: "MacBook Pro" },
    device: { deviceId: "d1" },
    projects: [],
    connectedSshIdentities: [],
    threads: [{ threadId: "th-1", status: "idle" }],
    pendingApprovals: [],
    pendingQuestions: [],
    queues: [],
    runningTurns: [],
    desktopOnBattery: false,
    desktopKeepAwakeActive: true,
    ...overrides,
  };
}

test("lower-only execution mode ratchet allows keeping or lowering and blocks elevation", () => {
  assert.equal(canLowerModeTo("auto", "auto"), true);
  assert.equal(canLowerModeTo("auto", "accept_edits"), true);
  assert.equal(canLowerModeTo("auto", "supervised"), true);
  assert.equal(canLowerModeTo("supervised", "plan"), true);

  assert.equal(canLowerModeTo("supervised", "accept_edits"), false);
  assert.equal(canLowerModeTo("accept_edits", "auto"), false);
  assert.equal(canLowerModeTo("plan", "supervised"), false);
});

test("two-layer readiness gate requires both linkReady and controlReady", () => {
  const base = {
    phase: "resyncing",
    linkReady: true,
    controlReady: false,
    connectionGeneration: 2,
    host: null,
    deviceId: "mdev-1",
    activeEndpoint: "192.168.31.42:51820",
    serverEpoch: "epoch-1",
    lastCursor: 10,
    latencyMs: 12,
    reconnecting: false,
    reconnectAttempt: 0,
    sasCode: null,
    lastError: null,
  };
  assert.equal(canWriteToDesktop(base), false);
  assert.equal(canWriteToDesktop({ ...base, phase: "ready", controlReady: true }), true);
  assert.equal(
    canWriteToDesktop({
      ...base,
      phase: "offline",
      linkReady: false,
      controlReady: false,
      reconnecting: true,
      reconnectAttempt: 2,
    }),
    false
  );
  assert.equal(isGenerationCurrent(2, 1), false);
  assert.equal(isGenerationCurrent(2, 2), true);
});

test("SSH project interactivity tracks Desktop connectedSshIdentities", () => {
  const sshProj = {
    projectId: "p-ssh",
    name: "gpu-trainer",
    ssh: { identity: "dev@gpu-01:22" },
  };
  const localProj = { projectId: "p-local", name: "Ollie", ssh: null };

  assert.equal(isProjectInteractive(localProj, []), true);
  assert.equal(isProjectInteractive(sshProj, []), false);
  assert.equal(isProjectInteractive(sshProj, ["dev@gpu-01:22"]), true);
});

test("applyControlEvent deduplicates stale cursors, detects epoch drift, and syncs all control events", () => {
  const snap = makeSnapshot();

  // Duplicate/old cursor is ignored
  const dup = applyControlEvent(snap, {
    serverEpoch: "epoch-1",
    cursor: 10,
    authVersion: 1,
    payload: { type: "ssh_status_changed", identity: "gpu@host", connected: true },
  });
  assert.equal(dup.applied, false);
  assert.equal(dup.snapshot.connectedSshIdentities.length, 0);
  assert.equal(
    isEventFreshForSnapshot(snap, {
      serverEpoch: "epoch-1",
      cursor: 10,
      authVersion: 1,
      payload: { type: "turn_delta", thread_id: "th-1", turn_id: "turn-1", text_delta: "x", reasoning_delta: null },
    }),
    false
  );

  // Fresh cursor updates SSH online list
  const fresh = applyControlEvent(snap, {
    serverEpoch: "epoch-1",
    cursor: 11,
    authVersion: 1,
    payload: { type: "ssh_status_changed", identity: "gpu@host", connected: true },
  });
  assert.equal(fresh.applied, true);
  assert.equal(fresh.snapshot.cursor, 11);
  assert.deepEqual(fresh.snapshot.connectedSshIdentities, ["gpu@host"]);
  assert.equal(fresh.needsResync, false);

  // Pure streaming turn_delta does not mutate snapshot fields other than cursor
  assert.equal(
    doesEventMutateSnapshot({
      serverEpoch: "epoch-1",
      cursor: 12,
      authVersion: 1,
      payload: {
        type: "turn_delta",
        thread_id: "th-1",
        turn_id: "turn-1",
        text_delta: "hi",
        reasoning_delta: null,
      },
    }),
    false
  );

  // turn_started & turn_save_failed update runningTurns and thread error status
  const started = applyControlEvent(fresh.snapshot, {
    serverEpoch: "epoch-1",
    cursor: 12,
    authVersion: 1,
    payload: { type: "turn_started", turn: makeTurn({ turnId: "turn-9", threadId: "th-1" }) },
  });
  assert.deepEqual(started.snapshot.runningTurns, [{ threadId: "th-1", turnId: "turn-9" }]);

  const saveFailed = applyControlEvent(started.snapshot, {
    serverEpoch: "epoch-1",
    cursor: 13,
    authVersion: 1,
    payload: {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "turn_save_failed",
        failure: {
          turn: makeTurn({ turnId: "turn-9", threadId: "th-1", status: "failed" }),
          error: "disk full",
        },
      },
    },
  });
  assert.equal(saveFailed.snapshot.runningTurns.length, 0);
  assert.equal(saveFailed.snapshot.threads[0].status, "error");

  // Different serverEpoch forces resync
  const drift = applyControlEvent(saveFailed.snapshot, {
    serverEpoch: "epoch-2",
    cursor: 1,
    authVersion: 1,
    payload: { type: "power_status_changed", on_battery: true, keep_awake_active: false },
  });
  assert.equal(drift.needsResync, true);
  assert.equal(drift.applied, false);

  // Receipt stage progression is monotonic
  assert.equal(mergeReceiptStage("persisted", "queued"), "queued");
  assert.equal(mergeReceiptStage("running", "persisted"), "running");
});

test("applyStreamEventToTurns handles full turn_started -> delta burst -> tools/plan/metadata -> turn_finished lifecycle", () => {
  const wrap = (cursor, payload) => ({
    serverEpoch: "epoch-1",
    cursor,
    authVersion: 1,
    payload,
  });

  let state = {};
  state = applyStreamEventToTurns(
    state,
    wrap(1, { type: "turn_started", turn: makeTurn({ turnId: "t1", seq: 1 }) })
  );
  assert.equal(state["th-1"].length, 1);
  assert.equal(state["th-1"][0].assistantText, "");

  // Multi-chunk streaming burst (text + reasoning)
  state = applyStreamEventsToTurns(state, [
    wrap(2, {
      type: "turn_delta",
      thread_id: "th-1",
      turn_id: "t1",
      text_delta: null,
      reasoning_delta: "Step 1: inspect ws.rs. ",
    }),
    wrap(3, {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "tool_call_updated",
        threadId: "th-1",
        turnId: "t1",
        toolCall: makeToolCall({ callId: "c1", status: "running" }),
      },
    }),
    wrap(4, {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "tool_call_updated",
        threadId: "th-1",
        turnId: "t1",
        toolCall: makeToolCall({
          callId: "c1",
          status: "completed",
          outputPreview: "read 380 lines",
        }),
      },
    }),
    wrap(5, {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "plan_updated",
        threadId: "th-1",
        turnId: "t1",
        planItems: [{ id: "p1", title: "Enable TCP_NODELAY", status: "completed" }],
      },
    }),
    wrap(6, {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "turn_metadata_updated",
        threadId: "th-1",
        turnId: "t1",
        modelId: "gpt-5",
        reasoningEffort: "high",
        inferenceSpeed: "fast",
      },
    }),
    wrap(7, {
      type: "turn_delta",
      thread_id: "th-1",
      turn_id: "t1",
      text_delta: "已完成一次性 Token 配对，",
      reasoning_delta: null,
    }),
    wrap(8, {
      type: "turn_delta",
      thread_id: "th-1",
      turn_id: "t1",
      text_delta: "准备运行单元测试。",
      reasoning_delta: null,
    }),
  ]);

  const live = state["th-1"][0];
  assert.equal(live.reasoningText, "Step 1: inspect ws.rs. ");
  assert.equal(live.assistantText, "已完成一次性 Token 配对，准备运行单元测试。");
  assert.equal(live.toolCalls.length, 1);
  assert.equal(live.toolCalls[0].status, "completed");
  assert.equal(live.toolCalls[0].outputPreview, "read 380 lines");
  assert.equal(live.planItems.length, 1);
  assert.equal(live.modelId, "gpt-5");
  assert.equal(live.reasoningEffort, "high");

  // Repeated turn_started MUST NOT wipe already streamed text
  const dupStart = applyStreamEventToTurns(
    state,
    wrap(9, { type: "turn_started", turn: makeTurn({ turnId: "t1", seq: 1 }) })
  );
  assert.equal(dupStart, state);

  // Turn finishes with canonical text; preserves resolved metadata if omitted on final record
  state = applyStreamEventToTurns(
    state,
    wrap(10, {
      type: "turn_finished",
      turn: makeTurn({
        turnId: "t1",
        seq: 1,
        status: "completed",
        assistantText: "已完成一次性 Token 配对，准备运行单元测试。",
        modelId: null,
        completedAt: "2027-01-01T08:00:05Z",
      }),
    })
  );
  assert.equal(state["th-1"][0].status, "completed");
  assert.equal(state["th-1"][0].modelId, "gpt-5");

  // Late-delta immunity: late turn_delta / tool_call_updated / plan_updated MUST NOT resurrect or mutate a finished turn
  const afterLate = applyStreamEventsToTurns(state, [
    wrap(11, {
      type: "turn_delta",
      thread_id: "th-1",
      turn_id: "t1",
      text_delta: "STALE GARBAGE",
      reasoning_delta: "STALE",
    }),
    wrap(12, {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "tool_call_updated",
        threadId: "th-1",
        turnId: "t1",
        toolCall: makeToolCall({ callId: "c-late" }),
      },
    }),
    wrap(13, {
      type: "turn_started",
      turn: makeTurn({ turnId: "t1", seq: 1, status: "running" }),
    }),
  ]);
  assert.equal(afterLate, state);
  assert.equal(afterLate["th-1"][0].status, "completed");
  assert.equal(afterLate["th-1"][0].assistantText, "已完成一次性 Token 配对，准备运行单元测试。");
});

test("createStreamingDeltaBuffer coalesces burst deltas into one 60fps frame and discards on turn_finished", () => {
  let turnsByThread = applyStreamEventToTurns(
    {},
    { type: "turn_started", turn: makeTurn({ turnId: "t-burst", seq: 1 }) }
  );

  const scheduled = new Map();
  let nextId = 1;
  let flushCount = 0;

  const buffer = createStreamingDeltaBuffer({
    onFlush(deltas) {
      flushCount += 1;
      turnsByThread = applyCoalescedDeltasToTurns(turnsByThread, deltas);
    },
    scheduleFrame(cb) {
      const id = nextId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      scheduled.delete(id);
    },
    isHidden: () => false,
  });

  // Burst of 20 token chunks + 2 tool updates in the same frame -> only 1 rAF scheduled!
  for (let i = 0; i < 20; i += 1) {
    const buffered = buffer.enqueueEvent({
      serverEpoch: "epoch-1",
      cursor: i + 1,
      authVersion: 1,
      payload: {
        type: "turn_delta",
        thread_id: "th-1",
        turn_id: "t-burst",
        text_delta: `w${i} `,
        reasoning_delta: i === 0 ? "plan " : null,
      },
    });
    assert.equal(buffered, true);
  }
  assert.equal(
    buffer.enqueueEvent({
      serverEpoch: "epoch-1",
      cursor: 21,
      authVersion: 1,
      payload: {
        type: "engine_event",
        thread_id: "th-1",
        event: {
          type: "tool_call_updated",
          threadId: "th-1",
          turnId: "t-burst",
          toolCall: makeToolCall({ callId: "tc-1", status: "running" }),
        },
      },
    }),
    true
  );
  assert.equal(
    buffer.enqueueEvent({
      serverEpoch: "epoch-1",
      cursor: 22,
      authVersion: 1,
      payload: {
        type: "engine_event",
        thread_id: "th-1",
        event: {
          type: "tool_call_updated",
          threadId: "th-1",
          turnId: "t-burst",
          toolCall: makeToolCall({ callId: "tc-1", status: "completed", outputPreview: "done" }),
        },
      },
    }),
    true
  );

  assert.equal(scheduled.size, 1);
  assert.equal(flushCount, 0);
  assert.equal(buffer.hasPending(), true);

  // Tick the single animation frame
  const [frameCb] = scheduled.values();
  scheduled.clear();
  frameCb();

  assert.equal(flushCount, 1);
  assert.equal(buffer.hasPending(), false);
  const expectedText = Array.from({ length: 20 }, (_, i) => `w${i} `).join("");
  assert.equal(turnsByThread["th-1"][0].assistantText, expectedText);
  assert.equal(turnsByThread["th-1"][0].reasoningText, "plan ");
  assert.equal(turnsByThread["th-1"][0].toolCalls.length, 1);
  assert.equal(turnsByThread["th-1"][0].toolCalls[0].status, "completed");

  // Buffer another chunk, then turn_finished arrives BEFORE next frame -> stale chunk discarded!
  buffer.enqueueEvent({
    type: "turn_delta",
    thread_id: "th-1",
    turn_id: "t-burst",
    text_delta: "UNCOMMITTED_TAIL",
    reasoning_delta: null,
  });
  assert.equal(buffer.hasPending(), true);

  const finishEv = {
    type: "turn_finished",
    turn: makeTurn({
      turnId: "t-burst",
      seq: 1,
      status: "completed",
      assistantText: expectedText + "FINAL",
    }),
  };
  assert.equal(buffer.enqueueEvent(finishEv), false);
  assert.equal(buffer.hasPending(), false);
  assert.equal(scheduled.size, 0);

  turnsByThread = applyStreamEventToTurns(turnsByThread, finishEv);
  assert.equal(turnsByThread["th-1"][0].assistantText, expectedText + "FINAL");
  buffer.dispose();
});

test("batchTurnDeltas and mergeFetchedTurns preserve chronological order and live streaming progress", () => {
  const coalesced = batchTurnDeltas([
    { type: "turn_delta", thread_id: "th-1", turn_id: "t1", text_delta: "Hello ", reasoning_delta: null },
    { type: "turn_delta", thread_id: "th-1", turn_id: "t1", text_delta: "world", reasoning_delta: "hmm" },
    {
      type: "tool_call_updated",
      threadId: "th-1",
      turnId: "t1",
      toolCall: makeToolCall({ callId: "c1", status: "completed" }),
    },
  ]);
  assert.equal(coalesced.length, 1);
  assert.equal(coalesced[0].textDelta, "Hello world");
  assert.equal(coalesced[0].reasoningDelta, "hmm");
  assert.equal(coalesced[0].toolCalls.length, 1);

  // Stale turns_page returning empty running turn must not clobber live streamed text
  const existing = [
    makeTurn({ turnId: "t1", seq: 1, status: "running", assistantText: "already streamed 100 chars" }),
    makeTurn({ turnId: "t2", seq: 2, status: "running", assistantText: "brand new live turn" }),
  ];
  const fetched = [makeTurn({ turnId: "t1", seq: 1, status: "running", assistantText: "" })];
  const merged = mergeFetchedTurns(existing, fetched);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].assistantText, "already streamed 100 chars");
  assert.equal(merged[1].turnId, "t2");
});

test("canSelectModeOnMobile enforces elevation flag, project ceiling, and SSH CLI rules", () => {
  const uncappedLocal = { projectId: "p1", ssh: null, maxExecutionMode: null };
  const cappedLocal = { projectId: "p2", ssh: null, maxExecutionMode: "accept_edits" };
  const sshProject = {
    projectId: "p3",
    ssh: { identity: "dev@host", target: { host: "host", port: 22 } },
    maxExecutionMode: null,
  };

  // Default allowElevation = true permits bidirectional switching up to ceiling
  assert.equal(canSelectModeOnMobile("plan", "auto", uncappedLocal, "codex", true), true);
  assert.equal(canSelectModeOnMobile("plan", "accept_edits", cappedLocal, "codex", true), true);
  assert.equal(canSelectModeOnMobile("plan", "auto", cappedLocal, "codex", true), false);

  // Non-ollie SSH CLI threads remain limited to plan | supervised
  assert.equal(canSelectModeOnMobile("plan", "supervised", sshProject, "codex", true), true);
  assert.equal(canSelectModeOnMobile("supervised", "accept_edits", sshProject, "codex", true), false);
  // Built-in ollie agent on SSH is allowed up to project ceiling
  assert.equal(canSelectModeOnMobile("supervised", "auto", sshProject, "ollie", true), true);

  // When device elevation is disabled, lower-only ratchet applies
  assert.equal(canSelectModeOnMobile("supervised", "plan", uncappedLocal, "codex", false), true);
  assert.equal(canSelectModeOnMobile("supervised", "accept_edits", uncappedLocal, "codex", false), false);
});

test("applyControlEvent updates sshAgents map on ssh_status_changed", () => {
  const snap = makeSnapshot({ sshAgents: {} });
  const connected = applyControlEvent(snap, {
    serverEpoch: "epoch-1",
    cursor: 11,
    authVersion: 1,
    payload: {
      type: "ssh_status_changed",
      identity: "dev@box",
      connected: true,
      agents: [{ agentId: "codex", installed: true }],
    },
  });
  assert.equal(connected.applied, true);
  assert.deepEqual(connected.snapshot.connectedSshIdentities, ["dev@box"]);
  assert.equal(connected.snapshot.sshAgents["dev@box"].length, 1);

  const disconnected = applyControlEvent(connected.snapshot, {
    serverEpoch: "epoch-1",
    cursor: 12,
    authVersion: 1,
    payload: {
      type: "ssh_status_changed",
      identity: "dev@box",
      connected: false,
    },
  });
  assert.deepEqual(disconnected.snapshot.connectedSshIdentities, []);
  assert.equal(disconnected.snapshot.sshAgents["dev@box"], undefined);
});

test("mobile draft thread keys and records align with desktop draft-until-first-send behavior", () => {
  assert.equal(mobileDraftKey(null), "__draft__:direct");
  assert.equal(mobileDraftKey("proj-42"), "__draft__:proj-42");
  assert.equal(isMobileDraftThreadId("__draft__:direct"), true);
  assert.equal(isMobileDraftThreadId("__draft__:proj-42"), true);
  assert.equal(isMobileDraftThreadId("th-123"), false);

  const draft = buildMobileDraftThread({
    project: { projectId: "proj-42" },
    agentId: "claude",
    modelId: "claude-sonnet-4-6",
    reasoningEffort: "high",
    inferenceSpeed: null,
    executionMode: "accept_edits",
  });
  assert.equal(draft.threadId, "__draft__:proj-42");
  assert.equal(draft.projectId, "proj-42");
  assert.equal(draft.activeAgentId, "claude");
  assert.equal(draft.executionMode, "accept_edits");
  assert.equal(draft.archived, false);
});

test("initial desktop history fetch and older-page pagination preserve all completed turns", () => {
  const latestPage = [
    makeTurn({ turnId: "t3", seq: 3, status: "completed", prompt: "Q3", assistantText: "A3" }),
    makeTurn({ turnId: "t4", seq: 4, status: "completed", prompt: "Q4", assistantText: "A4" }),
  ];
  const initial = mergeFetchedTurns([], latestPage);
  assert.deepEqual(
    initial.map((t) => t.turnId),
    ["t3", "t4"]
  );

  const olderPage = [
    makeTurn({ turnId: "t1", seq: 1, status: "completed", prompt: "Q1", assistantText: "A1" }),
    makeTurn({ turnId: "t2", seq: 2, status: "completed", prompt: "Q2", assistantText: "A2" }),
  ];
  const paginated = mergeOlderTurnsPage(initial, olderPage);
  assert.deepEqual(
    paginated.map((t) => t.turnId),
    ["t1", "t2", "t3", "t4"]
  );
});

test("mobile thread deletion safety locks keepWorkspaces for protected worktrees or missing workspaceActions", () => {
  for (const state of ["dirty", "unmerged", "dirty_unmerged", "unknown"]) {
    assert.equal(isDeletionEntryProtected({ state }), true);
    const resolved = resolveEffectiveKeepWorkspaces({
      entry: { state },
      requestedKeep: false,
      canWorkspaceActions: true,
    });
    assert.deepEqual(resolved, {
      hasLocalWorktree: true,
      mustKeep: true,
      keepWorkspaces: true,
    });
  }

  // Clean worktree allows cleanup when device has workspaceActions
  assert.equal(isDeletionEntryProtected({ state: "clean" }), false);
  assert.deepEqual(
    resolveEffectiveKeepWorkspaces({
      entry: { state: "clean" },
      requestedKeep: false,
      canWorkspaceActions: true,
    }),
    { hasLocalWorktree: true, mustKeep: false, keepWorkspaces: false }
  );

  // Clean worktree stays locked to keepWorkspaces=true when workspaceActions is disabled
  assert.deepEqual(
    resolveEffectiveKeepWorkspaces({
      entry: { state: "clean" },
      requestedKeep: false,
      canWorkspaceActions: false,
    }),
    { hasLocalWorktree: true, mustKeep: true, keepWorkspaces: true }
  );

  // Shared, remote, and direct chat threads do not show worktree toggle and keep default true
  for (const state of ["shared", "remote", "chat_empty", "chat_files"]) {
    assert.deepEqual(
      resolveEffectiveKeepWorkspaces({
        entry: { state },
        requestedKeep: false,
        canWorkspaceActions: true,
      }),
      { hasLocalWorktree: false, mustKeep: false, keepWorkspaces: true }
    );
  }
});

test("pull-to-refresh offset applies responsive damping and caps at max pull distance", () => {
  assert.equal(computePullRefreshOffset(0), 0);
  assert.equal(computePullRefreshOffset(-40), 0);
  assert.equal(computePullRefreshOffset(Number.NaN), 0);

  const mid = computePullRefreshOffset(60);
  assert.ok(mid > 0 && mid < PULL_REFRESH_THRESHOLD_PX);

  const armed = computePullRefreshOffset(Math.ceil(PULL_REFRESH_THRESHOLD_PX / 0.55) + 4);
  assert.ok(armed >= PULL_REFRESH_THRESHOLD_PX && armed < PULL_REFRESH_MAX_PX);

  assert.equal(computePullRefreshOffset(1000), PULL_REFRESH_MAX_PX);
});

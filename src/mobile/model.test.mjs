import assert from "node:assert/strict";
import test from "node:test";
import {
  appendSteeringNoteToTurns,
  applyCoalescedDeltasToTurns,
  applyControlEvent,
  applyStreamEventsToTurns,
  applyStreamEventToTurns,
  batchTurnDeltas,
  buildMobileDraftThread,
  canLowerModeTo,
  canSelectModeOnMobile,
  canSteerQueuedEntry,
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
  mobileQueueContextChanged,
  mobileQueueNeedsReview,
  mobileQueueSettings,
  PULL_REFRESH_MAX_PX,
  PULL_REFRESH_THRESHOLD_PX,
  reorderQueueEntries,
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
  assert.equal(live.requestedModelId, null);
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

test("reorderQueueEntries moves dragged entry to target position and rejects no-ops", () => {
  const entries = [
    { requestId: "r1", input: { prompt: "first" } },
    { requestId: "r2", input: { prompt: "second" } },
    { requestId: "r3", input: { prompt: "third" } },
  ];

  // Move last to first
  const up = reorderQueueEntries(entries, "r3", "r1");
  assert.deepEqual(
    up.map((e) => e.requestId),
    ["r3", "r1", "r2"]
  );

  // Move first to last
  const down = reorderQueueEntries(entries, "r1", "r3");
  assert.deepEqual(
    down.map((e) => e.requestId),
    ["r2", "r3", "r1"]
  );

  // Same item or unknown ID is a no-op
  assert.equal(reorderQueueEntries(entries, "r2", "r2"), null);
  assert.equal(reorderQueueEntries(entries, "missing", "r1"), null);
});

test("canSteerQueuedEntry mirrors Desktop steering eligibility rules for CLI and built-in Ollie", () => {
  const thread = {
    threadId: "th-1",
    projectId: null,
    activeAgentId: "codex",
    activeModelId: "gpt-5",
    executionMode: "supervised",
    worktreePath: null,
    worktreeBranch: null,
    historyEpoch: 2,
  };
  const activeTurn = makeTurn({
    turnId: "turn-1",
    threadId: "th-1",
    agentId: "codex",
    modelId: "gpt-5",
    executionMode: "supervised",
    status: "running",
  });
  const baseEntry = {
    requestId: "req-1",
    uncertain: false,
    historyEpoch: 2,
    projectId: null,
    worktreePath: null,
    worktreeBranch: null,
    repoRootPath: null,
    worktreePolicy: null,
    defaultBranch: null,
    sshIdentity: null,
    input: {
      threadId: "th-1",
      prompt: "Focus on unit tests",
      attachments: [],
      agentId: "codex",
      modelId: "gpt-5",
      executionMode: "supervised",
    },
  };

  const ok = canSteerQueuedEntry({
    entry: baseEntry,
    activeTurn,
    thread,
    project: null,
    customAgents: [],
    sshConnected: true,
    canWrite: true,
    steeringRequestId: null,
    editingRequestId: null,
  });
  assert.deepEqual(ok, { supported: true, enabled: true, reason: "ok" });

  // Built-in Ollie hides per-item steer (uses OllieTurnControls instead, matching Desktop)
  const ollie = canSteerQueuedEntry({
    entry: { ...baseEntry, input: { ...baseEntry.input, agentId: "ollie" } },
    activeTurn: { ...activeTurn, agentId: "ollie" },
    thread: { ...thread, activeAgentId: "ollie" },
    project: null,
    customAgents: [],
    sshConnected: true,
    canWrite: true,
    steeringRequestId: null,
    editingRequestId: null,
  });
  assert.deepEqual(ollie, { supported: false, enabled: false, reason: "builtin" });

  // Attachments block steering with explicit reason
  const withAtt = canSteerQueuedEntry({
    entry: {
      ...baseEntry,
      input: { ...baseEntry.input, attachments: [{ attachmentId: "a1", name: "shot.png" }] },
    },
    activeTurn,
    thread,
    project: null,
    customAgents: [],
    sshConnected: true,
    canWrite: true,
    steeringRequestId: null,
    editingRequestId: null,
  });
  assert.deepEqual(withAtt, { supported: true, enabled: false, reason: "attachments" });

  // Lower-permission queued message cannot steer a higher-permission running turn
  const lowerMode = canSteerQueuedEntry({
    entry: { ...baseEntry, input: { ...baseEntry.input, executionMode: "plan" } },
    activeTurn: { ...activeTurn, executionMode: "auto" },
    thread: { ...thread, executionMode: "auto" },
    project: null,
    customAgents: [],
    sshConnected: true,
    canWrite: true,
    steeringRequestId: null,
    editingRequestId: null,
  });
  assert.equal(lowerMode.enabled, false);

  // Uncertain entry or review turn cannot be steered
  assert.equal(
    canSteerQueuedEntry({
      entry: { ...baseEntry, uncertain: true },
      activeTurn,
      thread,
      project: null,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    false
  );
  assert.equal(
    canSteerQueuedEntry({
      entry: baseEntry,
      activeTurn: { ...activeTurn, reviewOfSeq: 1 },
      thread,
      project: null,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    false
  );

  // SSH claude does not support steering; SSH codex does when connected
  const sshProject = {
    projectId: "p-ssh",
    repoRootPath: "/srv/app",
    worktreePolicy: "shared",
    defaultBranch: "main",
    ssh: { identity: "dev@host:22" },
  };
  const sshEntry = {
    ...baseEntry,
    projectId: "p-ssh",
    repoRootPath: "/srv/app",
    worktreePolicy: "shared",
    defaultBranch: "main",
    sshIdentity: "dev@host:22",
  };
  assert.equal(
    canSteerQueuedEntry({
      entry: { ...sshEntry, input: { ...sshEntry.input, agentId: "claude" } },
      activeTurn: { ...activeTurn, agentId: "claude" },
      thread: { ...thread, projectId: "p-ssh", activeAgentId: "claude" },
      project: sshProject,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    false
  );
  assert.equal(
    canSteerQueuedEntry({
      entry: sshEntry,
      activeTurn,
      thread: { ...thread, projectId: "p-ssh" },
      project: sshProject,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    true
  );

  // Default-model turn after turn_metadata_updated (modelId resolved to "gpt-6.3-astra",
  // requestedModelId preserved as null) still allows steering a default-model queued entry.
  assert.equal(
    canSteerQueuedEntry({
      entry: { ...baseEntry, input: { ...baseEntry.input, modelId: null } },
      activeTurn: { ...activeTurn, modelId: "gpt-6.3-astra", requestedModelId: null },
      thread: { ...thread, activeModelId: null },
      project: null,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    true
  );

  // Claude alias turn ("sonnet" resolved to "claude-sonnet-4-6") still allows steering a "sonnet" entry.
  assert.equal(
    canSteerQueuedEntry({
      entry: { ...baseEntry, input: { ...baseEntry.input, agentId: "claude", modelId: "sonnet" } },
      activeTurn: {
        ...activeTurn,
        agentId: "claude",
        modelId: "claude-sonnet-4-6",
        requestedModelId: "sonnet",
      },
      thread: { ...thread, activeAgentId: "claude", activeModelId: "sonnet" },
      project: null,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    true
  );

  // Explicit model turn without requestedModelId cannot be steered after switching to default (null).
  assert.equal(
    canSteerQueuedEntry({
      entry: { ...baseEntry, input: { ...baseEntry.input, modelId: null } },
      activeTurn: { ...activeTurn, modelId: "gpt-6.3-astra" },
      thread: { ...thread, activeModelId: null },
      project: null,
      customAgents: [],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    false
  );

  // Custom generic_stdio agent does not support steering even locally.
  assert.equal(
    canSteerQueuedEntry({
      entry: { ...baseEntry, input: { ...baseEntry.input, agentId: "custom-stdio" } },
      activeTurn: { ...activeTurn, agentId: "custom-stdio" },
      thread: { ...thread, activeAgentId: "custom-stdio" },
      project: null,
      customAgents: [
        {
          agentId: "custom-stdio",
          displayName: "Custom Stdio",
          command: ["echo"],
          protocol: "generic-stdio",
          envAllowlist: [],
          enabled: true,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      sshConnected: true,
      canWrite: true,
      steeringRequestId: null,
      editingRequestId: null,
    }).enabled,
    false
  );

  // mergeFetchedTurns preserves requestedModelId across live refreshes
  const refreshed = mergeFetchedTurns(
    [{ ...activeTurn, modelId: "gpt-6.3-astra", requestedModelId: null }],
    [{ ...activeTurn, modelId: null }]
  );
  assert.equal(refreshed[0].modelId, "gpt-6.3-astra");
  assert.equal(refreshed[0].requestedModelId, null);

  // Context & settings conflict helpers
  assert.equal(mobileQueueContextChanged(baseEntry, thread, null), false);
  assert.equal(mobileQueueContextChanged(baseEntry, { ...thread, historyEpoch: 3 }, null), true);
  const current = mobileQueueSettings(thread, null);
  assert.equal(
    mobileQueueNeedsReview({ agentId: "codex", modelId: "gpt-5", executionMode: "plan" }, current),
    false
  );
  assert.equal(
    mobileQueueNeedsReview({ agentId: "codex", modelId: "gpt-5", executionMode: "auto" }, current),
    true
  );
});

test("appendSteeringNoteToTurns appends trimmed note to active turn and skips finished turns", () => {
  const running = makeTurn({ turnId: "t-run", status: "running", steeringNotes: [] });
  const done = makeTurn({ turnId: "t-done", status: "completed", steeringNotes: [] });
  const initial = { "th-1": [done, running] };

  const afterRunning = appendSteeringNoteToTurns(initial, "th-1", "t-run", "  skip e2e  ", 0);
  assert.deepEqual(afterRunning["th-1"][1].steeringNotes, ["skip e2e"]);

  // Duplicate post-RPC append skipped when expectedPriorCount no longer matches
  const deduped = appendSteeringNoteToTurns(afterRunning, "th-1", "t-run", "skip e2e", 0);
  assert.equal(deduped, afterRunning);

  // Streaming turn_steered EngineEvent from Desktop updates Mobile live turn
  const fromStream = applyStreamEventToTurns(afterRunning, {
    serverEpoch: "epoch-1",
    cursor: 22,
    authVersion: 1,
    payload: {
      type: "engine_event",
      thread_id: "th-1",
      event: {
        type: "turn_steered",
        threadId: "th-1",
        turnId: "t-run",
        note: "steered from desktop",
      },
    },
  });
  assert.deepEqual(fromStream["th-1"][1].steeringNotes, ["skip e2e", "steered from desktop"]);

  const afterDone = appendSteeringNoteToTurns(fromStream, "th-1", "t-done", "late note");
  assert.equal(afterDone, fromStream);
});

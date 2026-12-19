import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_AGENT_IDS,
  DEFAULT_COMPACTION_POLICY,
  OllieError,
  requireInvariant,
  type DomainEvent,
  type OllieCommand,
  type ThreadDetailView,
  type TurnAttachmentRef,
  type TurnToolActivity,
  type WorkbenchBootstrapView,
} from "../src/index.ts";

test("BUILTIN_AGENT_IDS includes all 5 Phase 1 builtin CLI agents", () => {
  assert.deepEqual(BUILTIN_AGENT_IDS, ["codex", "claude", "traex", "antigravity", "dsh"]);
  assert.equal(DEFAULT_COMPACTION_POLICY.enabled, true);
  assert.equal(DEFAULT_COMPACTION_POLICY.hotTailTurns, 4);
  assert.equal(DEFAULT_COMPACTION_POLICY.warmTailTurns, 4);
});

test("requireInvariant throws OllieError with code when false", () => {
  assert.doesNotThrow(() => requireInvariant(true, "invalid_input", "ok"));
  assert.throws(
    () => requireInvariant(false, "conflict", "turn running"),
    (err: unknown) => err instanceof OllieError && err.code === "conflict" && err.message === "turn running",
  );
});

test("Phase 1 contract types support attachments, tool activities, CRUD commands/events, and checkpoints", () => {
  const attachment: TurnAttachmentRef = {
    name: "screenshot.png",
    mime: "image/png",
    sizeBytes: 1024,
    blobSha256: "abc123",
  };
  const activity: TurnToolActivity = {
    callId: "call_1",
    toolName: "shell",
    status: "completed",
    summary: "Ran unit tests",
    outputPreview: "4 passed",
    startedAt: "2026-12-19T10:00:00.000Z",
    finishedAt: "2026-12-19T10:00:02.000Z",
  };

  const cmds: OllieCommand[] = [
    {
      type: "project.update",
      projectId: "prj_1",
      name: "Renamed",
      defaultAgent: "claude",
      compaction: { hotTailTurns: 6 },
    },
    { type: "project.delete", projectId: "prj_1" },
    { type: "thread.rename", threadId: "th_1", title: "New Title" },
    { type: "thread.delete", threadId: "th_1", force: true },
    { type: "turn.submit", turnId: "t_1", threadId: "th_1", promptText: "Inspect", attachments: [attachment] },
    {
      type: "turn.complete",
      threadId: "th_1",
      turnId: "t_1",
      answerText: "Done",
      thinkingText: "Checked workspace state",
      postGitRef: null,
      usage: null,
      toolActivities: [activity],
    },
    {
      type: "turn.fail",
      threadId: "th_1",
      turnId: "t_1",
      failureReason: "boom",
      thinkingText: "Failed during tool call",
      toolActivities: [activity],
    },
  ];
  assert.equal(cmds.length, 7);

  const events: DomainEvent[] = [
    { type: "turn.thinking_delta", threadId: "th_1", turnId: "t_1", deltaText: "Step 1..." },
    { type: "turn.tool_activity", threadId: "th_1", turnId: "t_1", activity },
    {
      type: "thread.compaction_created",
      checkpoint: {
        checkpointId: "ckpt_1",
        threadId: "th_1",
        historyEpoch: 1,
        coveredToTurnId: "t_1",
        coveredTurnCount: 4,
        sourceDigest: "sha",
        summaryMarkdown: "## Summary",
        savedTokens: 1200,
        status: "active",
        createdAt: "2026-12-19T10:01:00.000Z",
      },
    },
  ];
  assert.equal(events.length, 3);

  const bootstrap: WorkbenchBootstrapView = {
    currentSeq: 1,
    projects: [],
    recentThreads: [],
    pendingApprovals: [],
    bots: [],
    checkpoints: [],
  };
  const detail: ThreadDetailView = {
    thread: {
      threadId: "th_1",
      projectId: null,
      worktreeId: null,
      title: "T",
      sourceSurface: "web",
      activeTurnId: null,
      runningTurnId: null,
      preferredAgent: "traex",
      preferredModel: "default",
      historyEpoch: 1,
      nativeSessionRef: null,
      nativeSessionKey: null,
      version: 1,
      createdBy: "usr_local_owner",
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
    },
    turns: [],
    footprints: {},
    pendingApprovals: [],
    checkpoints: [],
  };
  assert.deepEqual(bootstrap.checkpoints, []);
  assert.deepEqual(detail.checkpoints, []);
});

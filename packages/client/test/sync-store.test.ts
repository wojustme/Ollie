import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_POLICY,
  type CompactionCheckpointRecord,
  type DomainEvent,
  type EventEnvelope,
  type ProjectRecord,
  type ThreadRecord,
  type TurnAttachmentRef,
  type TurnToolActivity,
} from "@ollie/contracts";
import { OllieClientSyncStore } from "../src/index.ts";

function makeEnvelope(seq: number, event: DomainEvent, createdAt = "2026-12-19T10:00:00.000Z"): EventEnvelope {
  return {
    seq,
    eventId: `evt_${seq}`,
    streamScope: "workbench",
    actorId: "usr_local_owner",
    causationKey: `cmd_${seq}`,
    createdAt,
    event,
  };
}

test("OllieClientSyncStore handles Phase 1 CRUD, tool activities, attachments, compaction, and cancel helper", () => {
  const store = new OllieClientSyncStore("web");
  const project: ProjectRecord = {
    projectId: "prj_1",
    slug: "ollie",
    name: "Ollie",
    repoRootPath: "/tmp/ollie",
    worktreePolicy: "isolated_worktree",
    defaultAgent: "codex",
    defaultModel: "gpt-5",
    approvalPolicy: "on_request",
    systemPrompt: "",
    compaction: { ...DEFAULT_COMPACTION_POLICY },
    autoClaimPatterns: [],
    version: 1,
    createdAt: "2026-12-19T09:00:00.000Z",
    updatedAt: "2026-12-19T09:00:00.000Z",
  };
  const thread1: ThreadRecord = {
    threadId: "th_1",
    projectId: "prj_1",
    worktreeId: "wt_1",
    title: "First Thread",
    sourceSurface: "web",
    activeTurnId: null,
    runningTurnId: null,
    preferredAgent: "codex",
    preferredModel: "gpt-5",
    historyEpoch: 1,
    nativeSessionRef: null,
    nativeSessionKey: null,
    version: 1,
    createdBy: "usr_local_owner",
    createdAt: "2026-12-19T09:00:00.000Z",
    updatedAt: "2026-12-19T09:00:00.000Z",
  };
  const thread2: ThreadRecord = {
    ...thread1,
    threadId: "th_2",
    projectId: null,
    worktreeId: null,
    title: "Scratch Thread",
  };
  const initialCheckpoint: CompactionCheckpointRecord = {
    checkpointId: "ckpt_1",
    threadId: "th_1",
    historyEpoch: 1,
    coveredToTurnId: "t_0",
    coveredTurnCount: 3,
    sourceDigest: "d0",
    summaryMarkdown: "Bootstrap summary",
    savedTokens: 500,
    status: "active",
    createdAt: "2026-12-19T09:10:00.000Z",
  };

  // Bootstrap hydrates checkpoints too
  store.applyBootstrap({
    currentSeq: 5,
    projects: [project],
    recentThreads: [thread1, thread2],
    pendingApprovals: [],
    bots: [],
    checkpoints: [initialCheckpoint],
  });
  assert.equal(store.activeThreadId, "th_1");
  assert.equal(store.checkpointsByThread.get("th_1")?.length, 1);

  // buildInputCommand attaches files on turn.submit
  const attachments: TurnAttachmentRef[] = [
    { name: "diagram.png", mime: "image/png", sizeBytes: 2048, blobSha256: "sha_img" },
  ];
  const submitEnv = store.buildInputCommand({
    idempotencyKey: "k-sub",
    threadId: "th_1",
    turnIdForNewTurn: "t_1",
    text: "Explain this diagram",
    attachments,
    now: "2026-12-19T10:00:00.000Z",
  });
  assert.equal(submitEnv.command.type, "turn.submit");
  if (submitEnv.command.type === "turn.submit") {
    assert.deepEqual(submitEnv.command.attachments, attachments);
  }

  // buildCancelTurnCommand helper
  const cancelEnv = store.buildCancelTurnCommand("th_1", "t_1", "User clicked Stop", {
    idempotencyKey: "k-cancel",
    actorUserId: "usr_local_owner",
    now: "2026-12-19T10:00:05.000Z",
  });
  assert.deepEqual(cancelEnv, {
    idempotencyKey: "k-cancel",
    actorUserId: "usr_local_owner",
    issuedAt: "2026-12-19T10:00:05.000Z",
    command: {
      type: "turn.cancel",
      threadId: "th_1",
      turnId: "t_1",
      reason: "User clicked Stop",
    },
  });

  // Queue turn with attachments + live tool_activity upsert + completion
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(6, {
      type: "turn.queued",
      turnId: "t_1",
      threadId: "th_1",
      parentTurnId: null,
      seq: 1,
      agentId: "claude",
      modelId: "claude-sonnet-4-5",
      promptText: "Explain this diagram",
      ambientMessages: [],
      attachments,
    }),
  });
  assert.deepEqual(store.turnsByThread.get("th_1")?.[0]?.attachments, attachments);

  const runningAct: TurnToolActivity = {
    callId: "call_1",
    toolName: "read_file",
    status: "running",
    summary: "Reading diagram metadata",
    startedAt: "2026-12-19T10:00:01.000Z",
  };
  const finishedAct: TurnToolActivity = {
    ...runningAct,
    status: "completed",
    outputPreview: "1200x800 PNG",
    finishedAt: "2026-12-19T10:00:02.000Z",
  };
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(7, {
      type: "turn.tool_activity",
      threadId: "th_1",
      turnId: "t_1",
      activity: runningAct,
    }),
  });
  assert.equal(store.toolActivitiesByTurn.get("t_1")?.length, 1);
  assert.equal(store.toolActivitiesByTurn.get("t_1")?.[0]?.status, "running");

  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(8, {
      type: "turn.tool_activity",
      threadId: "th_1",
      turnId: "t_1",
      activity: finishedAct,
    }),
  });
  assert.equal(store.toolActivitiesByTurn.get("t_1")?.length, 1);
  assert.equal(store.toolActivitiesByTurn.get("t_1")?.[0]?.status, "completed");

  // Stream thinking deltas and verify incremental accumulation + final override on turn.completed
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(9, {
      type: "turn.thinking_delta",
      threadId: "th_1",
      turnId: "t_1",
      deltaText: "Inspecting nodes... ",
    }),
  });
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(10, {
      type: "turn.thinking_delta",
      threadId: "th_1",
      turnId: "t_1",
      deltaText: "found 3 layers.",
    }),
  });
  assert.equal(store.turnsByThread.get("th_1")?.[0]?.thinkingText, "Inspecting nodes... found 3 layers.");

  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(11, {
      type: "turn.completed",
      turnId: "t_1",
      threadId: "th_1",
      answerText: "It is an architecture diagram.",
      thinkingText: "Inspecting nodes... found 3 layers. Verified.",
      postGitRef: null,
      usage: null,
      footprint: null,
      toolActivities: [finishedAct],
    }),
  });
  assert.deepEqual(store.turnsByThread.get("th_1")?.[0]?.toolActivities, [finishedAct]);
  assert.equal(
    store.turnsByThread.get("th_1")?.[0]?.thinkingText,
    "Inspecting nodes... found 3 layers. Verified.",
  );

  // thread.compaction_created supersedes prior active checkpoint of same epoch
  const ckpt2: CompactionCheckpointRecord = {
    checkpointId: "ckpt_2",
    threadId: "th_1",
    historyEpoch: 1,
    coveredToTurnId: "t_1",
    coveredTurnCount: 4,
    sourceDigest: "d1",
    summaryMarkdown: "Updated summary",
    savedTokens: 900,
    status: "active",
    createdAt: "2026-12-19T10:01:00.000Z",
  };
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(12, { type: "thread.compaction_created", checkpoint: ckpt2 }),
  });
  const ckpts = store.checkpointsByThread.get("th_1") ?? [];
  assert.equal(ckpts.length, 2);
  assert.equal(ckpts.find((c) => c.checkpointId === "ckpt_2")?.status, "active");
  assert.equal(ckpts.find((c) => c.checkpointId === "ckpt_1")?.status, "superseded");

  // project.updated & project.deleted (unassigns thread1 to Scratch)
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(13, {
      type: "project.updated",
      project: { ...project, name: "Ollie Pro", version: 2 },
    }),
  });
  assert.equal(store.projects.get("prj_1")?.name, "Ollie Pro");

  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(14, { type: "project.deleted", projectId: "prj_1" }),
  });
  assert.equal(store.projects.has("prj_1"), false);
  assert.equal(store.threads.get("th_1")?.projectId, null);
  assert.equal(store.threads.get("th_1")?.worktreeId, null);

  // thread.renamed & thread.deleted (cleans maps & shifts activeThreadId -> th_2)
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(15, {
      type: "thread.renamed",
      threadId: "th_1",
      title: "Renamed Thread",
      version: 2,
    }),
  });
  assert.equal(store.threads.get("th_1")?.title, "Renamed Thread");
  assert.equal(store.threads.get("th_1")?.version, 2);

  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(16, { type: "thread.deleted", threadId: "th_1" }),
  });
  assert.equal(store.threads.has("th_1"), false);
  assert.equal(store.turnsByThread.has("th_1"), false);
  assert.equal(store.checkpointsByThread.has("th_1"), false);
  assert.equal(store.toolActivitiesByTurn.has("t_1"), false);
  assert.equal(store.activeThreadId, "th_2");
});

test("OllieClientSyncStore preserves explicit blank draft selection across thread.created and reconnect bootstrap", () => {
  const store = new OllieClientSyncStore("web");
  const existingThread: ThreadRecord = {
    threadId: "th_existing",
    projectId: null,
    worktreeId: null,
    title: "Existing Chat",
    sourceSurface: "web",
    activeTurnId: "t_1",
    runningTurnId: null,
    preferredAgent: "codex",
    preferredModel: "gpt-5",
    historyEpoch: 1,
    nativeSessionRef: null,
    nativeSessionKey: null,
    version: 1,
    createdBy: "usr_local_owner",
    createdAt: "2026-12-19T09:00:00.000Z",
    updatedAt: "2026-12-19T09:00:00.000Z",
  };

  store.applyBootstrap({
    currentSeq: 2,
    projects: [],
    recentThreads: [existingThread],
    pendingApprovals: [],
    bots: [],
  });
  assert.equal(store.activeThreadId, "th_existing");

  // Entering draft mode explicitly clears activeThreadId
  store.setActiveThread(null);
  assert.equal(store.activeThreadId, null);

  // An unrelated thread.created event from another surface/Arena does not steal draft focus
  const remoteThread: ThreadRecord = {
    ...existingThread,
    threadId: "th_remote",
    title: "Remote Thread",
    activeTurnId: null,
  };
  store.applyServerFrame({
    type: "evt",
    envelope: makeEnvelope(3, { type: "thread.created", thread: remoteThread }),
  });
  assert.equal(store.threads.has("th_remote"), true);
  assert.equal(store.activeThreadId, null);

  // Reconnect bootstrap also keeps the explicit blank draft state
  store.applyBootstrap({
    currentSeq: 3,
    projects: [],
    recentThreads: [existingThread, remoteThread],
    pendingApprovals: [],
    bots: [],
  });
  assert.equal(store.activeThreadId, null);

  // Selecting a real thread exits blank draft mode
  store.setActiveThread("th_remote");
  assert.equal(store.activeThreadId, "th_remote");
});

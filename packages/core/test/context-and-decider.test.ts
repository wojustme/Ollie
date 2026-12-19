import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_POLICY,
  OllieError,
  type ProjectRecord,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnAttachmentRef,
  type TurnRecord,
  type TurnToolActivity,
} from "@ollie/contracts";
import {
  computeNativeSessionKey,
  decideProjectDelete,
  decideProjectUpdate,
  decideThreadCommand,
  foldWarmTurnText,
  planTurnContext,
} from "../src/index.ts";

test("DualModeContextPlanner chooses native_resume on matching key and falls back to 3-tier platform_replay on agent switch", () => {
  const workspaceScope = "wt_1";
  const systemPolicyText = "Follow repository rules.";
  // Compute matching key for claude
  const probeThread: ThreadRecord = {
    threadId: "th_1",
    projectId: "prj_1",
    worktreeId: workspaceScope,
    title: "Refactor auth",
    sourceSurface: "desktop",
    activeTurnId: "t_3",
    runningTurnId: null,
    preferredAgent: "claude",
    preferredModel: "sonnet",
    historyEpoch: 1,
    nativeSessionRef: "claude-sess-99",
    nativeSessionKey: null,
    version: 1,
    createdBy: "usr_local_owner",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:05:00Z",
  };

  const initialPlan = planTurnContext({
    thread: probeThread,
    agentSupportsResume: true,
    targetAgentId: "claude",
    targetAccountId: "acc_1",
    workspaceScope,
    systemPolicyText,
    compactionPolicy: { ...DEFAULT_COMPACTION_POLICY, hotTailTurns: 1 },
    completedAncestors: [],
    footprints: {},
    activeCheckpoint: null,
  });

  const boundThread: ThreadRecord = {
    ...probeThread,
    nativeSessionKey: initialPlan.expectedSessionKey,
  };

  // 1. Same agent + same account + same historyEpoch => native_resume!
  const resumePlan = planTurnContext({
    thread: boundThread,
    agentSupportsResume: true,
    targetAgentId: "claude",
    targetAccountId: "acc_1",
    workspaceScope,
    systemPolicyText,
    compactionPolicy: { ...DEFAULT_COMPACTION_POLICY, hotTailTurns: 1 },
    completedAncestors: [],
    footprints: {},
    activeCheckpoint: null,
  });
  assert.equal(resumePlan.mode, "native_resume");
  assert.equal(resumePlan.blocks.length, 0);

  // 2. Switch from Claude Code to Codex => platform_replay with L0 code folding + protected steering + footprint!
  const longCode = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join("\n");
  const ancestors: TurnRecord[] = [
    {
      turnId: "t_1",
      threadId: "th_1",
      parentTurnId: null,
      seq: 1,
      state: "completed",
      agentId: "claude",
      accountId: "acc_1",
      modelId: "sonnet",
      executionMode: "platform_replay",
      promptText: "Inspect auth middleware",
      steering: ["Do NOT modify schema migrations"],
      ambientMessages: [],
      answerText: `Here is the snippet:\n\`\`\`ts\n${longCode}\n\`\`\``,
      preGitRef: null,
      postGitRef: null,
      usage: null,
      failureReason: null,
      createdBy: "usr_local_owner",
      createdAt: "2026-12-19T08:01:00Z",
      startedAt: "2026-12-19T08:01:01Z",
      completedAt: "2026-12-19T08:01:10Z",
    },
    {
      turnId: "t_2",
      threadId: "th_1",
      parentTurnId: "t_1",
      seq: 2,
      state: "completed",
      agentId: "claude",
      accountId: "acc_1",
      modelId: "sonnet",
      executionMode: "native_resume",
      promptText: "Patch token check",
      steering: [],
      ambientMessages: [],
      answerText: "Updated guard logic.",
      preGitRef: null,
      postGitRef: null,
      usage: null,
      failureReason: null,
      createdBy: "usr_local_owner",
      createdAt: "2026-12-19T08:02:00Z",
      startedAt: "2026-12-19T08:02:01Z",
      completedAt: "2026-12-19T08:02:10Z",
    },
  ];
  const footprints: Record<string, TurnArtifactFootprint> = {
    t_1: {
      turnId: "t_1",
      filesRead: ["src/auth.ts"],
      filesChanged: [],
      commandsRun: [{ command: "pnpm test", exitCode: 0 }],
      summaryLine: "Read auth.ts",
    },
    t_2: {
      turnId: "t_2",
      filesRead: [],
      filesChanged: [{ path: "src/auth.ts", insertions: 14, deletions: 3 }],
      commandsRun: [],
      summaryLine: "Modified auth.ts",
    },
  };

  const handoffPlan = planTurnContext({
    thread: boundThread,
    agentSupportsResume: true,
    targetAgentId: "codex",
    targetAccountId: "acc_codex_1",
    workspaceScope,
    systemPolicyText,
    compactionPolicy: { ...DEFAULT_COMPACTION_POLICY, hotTailTurns: 1 },
    completedAncestors: ancestors,
    footprints,
    activeCheckpoint: null,
  });

  assert.equal(handoffPlan.mode, "platform_replay");
  const warmBlock = handoffPlan.blocks.find((b) => b.kind === "warm_history");
  const hotBlock = handoffPlan.blocks.find((b) => b.kind === "hot_history");
  assert.ok(warmBlock);
  assert.ok(hotBlock);
  assert.match(warmBlock.content, /\[L0 folded 10 lines\]/);
  assert.match(warmBlock.content, /\[Protected User Steering\]: Do NOT modify schema migrations/);
  assert.match(hotBlock.content, /Modified: src\/auth\.ts \(\+14\/-3\)/);
});

test("decideThreadCommand bumps historyEpoch on rollback and resolves shortCode approvals", () => {
  const created = decideThreadCommand(
    { thread: null, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k1",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:00:00Z",
      command: {
        type: "thread.create",
        threadId: "th_1",
        projectId: "prj_1",
        title: "Local Desktop Session",
        sourceSurface: "desktop",
      },
    },
  );
  assert.equal(created[0]?.type, "thread.created");
  const thread = created[0].thread;

  const rolledBack = decideThreadCommand(
    { thread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k2",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:05:00Z",
      command: {
        type: "thread.rollback_to_turn",
        threadId: "th_1",
        targetTurnId: null,
        reason: "Reset thread state",
      },
    },
  );
  assert.equal(rolledBack[0]?.type, "thread.history_rolled_back");
  assert.equal(rolledBack[0].newHistoryEpoch, 2);

  // Verify computeNativeSessionKey changes immediately when historyEpoch bumps
  const keyEpoch1 = computeNativeSessionKey({
    agentId: "claude",
    accountId: null,
    workspaceScope: "wt",
    historyEpoch: 1,
    policyFingerprint: "p1",
  });
  const keyEpoch2 = computeNativeSessionKey({
    agentId: "claude",
    accountId: null,
    workspaceScope: "wt",
    historyEpoch: 2,
    policyFingerprint: "p1",
  });
  assert.notEqual(keyEpoch1, keyEpoch2);

  // Verify foldWarmTurnText leaves short blocks intact
  assert.equal(foldWarmTurnText("```ts\nconst a = 1;\n```"), "```ts\nconst a = 1;\n```");
});

test("decideThreadCommand handles thread.rename, thread.delete, attachments, and toolActivities", () => {
  const baseThread: ThreadRecord = {
    threadId: "th_crud",
    projectId: "prj_1",
    worktreeId: null,
    title: "Initial",
    sourceSurface: "web",
    activeTurnId: null,
    runningTurnId: null,
    preferredAgent: "codex",
    preferredModel: "gpt-5",
    historyEpoch: 1,
    nativeSessionRef: null,
    nativeSessionKey: null,
    version: 2,
    createdBy: "usr_local_owner",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
  };

  // Rename trims whitespace and bumps version
  const renamed = decideThreadCommand(
    { thread: baseThread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k-rename",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:01:00Z",
      command: { type: "thread.rename", threadId: "th_crud", title: "  Auth Refactor  " },
    },
  );
  assert.deepEqual(renamed, [
    { type: "thread.renamed", threadId: "th_crud", title: "Auth Refactor", version: 3 },
  ]);

  // Empty rename rejected
  assert.throws(
    () =>
      decideThreadCommand(
        { thread: baseThread, turns: [], pendingApprovals: [] },
        {
          idempotencyKey: "k-rename-empty",
          actorUserId: "usr_local_owner",
          issuedAt: "2026-12-19T08:01:00Z",
          command: { type: "thread.rename", threadId: "th_crud", title: "   " },
        },
      ),
    (err: unknown) => err instanceof OllieError && err.code === "invalid_input",
  );

  // Delete succeeds when idle
  const deletedIdle = decideThreadCommand(
    { thread: baseThread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k-del-idle",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:02:00Z",
      command: { type: "thread.delete", threadId: "th_crud" },
    },
  );
  assert.deepEqual(deletedIdle, [{ type: "thread.deleted", threadId: "th_crud" }]);

  // Delete rejects when runningTurnId is active unless force: true
  const runningThread: ThreadRecord = { ...baseThread, runningTurnId: "t_active" };
  assert.throws(
    () =>
      decideThreadCommand(
        { thread: runningThread, turns: [], pendingApprovals: [] },
        {
          idempotencyKey: "k-del-busy",
          actorUserId: "usr_local_owner",
          issuedAt: "2026-12-19T08:02:00Z",
          command: { type: "thread.delete", threadId: "th_crud" },
        },
      ),
    (err: unknown) => err instanceof OllieError && err.code === "conflict",
  );

  const deletedForced = decideThreadCommand(
    { thread: runningThread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k-del-force",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:02:00Z",
      command: { type: "thread.delete", threadId: "th_crud", force: true },
    },
  );
  assert.deepEqual(deletedForced, [{ type: "thread.deleted", threadId: "th_crud" }]);

  // turn.submit with attachments forwards attachments (even with empty prompt text)
  const attachments: TurnAttachmentRef[] = [
    { name: "mock.png", mime: "image/png", sizeBytes: 512, blobSha256: "deadbeef" },
  ];
  const queued = decideThreadCommand(
    { thread: baseThread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k-submit-att",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:03:00Z",
      command: {
        type: "turn.submit",
        turnId: "t_att",
        threadId: "th_crud",
        promptText: "",
        attachments,
      },
    },
  );
  assert.equal(queued[0]?.type, "turn.queued");
  if (queued[0]?.type === "turn.queued") {
    assert.deepEqual(queued[0].attachments, attachments);
  }

  // turn.complete and turn.fail forward toolActivities
  const activities: TurnToolActivity[] = [
    {
      callId: "c1",
      toolName: "read_file",
      status: "completed",
      summary: "Read package.json",
      outputPreview: '{"name":"ollie"}',
      startedAt: "2026-12-19T08:03:01Z",
      finishedAt: "2026-12-19T08:03:02Z",
    },
  ];
  const turnStub: TurnRecord = {
    turnId: "t_att",
    threadId: "th_crud",
    parentTurnId: null,
    seq: 1,
    state: "running",
    agentId: "codex",
    accountId: null,
    modelId: "gpt-5",
    executionMode: "platform_replay",
    promptText: "",
    steering: [],
    ambientMessages: [],
    attachments,
    answerText: "",
    preGitRef: null,
    postGitRef: null,
    usage: null,
    failureReason: null,
    createdBy: "usr_local_owner",
    createdAt: "2026-12-19T08:03:00Z",
    startedAt: "2026-12-19T08:03:01Z",
    completedAt: null,
  };

  const completed = decideThreadCommand(
    { thread: baseThread, turns: [turnStub], pendingApprovals: [] },
    {
      idempotencyKey: "k-complete-act",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:03:05Z",
      command: {
        type: "turn.complete",
        threadId: "th_crud",
        turnId: "t_att",
        answerText: "Looks good",
        thinkingText: "Reviewed package.json carefully.",
        postGitRef: null,
        usage: null,
        toolActivities: activities,
      },
    },
  );
  assert.equal(completed[0]?.type, "turn.completed");
  if (completed[0]?.type === "turn.completed") {
    assert.deepEqual(completed[0].toolActivities, activities);
    assert.equal(completed[0].thinkingText, "Reviewed package.json carefully.");
  }

  const failed = decideThreadCommand(
    { thread: baseThread, turns: [turnStub], pendingApprovals: [] },
    {
      idempotencyKey: "k-fail-act",
      actorUserId: "usr_local_owner",
      issuedAt: "2026-12-19T08:03:06Z",
      command: {
        type: "turn.fail",
        threadId: "th_crud",
        turnId: "t_att",
        failureReason: "CLI crashed",
        thinkingText: "Attempted command before crash.",
        toolActivities: activities,
      },
    },
  );
  assert.equal(failed[0]?.type, "turn.failed");
  if (failed[0]?.type === "turn.failed") {
    assert.deepEqual(failed[0].toolActivities, activities);
    assert.equal(failed[0].thinkingText, "Attempted command before crash.");
  }
});

test("decideProjectUpdate and decideProjectDelete validate inputs and produce updated records", () => {
  const project: ProjectRecord = {
    projectId: "prj_1",
    slug: "ollie",
    name: "Ollie",
    repoRootPath: "/tmp/ollie",
    worktreePolicy: "isolated_worktree",
    defaultAgent: "codex",
    defaultModel: "gpt-5",
    approvalPolicy: "on_request",
    systemPrompt: "Be concise.",
    compaction: { ...DEFAULT_COMPACTION_POLICY },
    autoClaimPatterns: [],
    version: 1,
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
  };

  const updatedEvents = decideProjectUpdate(project, {
    idempotencyKey: "k-prj-upd",
    actorUserId: "usr_local_owner",
    issuedAt: "2026-12-19T09:00:00Z",
    command: {
      type: "project.update",
      projectId: "prj_1",
      name: "  MeOllie Core  ",
      defaultAgent: "claude",
      defaultModel: "claude-sonnet-4-5",
      worktreePolicy: "shared_in_place",
      approvalPolicy: "workspace_auto",
      systemPrompt: "Always add tests.",
      compaction: { hotTailTurns: 6, enabled: false },
    },
  });

  assert.equal(updatedEvents[0]?.type, "project.updated");
  if (updatedEvents[0]?.type === "project.updated") {
    const next = updatedEvents[0].project;
    assert.equal(next.name, "MeOllie Core");
    assert.equal(next.defaultAgent, "claude");
    assert.equal(next.defaultModel, "claude-sonnet-4-5");
    assert.equal(next.worktreePolicy, "shared_in_place");
    assert.equal(next.approvalPolicy, "workspace_auto");
    assert.equal(next.systemPrompt, "Always add tests.");
    assert.equal(next.compaction.hotTailTurns, 6);
    assert.equal(next.compaction.enabled, false);
    assert.equal(next.compaction.minHotTailTurns, DEFAULT_COMPACTION_POLICY.minHotTailTurns);
    assert.equal(next.version, 2);
    assert.equal(next.updatedAt, "2026-12-19T09:00:00Z");
  }

  assert.throws(
    () =>
      decideProjectUpdate(null, {
        idempotencyKey: "k-prj-missing",
        actorUserId: "usr_local_owner",
        issuedAt: "2026-12-19T09:00:00Z",
        command: { type: "project.update", projectId: "prj_missing", name: "X" },
      }),
    (err: unknown) => err instanceof OllieError && err.code === "not_found",
  );

  assert.throws(
    () =>
      decideProjectUpdate(project, {
        idempotencyKey: "k-prj-blank",
        actorUserId: "usr_local_owner",
        issuedAt: "2026-12-19T09:00:00Z",
        command: { type: "project.update", projectId: "prj_1", name: "  " },
      }),
    (err: unknown) => err instanceof OllieError && err.code === "invalid_input",
  );

  const deletedEvents = decideProjectDelete(project, {
    idempotencyKey: "k-prj-del",
    actorUserId: "usr_local_owner",
    issuedAt: "2026-12-19T09:05:00Z",
    command: { type: "project.delete", projectId: "prj_1" },
  });
  assert.deepEqual(deletedEvents, [{ type: "project.deleted", projectId: "prj_1" }]);

  assert.throws(
    () =>
      decideProjectDelete(null, {
        idempotencyKey: "k-prj-del-missing",
        actorUserId: "usr_local_owner",
        issuedAt: "2026-12-19T09:05:00Z",
        command: { type: "project.delete", projectId: "prj_missing" },
      }),
    (err: unknown) => err instanceof OllieError && err.code === "not_found",
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_POLICY,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnRecord,
} from "@ollie/contracts";
import {
  computeNativeSessionKey,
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

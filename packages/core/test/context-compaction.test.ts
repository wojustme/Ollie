import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPACTION_POLICY,
  type CompactionCheckpointRecord,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnRecord,
} from "@ollie/contracts";
import {
  estimateBlocksTokens,
  estimateTextTokens,
  foldWarmTurnText,
  formatSupersededFailedTurn,
  isSupersededFailedTurn,
  planTurnContext,
  truncateTextHeadTail,
} from "../src/index.ts";

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    threadId: "th_ctx",
    projectId: "prj_1",
    worktreeId: "wt_1",
    title: "Context Compaction Thread",
    sourceSurface: "desktop",
    activeTurnId: null,
    runningTurnId: null,
    preferredAgent: "codex",
    preferredModel: "gpt-5.4",
    historyEpoch: 1,
    nativeSessionRef: null,
    nativeSessionKey: null,
    version: 1,
    createdBy: "usr_local_owner",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
    ...overrides,
  };
}

function makeTurn(seq: number, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    turnId: `t_${seq}`,
    threadId: "th_ctx",
    parentTurnId: seq > 1 ? `t_${seq - 1}` : null,
    seq,
    state: "completed",
    agentId: "claude",
    accountId: "acc_1",
    modelId: "sonnet",
    executionMode: "platform_replay",
    promptText: `Prompt for turn ${seq}`,
    steering: [],
    ambientMessages: [],
    answerText: `Answer for turn ${seq}`,
    preGitRef: null,
    postGitRef: null,
    usage: null,
    failureReason: null,
    createdBy: "usr_local_owner",
    createdAt: `2026-12-19T08:0${seq % 10}:00Z`,
    startedAt: `2026-12-19T08:0${seq % 10}:01Z`,
    completedAt: `2026-12-19T08:0${seq % 10}:10Z`,
    ...overrides,
  };
}

test("foldWarmTurnText folds >24-line code fences (head 12 + tail 8) and >5-row Markdown tables while sparing fences", () => {
  // 1. Long Markdown table (9 data rows) -> keeps header + separator + first 5 rows + L0 marker
  const longTableRows = Array.from({ length: 9 }, (_, i) => `| row_${i + 1} | val_${i + 1} | ok |`);
  const longTable = [
    "Summary table:",
    "| Name | Value | Status |",
    "| :--- | :---: | ---: |",
    ...longTableRows,
    "",
    "Done.",
  ].join("\n");

  const foldedTable = foldWarmTurnText(longTable);
  assert.match(foldedTable, /\| Name \| Value \| Status \|/);
  assert.match(foldedTable, /\| :--- \| :---: \| ---: \|/);
  assert.match(foldedTable, /\| row_1 \| val_1 \| ok \|/);
  assert.match(foldedTable, /\| row_5 \| val_5 \| ok \|/);
  assert.doesNotMatch(foldedTable, /\| row_6 \|/);
  assert.doesNotMatch(foldedTable, /\| row_9 \|/);
  assert.match(foldedTable, /\| \.\.\. \[L0 folded 4 table rows\] \.\.\. \|/);
  assert.match(foldedTable, /Done\./);

  // 2. Short Markdown table (5 data rows) -> preserved verbatim
  const shortTable = [
    "| A | B |",
    "| --- | --- |",
    "| 1 | a |",
    "| 2 | b |",
    "| 3 | c |",
    "| 4 | d |",
    "| 5 | e |",
  ].join("\n");
  assert.equal(foldWarmTurnText(shortTable), shortTable);

  // 3. Table without outer pipes -> still recognized and folded
  const borderlessTable = [
    "Col1 | Col2",
    "--- | ---",
    ...Array.from({ length: 7 }, (_, i) => `k${i + 1} | v${i + 1}`),
  ].join("\n");
  const foldedBorderless = foldWarmTurnText(borderlessTable);
  assert.match(foldedBorderless, /k5 \| v5/);
  assert.doesNotMatch(foldedBorderless, /k6 \| v6/);
  assert.match(foldedBorderless, /\| \.\.\. \[L0 folded 2 table rows\] \.\.\. \|/);

  // 4. Table inside a short fenced code block (<=24 lines) -> NOT table-folded
  const fencedTable = [
    "```markdown",
    "| H1 | H2 |",
    "| --- | --- |",
    ...Array.from({ length: 8 }, (_, i) => `| r${i + 1} | v${i + 1} |`),
    "```",
  ].join("\n");
  assert.equal(foldWarmTurnText(fencedTable), fencedTable);

  // 5. Existing >24-line fenced code block folding preserved (head 12 + tail 8)
  const longCodeLines = Array.from({ length: 30 }, (_, i) => `const x${i} = ${i};`);
  const mixed = [
    "```ts",
    ...longCodeLines,
    "```",
    "",
    "| K | V |",
    "| --- | --- |",
    ...Array.from({ length: 8 }, (_, i) => `| k${i + 1} | v${i + 1} |`),
  ].join("\n");
  const foldedMixed = foldWarmTurnText(mixed);
  assert.match(foldedMixed, /const x0 = 0;/);
  assert.match(foldedMixed, /const x11 = 11;/);
  assert.doesNotMatch(foldedMixed, /const x12 = 12;/);
  assert.match(foldedMixed, /\/\/ \.\.\. \[L0 folded 10 lines\] \.\.\./);
  assert.match(foldedMixed, /const x22 = 22;/);
  assert.match(foldedMixed, /const x29 = 29;/);
  assert.match(foldedMixed, /\| \.\.\. \[L0 folded 3 table rows\] \.\.\. \|/);
});

test("Warm Zone collapses superseded failed turns to single-line error + footprint while preserving non-superseded failures and steering", () => {
  const t1 = makeTurn(1, {
    state: "failed",
    promptText: "VERY_LONG_SUPERSEDED_PROMPT_SHOULD_NOT_APPEAR",
    answerText: "VERY_LONG_SUPERSEDED_ANSWER_SHOULD_NOT_APPEAR",
    failureReason: "TypeScript compilation failed\nTS2345 in auth.ts",
    steering: ["KEEP_THIS_FAILED_TURN_STEERING"],
  });
  const t2 = makeTurn(2, {
    state: "completed",
    promptText: "Fix TS2345 and re-run build",
    answerText: "Fixed type mismatch and verified build.",
  });
  const t3 = makeTurn(3, {
    state: "failed",
    promptText: "UNSUPERSEDED_FAILED_PROMPT_MUST_STAY",
    answerText: "Partial output before crash",
    failureReason: "Subprocess exited 137",
  });
  const t4 = makeTurn(4, {
    state: "failed",
    promptText: "Latest failed attempt in hot tail",
    answerText: "Still failing",
    failureReason: "Network timeout",
  });

  const footprints: Record<string, TurnArtifactFootprint> = {
    t_1: {
      turnId: "t_1",
      filesRead: ["src/auth.ts"],
      filesChanged: [],
      commandsRun: [{ command: "pnpm run typecheck", exitCode: 2 }],
      summaryLine: "typecheck failed",
    },
  };

  // Unit helper checks
  assert.equal(isSupersededFailedTurn(t1, [t2, t3, t4]), true);
  assert.equal(isSupersededFailedTurn(t3, [t4]), false);
  const singleLine = formatSupersededFailedTurn(t1, footprints.t_1);
  assert.equal(singleLine.includes("\n"), false);
  assert.match(singleLine, /Turn #1 failed \(superseded\)/);
  assert.match(singleLine, /TypeScript compilation failed TS2345 in auth\.ts/);
  assert.match(singleLine, /\[Footprint\] Inspected: src\/auth\.ts \| Commands: `pnpm run typecheck` \(exit 2\)/);

  // Integrated planTurnContext check (hotTailTurns = 1 => t1, t2, t3 in Warm, t4 in Hot)
  const plan = planTurnContext({
    thread: makeThread(),
    agentSupportsResume: false,
    targetAgentId: "codex",
    targetAccountId: null,
    workspaceScope: "wt_1",
    systemPolicyText: "Repo rules",
    compactionPolicy: { ...DEFAULT_COMPACTION_POLICY, hotTailTurns: 1 },
    completedAncestors: [t1, t2, t3, t4],
    footprints,
    activeCheckpoint: null,
  });

  const warmBlock = plan.blocks.find((b) => b.kind === "warm_history");
  assert.ok(warmBlock);
  // t1 collapsed: no full prompt/answer, has single-line error + footprint + protected steering!
  assert.doesNotMatch(warmBlock.content, /VERY_LONG_SUPERSEDED_PROMPT_SHOULD_NOT_APPEAR/);
  assert.doesNotMatch(warmBlock.content, /VERY_LONG_SUPERSEDED_ANSWER_SHOULD_NOT_APPEAR/);
  assert.match(warmBlock.content, /\[Turn #1 failed \(superseded\) \| agent=claude \| error: TypeScript compilation failed TS2345 in auth\.ts\] \[Footprint\] Inspected: src\/auth\.ts/);
  assert.match(warmBlock.content, /\[Protected User Steering\]: KEEP_THIS_FAILED_TURN_STEERING/);

  // t3 is NOT superseded by any later completed turn -> full prompt remains intact
  assert.match(warmBlock.content, /UNSUPERSEDED_FAILED_PROMPT_MUST_STAY/);
});

test("planTurnContext 90% sync watermark shrinks hotTailTurns to floor 2, applies stronger folding + binary head/tail truncation, and preserves Protected Invariants", () => {
  const checkpoint: CompactionCheckpointRecord = {
    checkpointId: "ckpt_1",
    threadId: "th_ctx",
    historyEpoch: 1,
    coveredToTurnId: "t_1",
    coveredTurnCount: 1,
    sourceDigest: "sha256-test",
    summaryMarkdown: "CRITICAL_COLD_CHECKPOINT_INVARIANT: Auth migrated to JWT.",
    savedTokens: 500,
    status: "active",
    createdAt: "2026-12-19T08:01:00Z",
  };

  const longCode = Array.from({ length: 40 }, (_, i) => `export const codeLine${i} = ${i};`).join("\n");
  const longTable = [
    "| File | Diff |",
    "| --- | --- |",
    ...Array.from({ length: 12 }, (_, i) => `| file_${i}.ts | +${i}/-0 |`),
  ].join("\n");

  const turns: TurnRecord[] = [
    makeTurn(1, { answerText: "Covered by checkpoint" }),
    makeTurn(2, {
      promptText: "Analyze legacy router",
      steering: ["PROTECTED_STEERING_WARM_T2: Never delete /v1 endpoints"],
      answerText: `Code:\n\`\`\`ts\n${longCode}\n\`\`\`\n\n${longTable}`,
    }),
    makeTurn(3, {
      promptText: "Audit middleware",
      answerText: `Middleware table:\n${longTable}`,
    }),
    makeTurn(4, {
      promptText: "Inspect session store",
      answerText: `Session code:\n\`\`\`ts\n${longCode}\n\`\`\``,
    }),
    makeTurn(5, {
      promptText: "Dump full diagnostic trace",
      steering: ["PROTECTED_STEERING_HOT_T5: Keep strict TypeScript types"],
      answerText: `HEAD_SENTINEL_T5 ${"diagnostic payload chunk ".repeat(400)} TAIL_SENTINEL_T5`,
    }),
    makeTurn(6, {
      promptText: "Final verification step",
      steering: ["PROTECTED_STEERING_HOT_T6: Do not run destructive migrations"],
      answerText: "Verified remaining checks cleanly.",
    }),
  ];

  const systemPolicyText = "CRITICAL_SYSTEM_POLICY: Fail-closed security boundary.";

  // 1. Without contextWindowTokens -> backward compatible, no sync trimming applied
  const unboundedPlan = planTurnContext({
    thread: makeThread(),
    agentSupportsResume: false,
    targetAgentId: "codex",
    targetAccountId: null,
    workspaceScope: "wt_1",
    systemPolicyText,
    compactionPolicy: { ...DEFAULT_COMPACTION_POLICY, hotTailTurns: 4, minHotTailTurns: 2 },
    completedAncestors: turns,
    footprints: {},
    activeCheckpoint: checkpoint,
  });
  assert.equal(unboundedPlan.mode, "platform_replay");
  assert.equal(unboundedPlan.syncProtectionApplied, false);
  const unboundedHot = unboundedPlan.blocks.find((b) => b.kind === "hot_history");
  assert.ok(unboundedHot);
  // With hotTailTurns = 4, t3..t6 are in hot tail
  assert.match(unboundedHot.content, /### Turn #3/);
  assert.match(unboundedHot.content, /### Turn #6/);

  // 2. With tight contextWindowTokens = 1000 (90% watermark = 900 tokens) -> triggers sync protection!
  const protectedPlan = planTurnContext({
    thread: makeThread(),
    agentSupportsResume: false,
    targetAgentId: "codex",
    targetAccountId: null,
    workspaceScope: "wt_1",
    systemPolicyText,
    compactionPolicy: {
      ...DEFAULT_COMPACTION_POLICY,
      hotTailTurns: 4,
      minHotTailTurns: 2,
      syncThresholdRatio: 0.9,
    },
    completedAncestors: turns,
    footprints: {},
    activeCheckpoint: checkpoint,
    contextWindowTokens: 1_000,
  });

  assert.equal(protectedPlan.mode, "platform_replay");
  assert.equal(protectedPlan.syncProtectionApplied, true);
  assert.ok(
    estimateBlocksTokens(protectedPlan.blocks) <= 900,
    `expected <= 900 tokens after 90% sync trimming, got ${estimateBlocksTokens(protectedPlan.blocks)}`,
  );
  assert.equal(protectedPlan.estimatedTokens, estimateBlocksTokens(protectedPlan.blocks));

  // Verify hotTailTurns shrunk to floor of 2 (t5 and t6 in hot tail; t3 and t4 moved to warm!)
  const warmBlock = protectedPlan.blocks.find((b) => b.kind === "warm_history");
  const hotBlock = protectedPlan.blocks.find((b) => b.kind === "hot_history");
  const policyBlock = protectedPlan.blocks.find((b) => b.kind === "system_policy");
  const coldBlock = protectedPlan.blocks.find((b) => b.kind === "cold_checkpoint");
  assert.ok(policyBlock && coldBlock && warmBlock && hotBlock);

  assert.match(warmBlock.content, /### Turn #3/);
  assert.match(warmBlock.content, /### Turn #4/);
  assert.doesNotMatch(hotBlock.content, /### Turn #3/);
  assert.doesNotMatch(hotBlock.content, /### Turn #4/);
  assert.match(hotBlock.content, /### Turn #5/);
  assert.match(hotBlock.content, /### Turn #6/);

  // Oversized Turn #5 was head/tail truncated while keeping head/tail markers
  assert.match(hotBlock.content, /HEAD_SENTINEL_T5/);
  assert.match(hotBlock.content, /TAIL_SENTINEL_T5/);
  assert.match(hotBlock.content, /\[Sync watermark truncated \d+ chars\]/);

  // STRICT Protected Invariants verification
  assert.equal(policyBlock.content, systemPolicyText);
  assert.match(coldBlock.content, /CRITICAL_COLD_CHECKPOINT_INVARIANT: Auth migrated to JWT\./);
  assert.match(
    warmBlock.content,
    /\[Protected User Steering\]: PROTECTED_STEERING_WARM_T2: Never delete \/v1 endpoints/,
  );
  assert.match(
    hotBlock.content,
    /\[Protected User Steering\]: PROTECTED_STEERING_HOT_T5: Keep strict TypeScript types/,
  );
  assert.match(
    hotBlock.content,
    /\[Protected User Steering\]: PROTECTED_STEERING_HOT_T6: Do not run destructive migrations/,
  );

  // Sanity check exported pure helpers
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("abcde"), 2);
  const truncated = truncateTextHeadTail("A".repeat(200) + "B".repeat(200), 120);
  assert.ok(truncated.length <= 120);
  assert.match(truncated, /^AAA/);
  assert.match(truncated, /BBB$/);
  assert.match(truncated, /\[Sync watermark truncated \d+ chars\]/);
});

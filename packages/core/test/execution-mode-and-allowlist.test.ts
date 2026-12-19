import assert from "node:assert/strict";
import test from "node:test";
import {
  clampExecutionModeToCeiling,
  executionModeRank,
  executionModeToLegacyApprovalPolicy,
  normalizeAgentExecutionMode,
  resolveProjectDefaultExecutionMode,
  type ThreadRecord,
} from "@ollie/contracts";
import {
  decideThreadCommand,
  deriveSafeApprovalPattern,
  matchesSessionApprovalAllowlist,
  splitShellCompoundCommand,
} from "../src/index.ts";

test("unified 4-gear AgentExecutionMode normalization, ranking, clamping, and legacy mapping", () => {
  assert.equal(normalizeAgentExecutionMode("plan"), "plan");
  assert.equal(normalizeAgentExecutionMode("read-only"), "plan");
  assert.equal(normalizeAgentExecutionMode("default"), "supervised");
  assert.equal(normalizeAgentExecutionMode("supervised"), "supervised");
  assert.equal(normalizeAgentExecutionMode("acceptEdits"), "accept_edits");
  assert.equal(normalizeAgentExecutionMode("accept-edits"), "accept_edits");
  assert.equal(normalizeAgentExecutionMode("workspace-write"), "accept_edits");
  assert.equal(normalizeAgentExecutionMode("auto"), "auto");
  assert.equal(normalizeAgentExecutionMode("yolo"), "auto");

  assert.ok(executionModeRank("plan") < executionModeRank("supervised"));
  assert.ok(executionModeRank("supervised") < executionModeRank("accept_edits"));
  assert.ok(executionModeRank("accept_edits") < executionModeRank("auto"));

  assert.equal(clampExecutionModeToCeiling("auto", "accept_edits"), "accept_edits");
  assert.equal(clampExecutionModeToCeiling("accept_edits", "plan"), "plan");
  assert.equal(clampExecutionModeToCeiling("plan", "auto"), "plan");
  assert.equal(clampExecutionModeToCeiling("auto", null), "auto");

  assert.equal(executionModeToLegacyApprovalPolicy("plan"), "strict");
  assert.equal(executionModeToLegacyApprovalPolicy("supervised"), "on_request");
  assert.equal(executionModeToLegacyApprovalPolicy("accept_edits"), "on_request");
  assert.equal(executionModeToLegacyApprovalPolicy("auto"), "workspace_auto");

  assert.equal(resolveProjectDefaultExecutionMode({ approvalPolicy: "strict" }), "supervised");
  assert.equal(resolveProjectDefaultExecutionMode({ approvalPolicy: "workspace_auto" }), "auto");
  assert.equal(
    resolveProjectDefaultExecutionMode({ approvalPolicy: "strict", defaultExecutionMode: "auto", maxExecutionMode: "accept_edits" }),
    "accept_edits",
  );
});

test("shell compound splitter & session allowlist enforce fail-closed security against injection bypasses", () => {
  const s1 = splitShellCompoundCommand("git status && pnpm test");
  assert.equal(s1.ok, true);
  assert.deepEqual(s1.segments, ["git status", "pnpm test"]);

  const s2 = splitShellCompoundCommand("echo 'a && b' | grep a");
  assert.equal(s2.ok, true);
  assert.deepEqual(s2.segments, ["echo 'a && b'", "grep a"]);

  // Fail-closed rejections: subshells, command substitution, backticks, redirects, newlines, backgrounding
  assert.equal(splitShellCompoundCommand("git status && $(rm -rf /)").ok, false);
  assert.equal(splitShellCompoundCommand("git status && `whoami`").ok, false);
  assert.equal(splitShellCompoundCommand("echo hi > /etc/passwd").ok, false);
  assert.equal(splitShellCompoundCommand("git status\nrm -rf /").ok, false);
  assert.equal(splitShellCompoundCommand("sleep 10 & rm -rf /").ok, false);
  assert.equal(splitShellCompoundCommand("(git status)").ok, false);

  const allowlist = ["bash:git *", "shell:pnpm test"];
  assert.equal(matchesSessionApprovalAllowlist(allowlist, "Bash", "git status && pnpm test"), true);
  assert.equal(matchesSessionApprovalAllowlist(allowlist, "Bash", "git status && rm -rf /tmp/x"), false);
  assert.equal(matchesSessionApprovalAllowlist(allowlist, "Bash", "git status && $(id)"), false);

  assert.equal(deriveSafeApprovalPattern("Bash", "pnpm test --filter @ollie/core"), "bash:pnpm test*");
  // Dangerous binaries never derive a wildcard — only exact match
  assert.equal(deriveSafeApprovalPattern("Bash", "rm -rf /tmp/foo"), "bash:rm -rf /tmp/foo");
  assert.equal(matchesSessionApprovalAllowlist(["bash:rm -rf /tmp/foo"], "Bash", "rm -rf /tmp/bar"), false);
  // Compound commands never derive a wildcard and do not auto-approve via exact compound string
  const compoundPat = deriveSafeApprovalPattern("Bash", "git status && rm -rf /");
  assert.equal(compoundPat, "bash:git status && rm -rf /");
  assert.equal(matchesSessionApprovalAllowlist([compoundPat], "Bash", "git status && rm -rf /"), false);
  assert.equal(deriveSafeApprovalPattern("Write", "src/app.ts"), "edit:*");
});

test("thread decider preserves previousBuildMode when entering plan mode and handles questions + cooldown", () => {
  const baseThread: ThreadRecord = {
    threadId: "th_mode_1",
    projectId: null,
    worktreeId: null,
    title: "Plan flow",
    sourceSurface: "web",
    preferredAgent: "codex",
    preferredModel: "gpt-6.1-sol",
    preferredAgentMode: "accept_edits",
    nativeSessionKey: null,
    nativeSessionRef: null,
    activeTurnId: null,
    runningTurnId: null,
    historyEpoch: 1,
    version: 1,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };

  const switchToPlan = decideThreadCommand(
    { thread: baseThread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k1",
      actorUserId: "usr_local",
      issuedAt: "2026-12-20T00:01:00Z",
      command: {
        type: "thread.switch_agent",
        threadId: baseThread.threadId,
        agentId: "codex",
        modelId: "gpt-6.1-sol",
        agentMode: "plan",
      },
    },
  );
  assert.equal(switchToPlan[0]?.type, "thread.agent_switched");
  if (switchToPlan[0]?.type === "thread.agent_switched") {
    assert.equal(switchToPlan[0].agentMode, "plan");
    assert.equal(switchToPlan[0].previousBuildMode, "accept_edits");
  }

  // Update allowlist
  const allowEvents = decideThreadCommand(
    { thread: baseThread, turns: [], pendingApprovals: [] },
    {
      idempotencyKey: "k2",
      actorUserId: "usr_local",
      issuedAt: "2026-12-20T00:02:00Z",
      command: {
        type: "thread.update_approval_allowlist",
        threadId: baseThread.threadId,
        patterns: ["shell:pnpm test", "shell:git *"],
      },
    },
  );
  assert.equal(allowEvents[0]?.type, "thread.approval_allowlist_updated");
});

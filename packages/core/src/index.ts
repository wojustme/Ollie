import { createHash } from "node:crypto";
import type { ContextHandoffBlock } from "@ollie/agent-sdk";
import {
  OllieError,
  requireInvariant,
  type AgentId,
  type ApprovalRecord,
  type CommandEnvelope,
  type CompactionCheckpointRecord,
  type CompactionPolicy,
  type DomainEvent,
  type ExecutionMode,
  type OllieCommand,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnRecord,
} from "@ollie/contracts";

/**
 * Computes the deterministic session affinity signature.
 * Native session resumption is permitted ONLY when every component matches.
 */
export function computeNativeSessionKey(input: {
  agentId: AgentId;
  accountId: string | null;
  workspaceScope: string;
  historyEpoch: number;
  policyFingerprint: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.agentId,
        input.accountId ?? "default",
        input.workspaceScope,
        input.historyEpoch,
        input.policyFingerprint,
      ]),
    )
    .digest("hex");
}

/**
 * L0 Deterministic Warm-Zone Folder (Zero LLM cost).
 * Folds fenced code blocks longer than `maxLines` into head + marker + tail.
 */
export function foldWarmTurnText(markdown: string, maxLines = 24, headLines = 12, tailLines = 8): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceHeader = "";
  let fenceBuffer: string[] = [];

  const flushFence = (closingLine?: string) => {
    out.push(fenceHeader);
    if (fenceBuffer.length > maxLines) {
      const omitted = fenceBuffer.length - headLines - tailLines;
      out.push(...fenceBuffer.slice(0, headLines));
      out.push(`// ... [L0 folded ${omitted} lines] ...`);
      out.push(...fenceBuffer.slice(-tailLines));
    } else {
      out.push(...fenceBuffer);
    }
    if (closingLine !== undefined) {
      out.push(closingLine);
    }
    fenceBuffer = [];
  };

  for (const line of lines) {
    if (!inFence && /^```/.test(line.trimStart())) {
      inFence = true;
      fenceHeader = line;
      fenceBuffer = [];
      continue;
    }
    if (inFence && /^```\s*$/.test(line.trimStart())) {
      flushFence(line);
      inFence = false;
      continue;
    }
    if (inFence) {
      fenceBuffer.push(line);
    } else {
      out.push(line);
    }
  }

  if (inFence) {
    flushFence();
  }
  return out.join("\n");
}

/**
 * Formats a compact deterministic footprint of files inspected/modified and commands executed,
 * preventing cross-agent handoff amnesia when switching e.g. from Claude Code to Codex.
 */
export function formatTurnFootprint(footprint: TurnArtifactFootprint): string {
  const parts: string[] = [];
  if (footprint.filesChanged.length > 0) {
    const changed = footprint.filesChanged
      .map((f) => `${f.path} (+${f.insertions}/-${f.deletions})`)
      .join(", ");
    parts.push(`Modified: ${changed}`);
  }
  if (footprint.filesRead.length > 0) {
    parts.push(`Inspected: ${footprint.filesRead.slice(0, 8).join(", ")}`);
  }
  if (footprint.commandsRun.length > 0) {
    const cmds = footprint.commandsRun
      .slice(0, 5)
      .map((c) => `\`${c.command}\` (exit ${c.exitCode})`)
      .join(", ");
    parts.push(`Commands: ${cmds}`);
  }
  return parts.length > 0 ? `[Footprint] ${parts.join(" | ")}` : "";
}

export interface DualModeContextPlan {
  readonly mode: ExecutionMode;
  readonly expectedSessionKey: string;
  readonly blocks: ContextHandoffBlock[];
}

/**
 * Dual-Mode Context Planner:
 * - Mode A (`native_resume`): Reuses live native session when agent/account/worktree/historyEpoch match.
 * - Mode B (`platform_replay`): Reconstructs 3-tier history (Cold L1 Checkpoint + Warm L0 Folded + Hot Verbatim + Footprints).
 */
export function planTurnContext(input: {
  thread: ThreadRecord;
  agentSupportsResume: boolean;
  targetAgentId: AgentId;
  targetAccountId: string | null;
  workspaceScope: string;
  systemPolicyText: string;
  compactionPolicy: CompactionPolicy;
  completedAncestors: readonly TurnRecord[];
  footprints: Readonly<Record<string, TurnArtifactFootprint>>;
  activeCheckpoint: CompactionCheckpointRecord | null;
}): DualModeContextPlan {
  const policyFingerprint = createHash("sha256").update(input.systemPolicyText).digest("hex").slice(0, 16);
  const expectedSessionKey = computeNativeSessionKey({
    agentId: input.targetAgentId,
    accountId: input.targetAccountId,
    workspaceScope: input.workspaceScope,
    historyEpoch: input.thread.historyEpoch,
    policyFingerprint,
  });

  if (
    input.agentSupportsResume &&
    input.thread.nativeSessionRef &&
    input.thread.nativeSessionKey === expectedSessionKey
  ) {
    return {
      mode: "native_resume",
      expectedSessionKey,
      blocks: [],
    };
  }

  const blocks: ContextHandoffBlock[] = [];
  if (input.systemPolicyText.trim()) {
    blocks.push({
      blockId: "policy",
      kind: "system_policy",
      content: input.systemPolicyText.trim(),
    });
  }

  let uncoveredTurns = [...input.completedAncestors];
  if (
    input.compactionPolicy.enabled &&
    input.activeCheckpoint &&
    input.activeCheckpoint.status === "active" &&
    input.activeCheckpoint.historyEpoch === input.thread.historyEpoch
  ) {
    const cutIdx = uncoveredTurns.findIndex((t) => t.turnId === input.activeCheckpoint?.coveredToTurnId);
    if (cutIdx >= 0) {
      blocks.push({
        blockId: `ckpt:${input.activeCheckpoint.checkpointId}`,
        kind: "cold_checkpoint",
        content: `[Historical Checkpoint covering ${input.activeCheckpoint.coveredTurnCount} turns]\n${input.activeCheckpoint.summaryMarkdown}`,
      });
      uncoveredTurns = uncoveredTurns.slice(cutIdx + 1);
    }
  }

  const hotCount = input.compactionPolicy.enabled
    ? Math.max(1, input.compactionPolicy.hotTailTurns)
    : uncoveredTurns.length;
  const splitIndex = Math.max(0, uncoveredTurns.length - hotCount);
  const warmTurns = uncoveredTurns.slice(0, splitIndex);
  const hotTurns = uncoveredTurns.slice(splitIndex);

  if (warmTurns.length > 0) {
    const warmRendered = warmTurns
      .map((turn) => {
        const steeringLines = turn.steering.map((s) => `[Protected User Steering]: ${s}`).join("\n");
        const foldedAnswer = foldWarmTurnText(turn.answerText);
        const fp = input.footprints[turn.turnId];
        const fpLine = fp ? `\n${formatTurnFootprint(fp)}` : "";
        return [
          `### Turn #${turn.seq} (agent=${turn.agentId}, state=${turn.state})`,
          `User: ${turn.promptText}`,
          steeringLines,
          `Assistant: ${foldedAnswer}${fpLine}`,
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n");

    blocks.push({
      blockId: "warm-l0",
      kind: "warm_history",
      content: warmRendered,
    });
  }

  if (hotTurns.length > 0) {
    const hotRendered = hotTurns
      .map((turn) => {
        const steeringLines = turn.steering.map((s) => `[Protected User Steering]: ${s}`).join("\n");
        const fp = input.footprints[turn.turnId];
        const fpLine = fp ? `\n${formatTurnFootprint(fp)}` : "";
        return [
          `### Turn #${turn.seq} (agent=${turn.agentId}, state=${turn.state})`,
          `User: ${turn.promptText}`,
          steeringLines,
          `Assistant: ${turn.answerText}${fpLine}`,
        ]
          .filter(Boolean)
          .join("\n");
      })
      .join("\n\n");

    blocks.push({
      blockId: "hot-tail",
      kind: "hot_history",
      content: hotRendered,
    });
  }

  return {
    mode: "platform_replay",
    expectedSessionKey,
    blocks,
  };
}

export interface ThreadAggregateState {
  thread: ThreadRecord | null;
  turns: TurnRecord[];
  pendingApprovals: ApprovalRecord[];
}

/**
 * Pure Domain Decider for Thread, Turn, History Epoch Rollback, and Multi-Surface Approvals.
 */
export function decideThreadCommand(
  state: ThreadAggregateState,
  envelope: CommandEnvelope<OllieCommand>,
): DomainEvent[] {
  const { command, actorUserId, issuedAt } = envelope;

  switch (command.type) {
    case "thread.create": {
      requireInvariant(!state.thread, "conflict", `Thread ${command.threadId} already exists`);
      const thread: ThreadRecord = {
        threadId: command.threadId,
        projectId: command.projectId,
        worktreeId: command.worktreeId ?? null,
        title: command.title.trim() || "Untitled Thread",
        sourceSurface: command.sourceSurface,
        activeTurnId: null,
        runningTurnId: null,
        preferredAgent: command.preferredAgent ?? "codex",
        preferredModel: command.preferredModel ?? "default",
        preferredReasoningEffort: command.preferredReasoningEffort ?? null,
        preferredAgentMode: command.preferredAgentMode ?? null,
        historyEpoch: 1,
        nativeSessionRef: null,
        nativeSessionKey: null,
        version: 1,
        createdBy: actorUserId,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      };
      return [{ type: "thread.created", thread }];
    }

    case "thread.switch_agent": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      return [
        {
          type: "thread.agent_switched",
          threadId: state.thread.threadId,
          agentId: command.agentId,
          modelId: command.modelId,
          ...(command.reasoningEffort !== undefined
            ? { reasoningEffort: command.reasoningEffort }
            : {}),
          ...(command.agentMode !== undefined ? { agentMode: command.agentMode } : {}),
          version: state.thread.version + 1,
        },
      ];
    }

    case "thread.rollback_to_turn": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      requireInvariant(!state.thread.runningTurnId, "conflict", "Cannot rollback while a turn is running");
      let cutSeq = 0;
      if (command.targetTurnId !== null) {
        const target = state.turns.find((t) => t.turnId === command.targetTurnId);
        requireInvariant(target, "not_found", `Target turn ${command.targetTurnId} not found`);
        cutSeq = target.seq;
      }
      const discardedTurnIds = state.turns.filter((t) => t.seq > cutSeq).map((t) => t.turnId);
      return [
        {
          type: "thread.history_rolled_back",
          threadId: state.thread.threadId,
          targetTurnId: command.targetTurnId,
          newHistoryEpoch: state.thread.historyEpoch + 1,
          discardedTurnIds,
          reason: command.reason,
        },
      ];
    }

    case "turn.submit": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      requireInvariant(command.promptText.trim().length > 0, "invalid_input", "Prompt cannot be empty");
      const nextSeq = state.turns.reduce((max, t) => Math.max(max, t.seq), 0) + 1;
      return [
        {
          type: "turn.queued",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          parentTurnId: state.thread.activeTurnId,
          seq: nextSeq,
          agentId: command.agentOverride ?? state.thread.preferredAgent,
          modelId: command.modelOverride ?? state.thread.preferredModel,
          ...(command.reasoningEffortOverride !== undefined
            ? { reasoningEffort: command.reasoningEffortOverride }
            : state.thread.preferredReasoningEffort !== undefined
              ? { reasoningEffort: state.thread.preferredReasoningEffort }
              : {}),
          ...(command.agentModeOverride !== undefined
            ? { agentMode: command.agentModeOverride }
            : state.thread.preferredAgentMode !== undefined
              ? { agentMode: state.thread.preferredAgentMode }
              : {}),
          promptText: command.promptText,
          ambientMessages: command.ambientMessages ?? [],
        },
      ];
    }

    case "turn.steer": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      requireInvariant(
        state.thread.runningTurnId === command.turnId,
        "conflict",
        "Can only steer the currently running turn",
      );
      return [
        {
          type: "turn.steered",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          steeringText: command.steeringText.trim(),
        },
      ];
    }

    case "turn.mark_started": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.started",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          accountId: command.accountId,
          executionMode: command.executionMode,
          nativeSessionRef: command.nativeSessionRef,
          nativeSessionKey: command.nativeSessionKey,
          preGitRef: command.preGitRef,
        },
      ];
    }

    case "turn.request_approval": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const approval: ApprovalRecord = {
        approvalId: command.approvalId,
        shortCode: command.shortCode,
        threadId: command.threadId,
        turnId: command.turnId,
        toolName: command.toolName,
        targetSummary: command.targetSummary,
        riskDetail: command.riskDetail,
        status: "pending",
        decidedBy: null,
        decisionSurface: null,
        decisionReason: null,
        expiresAt: command.expiresAt,
        createdAt: issuedAt,
        decidedAt: null,
      };
      return [{ type: "turn.approval_requested", approval }];
    }

    case "turn.complete": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.completed",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          answerText: command.answerText,
          postGitRef: command.postGitRef,
          usage: command.usage,
          footprint: command.footprint ?? null,
        },
      ];
    }

    case "turn.fail": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.failed",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          failureReason: command.failureReason,
          postGitRef: command.postGitRef ?? null,
        },
      ];
    }

    case "turn.cancel": {
      requireInvariant(state.thread, "not_found", "Thread does not exist");
      const target = state.turns.find((t) => t.turnId === command.turnId);
      requireInvariant(target, "not_found", `Turn ${command.turnId} not found`);
      return [
        {
          type: "turn.cancelled",
          turnId: command.turnId,
          threadId: state.thread.threadId,
          reason: command.reason,
        },
      ];
    }

    case "approval.decide": {
      const refUpper = command.approvalRef.toUpperCase();
      const pending = state.pendingApprovals.find(
        (a) =>
          a.status === "pending" &&
          (a.approvalId === command.approvalRef || a.shortCode.toUpperCase() === refUpper),
      );
      requireInvariant(pending, "not_found", `Pending approval ${command.approvalRef} not found`);
      return [
        {
          type: "turn.approval_decided",
          approvalId: pending.approvalId,
          shortCode: pending.shortCode,
          threadId: pending.threadId,
          turnId: pending.turnId,
          decision: command.decision,
          decidedBy: actorUserId,
          surface: command.surface,
          reason: command.reason ?? null,
        },
      ];
    }

    default:
      throw new OllieError("invalid_input", `Unsupported thread command: ${command.type}`);
  }
}

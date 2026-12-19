import type {
  AgentId,
  AmbientMessage,
  ApprovalPolicy,
  BotAdapterMode,
  BotPlatform,
  CompactionPolicy,
  DecisionSurface,
  ExecutionMode,
  SurfaceKind,
  TokenUsage,
  TurnArtifactFootprint,
  WorktreePolicy,
} from "./models.ts";

export interface CommandEnvelope<C extends OllieCommand = OllieCommand> {
  idempotencyKey: string;
  actorUserId: string;
  expectedVersion?: number;
  issuedAt: string;
  command: C;
}

export type OllieCommand =
  | {
      type: "project.create";
      projectId: string;
      slug: string;
      name: string;
      repoRootPath: string;
      worktreePolicy: WorktreePolicy;
      defaultAgent: AgentId;
      defaultModel: string;
      approvalPolicy?: ApprovalPolicy;
      systemPrompt?: string;
      compaction?: Partial<CompactionPolicy>;
      autoClaimPatterns?: string[];
    }
    | {
      type: "thread.create";
      threadId: string;
      projectId: string;
      title: string;
      sourceSurface: SurfaceKind;
      preferredAgent?: AgentId;
      preferredModel?: string;
      preferredReasoningEffort?: string | null;
      preferredAgentMode?: string | null;
      worktreeId?: string | null;
    }
  | {
      type: "thread.switch_agent";
      threadId: string;
      agentId: AgentId;
      modelId: string;
      reasoningEffort?: string | null;
      agentMode?: string | null;
    }
  | {
      type: "thread.rollback_to_turn";
      threadId: string;
      targetTurnId: string | null;
      reason: string;
    }
  | {
      type: "turn.submit";
      turnId: string;
      threadId: string;
      promptText: string;
      agentOverride?: AgentId;
      modelOverride?: string;
      reasoningEffortOverride?: string | null;
      agentModeOverride?: string | null;
      ambientMessages?: AmbientMessage[];
    }
  | {
      type: "turn.steer";
      threadId: string;
      turnId: string;
      steeringText: string;
    }
  | {
      type: "turn.mark_started";
      threadId: string;
      turnId: string;
      accountId: string | null;
      executionMode: ExecutionMode;
      nativeSessionRef: string | null;
      nativeSessionKey: string | null;
      preGitRef: string | null;
    }
  | {
      type: "turn.request_approval";
      approvalId: string;
      shortCode: string;
      threadId: string;
      turnId: string;
      toolName: string;
      targetSummary: string;
      riskDetail: Record<string, unknown>;
      expiresAt: string;
    }
  | {
      type: "approval.decide";
      /** Accepts either full approvalId or human-friendly shortCode (e.g. "A104") */
      approvalRef: string;
      threadId?: string;
      decision: "allowed" | "denied";
      surface: DecisionSurface;
      reason?: string;
    }
  | {
      type: "turn.complete";
      threadId: string;
      turnId: string;
      answerText: string;
      postGitRef: string | null;
      usage: TokenUsage | null;
      footprint?: TurnArtifactFootprint;
    }
  | {
      type: "turn.fail";
      threadId: string;
      turnId: string;
      failureReason: string;
      postGitRef?: string | null;
    }
  | {
      type: "turn.cancel";
      threadId: string;
      turnId: string;
      reason: string;
    }
  | {
      type: "bot.register";
      botId: string;
      name: string;
      platform: BotPlatform;
      adapterMode: BotAdapterMode;
      defaultProjectId: string | null;
      config: Record<string, unknown>;
      secretRef: string;
    }
  | {
      type: "channel.bind_chat";
      bindingId: string;
      botId: string;
      platform: BotPlatform;
      externalChatId: string;
      externalThreadId: string;
      chatKind: "direct" | "group_topic" | "group_shared";
      projectId: string;
      threadId?: string | null;
      autoClaimedRule?: string | null;
    };

export interface CommandReceipt {
  idempotencyKey: string;
  commandType: OllieCommand["type"];
  actorUserId: string;
  lastEventSeq: number;
  createdAt: string;
}

import type {
  AgentId,
  AmbientMessage,
  ApprovalRecord,
  BotInstanceRecord,
  ChannelBindingRecord,
  DecisionSurface,
  ExecutionMode,
  ProjectRecord,
  ThreadRecord,
  TokenUsage,
  TurnArtifactFootprint,
} from "./models.ts";

export interface EventEnvelope<E extends DomainEvent = DomainEvent> {
  seq: number;
  eventId: string;
  /** Routing scope, e.g. `thread:th_1`, `project:prj_1`, `bot:bot_1` */
  streamScope: string;
  actorId: string;
  causationKey: string;
  createdAt: string;
  event: E;
}

export type DomainEvent =
  | { type: "project.created"; project: ProjectRecord }
  | { type: "thread.created"; thread: ThreadRecord }
  | {
      type: "thread.agent_switched";
      threadId: string;
      agentId: AgentId;
      modelId: string;
      reasoningEffort?: string | null;
      agentMode?: string | null;
      version: number;
    }
  | {
      type: "thread.history_rolled_back";
      threadId: string;
      targetTurnId: string | null;
      newHistoryEpoch: number;
      discardedTurnIds: string[];
      reason: string;
    }
  | {
      type: "turn.queued";
      turnId: string;
      threadId: string;
      parentTurnId: string | null;
      seq: number;
      agentId: AgentId;
      modelId: string;
      reasoningEffort?: string | null;
      agentMode?: string | null;
      promptText: string;
      ambientMessages: AmbientMessage[];
    }
  | {
      type: "turn.started";
      turnId: string;
      threadId: string;
      accountId: string | null;
      executionMode: ExecutionMode;
      nativeSessionRef: string | null;
      nativeSessionKey: string | null;
      preGitRef: string | null;
    }
  | {
      type: "turn.steered";
      turnId: string;
      threadId: string;
      steeringText: string;
    }
  | {
      type: "turn.stream_delta";
      turnId: string;
      threadId: string;
      deltaText: string;
      revision: number;
    }
  | {
      type: "turn.approval_requested";
      approval: ApprovalRecord;
    }
  | {
      type: "turn.approval_decided";
      approvalId: string;
      shortCode: string;
      threadId: string;
      turnId: string;
      decision: "allowed" | "denied";
      decidedBy: string;
      surface: DecisionSurface;
      reason: string | null;
    }
  | {
      type: "turn.completed";
      turnId: string;
      threadId: string;
      answerText: string;
      postGitRef: string | null;
      usage: TokenUsage | null;
      footprint: TurnArtifactFootprint | null;
    }
  | {
      type: "turn.failed";
      turnId: string;
      threadId: string;
      failureReason: string;
      postGitRef: string | null;
    }
  | {
      type: "turn.cancelled";
      turnId: string;
      threadId: string;
      reason: string;
    }
  | {
      type: "bot.registered";
      bot: BotInstanceRecord;
    }
  | {
      type: "bot.status_changed";
      botId: string;
      connectionState: BotInstanceRecord["connectionState"];
      statusDetail: string | null;
    }
  | {
      type: "channel.chat_bound";
      binding: ChannelBindingRecord;
    };

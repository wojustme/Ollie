import type { CommandEnvelope, CommandReceipt } from "./commands.ts";
import type { EventEnvelope } from "./events.ts";
import type {
  ApprovalRecord,
  BotInstanceRecord,
  OllieErrorCode,
  ProjectRecord,
  ThreadRecord,
  TurnArtifactFootprint,
  TurnRecord,
} from "./models.ts";

export type OllieQuery =
  | { type: "workbench.bootstrap" }
  | { type: "thread.get"; threadId: string }
  | { type: "thread.diff"; threadId: string; turnSeq?: number }
  | { type: "approvals.list_pending"; projectId?: string }
  | { type: "bots.list" };

export interface WorkbenchBootstrapView {
  currentSeq: number;
  projects: ProjectRecord[];
  recentThreads: ThreadRecord[];
  pendingApprovals: ApprovalRecord[];
  bots: BotInstanceRecord[];
}

export interface ThreadDetailView {
  thread: ThreadRecord;
  turns: TurnRecord[];
  footprints: Record<string, TurnArtifactFootprint>;
  pendingApprovals: ApprovalRecord[];
}

export interface GitDiffFileEntry {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  insertions: number;
  deletions: number;
  patch: string;
}

export interface ThreadDiffView {
  threadId: string;
  fromRef: string;
  toRef: string;
  files: GitDiffFileEntry[];
}

export type RpcClientFrame =
  | {
      type: "sub";
      requestId: string;
      /** Last event seq consumed by client; daemon streams missed events in `(afterSeq, currentSeq]` */
      afterSeq: number;
      scopes: string[];
    }
  | {
      type: "cmd";
      requestId: string;
      envelope: CommandEnvelope;
    }
  | {
      type: "qry";
      requestId: string;
      query: OllieQuery;
    }
  | {
      type: "ping";
      ts: number;
    };

export type RpcErrorPayload = {
  code: OllieErrorCode;
  message: string;
  retryable: boolean;
};

export type RpcServerFrame =
  | {
      type: "sub_ack";
      requestId: string;
      replayedCount: number;
      currentSeq: number;
    }
  | {
      type: "reset_required";
      requestId: string;
      currentSeq: number;
      reason: string;
    }
  | {
      type: "res";
      requestId: string;
      ok: true;
      data: CommandReceipt | WorkbenchBootstrapView | ThreadDetailView | ThreadDiffView | unknown;
      lastEventSeq: number;
    }
  | {
      type: "res";
      requestId: string;
      ok: false;
      error: RpcErrorPayload;
    }
  | {
      type: "evt";
      envelope: EventEnvelope;
    }
  | {
      type: "pong";
      ts: number;
    };

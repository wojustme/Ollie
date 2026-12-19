/**
 * @fileoverview WebSocket RPC 帧协议、只读查询与读模型视图契约。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 第 5 节）：
 * - 统一替代高延迟 HTTP 轮询，所有 TUI / Web / Desktop 客户端通过单条多路复用
 *   `ws(s)://<host>/v2/rpc` 链路收发 `sub`（游标订阅）、`cmd`（单写命令）、
 *   `qry`（快照查询）与 `ping`/`pong` 保活帧。
 * - 支持类 `tmux` 断线重连零丢失对账：重连时发送本地最大 `afterSeq`，服务端按序补推
 *   `(afterSeq, currentSeq]` 区间内缺失的事件；若落后超出保留窗口则返回 `reset_required`。
 */

import type { CommandEnvelope, CommandReceipt } from "./commands.ts";
import type { EventEnvelope } from "./events.ts";
import type {
  AccountProbeResult,
  AgentAccountRecord,
  AgentId,
  ApprovalRecord,
  BotInstanceRecord,
  CompactionCheckpointRecord,
  CustomAgentConfig,
  OllieErrorCode,
  ProjectRecord,
  ThreadRecord,
  ThreadSearchHit,
  TurnArtifactFootprint,
  TurnRecord,
  UserQuestionRecord,
  WorktreeRecord,
} from "./models.ts";

/** 只读查询请求联合类型（直接读取 SQLite 读模型投影或 Git Hidden Ref Diff，零写锁竞争）。 */
export type OllieQuery =
  /** 启动/重置初始化快照：拉取项目、近期会话、待审审批、Bot 及活跃 L1 检查点。 */
  | { type: "workbench.bootstrap" }
  /** 获取单个会话的完整详情（含所有轮次、足迹、待审审批与活跃 L1 检查点）。 */
  | { type: "thread.get"; threadId: string }
  /** 查询会话累计或指定轮次的 Git Hidden Ref 代码差异。 */
  | { type: "thread.diff"; threadId: string; turnSeq?: number }
  /** 列出待处理的工具权限审批单（可按项目过滤）。 */
  | { type: "approvals.list_pending"; projectId?: string }
  /** 列出已注册的多 Bot 实例状态（Phase 2）。 */
  | { type: "bots.list" }
  /** 列出已注册的 BYOS 多账号池实例（可选按 `agentId` 过滤）。 */
  | { type: "accounts.list"; agentId?: AgentId }
  /** 跨会话全文搜索（覆盖标题、提示词、回复与工具足迹）。 */
  | { type: "search.threads"; query: string; limit?: number }
  /** 查询会话关联 Git Worktree 的实时分支状态（脏文件数、领先/落后提交数）。 */
  | { type: "worktree.status"; threadId: string }
  /** 实时探测 BYOS 账号隔离 HOME 凭据目录的鉴权就绪状态。 */
  | { type: "account.probe"; accountId?: string }
  /** 列出待作答的结构化用户追问卡片（可选按 `threadId` 过滤）。 */
  | { type: "questions.list_pending"; threadId?: string }
  /** 列出已注册的自定义本地 Agent 清单（含 `config.toml` 与动态注册项）。 */
  | { type: "agents.list_custom" }
  /** 显式刷新指定 Agent 的动态模型目录（按需触发，绝不在启动期静默拉起）。 */
  | { type: "agents.refresh_models"; agentId: AgentId };

/** 工作台初始化引导视图（`workbench.bootstrap` 查询返回载荷）。 */
export interface WorkbenchBootstrapView {
  /** 快照对应的服务端最新事件序号，客户端据此对齐 `lastSeenSeq` 游标。 */
  currentSeq: number;
  projects: ProjectRecord[];
  recentThreads: ThreadRecord[];
  pendingApprovals: ApprovalRecord[];
  bots: BotInstanceRecord[];
  /** 可选：各会话当前活跃的 Cold L1 压缩检查点列表。 */
  checkpoints?: CompactionCheckpointRecord[];
  /** 可选：已持久化的 BYOS 多账号池实例列表（向后兼容旧调用方）。 */
  accounts?: AgentAccountRecord[];
  /** 可选：已持久化的 Git Worktree 记录列表。 */
  worktrees?: WorktreeRecord[];
  /** 可选：待作答的结构化追问记录列表。 */
  pendingQuestions?: UserQuestionRecord[];
  /** 可选：已注册的自定义本地 ACP / Stdio Agent 列表。 */
  customAgents?: CustomAgentConfig[];
}

/** 单个会话详情读模型视图（`thread.get` 查询返回载荷）。 */
export interface ThreadDetailView {
  thread: ThreadRecord;
  turns: TurnRecord[];
  footprints: Record<string, TurnArtifactFootprint>;
  pendingApprovals: ApprovalRecord[];
  /** 可选：该会话待作答的结构化追问列表。 */
  pendingQuestions?: UserQuestionRecord[];
  /** 可选：由本会话派生的子 Agent 会话列表。 */
  childThreads?: ThreadRecord[];
  /** 可选：该会话当前活跃的 Cold L1 压缩检查点列表。 */
  checkpoints?: CompactionCheckpointRecord[];
  /** 可选：该会话当前绑定的 Git Worktree 记录。 */
  worktree?: WorktreeRecord | null;
}

/** 会话关联 Worktree 实时状态视图（`worktree.status` 查询返回载荷）。 */
export interface WorktreeStatusView {
  worktree: WorktreeRecord | null;
  branchName: string | null;
  dirtyFiles: number;
  aheadCount: number;
  behindCount: number;
  hasChanges: boolean;
}

/** 单文件 Git 差异条目（由 `refs/ollie/*` 隐藏引用比对生成）。 */
export interface GitDiffFileEntry {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  insertions: number;
  deletions: number;
  patch: string;
}

/** 会话代码差异审阅视图（`thread.diff` 查询返回载荷）。 */
export interface ThreadDiffView {
  threadId: string;
  fromRef: string;
  toRef: string;
  files: GitDiffFileEntry[];
}

/** 客户端发往 `ollied` 的 WebSocket RPC 帧协议。 */
export type RpcClientFrame =
  | {
      type: "sub";
      requestId: string;
      /** 客户端已消费的最大事件序号；服务端按序补推 `(afterSeq, currentSeq]` 区间内缺失事件。 */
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

/** 结构化 RPC 错误载荷。 */
export type RpcErrorPayload = {
  code: OllieErrorCode;
  message: string;
  retryable: boolean;
};

/** `ollied` 发往客户端的 WebSocket RPC 帧协议。 */
export type RpcServerFrame =
  /** 订阅握手与断线补推完成确认帧。 */
  | {
      type: "sub_ack";
      requestId: string;
      replayedCount: number;
      currentSeq: number;
    }
  /** 游标落后超过窗口时的强制重置通知：客户端需重新拉取 `workbench.bootstrap` 快照。 */
  | {
      type: "reset_required";
      requestId: string;
      currentSeq: number;
      reason: string;
    }
  /** 命令或查询成功响应帧。 */
  | {
      type: "res";
      requestId: string;
      ok: true;
      data:
        | CommandReceipt
        | WorkbenchBootstrapView
        | ThreadDetailView
        | ThreadDiffView
        | WorktreeStatusView
        | ThreadSearchHit[]
        | AccountProbeResult[]
        | unknown;
      lastEventSeq: number;
    }
  /** 命令或查询失败响应帧。 */
  | {
      type: "res";
      requestId: string;
      ok: false;
      error: RpcErrorPayload;
    }
  /** 实时广播或断线补推的单条领域事件帧。 */
  | {
      type: "evt";
      envelope: EventEnvelope;
    }
  /** 心跳响应帧。 */
  | {
      type: "pong";
      ts: number;
    };

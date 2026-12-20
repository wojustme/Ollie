/**
 * @fileoverview `ollied` 守护进程内核的公共配置、内存聚合状态与内部运行上下文定义。
 *
 * 架构定位（对应 `docs/01-architecture-overview.md` 与 `docs/02-storage-and-event-engine.md`）：
 * - 宿主机上所有项目、会话、回合、Git Worktree、审批记录与压缩检查点的热态投影集中收口于 `DaemonState`，
 *   由 `OllieDaemon` 单写管道维护并与 SQLite WAL 读模型保持严格一致。
 * - `DaemonRuntimeContext` 为各子模块（`agent-runner` / `compaction-worker` / `rpc-handler` 等）
 *   提供只依赖接口的受控访问边界，避免子模块间形成循环依赖。
 */

import type { AgentDriver } from "@ollie/agent-sdk";
import type { ByosAccountPool } from "@ollie/agents";
import type { ChannelPlugin } from "@ollie/channel-sdk";
import type {
  AgentAccountRecord,
  AgentId,
  ApprovalRecord,
  CompactionCheckpointRecord,
  CustomAgentConfig,
  EventEnvelope,
  OllieCommand,
  ProjectRecord,
  ThreadRecord,
  TurnArtifactFootprint,
  TurnRecord,
  TurnToolActivity,
  UserQuestionRecord,
  WorktreeRecord,
} from "@ollie/contracts";
import { estimateTextTokens } from "@ollie/core";
import type { SqliteStateStore } from "@ollie/storage";
import type { WorkspaceEngine } from "@ollie/workspace";

/**
 * Cold L1 辅助轻量 LLM 压缩摘要配置（默认关闭，开启后通过已注册驱动以只读 `purpose: "compaction"` 会话执行）。
 */
export interface CompactionLlmConfig {
  /** 是否启用辅助 LLM 生成 Cold L1 摘要（默认 `false`，保持确定性零外部调用） */
  readonly enabled?: boolean;
  /** 可选：指定用于压缩摘要的已注册 Agent 驱动 ID，默认回落至会话 `preferredAgent` */
  readonly agentId?: AgentId;
  /** 可选：指定轻量摘要模型 ID，默认回落至会话 `preferredModel` */
  readonly modelId?: string;
  /** 辅助 LLM 单次压缩调用超时上限（毫秒，默认 `15_000`），超时自动中止并回落至确定性摘要 */
  readonly timeoutMs?: number;
}

/**
 * 首轮语义自动命名配置（默认启用；优先经只读 `purpose: "utility"` 会话总结语义标题，不可用或超时回落至确定性摘录）。
 */
export interface AutoTitleConfig {
  /** 是否在首轮提问时自动按语义更新默认占位标题（默认 `true`） */
  readonly enabled?: boolean;
  /** 可选：指定用于标题生成的已注册 Agent 驱动 ID，默认沿用首轮所用 Agent（若为 `dsh` 则回落至首个可用非 DSH 驱动） */
  readonly agentId?: AgentId;
  /** 可选：指定轻量标题生成模型 ID，默认沿用首轮模型 */
  readonly modelId?: string;
  /** 辅助 LLM 单次标题生成超时上限（毫秒，默认 `20_000`），超时自动中止并回落至确定性语义摘录 */
  readonly timeoutMs?: number;
}

/**
 * `ollied` 无头守护进程启动配置。
 * 支持「本机单人随身模式 (`local_solo`)」与「团队服务器模式 (`team_server`)」统一运行。
 */
export interface OllieDaemonConfig {
  /** 运行形态：`local_solo` 自动初始化本地所有者账号；`team_server` 面向多成员团队部署 */
  readonly mode: "local_solo" | "team_server";
  /** HTTP/WS 监听地址，默认仅绑定回环地址 `127.0.0.1` */
  readonly host: string;
  /** HTTP/WS 监听端口，传 `0` 可由操作系统分配临时空闲端口（Desktop Sidecar 常用） */
  readonly port: number;
  /** SQLite 数据库文件路径（测试可使用 `:memory:`） */
  readonly databasePath: string;
  /** 覆盖 `~/.ollie` 主目录路径，用于隔离多实例或测试环境 */
  readonly homeDir?: string;
  /** 覆盖内容寻址附件库目录，默认回落至 `<homeDir>/state/blobs` */
  readonly blobsDir?: string;
  /** 是否在构造完成时自动启动 Reactor 后台轮询循环 */
  readonly autoStartReactor?: boolean;
  /** 工具高危审批等待超时时间（毫秒），超时按 Fail-Closed 原则自动拒绝 */
  readonly approvalTimeoutMs?: number;
  /** 可选：Cold L1 后台压缩使用的轻量辅助 LLM 驱动配置 */
  readonly compactionLlm?: CompactionLlmConfig;
  /** 可选：首轮消息语义自动命名配置（默认启用） */
  readonly autoTitle?: AutoTitleConfig;
  /** 90% 同步保护水位前等待在途 `compaction` 任务完成的最长耗时（毫秒，默认 2000ms） */
  readonly syncCompactionWaitMs?: number;
  /** 常驻暖会话空闲回收超时时间（毫秒，默认 10 分钟） */
  readonly poolIdleTimeoutMs?: number;
  /** 单轮无输出静默看门狗超时时间（毫秒，默认 15 分钟） */
  readonly poolSilenceTimeoutMs?: number;
  /** 从 `config.toml` 加载的自定义本地 Agent 清单 */
  readonly customAgents?: readonly CustomAgentConfig[];
}

/**
 * 本机单人模式默认配置（测试与嵌入式构造使用 `:memory:` 且默认不自动起后台轮询）。
 */
export const DEFAULT_LOCAL_DAEMON_CONFIG: OllieDaemonConfig = {
  mode: "local_solo",
  host: "127.0.0.1",
  port: 3410,
  databasePath: ":memory:",
  autoStartReactor: false,
  approvalTimeoutMs: 5 * 60 * 1000,
};

/** 订阅 `ollied` 全局事件总线的监听器签名 */
export type EventSubscriber = (envelope: EventEnvelope) => void;

/** 正在执行中的 CLI Agent 回合句柄，用于 live steer、主动中止 (`turn.cancel`) 与删会话清理 */
export interface ActiveTurnExecution {
  readonly threadId: string;
  readonly driver: AgentDriver;
  readonly sessionRef: string;
}

/**
 * 守护进程热态读模型聚合（与 SQLite 读投影表一一对应）。
 * 仅允许在单写事务提交或流式临时事件落盘后同步更新。
 */
export interface DaemonState {
  readonly projects: Map<string, ProjectRecord>;
  readonly worktrees: Map<string, WorktreeRecord>;
  readonly threads: Map<string, ThreadRecord>;
  readonly turnsByThread: Map<string, TurnRecord[]>;
  readonly footprintsByTurn: Map<string, TurnArtifactFootprint>;
  readonly pendingApprovals: Map<string, ApprovalRecord>;
  readonly pendingQuestions: Map<string, UserQuestionRecord>;
  readonly customAgents: Map<string, CustomAgentConfig>;
  readonly checkpointsByThread: Map<string, CompactionCheckpointRecord[]>;
  readonly accounts: Map<string, AgentAccountRecord>;
  readonly channelPlugins: Map<string, ChannelPlugin>;
  readonly activeTurnExecutions: Map<string, ActiveTurnExecution>;
}

/**
 * 供各子模块共享的守护进程运行时上下文。
 * 屏蔽 `OllieDaemon` 顶层类的具体实现细节，确保子模块职责边界清晰、单向依赖。
 */
export interface DaemonRuntimeContext {
  readonly config: OllieDaemonConfig;
  readonly blobsDir: string;
  readonly workerId: string;
  readonly store: SqliteStateStore;
  readonly workspace: WorkspaceEngine;
  readonly accountPool: ByosAccountPool;
  readonly drivers: Map<AgentId, AgentDriver>;
  readonly state: DaemonState;
  /** 当前守护进程是否已进入关停状态（用于阻止关机后异步微任务误触已关闭的 SQLite） */
  isClosed(): boolean;
  /** Reactor 后台轮询是否处于运行态 */
  isReactorRunning(): boolean;
  /** 立即异步唤醒一轮 Reactor 任务拉取 */
  scheduleReactorPump(): void;
  /** 向所有已连接的 WS / 内存事件订阅者广播事件信封 */
  broadcast(envelopes: readonly EventEnvelope[]): void;
  /** 以本地所有者身份通过标准单写命令管线提交内部状态流转命令 */
  dispatchInternalCommand(command: OllieCommand, idempotencyKey: string, now?: string): void;
  /** 中止指定回合对应的活跃 CLI 子进程（若存在） */
  abortActiveTurnExecution(turnId: string): void;
  /** 中止指定会话下所有活跃 CLI 子进程（删除会话时调用） */
  abortActiveTurnExecutionsForThread(threadId: string): void;
  /** 获取当前回环 MCP 服务根地址（由 HTTP 服务器监听后注入） */
  getMcpBaseUrl(): string | null;
  /** 为单轮会话签发受控的短期 MCP Bearer 令牌 */
  issueMcpSessionToken(scope: {
    threadId: string;
    turnId: string;
    projectId: string | null;
    depth: number;
    parentMode: string;
  }): string;
  /** 回收短期 MCP Bearer 令牌 */
  revokeMcpSessionToken(token: string): void;
  /** 动态注册自定义 Agent 驱动实例 */
  registerCustomAgentDriver(config: CustomAgentConfig): void;
  /** 动态移除自定义 Agent 驱动实例 */
  unregisterCustomAgentDriver(agentId: string): void;
}

/** 创建空的守护进程热态投影集合 */
export function createEmptyDaemonState(): DaemonState {
  return {
    projects: new Map(),
    worktrees: new Map(),
    threads: new Map(),
    turnsByThread: new Map(),
    footprintsByTurn: new Map(),
    pendingApprovals: new Map(),
    pendingQuestions: new Map(),
    customAgents: new Map(),
    checkpointsByThread: new Map(),
    accounts: new Map(),
    channelPlugins: new Map(),
    activeTurnExecutions: new Map(),
  };
}

/**
 * 将多行文本压缩为单行受控长度摘要，用于 Cold L1 压缩检查点与工具日志摘录。
 */
export function condenseInlineText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

export { estimateTextTokens };

/**
 * 按 `callId` 幂等更新或追加工具调用活动时间线，保持工具步骤出现顺序稳定。
 */
export function upsertToolActivityList(
  list: readonly TurnToolActivity[],
  activity: TurnToolActivity,
): TurnToolActivity[] {
  const next = [...list];
  const idx = next.findIndex((item) => item.callId === activity.callId);
  if (idx >= 0) {
    next[idx] = activity;
  } else {
    next.push(activity);
  }
  return next;
}

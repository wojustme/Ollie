/**
 * @module @ollie/agent-sdk
 *
 * Ollie CLI Agent 运行时扩展端口契约（能力驱动 / Capability-Driven）。
 *
 * 架构边界说明（对应 `docs/05-agent-runtime-and-desktop.md`）：
 * 1. 核心调度层（`@ollie/core` 与 `apps/ollied`）严禁通过硬编码 Agent `id` 分支业务流程，
 *    一律根据 `AgentManifest.capabilities` 声明的能力位进行动态分发。
 * 2. 安全执行红线：
 *    - 子进程启动必须使用 `child_process.spawn(argv[0], argv.slice(1))`，严禁经过 shell 拼接；
 *    - 子进程环境变量受 `envAllowlist` 最小白名单严格约束，防止泄漏宿主机其他敏感凭据；
 *    - 审批钩子遵循 Fail-Closed（默认拒绝）铁律：超时、断连或解析异常一律返回 `deny`。
 */

import type {
  AccountProbeResult,
  AgentAccountRecord,
  AgentId,
  AgentProtocolKind,
  ApprovalOption,
  TokenUsage,
  TurnPlanStep,
  UserQuestionItem,
} from "@ollie/contracts";

/**
 * CLI Agent 能力声明矩阵。
 *
 * 调度器与双模上下文引擎严格依据下列布尔值与策略枚举决策（例如是否可走原生续接、
 * 是否支持运行中 Live Steer、是否具备原生工具审批回调），杜绝针对特定厂商的硬编码判断。
 */
export interface AgentCapabilities {
  /** 是否支持基于 `nativeSessionRef` 续接原生有状态会话（命中服务端 KV Prompt Cache） */
  readonly resume: boolean;
  /** 是否支持在轮次运行中通过 `driver.steer()` 实时注入纠偏指令 */
  readonly steer: boolean;
  /** 是否支持从现有原生会话分叉（fork）出独立分支上下文 */
  readonly fork: boolean;
  /** 是否支持原生会话状态回滚 */
  readonly revert: boolean;
  /** 是否支持通过 `listModels()` 暴露可用模型目录 */
  readonly models: boolean;
  /** 是否支持在轮次过程中或结束时上报真实 Token 用量 */
  readonly usage: boolean;
  /**
   * 平台上下文（三温区历史、工具足迹、系统规则）的注入通道类型：
   * - `"native"`: 通过协议原生上下文/线程机制传递
   * - `"extension"`: 通过插件或扩展配置传递
   * - `"prompt"`: 通过确定性 Prompt 模板拼接传递
   */
  readonly contextInjection: "native" | "extension" | "prompt";
  /**
   * 工具高危操作的权限拦截钩子等级：
   * - `"native"`: CLI 协议原生支持结构化审批请求与回调（如 Codex App-Server、ACP）
   * - `"extension"`: 通过外部扩展或代理层实现拦截
   * - `"none"`: 缺乏交互式工具审批钩子 —— 运行时**必须**依赖严格沙箱或 CLI 权限模式参数，绝不可降级为自动放行
   */
  readonly permissionHook: "native" | "extension" | "none";
  /** 是否输出结构化流式事件（工具调用、思考增量、用量等） */
  readonly structuredEvents?: boolean;
  /** 是否支持向本轮上下文传递本地挂载的多模态文件附件路径 */
  readonly multimodalAttachments?: boolean;
}

/**
 * 单个 CLI Agent 的声明式运行清单。
 * 描述二进制启动命令、进程并发模型、最小环境变量白名单及 BYOS 多账号隔离键。
 */
export interface AgentManifest {
  /** 全局唯一的 Agent 标识符（仅允许小写字母、数字与连字符，如 `"codex"`、`"claude"`） */
  readonly id: AgentId;
  /** 工作台与医生面板展示用的人类可读名称 */
  readonly displayName: string;
  /** 直接传给 `child_process.spawn` 的参数数组（禁止 shell 字符串插值，避免命令注入） */
  readonly command: readonly string[];
  /** 进程复用策略：`"shared"` 表示可复用守护协议服务；`"per-session"` 表示按会话独立拉起子进程 */
  readonly processModel: "shared" | "per-session";
  /** 允许同时执行的并发轮次上限（必须为正整数） */
  readonly maxConcurrency: number;
  /** 子进程允许继承的宿主机环境变量白名单，防止泄漏无关 Bot 密钥或跨供应商 Token */
  readonly envAllowlist: readonly string[];
  /** BYOS 多账号物理隔离时需覆写为 `account.isolatedHomePath` 的环境变量键名列表 */
  readonly accountHomeEnvKeys: readonly string[];
  /** 该 Agent 支持的能力声明矩阵 */
  readonly capabilities: AgentCapabilities;
  /** 底层通信协议族（驱动层严格按协议路由，不再按厂商 id 硬编码分支） */
  readonly protocol?: AgentProtocolKind;
  /** ACP 方言提示（如 `"antigravity"` / `"traex"` / `"dsh"` / `"generic"`） */
  readonly dialectId?: string;
  /** 是否为用户在配置或工作台中注册的自定义 Agent */
  readonly custom?: boolean;
}

/**
 * 注入给 CLI Agent 会话的 MCP 服务器配置（HTTP Loopback 或 Stdio Bridge）。
 */
export type AgentMcpServerConfig =
  | {
      readonly name: string;
      readonly transport: "http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    };

/**
 * 底层 CLI 原生会话句柄（如 Codex `thread.id`、ACP `sessionId`、Claude `session_id` 或合成临时引用）。
 */
export type NativeSessionRef = string;

/**
 * 创建或续接原生会话时传入的运行时上下文配置。
 */
export interface AgentSessionOptions {
  /** 所属 Ollie 会话（Thread）ID */
  readonly threadId: string;
  /** 关联的项目 ID；Scratch 临时对话为 `null` */
  readonly projectId: string | null;
  /** 子进程执行工作目录（独立 `git worktree` 路径、项目根目录或 Scratch 沙箱目录） */
  readonly workspaceRoot: string;
  /** 额外授予只读访问权限的宿主机根目录（例如 Phase 2 知识库快照 `$OLLIE_BRAIN_ROOT`） */
  readonly additionalReadOnlyRoots?: readonly string[];
  /** BYOS 账号池选中的订阅账号记录；若指定 `isolatedHomePath`，驱动会自动隔离配置目录 */
  readonly account?: AgentAccountRecord;
  /** 会话初始化期望使用的模型 ID */
  readonly modelId: string;
  /** 会话用途：`"coding"` 用于主研发对话，`"utility"` 用于辅助工具任务，`"compaction"` 用于只读后台压缩摘要 */
  readonly purpose: "coding" | "utility" | "compaction";
  /** 可选：向支持 MCP 的 CLI 会话注入的受控工具服务（如 Ollie 内建任务编排 MCP） */
  readonly mcpServers?: readonly AgentMcpServerConfig[];
  /** 可选：经宿主机严格限定的会话级附加环境变量（如单会话短期 `OLLIE_MCP_*` 令牌） */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

/**
 * 双模上下文引擎（Dual-Mode Context Engine）编译出的标准化交接上下文块。
 * 涵盖系统安全策略、冷区 L1 压缩检查点、温区 L0 折叠历史、热尾区原文及群聊环境消息。
 */
export interface ContextHandoffBlock {
  /** 上下文块稳定标识，便于追踪与审计 */
  readonly blockId: string;
  /** 上下文层级类别 */
  readonly kind: "system_policy" | "cold_checkpoint" | "warm_history" | "hot_history" | "ambient_chat";
  /** 已格式化的文本内容 */
  readonly content: string;
}

/**
 * 单轮（Turn）执行输入载荷。
 */
export interface AgentTurnInput {
  /** 当前轮次全局唯一 ID */
  readonly turnId: string;
  /** 用户本轮输入的提示词正文 */
  readonly promptText: string;
  /** 本轮指定的模型 ID（`"default"` 表示使用驱动默认模型） */
  readonly modelId: string;
  /** 可选的推理思考深度（如 `"low"` / `"medium"` / `"high"` / `"xhigh"` / `"max"`） */
  readonly reasoningEffort?: string;
  /** 可选的 Agent 运行模式（如 `"default"` / `"plan"` / `"acceptEdits"` / `"auto"`） */
  readonly agentMode?: string;
  /** 已从 Blob 存储物化到本地临时目录的只读附件列表 */
  readonly attachments?: readonly {
    /** 原始文件名 */
    readonly name: string;
    /** 宿主机上的物理挂载绝对路径 */
    readonly mountedPath: string;
    /** 媒体 MIME 类型 */
    readonly mime: string;
  }[];
}

/**
 * 底层 CLI 触发高危工具操作时向宿主机发起的结构化审批请求。
 */
export interface AgentPermissionRequest {
  /** 审批请求唯一 ID，用于与 CLI 协议回报帧精准配对 */
  readonly requestId: string;
  /** 触发审批的轮次 ID */
  readonly turnId: string;
  /** 请求执行的工具名称（如 `bash`、`commandExecution`、`fileChange`） */
  readonly toolName: string;
  /** 面向用户展示的精简操作摘要（如待执行的 Shell 命令或目标文件路径） */
  readonly targetSummary: string;
  /** 当前执行工作目录 */
  readonly cwd?: string;
  /** 涉及读写的文件路径集合 */
  readonly touchedPaths?: readonly string[];
  /** 协议透传的原始风险细节对象（含 ACP 审批选项列表等） */
  readonly riskDetail?: Record<string, unknown>;
  /** 协议原生提供的结构化审批选项列表（供前端渲染多选按钮并精准回传 optionId） */
  readonly options?: readonly ApprovalOption[];
  /** 审批截止 ISO 时间戳 */
  readonly expiresAt?: string;
}

/**
 * 宿主机多端审批门控返回给 CLI 驱动的最终裁决。
 *
 * **Fail-Closed 安全不变量**：任何超时、通信断连、客户端取消或解析失败
 * 都必须收敛为 `{ decision: "deny" }`，绝对禁止自动放行。
 */
export interface AgentPermissionOutcome {
  /** 最终审批结论：`"allow"` 放行或 `"deny"` 拒绝 */
  readonly decision: "allow" | "deny";
  /** 记录于审计事件中的裁决原因说明 */
  readonly reason: string;
  /** 用户在多选项审批中显式选中的原生选项 ID（如 ACP `optionId`） */
  readonly optionId?: string;
  /** 是否在当前会话放行同模式调用 */
  readonly rememberForSession?: boolean;
  /** 放行模式表达式 */
  readonly allowPattern?: string;
}

/**
 * 底层 Agent 在执行期间向用户发起的结构化交互提问请求（如 Claude `AskUserQuestion`、Codex `requestUserInput`）。
 */
export interface AgentQuestionRequest {
  readonly requestId: string;
  readonly turnId: string;
  readonly questions: readonly UserQuestionItem[];
  readonly expiresAt?: string;
}

/**
 * 宿主机返回给驱动的结构化提问回答。
 */
export interface AgentQuestionOutcome {
  readonly status: "answered" | "cancelled";
  readonly answers: Readonly<Record<string, readonly string[]>>;
  readonly freeText?: string;
}

/**
 * CLI 驱动在轮次运行期间向宿主机实时发射的标准化运行时事件流。
 * 所有底层异构协议（Codex JSON-RPC、ACP v1、Claude stream-json、DSH JSONL）均归一化为此联合类型。
 */
export type AgentRuntimeEvent =
  /** 底层 CLI 已建立或恢复原生会话，可持久化 `nativeSessionRef` 供下轮原生续接 */
  | { type: "session.ready"; turnId: string; nativeSessionRef: NativeSessionRef }
  /** 助手回复文本流式增量片段 */
  | { type: "text.delta"; turnId: string; delta: string }
  /** 模型思维链 / 推理过程流式增量片段 */
  | { type: "thinking.delta"; turnId: string; delta: string }
  /** 工具调用开始事件，用于实时驱动前端「工具操作进展」抽屉 */
  | {
      type: "tool.started";
      turnId: string;
      callId: string;
      toolName: string;
      summary: string;
    }
  /**
   * 工具调用完成事件（统一承载进展时间线状态与跨 Agent 回放足迹）：
   * - `summary` / `outputPreview` / `status` 用于渲染可折叠工具详情卡片；
   * - `filesRead` / `filesChanged` / `commandRun` 用于自动提炼 `TurnArtifactFootprint`。
   */
  | {
      type: "tool.completed";
      turnId: string;
      callId: string;
      toolName: string;
      summary?: string;
      outputPreview?: string | null;
      status?: "completed" | "failed";
      filesRead?: readonly string[];
      filesChanged?: readonly string[];
      commandRun?: { command: string; exitCode: number };
    }
  /** 工具命令/子进程实时流式输出增量 */
  | {
      type: "tool.output_delta";
      turnId: string;
      callId: string;
      delta: string;
      stream?: "stdout" | "stderr";
    }
  /** 结构化执行计划步骤快照更新 */
  | {
      type: "plan.updated";
      turnId: string;
      steps: readonly TurnPlanStep[];
    }
  /** 协议运行期间被动发现的可用模型目录（用于零开销更新本地模型缓存） */
  | {
      type: "models.discovered";
      turnId: string;
      models: readonly AgentModelDescriptor[];
      source: "protocol" | "session";
    }
  /** 实时或阶段性 Token 消耗上报事件 */
  | {
      type: "usage";
      turnId: string;
      usage: TokenUsage;
    }
  /** 底层模型接口触发 429 / 用量配额限流，通知 BYOS 账号池进入冷却并触发自动轮换 */
  | {
      type: "rate_limited";
      turnId: string;
      resetAt: string | null;
      message: string;
    };

/**
 * 宿主机（`apps/ollied`）注入给驱动的实时事件接收与审批回调槽。
 */
export interface AgentEventSink {
  /** 推送单条标准化运行时事件（流式文本、思考过程、工具活动、用量、限流等） */
  emit(event: AgentRuntimeEvent): Promise<void>;
  /** 挂起当前工具调用并向 Web / 桌面端 / IM 端发起同步审批裁决 */
  requestPermission(request: AgentPermissionRequest): Promise<AgentPermissionOutcome>;
  /** 挂起当前轮次并向用户展示结构化交互提问卡片 */
  requestQuestion?(request: AgentQuestionRequest): Promise<AgentQuestionOutcome>;
}

/**
 * 单个可用模型的描述信息（用于工作台模型选择器与上下文窗口比例计算）。
 */
export interface AgentModelDescriptor {
  /** 透传给底层 CLI 的模型标识 */
  readonly id: string;
  /** 界面展示的友好名称 */
  readonly displayName: string;
  /** 上下文窗口最大 Token 数；未知时为 `null` */
  readonly contextWindow: number | null;
  /** 是否为该 Agent 的推荐默认模型 */
  readonly isDefault?: boolean;
  /** 该模型支持的推理强度档位列表 */
  readonly supportedReasoningEfforts?: readonly string[];
  /** 未显式指定时的默认推理强度 */
  readonly defaultReasoningEffort?: string;
}

/**
 * Agent 运行模式描述信息（如 Default / Plan / Accept edits / Auto）。
 */
export interface AgentModeDescriptor {
  /** 透传给驱动或 CLI 标志的模式 ID */
  readonly id: string;
  /** 界面展示名称 */
  readonly displayName: string;
  /** 模式行为简述 */
  readonly description?: string;
  /** 是否为默认模式 */
  readonly isDefault?: boolean;
}

/**
 * 单轮执行结束后由 `AgentDriver.runTurn()` 返回的终态汇总结果。
 */
export interface AgentTurnOutcome {
  /** 本轮最终状态：成功完成、执行失败、用户取消或触发限流 */
  readonly status: "completed" | "failed" | "cancelled" | "rate_limited";
  /** 最终汇总的助手回复 Markdown 正文 */
  readonly answerText: string;
  /** 本轮真实或估算的 Token 用量与耗时统计 */
  readonly usage: TokenUsage | null;
  /** 失败/取消/限流时的可读原因；正常完成时为 `null` */
  readonly failureReason: string | null;
  /** 触发限流时由底层协议解析出的配额恢复时间戳（可选） */
  readonly rateLimitResetAt?: string | null;
}

/**
 * 统一 CLI Agent 驱动核心接口。
 * 屏蔽不同 CLI 工具在协议、子进程生命周期、模型查询与中断控制上的差异。
 */
export interface AgentDriver {
  /** 驱动关联的静态能力清单 */
  readonly manifest: AgentManifest;
  /** 探测宿主机 PATH 中是否存在可执行二进制文件及版本号，实现零配置开箱检测 */
  detectInstallation(): Promise<{ installed: boolean; binaryPath: string | null; version: string | null }>;
  /** 建立全新原生会话（`ref === null`）或复用已存在的会话上下文 */
  ensureSession(ref: NativeSessionRef | null, options: AgentSessionOptions): Promise<NativeSessionRef>;
  /** 在指定会话上执行单个轮次，持续将事件流与审批请求回调给 `sink` */
  runTurn(
    ref: NativeSessionRef,
    input: AgentTurnInput,
    contextBlocks: readonly ContextHandoffBlock[],
    sink: AgentEventSink,
  ): Promise<AgentTurnOutcome>;
  /** 在轮次执行期间向活跃子进程实时注入用户插话纠偏指令（Live Steering） */
  steer?(ref: NativeSessionRef, steeringText: string): Promise<void>;
  /** 立即中止指定会话中正在运行的子进程（先 `SIGTERM`，超时后 `SIGKILL`） */
  abort(ref: NativeSessionRef): Promise<void>;
  /** 查询当前 Agent 支持的模型目录（支持动态探测与静态兜底） */
  listModels?(): Promise<readonly AgentModelDescriptor[]>;
  /** 显式强制刷新当前 Agent 的模型目录缓存 */
  refreshModels?(): Promise<readonly AgentModelDescriptor[]>;
  /** 从持久化存储预热已知模型目录，避免重启后退回陈旧静态列表 */
  setCachedModels?(models: readonly AgentModelDescriptor[]): void;
  /** 查询当前 Agent 支持的工作模式列表 */
  listModes?(): Promise<readonly AgentModeDescriptor[]>;
  /** 轻量级被动探测 BYOS 账号的本地登录/凭证状态（不弹窗、不拉起完整会话） */
  probeAccount?(account: AgentAccountRecord): Promise<AccountProbeResult>;
  /** 终止并彻底清理单个会话状态 */
  dispose(ref: NativeSessionRef): Promise<void>;
  /** 守护进程退出时统一关闭所有活跃子进程与会话资源 */
  shutdown?(): Promise<void>;
}

/**
 * 驱动注册前的契约一致性校验器。
 * 防止清单声明了某项能力（如 `steer`、`models`）却未实现对应方法，或配置了非法并发数/空命令。
 */
export function validateAgentDriver(driver: AgentDriver): void {
  const { manifest } = driver;
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id) || !manifest.displayName.trim()) {
    throw new Error(`Invalid agent manifest id or displayName: ${manifest.id}`);
  }
  if (!Number.isSafeInteger(manifest.maxConcurrency) || manifest.maxConcurrency < 1) {
    throw new Error(`Invalid maxConcurrency for agent ${manifest.id}`);
  }
  if (manifest.command.length === 0 || manifest.command.some((arg) => !arg.trim())) {
    throw new Error(`Agent ${manifest.id} command argv must be non-empty`);
  }
  if (manifest.capabilities.steer && typeof driver.steer !== "function") {
    throw new Error(`Agent ${manifest.id} declares steer capability without implementing steer()`);
  }
  if (manifest.capabilities.models && typeof driver.listModels !== "function") {
    throw new Error(`Agent ${manifest.id} declares models capability without implementing listModels()`);
  }
}

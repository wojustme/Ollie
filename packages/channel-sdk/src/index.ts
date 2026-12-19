/**
 * @module @ollie/channel-sdk
 *
 * Phase 2 架构预留扩展端口：多 Bot 协同通道 SDK（飞书 / 钉钉 / 企业微信·微信）。
 *
 * 架构设计原则（对应 `docs/04-multi-bot-channel-gateway.md`）：
 * 1. **零通道泄漏（Zero Channel Leakage）**：Phase 1 先行固化此端口契约，确保 `@ollie/contracts`、
 *    `@ollie/storage`、`@ollie/core` 与 `apps/ollied` 保持 100% 平台无关；Phase 2 接入任意 IM 平台
 *    只需实现 `ChannelPlugin`，无需返工核心表结构与状态机。
 * 2. **能力矩阵收敛差异（`ChannelCapabilities`）**：显式声明各平台在长连接/Webhook、原生话题、
 *    卡片流式刷新、交互按钮与群历史拉取上的能力差异。
 * 3. **语义投递中间层（`SemanticDeliveryFrame`）与自动降级引擎**：核心层只产出平台无关语义帧；
 *    对不支持流式卡片或按钮回调的通道（如企微自建应用、纯文本网关），直接复用内置降级渲染器与短码审批解析器。
 */

import type { AmbientMessage, BotAdapterMode, BotPlatform } from "@ollie/contracts";

/**
 * IM 通道能力声明矩阵。
 * 网关路由与降级渲染引擎依据此能力矩阵自动适配高能力卡片流式通道与低能力纯文本通道：
 * - 飞书（`feishu_ws`）：WebSocket 免公网、原生话题群、CardKit 2.0 流式更新、按钮审批、支持拉历史；
 * - 钉钉（`dingtalk_stream`）：Stream 长连接、AI 互动卡片流式与按钮、无原生历史回溯（走环形缓存）；
 * - 企微智能机器人（`wecom_aibot_ws`）：原生流式分片、模板卡片交互、无原生历史回溯；
 * - 企微自建应用（`wecom_app_webhook`）：Webhook 入站、不支持流式改消息，自动触发纯文本降级渲染。
 */
export interface ChannelCapabilities {
  /** 入站事件传输模式：长连接 WebSocket（免公网 IP）或 HTTP Webhook */
  readonly transport: "websocket" | "webhook";
  /** 是否原生支持话题隔离（如飞书话题群 `thread_id`，可实现 1 话题 = 1 独立 Worktree） */
  readonly nativeThreads: boolean;
  /** 是否支持原地流式编辑/推送同一条消息卡片 */
  readonly streamingUpdate: boolean;
  /** 是否支持卡片交互按钮回调（不支持时自动降级为文本短码审批，如「允许 A104」） */
  readonly interactiveButtons: boolean;
  /** 是否支持给用户源消息添加状态表情回应（Reaction） */
  readonly messageReactions: boolean;
  /** 是否具备通过平台 API 主动回溯话题/群聊历史的能力（为 `false` 时由本地环形缓存兜底） */
  readonly fetchThreadHistory: boolean;
}

/**
 * 平台无关的语义投递帧（Semantic Message IR）。
 * 核心状态机与执行器只向外发射这 4 类语义帧，各平台插件负责将其渲染为原生卡片或降级文本。
 */
export type SemanticDeliveryFrame =
  /** 入队/开始运行/插话纠偏的轻量即时确认帧 */
  | { kind: "ack"; turnId: string; state: "queued" | "running" | "steered" }
  /** 运行中的流式进展帧（含最新 Markdown 文本与活跃工具调用列表） */
  | {
      kind: "progress";
      turnId: string;
      revision: number;
      agentName: string;
      modelId: string;
      streamingMarkdown: string;
      activeTools: readonly { name: string; summary: string; status: "running" | "done" }[];
    }
  /** 多端联动高危工具审批帧（携带短码 `shortCode` 供无按钮通道文本回复审批） */
  | {
      kind: "approval_prompt";
      turnId: string;
      approvalId: string;
      shortCode: string;
      toolName: string;
      targetSummary: string;
      expiresAt: string;
      status: "pending" | "allowed" | "denied" | "expired";
    }
  /** 轮次终态结果帧（携带最终回答、代码 Diff 摘要及工作台直达链接） */
  | {
      kind: "final_result";
      turnId: string;
      status: "completed" | "failed" | "cancelled";
      answerMarkdown: string;
      diffSummary?: { changedFiles: number; insertions: number; deletions: number };
      webThreadUrl?: string;
    };

/**
 * 各 IM 平台入站消息经适配器归一化后的标准载荷。
 * 供 `ChannelGateway` 执行身份映射、权限白名单校验、群聊路由及环境消息缓存。
 */
export interface InboundChannelMessage {
  /** 所属机器人实例 ID（对应 `bot_instances.bot_id`） */
  readonly botId: string;
  /** 来源平台标识（`feishu` / `dingtalk` / `wecom`） */
  readonly platform: BotPlatform;
  /** 外部群聊或单聊会话 ID */
  readonly externalChatId: string;
  /** 外部话题/回复链 ID；无原生话题隔离时退化为群/会话维度键 */
  readonly externalThreadId: string;
  /** 会话隔离粒度：私聊、原生话题群或普通共享群 */
  readonly chatKind: "direct" | "group_topic" | "group_shared";
  /** 平台侧原始消息 ID（用于幂等去重与游标推进） */
  readonly messageId: string;
  /** 平台侧发送者用户 ID */
  readonly senderUid: string;
  /** 发送者显示昵称（写入群聊环境消息快照供模型理解上下文） */
  readonly senderName: string;
  /** 是否显式 `@` 提及了当前 Bot（未提及的群聊消息仅进入环境环形缓存而不触发执行） */
  readonly isBotMentioned: boolean;
  /** 去除富文本外壳后的纯文本内容 */
  readonly rawText: string;
  /** 消息发送 ISO 时间戳 */
  readonly sentAt: string;
}

/**
 * 多 Bot 通道插件标准接口。
 * 每个 IM 平台适配器（如 `@ollie/channel-feishu`、`@ollie/channel-dingtalk`）实现此接口后
 * 即可热插拔注册到守护进程 `BotRegistry`。
 */
export interface ChannelPlugin {
  /** 平台大类标识 */
  readonly platform: BotPlatform;
  /** 具体接入适配模式（如 `feishu_ws`、`dingtalk_stream`、`wecom_aibot_ws`） */
  readonly adapterMode: BotAdapterMode;
  /** 通道能力矩阵声明 */
  readonly capabilities: ChannelCapabilities;
  /** 启动入站监听连接（长连接建连或回调挂载），并将归一化消息回调给 `onInbound` */
  start(onInbound: (msg: InboundChannelMessage) => Promise<void>): Promise<void>;
  /** 将平台无关的 `SemanticDeliveryFrame` 渲染并投递到指定外部群聊/话题 */
  deliver(
    target: { externalChatId: string; externalThreadId: string; replyToMessageId?: string },
    frame: SemanticDeliveryFrame,
  ): Promise<{ remoteMessageId: string | null }>;
  /** 可选：主动拉取外部群聊/话题历史消息，用于首轮上下文补读（仅 `fetchThreadHistory = true` 通道实现） */
  fetchHistory?(
    target: { externalChatId: string; externalThreadId: string },
    afterCursor: string | null,
  ): Promise<readonly AmbientMessage[]>;
  /** 优雅断开通道连接并释放定时器/句柄 */
  stop(): Promise<void>;
}

/**
 * 跨平台通用文本指令解析结果。
 * 支持中英文斜杠指令与无按钮通道短码审批指令，确保飞书/钉钉/企微/微信体验一致。
 */
export type ParsedTextBotAction =
  /** 放行待审批工具调用；`shortCode` 为 `null` 时表示当前会话唯一待审批项 */
  | { kind: "approve"; shortCode: string | null }
  /** 拒绝待审批工具调用；`shortCode` 为 `null` 时表示当前会话唯一待审批项 */
  | { kind: "deny"; shortCode: string | null }
  /** 开启新会话（对应分配新的隔离 `git worktree`） */
  | { kind: "new_thread"; title: string | null }
  /** 切换当前会话的首选 CLI Agent（自动触发双模上下文引擎无缝交接） */
  | { kind: "switch_agent"; agentId: string }
  /** 中止当前正在运行的轮次 */
  | { kind: "cancel" }
  /** 普通自然语言提问或运行中插话纠偏正文 */
  | { kind: "prompt"; text: string };

/**
 * 通用 IM 入站文本指令与短码审批解析器。
 *
 * 兼容高能力通道与无交互按钮通道（企微自建应用 / 纯文本微信网关）：
 * - 审批放行：`/approve [code]`、`允许 [code]`、`同意 [code]`（自动忽略 `#` 前缀并统一转大写）
 * - 审批拒绝：`/deny [code]`、`/reject [code]`、`拒绝 [code]`、`拦截 [code]`
 * - 中止任务：`/cancel`、`/stop`、`停止`
 * - 新建会话：`/new [可选标题]`
 * - 切换引擎：`/agent <agentId>`
 */
export function parseInboundBotText(rawText: string): ParsedTextBotAction {
  const trimmed = rawText.trim();
  const approveMatch = /^(?:\/approve|允许|同意)(?:\s+#?([A-Za-z0-9_-]+))?$/i.exec(trimmed);
  if (approveMatch) {
    return { kind: "approve", shortCode: approveMatch[1]?.toUpperCase() ?? null };
  }
  const denyMatch = /^(?:\/deny|\/reject|拒绝|拦截)(?:\s+#?([A-Za-z0-9_-]+))?$/i.exec(trimmed);
  if (denyMatch) {
    return { kind: "deny", shortCode: denyMatch[1]?.toUpperCase() ?? null };
  }
  if (/^(?:\/cancel|\/stop|停止)$/i.test(trimmed)) {
    return { kind: "cancel" };
  }
  const newMatch = /^\/new(?:\s+(.+))?$/i.exec(trimmed);
  if (newMatch) {
    return { kind: "new_thread", title: newMatch[1]?.trim() ?? null };
  }
  const agentMatch = /^\/agent\s+([a-z0-9-]+)$/i.exec(trimmed);
  if (agentMatch && agentMatch[1]) {
    return { kind: "switch_agent", agentId: agentMatch[1].toLowerCase() };
  }
  return { kind: "prompt", text: trimmed };
}

/**
 * 低能力通道自动降级渲染器（Fallback Delivery Renderer）。
 *
 * 当通道插件不具备原地流式改卡片或按钮回调能力时，将 `SemanticDeliveryFrame` 降级为可读纯文本：
 * - `ack` / `progress` 返回 `null`：主动抑制高频中间流式刷屏，避免群聊消息爆炸；
 * - `approval_prompt`：输出带短码 `shortCode` 的审批提示文案，引导用户直接回复「允许/拒绝 短码」；
 * - `final_result`：一次性输出包含终态图标、Git 变更统计与完整回答正文的总结消息。
 */
export function renderFallbackTextFrame(frame: SemanticDeliveryFrame): string | null {
  switch (frame.kind) {
    case "ack":
      return null;
    case "progress":
      // 非可编辑消息通道抑制高频流式增量，待终态一次性投递
      return null;
    case "approval_prompt":
      if (frame.status !== "pending") {
        return `[审批 #${frame.shortCode}] 状态已更新为：${frame.status}`;
      }
      return [
        `⚠️ [待审批 #${frame.shortCode}] 请求执行工具：${frame.toolName}`,
        `目标：${frame.targetSummary}`,
        `过期时间：${frame.expiresAt}`,
        `回复「允许 ${frame.shortCode}」放行，或回复「拒绝 ${frame.shortCode}」拦截。`,
      ].join("\n");
    case "final_result": {
      const header =
        frame.status === "completed"
          ? "✅ 执行完成"
          : frame.status === "cancelled"
            ? "⏹️ 已取消"
            : "❌ 执行失败";
      const diffLine = frame.diffSummary
        ? `\n变更统计：${frame.diffSummary.changedFiles} 个文件 (+${frame.diffSummary.insertions}/-${frame.diffSummary.deletions})`
        : "";
      return `${header}${diffLine}\n\n${frame.answerMarkdown}`.trim();
    }
  }
}

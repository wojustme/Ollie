import type { AmbientMessage, BotAdapterMode, BotPlatform } from "@ollie/contracts";

/**
 * Phase 2 Extension Port: Multi-Bot Channel SDK.
 * Defined in Phase 1 so `@ollie/core` and `@ollie/ollied` remain 100% vendor-neutral
 * and ready for Feishu, DingTalk, WeCom, and WeChat bridges without core refactoring.
 */
export interface ChannelCapabilities {
  readonly transport: "websocket" | "webhook";
  readonly nativeThreads: boolean;
  readonly streamingUpdate: boolean;
  readonly interactiveButtons: boolean;
  readonly messageReactions: boolean;
  readonly fetchThreadHistory: boolean;
}

export type SemanticDeliveryFrame =
  | { kind: "ack"; turnId: string; state: "queued" | "running" | "steered" }
  | {
      kind: "progress";
      turnId: string;
      revision: number;
      agentName: string;
      modelId: string;
      streamingMarkdown: string;
      activeTools: readonly { name: string; summary: string; status: "running" | "done" }[];
    }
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
  | {
      kind: "final_result";
      turnId: string;
      status: "completed" | "failed" | "cancelled";
      answerMarkdown: string;
      diffSummary?: { changedFiles: number; insertions: number; deletions: number };
      webThreadUrl?: string;
    };

export interface InboundChannelMessage {
  readonly botId: string;
  readonly platform: BotPlatform;
  readonly externalChatId: string;
  readonly externalThreadId: string;
  readonly chatKind: "direct" | "group_topic" | "group_shared";
  readonly messageId: string;
  readonly senderUid: string;
  readonly senderName: string;
  readonly isBotMentioned: boolean;
  readonly rawText: string;
  readonly sentAt: string;
}

export interface ChannelPlugin {
  readonly platform: BotPlatform;
  readonly adapterMode: BotAdapterMode;
  readonly capabilities: ChannelCapabilities;
  start(onInbound: (msg: InboundChannelMessage) => Promise<void>): Promise<void>;
  deliver(
    target: { externalChatId: string; externalThreadId: string; replyToMessageId?: string },
    frame: SemanticDeliveryFrame,
  ): Promise<{ remoteMessageId: string | null }>;
  fetchHistory?(
    target: { externalChatId: string; externalThreadId: string },
    afterCursor: string | null,
  ): Promise<readonly AmbientMessage[]>;
  stop(): Promise<void>;
}

export type ParsedTextBotAction =
  | { kind: "approve"; shortCode: string | null }
  | { kind: "deny"; shortCode: string | null }
  | { kind: "new_thread"; title: string | null }
  | { kind: "switch_agent"; agentId: string }
  | { kind: "cancel" }
  | { kind: "prompt"; text: string };

/**
 * Universal text command & fallback approval parser for all IM channels (including buttonless WeChat/WeCom).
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
 * Renders degraded plain-text / markdown output for channels without streaming cards or buttons.
 */
export function renderFallbackTextFrame(frame: SemanticDeliveryFrame): string | null {
  switch (frame.kind) {
    case "ack":
      return null;
    case "progress":
      // Suppress noisy streaming deltas on non-editable channels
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

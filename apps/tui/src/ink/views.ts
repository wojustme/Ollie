/**
 * @fileoverview Ink TUI 展示子视图集合。
 *
 * 将全屏终端工作台拆分为可独立阅读的纯展示组件：
 * - `TuiHeaderBar`: 顶部状态栏（项目/Worktree 分支/会话/Agent/模型/模式/WS 状态/事件游标）
 * - `TuiThreadsSidebar`: 可折叠会话列表侧栏（`Ctrl+T` 切换，`Ctrl+N`/`Ctrl+P` 循环切会话）
 * - `TuiDiffViewport`: Git Hidden Ref 差异审阅视口（支持单轮次与翻页滚动）
 * - `TuiChatViewport`: 多轮对话流、思考过程、实时工具时间线、Live Steer 与翻页滚动视口
 * - `TuiApprovalBanner`: 内联待审批横幅（支持 `[Y]`/`[N]` 单键或 `/approve --remember`）
 * - `TuiComposerBar`: 带光标定位、附件徽标与补全提示的底部输入栏
 */
import React from "react";
import { Box, Text } from "ink";
import type { RpcConnectionState } from "@ollie/client";
import {
  normalizeAgentExecutionMode,
  type ApprovalRecord,
  type ProjectRecord,
  type ThreadDiffView,
  type ThreadRecord,
  type TurnArtifactFootprint,
  type TurnAttachmentRef,
  type TurnPlanStep,
  type TurnRecord,
  type TurnToolActivity,
  type UserQuestionRecord,
  type WorktreeRecord,
} from "@ollie/contracts";
import { formatTerminalDiffLines, parseStreamingMarkdownBlocks } from "./formatters.ts";

const h = React.createElement;

/**
 * 顶部状态栏：实时展示当前绑定仓库、Worktree 分支、活跃会话、Agent/模型/模式与事件游标。
 */
export function TuiHeaderBar(props: {
  readonly activeProject: ProjectRecord | null;
  readonly activeThread: ThreadRecord | null;
  readonly activeWorktree: WorktreeRecord | null;
  readonly execModeBadge: string;
  readonly connState: RpcConnectionState;
  readonly lastSeenSeq: number;
}): React.ReactElement {
  const { activeProject, activeThread, activeWorktree, execModeBadge, connState, lastSeenSeq } =
    props;
  const effortSuffix = activeThread?.preferredReasoningEffort
    ? ` (${activeThread.preferredReasoningEffort})`
    : "";
  const unifiedMode = normalizeAgentExecutionMode(activeThread?.preferredAgentMode, "supervised");
  const modeSuffix = activeThread ? ` [${unifiedMode}]` : "";
  const wtSuffix = activeWorktree ? ` · wt:${activeWorktree.branchName}` : "";

  return h(
    Box,
    { borderStyle: "round", borderColor: "cyan", paddingX: 1, justifyContent: "space-between" },
    h(
      Text,
      { bold: true, color: "cyanBright", wrap: "truncate" },
      `Ollie TUI · repo:${activeProject?.slug ?? "unbound"}${wtSuffix} · thread:${activeThread?.title ?? "none"} · agent:${activeThread?.preferredAgent ?? "-"}/${activeThread?.preferredModel ?? "-"}${effortSuffix}${modeSuffix}`,
    ),
    h(
      Text,
      { color: connState === "connected" ? "green" : "yellow" },
      `[${unifiedMode} · ${execModeBadge} · ${connState} · seq=${lastSeenSeq}]`,
    ),
  );
}

/**
 * 左侧会话列表侧栏：展示当前守护进程中所有会话及其运行状态（● 活跃 / ⏳ 运行中 / ○ 空闲）。
 */
export function TuiThreadsSidebar(props: {
  readonly threads: readonly ThreadRecord[];
  readonly activeThreadId: string | null;
}): React.ReactElement {
  return h(
    Box,
    {
      flexDirection: "column",
      width: 28,
      borderStyle: "single",
      borderColor: "gray",
      paddingX: 1,
    },
    h(Text, { bold: true, color: "cyan" }, "Threads (Ctrl+T · ^N/^P)"),
    ...props.threads.map((th) => {
      const isActive = th.threadId === props.activeThreadId;
      const icon = isActive ? "●" : th.runningTurnId ? "⏳" : "○";
      const prefix = th.parentThreadId ? "  ↳ " : "";
      return h(
        Text,
        {
          key: th.threadId,
          color: isActive ? "greenBright" : th.runningTurnId ? "yellow" : "white",
          wrap: "truncate",
        },
        `${prefix}${icon} ${th.title} [${th.preferredAgent}]`,
      );
    }),
  );
}

/**
 * Git Hidden Refs 差异审阅视口：支持按轮次审阅与 PgUp/PgDn 翻页。
 */
export function TuiDiffViewport(props: {
  readonly loading: boolean;
  readonly diffView: ThreadDiffView | null;
  readonly diffTurnSeq: number | null;
  readonly scrollOffset: number;
}): React.ReactElement {
  const allLines = props.loading ? [] : formatTerminalDiffLines(props.diffView);
  const windowSize = 32;
  const maxOffset = Math.max(0, allLines.length - windowSize);
  const clampedOffset = Math.min(Math.max(0, props.scrollOffset), maxOffset);
  const visibleLines = allLines.slice(clampedOffset, clampedOffset + windowSize);
  const scopeLabel =
    props.diffTurnSeq !== null ? `Turn #${props.diffTurnSeq}` : "All Turns";
  const pageHint =
    allLines.length > windowSize
      ? ` · lines ${clampedOffset + 1}-${Math.min(allLines.length, clampedOffset + windowSize)}/${allLines.length} (PgUp/PgDn)`
      : "";

  return h(
    Box,
    {
      flexDirection: "column",
      flexGrow: 1,
      borderStyle: "single",
      borderColor: "magenta",
      paddingX: 1,
    },
    h(
      Text,
      { bold: true, color: "magentaBright" },
      `Git Hidden Refs Diff (${scopeLabel}${pageHint}) — Tab return · /apply · /commit <msg> · /merge`,
    ),
    props.loading
      ? h(Text, { color: "yellow" }, "Loading diff from ollied...")
      : visibleLines.map((line, idx) =>
          h(
            Text,
            {
              key: `${clampedOffset}-${idx}`,
              color:
                line.tone === "add"
                  ? "green"
                  : line.tone === "del"
                    ? "red"
                    : line.tone === "hunk"
                      ? "cyan"
                      : line.tone === "header"
                        ? "yellowBright"
                        : "white",
            },
            line.text,
          ),
        ),
  );
}

/**
 * 主对话流视口：支持可翻页历史轮次、实时思考过程、工具调用时间线、Live Steer 与 Markdown 代码块。
 */
export function TuiChatViewport(props: {
  readonly turns: readonly TurnRecord[];
  readonly footprintsByTurn: ReadonlyMap<string, TurnArtifactFootprint>;
  readonly toolActivitiesByTurn: ReadonlyMap<string, TurnToolActivity[]>;
  readonly showThinking: boolean;
  readonly scrollOffset: number;
}): React.ReactElement {
  const { turns, footprintsByTurn, toolActivitiesByTurn, showThinking, scrollOffset } = props;
  const pageSize = 8;
  const maxOffset = Math.max(0, turns.length - pageSize);
  const clampedOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
  const endIdx = turns.length - clampedOffset;
  const startIdx = Math.max(0, endIdx - pageSize);
  const visibleTurns = turns.slice(startIdx, endIdx);

  return h(
    Box,
    {
      flexDirection: "column",
      flexGrow: 1,
      borderStyle: "single",
      borderColor: "blue",
      paddingX: 1,
    },
    turns.length > pageSize
      ? h(
          Text,
          { dimColor: true, color: "cyan" },
          `Showing turns ${startIdx + 1}-${endIdx} of ${turns.length} (PgUp/PgDn scroll · Ctrl+R thinking)`,
        )
      : null,
    visibleTurns.length === 0
      ? h(
          Text,
          { dimColor: true },
          "Ready. Type a prompt below, or use /agent, /mode, /new, /diff, /apply, /attach, /stop.",
        )
      : visibleTurns.map((turn) => {
          const footprint = footprintsByTurn.get(turn.turnId);
          const activities = toolActivitiesByTurn.get(turn.turnId) ?? turn.toolActivities ?? [];
          const segments = parseStreamingMarkdownBlocks(turn.answerText);
          const thinkingPreview = turn.thinkingText
            ? showThinking
              ? turn.thinkingText.trim().slice(-800)
              : turn.thinkingText.replace(/\s+/g, " ").trim().slice(0, 140)
            : "";

          return h(
            Box,
            { key: turn.turnId, flexDirection: "column", marginBottom: 1 },
            h(
              Text,
              { bold: true, color: "cyanBright" },
              `#${turn.seq} User (${turn.agentId}/${turn.modelId}): ${turn.promptText}`,
            ),
            turn.attachments && turn.attachments.length > 0
              ? h(
                  Text,
                  { dimColor: true, color: "magenta" },
                  `   📎 Attachments: ${turn.attachments.map((a) => a.name).join(", ")}`,
                )
              : null,
            ...turn.steering.map((steer, sIdx) =>
              h(
                Text,
                { key: `${turn.turnId}-s-${sIdx}`, color: "yellow" },
                `   ↳ [Live Steer]: ${steer}`,
              ),
            ),
            activities.length > 0
              ? h(
                  Box,
                  { flexDirection: "column", paddingLeft: 2 },
                  ...activities.slice(-6).map((act) => {
                    const icon =
                      act.status === "running" ? "▸" : act.status === "failed" ? "✗" : "✓";
                    const color =
                      act.status === "running"
                        ? "yellow"
                        : act.status === "failed"
                          ? "red"
                          : "green";
                    return h(
                      Text,
                      { key: act.callId, color, dimColor: act.status === "completed" },
                      `${icon} ${act.toolName}: ${act.summary}`,
                    );
                  }),
                )
              : null,
            thinkingPreview
              ? h(
                  Box,
                  { paddingLeft: 2 },
                  h(
                    Text,
                    { dimColor: true, color: "gray" },
                    `💭 ${thinkingPreview}${!showThinking && (turn.thinkingText?.length ?? 0) > 140 ? "… (Ctrl+R)" : ""}`,
                  ),
                )
              : null,
            turn.answerText
              ? h(
                  Box,
                  { flexDirection: "column", paddingLeft: 2 },
                  ...segments.map((seg, idx) =>
                    seg.kind === "code"
                      ? h(
                          Box,
                          {
                            key: String(idx),
                            borderStyle: "round",
                            borderColor: "gray",
                            paddingX: 1,
                            flexDirection: "column",
                          },
                          seg.lang ? h(Text, { dimColor: true }, seg.lang) : null,
                          h(Text, { color: "greenBright" }, seg.content),
                        )
                      : seg.kind === "heading"
                        ? h(Text, { key: String(idx), bold: true, color: "whiteBright" }, seg.content)
                        : h(Text, { key: String(idx) }, seg.content),
                  ),
                )
              : h(
                  Text,
                  {
                    color: turn.state === "failed" ? "red" : "yellow",
                    dimColor: turn.state === "queued",
                  },
                  `   [${turn.state}${turn.failureReason ? `: ${turn.failureReason}` : "..."}]`,
                ),
            footprint
              ? h(Text, { dimColor: true, color: "gray" }, `   ▸ Footprint: ${footprint.summaryLine}`)
              : null,
          );
        }),
  );
}

/**
 * 底部内联审批横幅：当活跃会话触发 Fail-Closed 高危工具拦截时醒目提示。
 */
export function TuiApprovalBanner(props: { readonly approval: ApprovalRecord }): React.ReactElement {
  const { approval } = props;
  return h(
    Box,
    { borderStyle: "double", borderColor: "yellowBright", paddingX: 1, marginTop: 0 },
    h(
      Text,
      { bold: true, color: "yellowBright" },
      `⚠️ [待审批 #${approval.shortCode}] ${approval.toolName}: ${approval.targetSummary}   -->   [Y] 允许   [A] 允许并记住   [N] 拒绝`,
    ),
  );
}

/** 底部结构化提问横幅（支持数字键 1..9 或 `/answer <text>` 作答）。 */
export function TuiQuestionBanner(props: { readonly question: UserQuestionRecord }): React.ReactElement {
  const firstQ = props.question.questions[0];
  const optsSummary = firstQ?.options
    .slice(0, 5)
    .map((o, idx) => `[${idx + 1}] ${o.label}`)
    .join("  ");
  return h(
    Box,
    { borderStyle: "double", borderColor: "cyanBright", paddingX: 1, flexDirection: "column" },
    h(
      Text,
      { bold: true, color: "cyanBright" },
      `❓ [待回答 #${props.question.shortCode}] ${firstQ?.question ?? "Agent input requested"}`,
    ),
    optsSummary
      ? h(Text, { color: "white" }, `   ${optsSummary}  (or /answer <text>)`)
      : h(Text, { dimColor: true }, "   Use /answer <text> to respond"),
  );
}

/** 实时任务计划进度条（紧凑单行展示已完成/总步数与当前进行中步骤）。 */
export function TuiPlanBar(props: { readonly steps: readonly TurnPlanStep[] }): React.ReactElement | null {
  if (props.steps.length === 0) return null;
  const done = props.steps.filter((s) => s.status === "completed").length;
  const active = props.steps.find((s) => s.status === "in_progress");
  return h(
    Box,
    { borderStyle: "single", borderColor: "gray", paddingX: 1 },
    h(
      Text,
      { color: "cyan" },
      `Plan ${done}/${props.steps.length}${active ? ` · ● ${active.title}` : ""}`,
    ),
  );
}

/**
 * 底部命令与对话输入栏：展示实时光标位置、待发送附件数量与双态快捷键提示。
 */
export function TuiComposerBar(props: {
  readonly input: string;
  readonly cursorPos: number;
  readonly isRunning: boolean;
  readonly pendingAttachments: readonly TurnAttachmentRef[];
  readonly completionHint: string | null;
}): React.ReactElement {
  const promptHint = props.isRunning
    ? "Live Steer (Enter sends · Esc cancels turn)"
    : "Prompt · /mode /plan /execute /agent /diff /apply /worktree · Tab complete";

  const clampedCursor = Math.max(0, Math.min(props.cursorPos, props.input.length));
  const before = props.input.slice(0, clampedCursor);
  const atCursor = props.input[clampedCursor] ?? " ";
  const after = props.input.slice(clampedCursor + 1);

  return h(
    Box,
    { flexDirection: "column" },
    props.pendingAttachments.length > 0
      ? h(
          Text,
          { color: "magenta", dimColor: true },
          ` 📎 Queued attachments (${props.pendingAttachments.length}): ${props.pendingAttachments.map((a) => a.name).join(", ")}`,
        )
      : null,
    props.completionHint
      ? h(Text, { color: "cyan", dimColor: true }, ` ⇥ ${props.completionHint}`)
      : null,
    h(
      Box,
      { borderStyle: "single", borderColor: props.isRunning ? "yellow" : "green", paddingX: 1 },
      h(Text, { color: props.isRunning ? "yellowBright" : "greenBright", bold: true }, "> "),
      props.input.length > 0
        ? h(
            Text,
            null,
            before,
            h(Text, { inverse: true }, atCursor),
            after,
          )
        : h(Text, { dimColor: true }, `[${promptHint} · Ctrl+D detach]`),
    ),
  );
}

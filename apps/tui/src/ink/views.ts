/**
 * @fileoverview Ink TUI 展示子视图集合。
 *
 * 将全屏终端工作台拆分为可独立阅读的纯展示组件：
 * - `TuiHeaderBar`: 顶部状态栏（项目/会话/Agent/模型/执行模式/WS 状态/事件游标）
 * - `TuiThreadsSidebar`: 可折叠会话列表侧栏（`Ctrl+T` 切换）
 * - `TuiDiffViewport`: Git Hidden Ref 差异审阅视口（`Tab` 切换）
 * - `TuiChatViewport`: 多轮对话流、Live Steer 插话与 Markdown 代码块渲染视口
 * - `TuiApprovalBanner`: 内联待审批横幅（支持 `[Y]`/`[N]` 单键审批）
 * - `TuiComposerBar`: 底部输入栏与快捷指令提示
 */
import React from "react";
import { Box, Text } from "ink";
import type { RpcConnectionState } from "@ollie/client";
import type {
  ApprovalRecord,
  ProjectRecord,
  ThreadDiffView,
  ThreadRecord,
  TurnArtifactFootprint,
  TurnRecord,
} from "@ollie/contracts";
import { formatTerminalDiffLines, parseStreamingMarkdownBlocks } from "./formatters.ts";

const h = React.createElement;

/**
 * 顶部状态栏：实时展示当前绑定仓库、活跃会话、Agent/模型、上下文恢复模式与事件游标。
 */
export function TuiHeaderBar(props: {
  readonly activeProject: ProjectRecord | null;
  readonly activeThread: ThreadRecord | null;
  readonly execModeBadge: string;
  readonly connState: RpcConnectionState;
  readonly lastSeenSeq: number;
}): React.ReactElement {
  const { activeProject, activeThread, execModeBadge, connState, lastSeenSeq } = props;
  const effortSuffix = activeThread?.preferredReasoningEffort
    ? ` (${activeThread.preferredReasoningEffort})`
    : "";

  return h(
    Box,
    { borderStyle: "round", borderColor: "cyan", paddingX: 1, justifyContent: "space-between" },
    h(
      Text,
      { bold: true, color: "cyanBright" },
      `Ollie TUI · repo:${activeProject?.slug ?? "unbound"} · thread:${activeThread?.title ?? "none"} · agent:${activeThread?.preferredAgent ?? "-"}/${activeThread?.preferredModel ?? "-"}${effortSuffix}`,
    ),
    h(
      Text,
      { color: connState === "connected" ? "green" : "yellow" },
      `[${execModeBadge} · ${connState} · seq=${lastSeenSeq}]`,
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
    h(Text, { bold: true, color: "cyan" }, "Threads (Ctrl+T)"),
    ...props.threads.map((th) => {
      const isActive = th.threadId === props.activeThreadId;
      const icon = isActive ? "●" : th.runningTurnId ? "⏳" : "○";
      return h(
        Text,
        {
          key: th.threadId,
          color: isActive ? "greenBright" : th.runningTurnId ? "yellow" : "white",
          wrap: "truncate",
        },
        `${icon} ${th.title} [${th.preferredAgent}]`,
      );
    }),
  );
}

/**
 * Git Hidden Refs 差异审阅视口：展示由 `ollied` 基于隐藏引用计算的文件变更补丁。
 */
export function TuiDiffViewport(props: {
  readonly loading: boolean;
  readonly diffView: ThreadDiffView | null;
}): React.ReactElement {
  return h(
    Box,
    {
      flexDirection: "column",
      flexGrow: 1,
      borderStyle: "single",
      borderColor: "magenta",
      paddingX: 1,
    },
    h(Text, { bold: true, color: "magentaBright" }, "Git Hidden Refs Diff View (Tab to return to Chat)"),
    props.loading
      ? h(Text, { color: "yellow" }, "Loading diff from ollied...")
      : formatTerminalDiffLines(props.diffView).map((line, idx) =>
          h(
            Text,
            {
              key: String(idx),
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
 * 主对话流视口：展示最近 8 轮有效对话、运行中插话纠偏记录、流式 Markdown 回答与足迹摘要。
 */
export function TuiChatViewport(props: {
  readonly turns: readonly TurnRecord[];
  readonly footprintsByTurn: ReadonlyMap<string, TurnArtifactFootprint>;
}): React.ReactElement {
  const { turns, footprintsByTurn } = props;

  return h(
    Box,
    {
      flexDirection: "column",
      flexGrow: 1,
      borderStyle: "single",
      borderColor: "blue",
      paddingX: 1,
    },
    turns.length === 0
      ? h(
          Text,
          { dimColor: true },
          "Ready. Type a prompt below, or use /agent <codex|claude|traex|antigravity|dsh>, /new, /diff, /rollback.",
        )
      : turns.slice(-8).map((turn) => {
          const footprint = footprintsByTurn.get(turn.turnId);
          const segments = parseStreamingMarkdownBlocks(turn.answerText);
          return h(
            Box,
            { key: turn.turnId, flexDirection: "column", marginBottom: 1 },
            h(
              Text,
              { bold: true, color: "cyanBright" },
              `#${turn.seq} User (${turn.agentId}/${turn.modelId}): ${turn.promptText}`,
            ),
            ...turn.steering.map((steer, sIdx) =>
              h(Text, { key: `${turn.turnId}-s-${sIdx}`, color: "yellow" }, `   ↳ [Live Steer]: ${steer}`),
            ),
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
                  { color: turn.state === "failed" ? "red" : "yellow", dimColor: turn.state === "queued" },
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
 * 底部内联审批横幅：当活跃会话触发 Fail-Closed 高危工具拦截时醒目提示，配合 `[Y]`/`[N]` 单键审批。
 */
export function TuiApprovalBanner(props: { readonly approval: ApprovalRecord }): React.ReactElement {
  const { approval } = props;
  return h(
    Box,
    { borderStyle: "double", borderColor: "yellowBright", paddingX: 1, marginTop: 0 },
    h(
      Text,
      { bold: true, color: "yellowBright" },
      `⚠️ [待审批 #${approval.shortCode}] ${approval.toolName}: ${approval.targetSummary}   -->   [Y] 允许执行   [N] 拒绝拦截`,
    ),
  );
}

/**
 * 底部命令与对话输入栏：空闲时提示斜杠指令，运行中切换为 Live Steer 实时插话提示。
 */
export function TuiComposerBar(props: {
  readonly input: string;
  readonly isRunning: boolean;
}): React.ReactElement {
  const promptHint = props.isRunning
    ? "Live Steer (Enter sends mid-run guidance)"
    : "Prompt or /agent /new /diff /rollback /detach";

  return h(
    Box,
    { borderStyle: "single", borderColor: "green", paddingX: 1 },
    h(Text, { color: "greenBright", bold: true }, "> "),
    h(Text, null, props.input || ""),
    !props.input ? h(Text, { dimColor: true }, `[${promptHint} · Ctrl+D detach]`) : null,
  );
}

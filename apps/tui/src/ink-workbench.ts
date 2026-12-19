/**
 * @fileoverview Ink 交互式全屏 TUI 工作台容器与启动入口。
 *
 * 架构职责：
 * - 订阅 `TuiWorkbenchSession.store` 与 `OllieRpcWebSocketClient` 连接状态，实时重绘终端界面；
 * - 接管终端快捷键：`Ctrl+D`/`Ctrl+C`（类 `tmux` 干净 detach，后台 `ollied` 继续运行）、
 *   `Ctrl+T`（切换会话侧栏）、`Tab`（切换对话与 Git Diff 视口）、空输入框 `[Y]/[N]`（单键工具审批）；
 * - 组合 `./ink/views.ts` 展示子视图，并向后兼容重导出 `./ink/formatters.ts` 中的格式化工具。
 */
import React, { useEffect, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import type { OllieRpcWebSocketClient, RpcConnectionState } from "@ollie/client";
import type { ThreadDiffView } from "@ollie/contracts";
import {
  TuiApprovalBanner,
  TuiChatViewport,
  TuiComposerBar,
  TuiDiffViewport,
  TuiHeaderBar,
  TuiThreadsSidebar,
} from "./ink/views.ts";
import { TuiWorkbenchSession } from "./tui-workbench.ts";

export {
  formatTerminalDiffLines,
  parseStreamingMarkdownBlocks,
  type MarkdownSegment,
  type RenderedDiffLine,
} from "./ink/formatters.ts";

const h = React.createElement;

interface InkWorkbenchProps {
  readonly session: TuiWorkbenchSession;
  readonly client: OllieRpcWebSocketClient;
}

/**
 * Ink 根应用组件：协调 RPC 状态订阅、Diff 按需拉取、快捷键分发与子视图装配。
 */
function OllieInkApp({ session, client }: InkWorkbenchProps) {
  const { exit } = useApp();
  const [, setTick] = useState(0);
  const [connState, setConnState] = useState<RpcConnectionState>(client.connectionState);
  const [input, setInput] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [diffView, setDiffView] = useState<ThreadDiffView | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const rerender = () => setTick((n) => n + 1);

  // 订阅本地游标同步仓库（与 Web/Desktop/Bot 实时同源）及 WS 连接状态变更
  useEffect(() => {
    const unsubStore = session.store.subscribe(rerender);
    const unsubConn = client.onConnectionStateChange((next) => {
      setConnState(next);
      rerender();
    });
    return () => {
      unsubStore();
      unsubConn();
    };
  }, [session, client]);

  // 切入 Diff 视口或新事件推进游标时，向 `ollied` 拉取最新的 Git Hidden Ref 差异
  useEffect(() => {
    const activeThreadId = session.store.activeThreadId;
    if (session.viewportMode !== "diff" || !activeThreadId) return;
    setLoadingDiff(true);
    void client
      .sendQuery<ThreadDiffView>({ type: "thread.diff", threadId: activeThreadId })
      .then((view) => setDiffView(view))
      .catch((err) => setStatusMessage(`Diff error: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setLoadingDiff(false));
  }, [session.viewportMode, session.store.activeThreadId, session.store.lastSeenSeq, client]);

  useInput((ch, key) => {
    // Ctrl+D 或 Ctrl+C：执行类 tmux 干净脱离（不终止后台 `ollied` 及运行中的 Agent 回合）
    if (key.ctrl && (ch === "d" || ch === "c")) {
      session.detach();
      client.disconnect();
      exit();
      return;
    }

    // Ctrl+T：折叠/展开左侧会话树
    if (key.ctrl && ch === "t") {
      session.showThreadsSidebar = !session.showThreadsSidebar;
      rerender();
      return;
    }

    // Tab：在对话视口与 Git Diff 审阅视口之间快速切换
    if (key.tab) {
      session.viewportMode = session.viewportMode === "chat" ? "diff" : "chat";
      rerender();
      return;
    }

    // 输入框为空且当前会话存在待审批记录时，支持单键 [Y]/[N] 快速放行或拒绝
    if (input.length === 0 && (ch === "y" || ch === "Y" || ch === "n" || ch === "N")) {
      const decisionKey = ch.toLowerCase() as "y" | "n";
      if (session.handleApprovalHotkey(decisionKey)) {
        setStatusMessage(decisionKey === "y" ? "Approved pending tool action." : "Denied pending tool action.");
        rerender();
        return;
      }
    }

    // Enter：提交普通对话/运行中插话纠偏，或执行 `/agent`、`/new`、`/diff`、`/detach` 等斜杠指令
    if (key.return) {
      const trimmed = input.trim();
      setInput("");
      if (!trimmed) return;
      try {
        session.submitComposerLine(trimmed);
        if (!session.attached) {
          client.disconnect();
          exit();
          return;
        }
        setStatusMessage(null);
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
      }
      rerender();
      return;
    }

    if (key.backspace || key.delete) {
      setInput((prev) => prev.slice(0, -1));
      return;
    }

    if (!key.ctrl && !key.meta && ch) {
      setInput((prev) => prev + ch);
    }
  });

  const activeThread = session.store.activeThreadId
    ? session.store.threads.get(session.store.activeThreadId) ?? null
    : null;
  const activeProject = activeThread?.projectId
    ? session.store.projects.get(activeThread.projectId) ?? null
    : null;
  const turns = activeThread
    ? (session.store.turnsByThread.get(activeThread.threadId) ?? []).filter((t) => t.state !== "discarded")
    : [];
  const pendingApproval = session.getActiveThreadPendingApproval();
  const latestTurn = turns[turns.length - 1];
  const execModeBadge =
    latestTurn?.executionMode === "native_resume" ? "Native Resume" : "Platform Replay";

  return h(
    Box,
    { flexDirection: "column", width: "100%" },
    h(TuiHeaderBar, {
      activeProject,
      activeThread,
      execModeBadge,
      connState,
      lastSeenSeq: session.store.lastSeenSeq,
    }),
    h(
      Box,
      { flexDirection: "row", flexGrow: 1 },
      session.showThreadsSidebar
        ? h(TuiThreadsSidebar, {
            threads: [...session.store.threads.values()],
            activeThreadId: activeThread?.threadId ?? null,
          })
        : null,
      session.viewportMode === "diff"
        ? h(TuiDiffViewport, { loading: loadingDiff, diffView })
        : h(TuiChatViewport, { turns, footprintsByTurn: session.store.footprintsByTurn }),
    ),
    pendingApproval ? h(TuiApprovalBanner, { approval: pendingApproval }) : null,
    statusMessage ? h(Text, { color: "yellow" }, ` ${statusMessage}`) : null,
    h(TuiComposerBar, { input, isRunning: Boolean(activeThread?.runningTurnId) }),
  );
}

/**
 * 挂载并运行连接到活跃 `OllieRpcWebSocketClient` 的交互式 Ink TUI 工作台。
 * 返回的 Promise 在用户按 `Ctrl+D`/`Ctrl+C` 或输入 `/detach` 退出界面后完成。
 */
export async function launchInkWorkbench(
  session: TuiWorkbenchSession,
  client: OllieRpcWebSocketClient,
): Promise<void> {
  const instance = render(h(OllieInkApp, { session, client }));
  await instance.waitUntilExit();
}

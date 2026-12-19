/**
 * @fileoverview Ink 交互式全屏 TUI 工作台容器与启动入口。
 *
 * 架构职责：
 * - 订阅 `TuiWorkbenchSession.store` 与 `OllieRpcWebSocketClient` 连接状态，实时重绘终端界面；
 * - 现代终端行编辑：支持光标左右移动、`Ctrl+A`/`Ctrl+E` 行首行尾、`Ctrl+U` 清空、
 *   上下方向键历史回溯、`Tab` 斜杠指令与 `@file` 路径自动补全；
 * - 快捷键体系：`Ctrl+D`/`Ctrl+C`（类 `tmux` 干净 detach）、`Esc`（中止运行中回合）、
 *   `Ctrl+T`（切换侧栏）、`Ctrl+N`/`Ctrl+P`（循环切换会话）、`Ctrl+R`（展开/收起思考流）、
 *   `PgUp`/`PgDn`（翻页滚动聊天与长 Diff）、空输入框 `Tab`（切换 Chat/Diff）、`[Y]/[N]`（单键审批）；
 * - `/attach <path>` 自动读取本地文件并上传至 `POST /v2/blobs` 供下轮多模态提交。
 */
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import React, { useEffect, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import type { OllieRpcWebSocketClient, RpcConnectionState } from "@ollie/client";
import type { ThreadDiffView, TurnAttachmentRef } from "@ollie/contracts";
import {
  TuiApprovalBanner,
  TuiChatViewport,
  TuiComposerBar,
  TuiDiffViewport,
  TuiHeaderBar,
  TuiPlanBar,
  TuiQuestionBanner,
  TuiThreadsSidebar,
} from "./ink/views.ts";
import { SLASH_COMMAND_COMPLETIONS } from "./slash-commands.ts";
import { TuiWorkbenchSession } from "./tui-workbench.ts";

export {
  formatTerminalDiffLines,
  parseStreamingMarkdownBlocks,
  type MarkdownSegment,
  type RenderedDiffLine,
} from "./ink/formatters.ts";

const h = React.createElement;

export interface InkWorkbenchOptions {
  readonly httpBaseUrl?: string;
  readonly authToken?: string | null;
  readonly projectDir?: string;
}

interface InkWorkbenchProps {
  readonly session: TuiWorkbenchSession;
  readonly client: OllieRpcWebSocketClient;
  readonly options?: InkWorkbenchOptions;
}

/** 补全斜杠指令或 `@path` 本地文件路径。 */
export function computeComposerTabCompletion(
  input: string,
  baseDir: string,
): { completed: string; hint: string | null } | null {
  if (input.startsWith("/") && !input.includes(" ")) {
    const matches = SLASH_COMMAND_COMPLETIONS.filter((c) =>
      c.toLowerCase().startsWith(input.toLowerCase()),
    );
    if (matches.length === 1) {
      return { completed: matches[0]!, hint: null };
    }
    if (matches.length > 1) {
      return { completed: matches[0]!, hint: matches.slice(0, 6).join("  ") };
    }
    return null;
  }

  const atMatch = /(?:^|\s)@([^\s]*)$/.exec(input);
  if (atMatch) {
    const rawFragment = atMatch[1] ?? "";
    const slashIdx = rawFragment.lastIndexOf("/");
    const subDir = slashIdx >= 0 ? rawFragment.slice(0, slashIdx) : "";
    const namePrefix = slashIdx >= 0 ? rawFragment.slice(slashIdx + 1) : rawFragment;
    const searchDir = resolve(baseDir, subDir || ".");
    try {
      const entries = readdirSync(searchDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && e.name.startsWith(namePrefix))
        .slice(0, 12);
      if (entries.length === 0) return null;
      const first = entries[0]!;
      const rel = subDir ? `${subDir}/${first.name}` : first.name;
      const suffix = first.isDirectory() ? "/" : " ";
      const replaced = `${input.slice(0, input.length - rawFragment.length)}${rel}${suffix}`;
      const hint =
        entries.length > 1
          ? entries
              .slice(0, 6)
              .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
              .join("  ")
          : null;
      return { completed: replaced, hint };
    } catch {
      return null;
    }
  }

  return null;
}

async function uploadLocalAttachment(
  filePath: string,
  baseDir: string,
  httpBaseUrl: string,
  authToken: string | null,
): Promise<TurnAttachmentRef> {
  const absPath = resolve(baseDir, filePath);
  const bytes = await readFile(absPath);
  const fileName = basename(absPath);
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "X-Ollie-Filename": encodeURIComponent(fileName),
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch(`${httpBaseUrl.replace(/\/$/, "")}/v2/blobs`, {
    method: "POST",
    headers,
    body: bytes,
  });
  if (!res.ok) {
    throw new Error(`Upload failed (${res.status})`);
  }
  const data = (await res.json()) as { sha256: string; sizeBytes: number; mime: string; name?: string };
  return {
    name: data.name ?? fileName,
    mime: data.mime,
    sizeBytes: data.sizeBytes,
    blobSha256: data.sha256,
  };
}

/**
 * Ink 根应用组件。
 */
function OllieInkApp({ session, client, options }: InkWorkbenchProps) {
  const { exit } = useApp();
  const [, setTick] = useState(0);
  const [connState, setConnState] = useState<RpcConnectionState>(client.connectionState);
  const [input, setInput] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [completionHint, setCompletionHint] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [diffView, setDiffView] = useState<ThreadDiffView | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [chatScrollOffset, setChatScrollOffset] = useState(0);
  const [diffScrollOffset, setDiffScrollOffset] = useState(0);

  const rerender = () => setTick((n) => n + 1);
  const baseDir = options?.projectDir ?? process.cwd();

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

  // 切入 Diff 视口或新事件推进游标时拉取全会话或指定轮次的 Git Hidden Ref 差异
  useEffect(() => {
    const activeThreadId = session.store.activeThreadId;
    if (session.viewportMode !== "diff" || !activeThreadId) return;
    setLoadingDiff(true);
    void client
      .sendQuery<ThreadDiffView>({
        type: "thread.diff",
        threadId: activeThreadId,
        ...(session.diffTurnSeq !== null ? { turnSeq: session.diffTurnSeq } : {}),
      })
      .then((view) => setDiffView(view))
      .catch((err) => setStatusMessage(`Diff error: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setLoadingDiff(false));
  }, [
    session.viewportMode,
    session.diffTurnSeq,
    session.store.activeThreadId,
    session.store.lastSeenSeq,
    client,
  ]);

  useInput((ch, key) => {
    // Ctrl+D 或 Ctrl+C：类 tmux 干净脱离（后台 `ollied` 继续运行）
    if (key.ctrl && (ch === "d" || ch === "c")) {
      session.detach();
      client.disconnect();
      exit();
      return;
    }

    // Esc：优先中止当前运行中的回合；否则清空补全提示
    if (key.escape) {
      if (session.cancelActiveTurn("Cancelled via Esc key in TUI")) {
        setStatusMessage("Cancelling active turn...");
        rerender();
      } else if (completionHint) {
        setCompletionHint(null);
      }
      return;
    }

    // Ctrl+T：折叠/展开左侧会话树
    if (key.ctrl && ch === "t") {
      session.showThreadsSidebar = !session.showThreadsSidebar;
      rerender();
      return;
    }

    // Ctrl+R：展开/收起助手思考过程
    if (key.ctrl && ch === "r") {
      session.showThinking = !session.showThinking;
      setStatusMessage(session.showThinking ? "Expanded thinking stream." : "Collapsed thinking stream.");
      rerender();
      return;
    }

    // Ctrl+N / Ctrl+P：在会话列表中循环切换
    if (key.ctrl && (ch === "n" || ch === "p")) {
      const nextId = session.cycleActiveThread(ch === "n" ? 1 : -1);
      if (nextId) {
        setChatScrollOffset(0);
        setDiffScrollOffset(0);
        void client.sendQuery({ type: "thread.get", threadId: nextId }).then((detail) => {
          session.store.applyThreadDetail(detail as Parameters<typeof session.store.applyThreadDetail>[0]);
        }).catch(() => {});
        rerender();
      }
      return;
    }

    // PgUp / PgDn：对话流或长 Diff 翻页
    if (key.pageUp) {
      if (session.viewportMode === "diff") {
        setDiffScrollOffset((o) => Math.max(0, o - 12));
      } else {
        setChatScrollOffset((o) => o + 2);
      }
      return;
    }
    if (key.pageDown) {
      if (session.viewportMode === "diff") {
        setDiffScrollOffset((o) => o + 12);
      } else {
        setChatScrollOffset((o) => Math.max(0, o - 2));
      }
      return;
    }

    // Tab：输入非空时触发斜杠指令或 `@file` 路径补全；输入为空时切换 Chat/Diff 视口
    if (key.tab) {
      if (input.length > 0) {
        const comp = computeComposerTabCompletion(input, baseDir);
        if (comp) {
          setInput(comp.completed);
          setCursorPos(comp.completed.length);
          setCompletionHint(comp.hint);
          return;
        }
      }
      session.viewportMode = session.viewportMode === "chat" ? "diff" : "chat";
      setDiffScrollOffset(0);
      rerender();
      return;
    }

    // 光标移动与行编辑热键
    if (key.leftArrow) {
      setCursorPos((p) => Math.max(0, p - 1));
      return;
    }
    if (key.rightArrow) {
      setCursorPos((p) => Math.min(input.length, p + 1));
      return;
    }
    if (key.ctrl && ch === "a") {
      setCursorPos(0);
      return;
    }
    if (key.ctrl && ch === "e") {
      setCursorPos(input.length);
      return;
    }
    if (key.ctrl && ch === "u") {
      setInput("");
      setCursorPos(0);
      setCompletionHint(null);
      return;
    }

    // 上下方向键回溯输入历史
    if (key.upArrow) {
      if (history.length > 0) {
        const nextIdx = historyIdx < 0 ? history.length - 1 : Math.max(0, historyIdx - 1);
        const val = history[nextIdx] ?? "";
        setHistoryIdx(nextIdx);
        setInput(val);
        setCursorPos(val.length);
      }
      return;
    }
    if (key.downArrow) {
      if (historyIdx >= 0) {
        const nextIdx = historyIdx + 1;
        if (nextIdx >= history.length) {
          setHistoryIdx(-1);
          setInput("");
          setCursorPos(0);
        } else {
          const val = history[nextIdx] ?? "";
          setHistoryIdx(nextIdx);
          setInput(val);
          setCursorPos(val.length);
        }
      }
      return;
    }

    // 输入框为空且当前会话存在待审批记录时，支持单键 [Y]/[A]/[N] 快速放行、记住或拒绝
    if (
      input.length === 0 &&
      (ch === "y" || ch === "Y" || ch === "a" || ch === "A" || ch === "n" || ch === "N")
    ) {
      const decisionKey = ch.toLowerCase() as "y" | "a" | "n";
      if (session.handleApprovalHotkey(decisionKey)) {
        setStatusMessage(
          decisionKey === "a"
            ? "Approved & remembered pattern for this thread."
            : decisionKey === "y"
              ? "Approved pending tool action."
              : "Denied pending tool action.",
        );
        rerender();
        return;
      }
    }

    // 输入框为空且当前会话存在待回答提问时，支持数字键 1..9 快速选答
    if (input.length === 0 && /^[1-9]$/.test(ch)) {
      if (session.handleQuestionHotkey(Number.parseInt(ch, 10))) {
        setStatusMessage(`Submitted option #${ch} for pending question.`);
        rerender();
        return;
      }
    }

    // Enter：提交命令或消息
    if (key.return) {
      const trimmed = input.trim();
      setInput("");
      setCursorPos(0);
      setCompletionHint(null);
      setHistoryIdx(-1);
      if (!trimmed) return;
      setHistory((prev) => [...prev.slice(-49), trimmed]);
      try {
        const result = session.submitComposerLine(trimmed);
        if (!session.attached) {
          client.disconnect();
          exit();
          return;
        }
        if (result.requestAttachFilePath) {
          const baseUrl = options?.httpBaseUrl;
          if (!baseUrl) {
            setStatusMessage("Cannot upload attachment: daemon HTTP endpoint unavailable.");
          } else {
            setStatusMessage(`Uploading ${result.requestAttachFilePath}...`);
            void uploadLocalAttachment(
              result.requestAttachFilePath,
              baseDir,
              baseUrl,
              options?.authToken ?? null,
            )
              .then((ref) => {
                session.enqueueAttachment(ref);
                setStatusMessage(`Attached ${ref.name} (${ref.sizeBytes} bytes). Ready for next prompt.`);
                rerender();
              })
              .catch((err) => {
                setStatusMessage(`Attach failed: ${err instanceof Error ? err.message : String(err)}`);
              });
          }
        } else {
          setStatusMessage(result.statusMessage ?? null);
        }
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
      }
      setChatScrollOffset(0);
      rerender();
      return;
    }

    if (key.backspace || key.delete) {
      if (cursorPos > 0) {
        setInput((prev) => prev.slice(0, cursorPos - 1) + prev.slice(cursorPos));
        setCursorPos((p) => Math.max(0, p - 1));
      }
      setCompletionHint(null);
      return;
    }

    if (!key.ctrl && !key.meta && ch) {
      setInput((prev) => prev.slice(0, cursorPos) + ch + prev.slice(cursorPos));
      setCursorPos((p) => p + ch.length);
      setCompletionHint(null);
    }
  });

  const activeThread = session.store.activeThreadId
    ? session.store.threads.get(session.store.activeThreadId) ?? null
    : null;
  const activeProject = activeThread?.projectId
    ? session.store.projects.get(activeThread.projectId) ?? null
    : null;
  const activeWorktree = activeThread ? session.store.getThreadWorktree(activeThread.threadId) : null;
  const turns = activeThread
    ? (session.store.turnsByThread.get(activeThread.threadId) ?? []).filter(
        (t) => t.state !== "discarded",
      )
    : [];
  const pendingApproval = session.getActiveThreadPendingApproval();
  const pendingQuestion = session.getActiveThreadPendingQuestion();
  const latestTurn = turns[turns.length - 1];
  const latestPlanSteps = latestTurn
    ? session.store.planStepsByTurn.get(latestTurn.turnId) ?? latestTurn.planSteps ?? []
    : [];
  const execModeBadge =
    latestTurn?.executionMode === "native_resume" ? "Native Resume" : "Platform Replay";

  return h(
    Box,
    { flexDirection: "column", width: "100%" },
    h(TuiHeaderBar, {
      activeProject,
      activeThread,
      activeWorktree,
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
        ? h(TuiDiffViewport, {
            loading: loadingDiff,
            diffView,
            diffTurnSeq: session.diffTurnSeq,
            scrollOffset: diffScrollOffset,
          })
        : h(TuiChatViewport, {
            turns,
            footprintsByTurn: session.store.footprintsByTurn,
            toolActivitiesByTurn: session.store.toolActivitiesByTurn,
            showThinking: session.showThinking,
            scrollOffset: chatScrollOffset,
          }),
    ),
    latestPlanSteps.length > 0 ? h(TuiPlanBar, { steps: latestPlanSteps }) : null,
    pendingApproval ? h(TuiApprovalBanner, { approval: pendingApproval }) : null,
    pendingQuestion ? h(TuiQuestionBanner, { question: pendingQuestion }) : null,
    statusMessage ? h(Text, { color: "yellow" }, ` ${statusMessage}`) : null,
    h(TuiComposerBar, {
      input,
      cursorPos,
      isRunning: Boolean(activeThread?.runningTurnId),
      pendingAttachments: session.pendingAttachments,
      completionHint,
    }),
  );
}

/**
 * 挂载并运行连接到活跃 `OllieRpcWebSocketClient` 的交互式 Ink TUI 工作台。
 */
export async function launchInkWorkbench(
  session: TuiWorkbenchSession,
  client: OllieRpcWebSocketClient,
  options?: InkWorkbenchOptions,
): Promise<void> {
  const instance = render(h(OllieInkApp, { session, client, ...(options ? { options } : {}) }));
  await instance.waitUntilExit();
}

export { dirname, join };

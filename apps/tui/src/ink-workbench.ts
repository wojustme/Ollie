import React, { useEffect, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import type { OllieRpcWebSocketClient, RpcConnectionState } from "@ollie/client";
import type { ThreadDiffView } from "@ollie/contracts";
import { TuiWorkbenchSession } from "./tui-workbench.ts";

const h = React.createElement;

export interface RenderedDiffLine {
  readonly text: string;
  readonly tone: "header" | "hunk" | "add" | "del" | "context";
}

/**
 * Formats a `ThreadDiffView` from `ollied` into color-coded terminal diff lines.
 */
export function formatTerminalDiffLines(diff: ThreadDiffView | null): RenderedDiffLine[] {
  if (!diff || diff.files.length === 0) {
    return [
      {
        text: "No Git Hidden Ref changes captured for this thread yet. Run a turn that edits files and press Tab or /diff.",
        tone: "context",
      },
    ];
  }

  const lines: RenderedDiffLine[] = [
    {
      text: `Diff: ${diff.fromRef || "HEAD"} -> ${diff.toRef || "worktree"} (${diff.files.length} file${diff.files.length === 1 ? "" : "s"})`,
      tone: "header",
    },
  ];

  for (const file of diff.files) {
    lines.push({
      text: `── ${file.path} [${file.status}] (+${file.insertions}/-${file.deletions})`,
      tone: "header",
    });
    const patchLines = file.patch.split("\n").slice(0, 80);
    for (const raw of patchLines) {
      if (raw.startsWith("@@")) {
        lines.push({ text: raw, tone: "hunk" });
      } else if (raw.startsWith("+") && !raw.startsWith("+++")) {
        lines.push({ text: raw, tone: "add" });
      } else if (raw.startsWith("-") && !raw.startsWith("---")) {
        lines.push({ text: raw, tone: "del" });
      } else {
        lines.push({ text: raw, tone: "context" });
      }
    }
  }
  return lines;
}

export interface MarkdownSegment {
  readonly kind: "text" | "heading" | "code";
  readonly content: string;
  readonly lang?: string;
}

/**
 * Splits streaming Markdown into heading, prose, and fenced code blocks for Ink rendering.
 */
export function parseStreamingMarkdownBlocks(markdown: string): MarkdownSegment[] {
  const lines = markdown.split("\n");
  const segments: MarkdownSegment[] = [];
  let inCode = false;
  let codeLang = "";
  let buffer: string[] = [];

  const flushText = () => {
    if (buffer.length > 0) {
      segments.push({ kind: "text", content: buffer.join("\n") });
      buffer = [];
    }
  };

  for (const line of lines) {
    if (!inCode && line.trimStart().startsWith("```")) {
      flushText();
      inCode = true;
      codeLang = line.trimStart().slice(3).trim();
      continue;
    }
    if (inCode && line.trimStart().startsWith("```")) {
      segments.push({
        kind: "code",
        content: buffer.join("\n"),
        ...(codeLang ? { lang: codeLang } : {}),
      });
      buffer = [];
      inCode = false;
      codeLang = "";
      continue;
    }
    if (!inCode && /^#{1,3}\s+/.test(line)) {
      flushText();
      segments.push({ kind: "heading", content: line.replace(/^#{1,3}\s+/, "") });
      continue;
    }
    buffer.push(line);
  }

  if (buffer.length > 0) {
    segments.push(
      inCode
        ? { kind: "code", content: buffer.join("\n"), ...(codeLang ? { lang: codeLang } : {}) }
        : { kind: "text", content: buffer.join("\n") },
    );
  }

  return segments;
}

interface InkWorkbenchProps {
  readonly session: TuiWorkbenchSession;
  readonly client: OllieRpcWebSocketClient;
}

function OllieInkApp({ session, client }: InkWorkbenchProps) {
  const { exit } = useApp();
  const [, setTick] = useState(0);
  const [connState, setConnState] = useState<RpcConnectionState>(client.connectionState);
  const [input, setInput] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [diffView, setDiffView] = useState<ThreadDiffView | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const rerender = () => setTick((n) => n + 1);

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
    // Ctrl+D or Ctrl+C -> tmux-style clean detach (ollied keeps running!)
    if (key.ctrl && (ch === "d" || ch === "c")) {
      session.detach();
      client.disconnect();
      exit();
      return;
    }

    // Ctrl+T -> toggle Threads sidebar
    if (key.ctrl && ch === "t") {
      session.showThreadsSidebar = !session.showThreadsSidebar;
      rerender();
      return;
    }

    // Tab -> toggle Chat / Diff viewport
    if (key.tab) {
      session.viewportMode = session.viewportMode === "chat" ? "diff" : "chat";
      rerender();
      return;
    }

    // Single-key [Y]/[N] approval hotkey when composer is empty and approval is pending
    if (input.length === 0 && (ch === "y" || ch === "Y" || ch === "n" || ch === "N")) {
      const decisionKey = ch.toLowerCase() as "y" | "n";
      if (session.handleApprovalHotkey(decisionKey)) {
        setStatusMessage(decisionKey === "y" ? "Approved pending tool action." : "Denied pending tool action.");
        rerender();
        return;
      }
    }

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
  const activeProject = activeThread ? session.store.projects.get(activeThread.projectId) ?? null : null;
  const turns = activeThread
    ? (session.store.turnsByThread.get(activeThread.threadId) ?? []).filter((t) => t.state !== "discarded")
    : [];
  const pendingApproval = session.getActiveThreadPendingApproval();
  const latestTurn = turns[turns.length - 1];
  const execModeBadge =
    latestTurn?.executionMode === "native_resume" ? "Native Resume" : "Platform Replay";

  const sidebarNode = session.showThreadsSidebar
    ? h(
        Box,
        {
          flexDirection: "column",
          width: 28,
          borderStyle: "single",
          borderColor: "gray",
          paddingX: 1,
        },
        h(Text, { bold: true, color: "cyan" }, "Threads (Ctrl+T)"),
        ...[...session.store.threads.values()].map((th) => {
          const isActive = th.threadId === activeThread?.threadId;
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
      )
    : null;

  const mainViewportNode =
    session.viewportMode === "diff"
      ? h(
          Box,
          {
            flexDirection: "column",
            flexGrow: 1,
            borderStyle: "single",
            borderColor: "magenta",
            paddingX: 1,
          },
          h(Text, { bold: true, color: "magentaBright" }, "Git Hidden Refs Diff View (Tab to return to Chat)"),
          loadingDiff
            ? h(Text, { color: "yellow" }, "Loading diff from ollied...")
            : formatTerminalDiffLines(diffView).map((line, idx) =>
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
        )
      : h(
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
                "Ready. Type a prompt below, or use /agent <codex|antigravity>, /new, /diff, /rollback.",
              )
            : turns.slice(-8).map((turn) => {
                const footprint = session.store.footprintsByTurn.get(turn.turnId);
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

  const approvalBanner = pendingApproval
    ? h(
        Box,
        { borderStyle: "double", borderColor: "yellowBright", paddingX: 1, marginTop: 0 },
        h(
          Text,
          { bold: true, color: "yellowBright" },
          `⚠️ [待审批 #${pendingApproval.shortCode}] ${pendingApproval.toolName}: ${pendingApproval.targetSummary}   -->   [Y] 允许执行   [N] 拒绝拦截`,
        ),
      )
    : null;

  const promptHint = activeThread?.runningTurnId
    ? "Live Steer (Enter sends mid-run guidance)"
    : "Prompt or /agent /new /diff /rollback /detach";

  return h(
    Box,
    { flexDirection: "column", width: "100%" },
    h(
      Box,
      { borderStyle: "round", borderColor: "cyan", paddingX: 1, justifyContent: "space-between" },
      h(
        Text,
        { bold: true, color: "cyanBright" },
        `Ollie TUI · repo:${activeProject?.slug ?? "unbound"} · thread:${activeThread?.title ?? "none"} · agent:${activeThread?.preferredAgent ?? "-"}/${activeThread?.preferredModel ?? "-"}${activeThread?.preferredReasoningEffort ? ` (${activeThread.preferredReasoningEffort})` : ""}`,
      ),
      h(
        Text,
        { color: connState === "connected" ? "green" : "yellow" },
        `[${execModeBadge} · ${connState} · seq=${session.store.lastSeenSeq}]`,
      ),
    ),
    h(Box, { flexDirection: "row", flexGrow: 1 }, sidebarNode, mainViewportNode),
    approvalBanner,
    statusMessage ? h(Text, { color: "yellow" }, ` ${statusMessage}`) : null,
    h(
      Box,
      { borderStyle: "single", borderColor: "green", paddingX: 1 },
      h(Text, { color: "greenBright", bold: true }, "> "),
      h(Text, null, input || ""),
      !input ? h(Text, { dimColor: true }, `[${promptHint} · Ctrl+D detach]`) : null,
    ),
  );
}

/**
 * Mounts the interactive Ink TUI workbench attached to a live `OllieRpcWebSocketClient`.
 */
export async function launchInkWorkbench(
  session: TuiWorkbenchSession,
  client: OllieRpcWebSocketClient,
): Promise<void> {
  const instance = render(h(OllieInkApp, { session, client }));
  await instance.waitUntilExit();
}

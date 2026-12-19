/**
 * @fileoverview `ollie task spawn|list|status|wait|cancel` 非交互式脚本/Agent 编排 CLI 命令。
 *
 * 严格经由 `OllieRpcWebSocketClient` 与 `ollied` 通信，支持 `--mode plan|supervised|accept_edits|auto`、
 * `--wait` 轮询收敛与 `--json` 结构化输出。
 */

import { randomUUID } from "node:crypto";
import { buildCancelTurnCommand, OllieClientSyncStore, OllieRpcWebSocketClient } from "@ollie/client";
import type {
  CommandEnvelope,
  OllieQuery,
  ThreadDetailView,
  WorkbenchBootstrapView,
} from "@ollie/contracts";
import type { CliCommandRoute } from "./cli-router.ts";
import { ensureDaemonRunning } from "./daemon-client.ts";

export type TaskCliRoute = Extract<CliCommandRoute, { mode: "task" }>;

export interface TaskRpcTransport {
  sendQuery<T = unknown>(query: OllieQuery): Promise<T>;
  sendCommand(envelope: CommandEnvelope): Promise<unknown>;
}

export interface RunTaskCliDeps {
  client?: TaskRpcTransport;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  pollIntervalMs?: number;
}

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "discarded"]);

export async function runTaskCliCommand(
  route: TaskCliRoute,
  deps?: RunTaskCliDeps,
): Promise<number> {
  const stdout = deps?.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = deps?.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  if (route.action === "spawn" && !route.prompt) {
    stderr(
      "Usage: ollie task spawn [--agent <id>] [--mode plan|supervised|accept_edits|auto] [--model <id>] [--wait] [--json] <prompt>\n",
    );
    return 1;
  }
  if ((route.action === "status" || route.action === "wait" || route.action === "cancel") && !route.threadId) {
    stderr(`Usage: ollie task ${route.action} <threadId> [--json]\n`);
    return 1;
  }

  let ownedClient: OllieRpcWebSocketClient | null = null;
  let transport: TaskRpcTransport;

  if (deps?.client) {
    transport = deps.client;
  } else {
    const endpoint = route.serverUrl
      ? { wsRpcUrl: route.serverUrl, token: process.env.OLLIE_DAEMON_TOKEN ?? null }
      : await ensureDaemonRunning();
    ownedClient = new OllieRpcWebSocketClient({
      url: endpoint.wsRpcUrl,
      token: endpoint.token,
      store: new OllieClientSyncStore("tui"),
      autoReconnect: false,
    });
    await ownedClient.connect();
    transport = ownedClient;
  }

  const waitForThreadCompletion = async (threadId: string): Promise<ThreadDetailView> => {
    const deadline = Date.now() + route.timeoutSec * 1000;
    const pollMs = deps?.pollIntervalMs ?? 500;
    while (true) {
      const detail = await transport.sendQuery<ThreadDetailView>({ type: "thread.get", threadId });
      const latest = detail.turns[detail.turns.length - 1];
      if (!detail.thread.runningTurnId && latest && TERMINAL_STATES.has(latest.state)) {
        return detail;
      }
      if (Date.now() >= deadline) {
        return detail;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  };

  try {
    if (route.action === "list") {
      const boot = await transport.sendQuery<WorkbenchBootstrapView>({ type: "workbench.bootstrap" });
      if (route.json) {
        stdout(`${JSON.stringify(boot.recentThreads, null, 2)}\n`);
      } else if (boot.recentThreads.length === 0) {
        stdout("No threads found.\n");
      } else {
        stdout(
          `Threads (${boot.recentThreads.length}):\n` +
            boot.recentThreads
              .map(
                (t) =>
                  `  - ${t.threadId}  [${t.preferredAgent}/${t.preferredAgentMode ?? "supervised"}]  ${t.runningTurnId ? "RUNNING" : "IDLE"}  ${t.title}`,
              )
              .join("\n") +
            "\n",
        );
      }
      return 0;
    }

    if (route.action === "spawn") {
      const boot = await transport.sendQuery<WorkbenchBootstrapView>({ type: "workbench.bootstrap" });
      const matchedProject = boot.projects.find((p) => p.repoRootPath === route.projectDir) ?? null;
      const agentId = route.agentId ?? matchedProject?.defaultAgent ?? "codex";
      const modelId = route.modelId ?? matchedProject?.defaultModel ?? "default";
      const execMode = route.execMode ?? matchedProject?.defaultExecutionMode ?? "supervised";
      const threadId = `th_cli_${randomUUID().slice(0, 10)}`;
      const turnId = `turn_${randomUUID().slice(0, 10)}`;
      const now = new Date().toISOString();

      await transport.sendCommand({
        idempotencyKey: `cli-task-th-${threadId}`,
        actorUserId: "",
        issuedAt: now,
        command: {
          type: "thread.create",
          threadId,
          projectId: matchedProject?.projectId ?? null,
          title: route.title ?? `[Task · ${agentId}] ${route.prompt!.slice(0, 48)}`,
          sourceSurface: "tui",
          preferredAgent: agentId,
          preferredModel: modelId,
          preferredAgentMode: execMode,
        },
      });

      await transport.sendCommand({
        idempotencyKey: `cli-task-turn-${turnId}`,
        actorUserId: "",
        issuedAt: now,
        command: {
          type: "turn.submit",
          threadId,
          turnId,
          promptText: route.prompt!,
          agentOverride: agentId,
          modelOverride: modelId,
          agentModeOverride: execMode,
        },
      });

      if (route.wait) {
        const detail = await waitForThreadCompletion(threadId);
        const latest = detail.turns[detail.turns.length - 1] ?? null;
        if (route.json) {
          stdout(`${JSON.stringify({ threadId, turnId, state: latest?.state ?? "unknown", answerText: latest?.answerText ?? "", failureReason: latest?.failureReason ?? null }, null, 2)}\n`);
        } else {
          stdout(`Task ${threadId} finished (${latest?.state ?? "unknown"}):\n${latest?.answerText || latest?.failureReason || "(no output)"}\n`);
        }
        return latest?.state === "completed" ? 0 : 1;
      }

      if (route.json) {
        stdout(`${JSON.stringify({ threadId, turnId, agentId, modelId, mode: execMode, status: "queued" }, null, 2)}\n`);
      } else {
        stdout(`Spawned task ${threadId} (turn=${turnId}, agent=${agentId}, mode=${execMode})\n`);
      }
      return 0;
    }

    if (route.action === "status") {
      const detail = await transport.sendQuery<ThreadDetailView>({
        type: "thread.get",
        threadId: route.threadId!,
      });
      const latest = detail.turns[detail.turns.length - 1] ?? null;
      if (route.json) {
        stdout(`${JSON.stringify(detail, null, 2)}\n`);
      } else {
        stdout(
          `Thread ${detail.thread.threadId} (${detail.thread.title})\n` +
            `  Agent:  ${detail.thread.preferredAgent}/${detail.thread.preferredModel} (${detail.thread.preferredAgentMode ?? "supervised"})\n` +
            `  State:  ${latest?.state ?? "idle"}\n` +
            (latest?.answerText ? `  Answer: ${latest.answerText.slice(0, 400)}\n` : "") +
            (latest?.failureReason ? `  Error:  ${latest.failureReason}\n` : ""),
        );
      }
      return 0;
    }

    if (route.action === "wait") {
      const detail = await waitForThreadCompletion(route.threadId!);
      const latest = detail.turns[detail.turns.length - 1] ?? null;
      if (route.json) {
        stdout(`${JSON.stringify({ threadId: route.threadId, state: latest?.state ?? "unknown", answerText: latest?.answerText ?? "", failureReason: latest?.failureReason ?? null }, null, 2)}\n`);
      } else {
        stdout(`Task ${route.threadId} (${latest?.state ?? "unknown"}):\n${latest?.answerText || latest?.failureReason || "(no output)"}\n`);
      }
      return latest?.state === "completed" ? 0 : 1;
    }

    // cancel
    const detail = await transport.sendQuery<ThreadDetailView>({
      type: "thread.get",
      threadId: route.threadId!,
    });
    const activeTurn = [...detail.turns]
      .reverse()
      .find((t) => !TERMINAL_STATES.has(t.state));
    if (!activeTurn) {
      stdout(route.json ? `${JSON.stringify({ cancelled: false, threadId: route.threadId })}\n` : `No active turn on ${route.threadId}.\n`);
      return 0;
    }
    await transport.sendCommand(
      buildCancelTurnCommand(route.threadId!, activeTurn.turnId, route.reason ?? "Cancelled via ollie task cancel"),
    );
    stdout(
      route.json
        ? `${JSON.stringify({ cancelled: true, threadId: route.threadId, turnId: activeTurn.turnId })}\n`
        : `Cancelled turn ${activeTurn.turnId} on ${route.threadId}.\n`,
    );
    return 0;
  } finally {
    ownedClient?.disconnect();
  }
}

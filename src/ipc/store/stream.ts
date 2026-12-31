import type {
  ToolCallRecord,
  TrajectoryStep,
  TurnRecord
} from "../types";
import type { StoreContext } from './ports';

type PendingTrajectoryOp =
  | { kind: "reasoning"; delta: string; }
  | { kind: "text"; delta: string; }
  | { kind: "tool"; callId: string; }
  | { kind: "step"; step: TrajectoryStep; };
interface PendingDelta {
  threadId: string;
  text: string;
  reasoning: string;
  tools: Map<string, ToolCallRecord>;
  ops: PendingTrajectoryOp[];
}

/** Per-store stream state and effects; no import of the public store singleton. */
export function createStream(ctx: Pick<StoreContext, "setStreamingState" | "state">) {
  const pendingDeltas = new Map<string, PendingDelta>();

  let deltaRafId: number | null = null;

  function applyLiveTrajectoryOps(
    turnId: string,
    prevSteps: TrajectoryStep[],
    ops: PendingTrajectoryOp[]
  ): TrajectoryStep[] {
    if (ops.length === 0) return prevSteps;
    const steps = prevSteps.slice();
    const seenTools = new Set<string>();
    for (const s of steps) {
      if (s.kind === "tool") seenTools.add(s.callId);
    }
    const closeLastAssistant = (ts: string) => {
      const last = steps[steps.length - 1];
      if (last && last.kind === "assistant" && !last.completedAt) {
        steps[steps.length - 1] = { ...last, completedAt: ts };
      }
    };
    for (const op of ops) {
      const nowIso = new Date().toISOString();
      if (op.kind === "reasoning" || op.kind === "text") {
        if (!op.delta) continue;
        const last = steps[steps.length - 1];
        if (last && last.kind === "assistant" && last.phase === op.kind && !last.completedAt) {
          steps[steps.length - 1] = { ...last, text: last.text + op.delta };
        } else {
          closeLastAssistant(nowIso);
          steps.push({
            kind: "assistant",
            id: `${turnId}:live:${op.kind}:${steps.length + 1}`,
            phase: op.kind,
            text: op.delta,
            startedAt: nowIso,
            completedAt: null,
          });
        }
      } else if (op.kind === "tool") {
        closeLastAssistant(nowIso);
        if (!seenTools.has(op.callId)) {
          seenTools.add(op.callId);
          steps.push({ kind: "tool", callId: op.callId });
        }
      } else if (op.kind === "step") {
        closeLastAssistant(nowIso);
        const step = op.step;
        if (step.kind === "tool") {
          if (!seenTools.has(step.callId)) {
            seenTools.add(step.callId);
            steps.push(step);
          }
        } else {
          const existingIdx = steps.findIndex((s) => s.kind !== "tool" && s.id === step.id);
          if (existingIdx >= 0) {
            steps[existingIdx] = step;
          } else {
            steps.push(step);
          }
        }
      }
    }
    return steps;
  }

  function flushPendingDeltas() {
    deltaRafId = null;
    if (pendingDeltas.size === 0) return;

    const batch = new Map(pendingDeltas);
    pendingDeltas.clear();

    let nextTurnsByThread: Record<string, TurnRecord[]> | null = null;
    let nextLiveTrajectory: Record<string, TrajectoryStep[]> | null = null;
    const touchedThreads = new Set<string>();

    for (const [turnId, delta] of batch.entries()) {
      const sourceMap: Record<string, TurnRecord[]> =
        nextTurnsByThread ?? ctx.state.turnsByThread;
      const currentTurns: TurnRecord[] | undefined = sourceMap[delta.threadId];
      if (!currentTurns) continue;
      const idx = currentTurns.findIndex((t) => t.turnId === turnId);
      if (idx === -1) continue;

      const existing = currentTurns[idx]!;
      if (existing.status !== "running" && existing.status !== "pending") continue;
      let toolCalls = existing.toolCalls;
      if (delta.tools.size) {
        toolCalls = existing.toolCalls.map((call) => {
          const replacement = delta.tools.get(call.callId);
          delta.tools.delete(call.callId);
          return replacement ?? call;
        });
        toolCalls.push(...delta.tools.values());
      }
      const updatedTurn: TurnRecord = {
        ...existing,
        toolCalls,
        assistantText: delta.text
          ? existing.assistantText + delta.text
          : existing.assistantText,
        reasoningText: delta.reasoning
          ? existing.reasoningText + delta.reasoning
          : existing.reasoningText,
      };

      const nextArr = currentTurns.slice();
      nextArr[idx] = updatedTurn;
      if (!nextTurnsByThread) {
        nextTurnsByThread = { ...ctx.state.turnsByThread };
      }
      nextTurnsByThread[delta.threadId] = nextArr;
      if (delta.ops.length > 0) {
        if (!nextLiveTrajectory) {
          nextLiveTrajectory = { ...ctx.state.liveTrajectoryByTurn };
        }
        const prevSteps = nextLiveTrajectory[turnId] ?? [];
        nextLiveTrajectory[turnId] = applyLiveTrajectoryOps(turnId, prevSteps, delta.ops);
      }
      touchedThreads.add(delta.threadId);
    }

    if (!nextTurnsByThread) return;
    ctx.setStreamingState({
      ...ctx.state,
      turnsByThread: nextTurnsByThread,
      liveTrajectoryByTurn: nextLiveTrajectory ?? ctx.state.liveTrajectoryByTurn,
    }, touchedThreads);
  }

  function enqueueTurnDelta(
    threadId: string,
    turnId: string,
    textDelta?: string | null,
    reasoningDelta?: string | null,
    tool?: ToolCallRecord,
    step?: TrajectoryStep
  ) {
    if (!textDelta && !reasoningDelta && !tool && !step) return;
    let entry = pendingDeltas.get(turnId);
    if (!entry) {
      entry = { threadId, text: "", reasoning: "", tools: new Map(), ops: [] };
      pendingDeltas.set(turnId, entry);
    }
    if (reasoningDelta) {
      entry.reasoning += reasoningDelta;
      entry.ops.push({ kind: "reasoning", delta: reasoningDelta });
    }
    if (textDelta) {
      entry.text += textDelta;
      entry.ops.push({ kind: "text", delta: textDelta });
    }
    if (tool) {
      entry.tools.set(tool.callId, tool);
      entry.ops.push({ kind: "tool", callId: tool.callId });
    }
    if (step) {
      entry.ops.push({ kind: "step", step });
    }
    // WebKit may suspend animation frames while hidden. Bound pending UI work
    // even if the CLI keeps streaming until the user restores the window.
    if (typeof window === "undefined" || typeof document === "undefined") {
      flushPendingDeltas();
      return;
    }
    if (document.hidden && (entry.text.length + entry.reasoning.length >= 65536 || entry.tools.size >= 128)) {
      if (deltaRafId !== null) window.cancelAnimationFrame(deltaRafId);
      flushPendingDeltas();
      return;
    }
    if (deltaRafId === null) {
      deltaRafId = window.requestAnimationFrame(flushPendingDeltas);
    }
  }

  return {
    dispose() {
      if (deltaRafId !== null && typeof window !== "undefined") window.cancelAnimationFrame(deltaRafId);
      deltaRafId = null;
      pendingDeltas.clear();
    },
    discardTurnDelta: (id: string) => { pendingDeltas.delete(id); },
    discardOtherTurnDeltas: (thread: string, turn: string) => { for (const [id, delta] of pendingDeltas) { if (delta.threadId === thread && id !== turn) pendingDeltas.delete(id); } },
    enqueueTurnDelta,
    actions: {

    },
  };
}

import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./commands.ts";
import type { TurnRecord } from "./types";

export interface ModelUsage {
  provider: string;
  model: string;
  turns: number;
  reportedTurns: number;
  failedTurns: number;
  measuredTurns: number;
  requests: number;
  retries: number;
  durationMs: number;
  input: number;
  cached: number;
  output: number;
  pricedTurns: number;
  costUsd: number | null;
}

interface PlanWindow {
  remainingPercent: number;
  resetAt: string | null;
}

export interface BuiltinUsage {
  models: ModelUsage[];
  plan: {
    observedAt: string;
    primary: PlanWindow | null;
    secondary: PlanWindow | null;
  } | null;
}

export async function builtinUsage(days: number): Promise<BuiltinUsage> {
  if (!isTauriRuntime()) return { models: [], plan: null };
  return invoke("builtin_usage", { days });
}

export const rateFields = ["input", "cached", "output"] as const;
export type Rates = Record<typeof rateFields[number], string>;

export function estimateUsd(row: ModelUsage, rates: Rates): number | null {
  if (row.provider !== "deepseek" || !row.reportedTurns) return null;
  if (!rateFields.every(k => typeof rates[k] === "string" && /^(?:\d+\.?\d*|\.\d+)$/.test(rates[k]) &&
    Number.isFinite(Number(rates[k])) && Number(rates[k]) <= 1e9)) return null;
  const cached = Math.min(row.cached, row.input);
  return ((row.input - cached) * Number(rates.input) + cached * Number(rates.cached)
    + row.output * Number(rates.output)) / 1_000_000;
}

export function usageTotals(rows: ModelUsage[]) {
  const sum = (field: Exclude<keyof ModelUsage, "provider" | "model">) =>
    rows.reduce((n, row) => n + (row[field] ?? 0), 0);
  return {
    turns: sum("turns"), reported: sum("reportedTurns"), failed: sum("failedTurns"),
    measured: sum("measuredTurns"), requests: sum("requests"), retries: sum("retries"),
    input: sum("input"), output: sum("output"), cached: sum("cached"),
    durationMs: sum("durationMs"), priced: sum("pricedTurns"),
    costUsd: sum("pricedTurns") ? sum("costUsd") : null,
  };
}

export function hasInterruptedSteps(turn: TurnRecord) {
  return turn.agentId === "ollie" && (turn.status === "failed" || turn.status === "cancelled") &&
    !!(turn.assistantText || turn.toolCalls.length || turn.steeringNotes.length || turn.planItems.length);
}

// A failed exchange without assistant text is omitted from replay. Carry the
// goal and step markers into an editable draft, never old grants or tool data.
export function recoveryDraft(turn: TurnRecord, zh: boolean): string | null {
  if (!hasInterruptedSteps(turn)) return null;
  const goal = [turn.prompt, ...turn.steeringNotes].filter(Boolean).join("\n");
  const calls = turn.toolCalls.slice(-12).map(call => {
    const status = call.status === "completed" ? (zh ? "已完成" : "completed") : (zh ? "需核对" : "verify");
    return call.name + " (" + status + ")";
  });
  const next = turn.planItems.find(step => step.status === "in_progress") ??
    turn.planItems.find(step => step.status === "pending");
  return [
    goal,
    zh ? "上次执行中断。请先核对已完成的步骤和当前状态，再继续余下工作。避免重复执行已经生效或结果不确定的操作。"
      : "The previous run stopped. Check completed steps and the current state before continuing. Avoid repeating any action already applied or with an uncertain outcome.",
    calls.length ? (zh ? "最近调用  " : "Recent calls  ") + calls.join(" · ") : "",
    next ? (zh ? "待核对的计划步骤  " : "Plan step to check  ") + next.title : "",
  ].filter(Boolean).join("\n\n");
}

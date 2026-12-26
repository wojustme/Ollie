import React, { useMemo } from "react";
import { Plus } from "lucide-react";
import { formatCost, formatTokenMetric, useI18n } from "../i18n";
import { useStoreSelector } from "../ipc/store";
import type { TurnRecord } from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";

export interface ThreadUsageTotals {
  latestInput: number;
  latestCacheRead: number;
  totalIn: number;
  totalOut: number;
  totalCost: number | null;
}

export interface ContextUsageStats {
  effectivePromptTokens: number;
  limit: number | null;
  ratio: number;
  pct: number | null;
  tone: "neutral" | "normal" | "warn" | "danger";
  cacheHitPct: number | null;
  totalTokens: number;
  totalCostText: string | null;
}

const usageTotalsCache = new WeakMap<readonly TurnRecord[], ThreadUsageTotals | null>();
const usageSignatureCache = new WeakMap<readonly TurnRecord[], string>();

export function summarizeThreadUsage(
  turns: readonly TurnRecord[] | undefined
): ThreadUsageTotals | null {
  if (!turns || turns.length === 0) return null;
  if (usageTotalsCache.has(turns)) {
    return usageTotalsCache.get(turns) ?? null;
  }

  let latestUsage: TurnRecord["usage"] = null;
  let totalIn = 0;
  let totalOut = 0;
  let totalCost = 0;
  let hasCost = false;

  for (const turn of turns) {
    if (!turn.usage) continue;
    latestUsage = turn.usage;
    totalIn += Math.max(0, turn.usage.inputTokens);
    totalOut += Math.max(0, turn.usage.outputTokens);
    if (turn.usage.totalCostUsd != null && Number.isFinite(turn.usage.totalCostUsd)) {
      totalCost += turn.usage.totalCostUsd;
      hasCost = true;
    }
  }

  const totals: ThreadUsageTotals | null = latestUsage
    ? {
        latestInput: Math.max(0, latestUsage.inputTokens),
        latestCacheRead: Math.max(0, latestUsage.cacheReadTokens),
        totalIn,
        totalOut,
        totalCost: hasCost ? totalCost : null,
      }
    : null;

  usageTotalsCache.set(turns, totals);
  return totals;
}

/**
 * Produces a primitive signature capturing only token/cost usage fields.
 * Returns the exact same string across streaming `turn_delta` frames so
 * `useStoreSelector` (`Object.is`) triggers zero re-renders while streaming.
 */
export function getThreadUsageSignature(
  turns: readonly TurnRecord[] | undefined
): string {
  if (!turns || turns.length === 0) return "";
  const cached = usageSignatureCache.get(turns);
  if (cached !== undefined) return cached;

  const totals = summarizeThreadUsage(turns);
  const signature = totals
    ? `${totals.latestInput}|${totals.latestCacheRead}|${totals.totalIn}|${totals.totalOut}|${totals.totalCost ?? ""}`
    : "";
  usageSignatureCache.set(turns, signature);
  return signature;
}

export function parseThreadUsageSignature(signature: string): ThreadUsageTotals | null {
  if (!signature) return null;
  const parts = signature.split("|");
  if (parts.length !== 5) return null;
  const latestInput = Number(parts[0]);
  const latestCacheRead = Number(parts[1]);
  const totalIn = Number(parts[2]);
  const totalOut = Number(parts[3]);
  const rawCost = parts[4]!;
  const totalCost = rawCost === "" ? null : Number(rawCost);
  return {
    latestInput,
    latestCacheRead,
    totalIn,
    totalOut,
    totalCost: totalCost !== null && Number.isFinite(totalCost) ? totalCost : null,
  };
}

export function computeContextUsageStats(
  totals: ThreadUsageTotals | null,
  contextWindow: number | null
): ContextUsageStats | null {
  if (!totals) return null;
  const effectivePromptTokens = Math.max(totals.latestInput, totals.latestCacheRead);
  const cacheBase = totals.latestInput > 0 ? totals.latestInput : totals.latestCacheRead;
  const cacheHitPct =
    totals.latestCacheRead > 0 && cacheBase > 0
      ? Math.min(100, Math.round((totals.latestCacheRead / cacheBase) * 100))
      : null;

  const limit = contextWindow && contextWindow > 0 ? contextWindow : null;
  const ratio = limit ? Math.min(1, effectivePromptTokens / limit) : 0;
  const pct = limit ? Math.min(100, Math.round((effectivePromptTokens / limit) * 100)) : null;
  const tone: ContextUsageStats["tone"] =
    pct == null ? "neutral" : pct >= 85 ? "danger" : pct >= 65 ? "warn" : "normal";

  return {
    effectivePromptTokens,
    limit,
    ratio,
    pct,
    tone,
    cacheHitPct,
    totalTokens: totals.totalIn + totals.totalOut,
    totalCostText: totals.totalCost != null ? formatCost(totals.totalCost) : null,
  };
}

interface ContextUsageRingProps {
  threadId: string;
  contextWindow: number | null;
  onStartNewChat: () => void;
}

const RADIUS = 6.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const ContextUsageRing: React.FC<ContextUsageRingProps> = React.memo(
  ({ threadId, contextWindow, onStartNewChat }) => {
    const { t } = useI18n();
    const usageSignature = useStoreSelector((s) =>
      getThreadUsageSignature(s.turnsByThread[threadId])
    );

    const stats = useMemo(
      () => computeContextUsageStats(parseThreadUsageSignature(usageSignature), contextWindow),
      [usageSignature, contextWindow]
    );

    if (!stats || stats.effectivePromptTokens === 0) return null;

    const dashOffset =
      stats.limit != null
        ? CIRCUMFERENCE * (1 - Math.max(0.03, stats.ratio))
        : CIRCUMFERENCE * 0.72;

    const summaryLabel =
      stats.pct != null
        ? t("contextUsageUsed", {
            used: formatTokenMetric(stats.effectivePromptTokens),
            limit: formatTokenMetric(stats.limit!),
            pct: stats.pct,
          })
        : t("contextUsageNoLimit", {
            used: formatTokenMetric(stats.effectivePromptTokens),
          });

    return (
      <ComposerPopover
        label={`${t("contextUsageTitle")} · ${summaryLabel}`}
        title={`${t("contextUsageTitle")}: ${summaryLabel}`}
        buttonClass={`context-ring-btn tone-${stats.tone}`}
        panelClass="context-ring-popover"
        alignRight
        trigger={
          <>
            <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
              <circle
                className="context-ring-track"
                cx="9"
                cy="9"
                r={RADIUS}
                fill="none"
                strokeWidth="2"
              />
              <circle
                className="context-ring-fill"
                cx="9"
                cy="9"
                r={RADIUS}
                fill="none"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 9 9)"
              />
            </svg>
            <span className="context-ring-pct mono">
              {stats.pct != null ? `${stats.pct}%` : formatTokenMetric(stats.effectivePromptTokens)}
            </span>
          </>
        }
      >
        {(close) => (
          <div className="context-ring-card">
            <div className="context-ring-card-head">
              <strong>{t("contextUsageTitle")}</strong>
              <span className={`mono context-ring-badge tone-${stats.tone}`}>
                {stats.pct != null ? `${stats.pct}%` : formatTokenMetric(stats.effectivePromptTokens)}
              </span>
            </div>

            {stats.limit != null && (
              <div className="context-ring-bar">
                <div
                  className={`context-ring-bar-fill tone-${stats.tone}`}
                  style={{ width: `${Math.max(2, stats.pct ?? 0)}%` }}
                />
              </div>
            )}

            <div className="context-ring-meta-text">{summaryLabel}</div>

            <div className="context-ring-rows">
              {stats.cacheHitPct != null && (
                <div className="context-ring-row">
                  <span>{t("contextUsageCacheHit")}</span>
                  <span className="mono">{stats.cacheHitPct}%</span>
                </div>
              )}
              <div className="context-ring-row">
                <span>{t("contextUsageTotalTokens")}</span>
                <span className="mono">{formatTokenMetric(stats.totalTokens)} tok</span>
              </div>
              {stats.totalCostText && (
                <div className="context-ring-row">
                  <span>{t("contextUsageTotalCost")}</span>
                  <span className="mono">{stats.totalCostText}</span>
                </div>
              )}
            </div>

            {stats.pct != null && stats.pct >= 75 && (
              <div className="context-ring-alert">
                <span>{t("contextUsageHighHint")}</span>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() => {
                    close();
                    onStartNewChat();
                  }}
                >
                  <Plus size={11} />
                  <span>{t("contextUsageNewChat")}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </ComposerPopover>
    );
  }
);

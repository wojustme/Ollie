import React, { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { formatCost, formatTokenMetric, useI18n } from "../i18n";
import { threadUsage } from "../ipc/commands";
import type { AgentModelDescriptor, ThreadRecord, ThreadUsage } from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";

// This key is independent of loaded history pages, cache eviction and streaming
// deltas. A late response must never attach to a different history or session.
export function getThreadUsageSignature(thread: ThreadRecord): string {
  return JSON.stringify([
    thread.threadId, thread.historyEpoch, thread.activeAgentId, thread.activeModelId,
    thread.nativeSessionAgentId, thread.nativeSessionId, thread.totalInputTokens, thread.totalOutputTokens,
  ]);
}

export function computeContextUsageStats(
  thread: ThreadRecord,
  usage: ThreadUsage | null,
  models: readonly AgentModelDescriptor[] | null,
  selectedModelId: string | null,
) {
  const totalTokens = thread.totalInputTokens + thread.totalOutputTokens;
  if (!totalTokens && !usage?.finishedTurns) return null;

  const context = models && usage?.context &&
    (!selectedModelId || usage.context.modelId === selectedModelId) ? usage.context : null;
  const effectivePromptTokens = context ? Math.max(context.inputTokens, context.cacheReadTokens) : null;
  const cacheHitPct = context && context.cacheReadTokens > 0 && effectivePromptTokens
    ? Math.round((context.cacheReadTokens / effectivePromptTokens) * 100)
    : null;
  // Never borrow a context window from the first model in a provider's list.
  const capacity = context?.modelId ? models?.find((model) => model.id === context.modelId)?.contextWindow : null;
  const limit = capacity && capacity > 0 ? capacity : null;
  const ratio = limit && effectivePromptTokens !== null ? Math.min(1, effectivePromptTokens / limit) : null;
  const pct = ratio === null ? null : Math.round(ratio * 100);
  const tone = pct == null ? "neutral" : pct >= 85 ? "danger" : pct >= 65 ? "warn" : "normal";

  return {
    effectivePromptTokens, limit, ratio, pct, tone, cacheHitPct, totalTokens,
    totalCostText: formatCost(usage?.totalCostUsd),
    partialCost: usage && usage.pricedTurns > 0 && usage.pricedTurns < usage.finishedTurns
      ? { priced: usage.pricedTurns, total: usage.finishedTurns } : null,
  };
}

interface ContextUsageRingProps {
  thread: ThreadRecord;
  models: readonly AgentModelDescriptor[] | null;
  selectedModelId: string | null;
  onStartNewChat: () => void;
}

const RADIUS = 6.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const ContextUsageRing: React.FC<ContextUsageRingProps> = React.memo(
  ({ thread, models, selectedModelId, onStartNewChat }) => {
    const { t } = useI18n();
    const { threadId, updatedAt } = thread;
    const key = getThreadUsageSignature(thread);
    const [result, setResult] = useState<{ key: string; usage: ThreadUsage } | null>(null);
    // A finished turn without reported tokens still changes cost coverage.
    useEffect(() => {
      let current = true;
      threadUsage(threadId).then(
        (usage) => { if (current) setResult({ key, usage }); },
        () => { if (current) setResult(null); },
      );
      return () => { current = false; };
    }, [threadId, key, updatedAt]);

    const usage = result?.key === key ? result.usage : null;
    const stats = computeContextUsageStats(thread, usage, models, selectedModelId);
    if (!stats) return null;

    const dashOffset = stats.ratio != null
      ? CIRCUMFERENCE * (1 - Math.max(0.03, stats.ratio)) : CIRCUMFERENCE;
    const badge = stats.pct != null ? `${stats.pct}%`
      : stats.effectivePromptTokens != null ? formatTokenMetric(stats.effectivePromptTokens) : "—";
    const summaryLabel = stats.effectivePromptTokens == null ? t("contextUsageUnknown")
      : stats.pct != null
        ? t("contextUsageUsed", {
            used: formatTokenMetric(stats.effectivePromptTokens),
            limit: formatTokenMetric(stats.limit!),
            pct: stats.pct,
          })
        : t("contextUsageNoLimit", { used: formatTokenMetric(stats.effectivePromptTokens) });

    return (
      <ComposerPopover
        label={`${t("contextUsageTitle")} · ${summaryLabel}`}
        title={`${t("contextUsageTitle")} · ${summaryLabel}`}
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
              {badge}
            </span>
          </>
        }
      >
        {(close) => (
          <div className="context-ring-card">
            <div className="context-ring-card-head">
              <strong>{t("contextUsageTitle")}</strong>
              <span className={`mono context-ring-badge tone-${stats.tone}`}>
                {badge}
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
              <div className="context-ring-row">
                <span>{t("contextUsageTotalCost")}</span>
                <span className="mono">{stats.totalCostText ?? "—"}</span>
              </div>
              {stats.partialCost && (
                <div className="context-ring-meta-text">{t("contextUsageCostCoverage", stats.partialCost)}</div>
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

import React, { useMemo } from "react";
import { Plus } from "lucide-react";
import { formatCost, formatTokenMetric, useI18n } from "../i18n";
import type { TurnRecord } from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";

interface ContextUsageRingProps {
  turns: TurnRecord[] | undefined;
  contextWindow: number | null;
  onStartNewChat: () => void;
}

const RADIUS = 6.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const ContextUsageRing: React.FC<ContextUsageRingProps> = React.memo(
  ({ turns, contextWindow, onStartNewChat }) => {
    const { t } = useI18n();

    const stats = useMemo(() => {
      if (!turns || turns.length === 0) return null;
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

      if (!latestUsage) return null;
      const latestInput = Math.max(0, latestUsage.inputTokens);
      const latestCacheRead = Math.max(0, latestUsage.cacheReadTokens);
      const effectivePromptTokens = Math.max(latestInput, latestCacheRead);
      const cacheBase = latestInput > 0 ? latestInput : latestCacheRead;
      const cacheHitPct =
        latestCacheRead > 0 && cacheBase > 0
          ? Math.min(100, Math.round((latestCacheRead / cacheBase) * 100))
          : null;

      const limit = contextWindow && contextWindow > 0 ? contextWindow : null;
      const ratio = limit ? Math.min(1, effectivePromptTokens / limit) : 0;
      const pct = limit ? Math.min(100, Math.round((effectivePromptTokens / limit) * 100)) : null;
      const tone =
        pct == null ? "neutral" : pct >= 85 ? "danger" : pct >= 65 ? "warn" : "normal";

      return {
        effectivePromptTokens,
        limit,
        ratio,
        pct,
        tone,
        cacheHitPct,
        totalTokens: totalIn + totalOut,
        totalCostText: hasCost ? formatCost(totalCost) : null,
      };
    }, [turns, contextWindow]);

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

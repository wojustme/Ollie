/**
 * @file 助手回复卡全宽底栏（复制回复、耗时与 Token 指标、`上下文 ↗` 详情浮层、`···` 操作菜单）。
 *
 * 架构与视觉要点（对应助手卡片视觉底栏）：
 * 1. **左侧快捷操作**：`复制回复`（点击后 1.5s 绿色 `✓ 已复制` 反馈）+ 失败/取消态自动呈现内联 `重试`；
 * 2. **右侧等宽数字指标**：单行展示 `耗时 X 秒`、`输入 X (缓存 Y) · 输出 Z · 合计 W tokens · 上下文 P%`，
 *    悬停 Tooltip 展示完整千分位明细；
 * 3. **Portal 浮层防裁切**：`.assistant-message` 启用了 `overflow: hidden` 以裁切圆角，
 *    因此 `上下文 ↗` 详情浮层（展示执行模式、Token 拆解、L1 压缩检查点摘要与文件/命令足迹）
 *    与 `···` 溢出菜单（`回滚到此轮`、`重试此轮`、`复制回复`）均经 `createPortal` 挂载至 `document.body`。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import type {
  CompactionCheckpointRecord,
  ExecutionMode,
  TokenUsage,
  TurnArtifactFootprint,
  TurnState,
} from "@ollie/contracts";
import {
  ArchiveIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  CpuIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
} from "../icons/Icons.tsx";
import { formatLocalizedDuration, useI18n } from "../../i18n/index.tsx";
import {
  computeElapsedMs,
  copyTextToClipboard,
  formatCompactTokens,
  formatContextPercent,
  useAnchoredFloat,
} from "./turnFormatters.ts";

export interface TurnFooterBarProps {
  turnState: TurnState | "interrupted";
  answerText?: string | null | undefined;
  usage?: TokenUsage | null | undefined;
  startedAt?: string | null | undefined;
  completedAt?: string | null | undefined;
  executionMode?: ExecutionMode | undefined;
  modelId?: string | null | undefined;
  reasoningEffort?: string | null | undefined;
  agentMode?: string | null | undefined;
  footprint?: TurnArtifactFootprint | null | undefined;
  activeCheckpoint?: CompactionCheckpointRecord | null | undefined;
  /** 仅当会话空闲且可安全回滚时为 true，控制溢出菜单中 `回滚到此轮` 是否展示 */
  canRollback?: boolean | undefined;
  onRollback?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
}

/** 助手消息卡片底部指标与操作栏 */
export function TurnFooterBar({
  turnState,
  answerText,
  usage,
  startedAt,
  completedAt,
  executionMode = "native_resume",
  modelId,
  reasoningEffort,
  agentMode,
  footprint,
  activeCheckpoint,
  canRollback = false,
  onRollback,
  onRetry,
}: TurnFooterBarProps) {
  const { locale, t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const contextTriggerRef = useRef<HTMLButtonElement | null>(null);
  const contextPopoverRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuPopoverRef = useRef<HTMLDivElement | null>(null);

  const contextDialogId = useId();
  const menuId = useId();

  useEffect(() => {
    return () => {
      clearTimeout(copyTimerRef.current);
    };
  }, []);

  const contextPos = useAnchoredFloat(
    contextOpen,
    contextTriggerRef,
    contextPopoverRef,
    400,
    300,
    "end",
  );
  const menuPos = useAnchoredFloat(
    menuOpen,
    menuTriggerRef,
    menuPopoverRef,
    168,
    132,
    "end",
  );

  // `上下文 ↗` 浮层外部点击与 Escape 关闭监听
  useEffect(() => {
    if (!contextOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (contextTriggerRef.current?.contains(target)) return;
      if (contextPopoverRef.current?.contains(target)) return;
      setContextOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setContextOpen(false);
        contextTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [contextOpen]);

  // `···` 溢出菜单外部点击与 Escape 关闭监听
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (menuTriggerRef.current?.contains(target)) return;
      if (menuPopoverRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  const handleCopy = useCallback(async () => {
    const text = answerText ?? "";
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
  }, [answerText]);

  const resolvedDurationMs = useMemo(() => {
    if (usage && usage.durationMs > 0) return usage.durationMs;
    return computeElapsedMs(startedAt, completedAt);
  }, [completedAt, startedAt, usage]);

  const durationLabel = resolvedDurationMs
    ? formatLocalizedDuration(resolvedDurationMs, locale)
    : "";

  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0;
  const hasUsageTokens = Boolean(
    usage && (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cachedInputTokens > 0),
  );

  const contextPctLabel = useMemo(
    () => formatContextPercent(totalTokens, usage?.contextWindow),
    [totalTokens, usage?.contextWindow],
  );

  const tokenTooltip = useMemo(() => {
    if (!usage || !hasUsageTokens) return undefined;
    const parts = [
      t("footer.input", { count: usage.inputTokens.toLocaleString() }),
      usage.cachedInputTokens > 0
        ? t("footer.cached", { count: usage.cachedInputTokens.toLocaleString() })
        : null,
      t("footer.output", { count: usage.outputTokens.toLocaleString() }),
      t("footer.total", { count: totalTokens.toLocaleString() }),
      usage.contextWindow && usage.contextWindow > 0
        ? t("footer.contextPct", {
            pct: `${formatCompactTokens(usage.contextWindow)} (${contextPctLabel ?? "0%"})`,
          })
        : null,
    ].filter(Boolean);
    return parts.join(" · ");
  }, [contextPctLabel, hasUsageTokens, t, totalTokens, usage]);

  const showRetryInline =
    Boolean(onRetry) &&
    (turnState === "failed" || turnState === "cancelled" || turnState === "interrupted");

  const contextPopoverStyle: CSSProperties = contextPos
    ? {
        position: "fixed",
        top: contextPos.top,
        left: contextPos.left,
        maxHeight: contextPos.maxHeight,
      }
    : {
        position: "fixed",
        top: -9999,
        left: -9999,
        visibility: "hidden",
      };

  const menuPopoverStyle: CSSProperties = menuPos
    ? {
        position: "fixed",
        top: menuPos.top,
        left: menuPos.left,
        maxHeight: menuPos.maxHeight,
      }
    : {
        position: "fixed",
        top: -9999,
        left: -9999,
        visibility: "hidden",
      };

  return (
    <footer className="turn-footer-bar">
      <div className="turn-footer-left">
        <button
          type="button"
          className={`turn-footer-btn${copied ? " is-copied" : ""}`}
          disabled={!answerText}
          onClick={() => void handleCopy()}
        >
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          <span>{copied ? t("footer.copied") : t("footer.copyReply")}</span>
        </button>

        {showRetryInline && onRetry && (
          <button
            type="button"
            className="turn-footer-btn is-retry"
            onClick={onRetry}
          >
            <RotateCcwIcon size={13} />
            <span>{t("footer.retry")}</span>
          </button>
        )}
      </div>

      <div className="turn-footer-right">
        {(durationLabel || hasUsageTokens) && (
          <div className="turn-footer-metrics">
            {durationLabel && (
              <span className="turn-footer-duration">
                {t("footer.elapsed", { duration: durationLabel })}
              </span>
            )}

            {hasUsageTokens && usage && (
              <span className="turn-footer-tokens" title={tokenTooltip}>
                <span>{t("footer.input", { count: formatCompactTokens(usage.inputTokens) })}</span>
                {usage.cachedInputTokens > 0 && (
                  <span className="turn-footer-cached">
                    {t("footer.cached", { count: formatCompactTokens(usage.cachedInputTokens) })}
                  </span>
                )}
                <span className="turn-footer-dot" aria-hidden="true">
                  ·
                </span>
                <span>{t("footer.output", { count: formatCompactTokens(usage.outputTokens) })}</span>
                <span className="turn-footer-dot" aria-hidden="true">
                  ·
                </span>
                <strong className="turn-footer-total">
                  {t("footer.total", { count: formatCompactTokens(totalTokens) })}
                </strong>
                {contextPctLabel && (
                  <>
                    <span className="turn-footer-dot" aria-hidden="true">
                      ·
                    </span>
                    <span className="turn-footer-context-pct">
                      {t("footer.contextPct", { pct: contextPctLabel })}
                    </span>
                  </>
                )}
              </span>
            )}
          </div>
        )}

        <div className="turn-footer-controls">
          <button
            ref={contextTriggerRef}
            type="button"
            className="turn-footer-btn turn-footer-context-btn"
            data-state={contextOpen ? "open" : "closed"}
            aria-haspopup="dialog"
            aria-expanded={contextOpen}
            aria-controls={contextOpen ? contextDialogId : undefined}
            onClick={() => {
              setMenuOpen(false);
              setContextOpen((prev) => !prev);
            }}
          >
            <span>{t("footer.contextBtn")}</span>
            <ArrowUpRightIcon size={13} />
          </button>

          <button
            ref={menuTriggerRef}
            type="button"
            className="turn-footer-btn turn-footer-more-btn"
            data-state={menuOpen ? "open" : "closed"}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            aria-label={t("footer.moreActions")}
            title={t("footer.moreActions")}
            onClick={() => {
              setContextOpen(false);
              setMenuOpen((prev) => !prev);
            }}
          >
            <MoreHorizontalIcon size={15} />
          </button>
        </div>
      </div>

      {contextOpen &&
        createPortal(
          <div
            ref={contextPopoverRef}
            id={contextDialogId}
            role="dialog"
            aria-label={t("footer.contextTitle")}
            className="turn-context-popover"
            style={contextPopoverStyle}
          >
            <header className="turn-context-heading">
              <div className="turn-context-heading-main">
                <strong>{t("footer.contextTitle")}</strong>
                <span
                  className={`turn-context-mode-pill ${
                    executionMode === "native_resume" ? "is-native" : "is-replay"
                  }`}
                >
                  {executionMode === "native_resume"
                    ? "Native Resume"
                    : "Platform Replay"}
                </span>
              </div>
              <button
                type="button"
                className="turn-context-close"
                aria-label={t("footer.contextClose")}
                onClick={() => setContextOpen(false)}
              >
                <XIcon size={14} />
              </button>
            </header>

            <div className="turn-context-body">
              <div className="turn-context-kv-grid">
                <div className="turn-context-kv">
                  <span>
                    <CpuIcon size={12} /> {t("footer.modelConfig")}
                  </span>
                  <code>
                    {[
                      modelId && modelId !== "default" ? modelId : t("conv.defaultModel"),
                      reasoningEffort ? t("conv.reasoning", { effort: reasoningEffort }) : null,
                      agentMode && agentMode !== "default" ? agentMode : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </code>
                </div>
                {durationLabel && (
                  <div className="turn-context-kv">
                    <span>
                      <ClockIcon size={12} /> {t("footer.elapsedLabel")}
                    </span>
                    <strong>{durationLabel}</strong>
                  </div>
                )}
              </div>

              {usage && (
                <div className="turn-context-usage-card">
                  <div className="turn-context-usage-row">
                    <span>{t("footer.inputTokens")}</span>
                    <strong>{usage.inputTokens.toLocaleString()}</strong>
                  </div>
                  {usage.cachedInputTokens > 0 && (
                    <div className="turn-context-usage-row">
                      <span>{t("footer.cachedTokens")}</span>
                      <strong>{usage.cachedInputTokens.toLocaleString()}</strong>
                    </div>
                  )}
                  <div className="turn-context-usage-row">
                    <span>{t("footer.outputTokens")}</span>
                    <strong>{usage.outputTokens.toLocaleString()}</strong>
                  </div>
                  <div className="turn-context-usage-row is-total">
                    <span>{t("footer.totalUsage")}</span>
                    <strong>
                      {totalTokens.toLocaleString()} tokens
                      {usage.contextWindow && usage.contextWindow > 0
                        ? ` / ${formatCompactTokens(usage.contextWindow)} (${contextPctLabel ?? "0%"})`
                        : ""}
                    </strong>
                  </div>
                </div>
              )}

              {activeCheckpoint && (
                <div className="turn-context-section">
                  <div className="turn-context-section-head">
                    <ArchiveIcon size={13} />
                    <span>{t("footer.l1Checkpoint")}</span>
                    <span className="turn-context-badge">
                      {t("footer.l1Coverage", {
                        turns: activeCheckpoint.coveredTurnCount,
                        tokens: formatCompactTokens(activeCheckpoint.savedTokens),
                      })}
                    </span>
                  </div>
                  <div className="turn-context-checkpoint-body">
                    {activeCheckpoint.summaryMarkdown}
                  </div>
                </div>
              )}

              {footprint &&
                (footprint.filesChanged.length > 0 ||
                  footprint.filesRead.length > 0 ||
                  footprint.commandsRun.length > 0) && (
                  <div className="turn-context-section">
                    <div className="turn-context-section-head">
                      <WrenchIcon size={13} />
                      <span>{t("footer.turnFootprint")}</span>
                    </div>

                    {footprint.filesChanged.length > 0 && (
                      <div className="turn-context-sublist">
                        <span className="turn-context-sublabel">
                          {t("footprint.sectionChanged")}
                        </span>
                        {footprint.filesChanged.map((f) => (
                          <div key={f.path} className="turn-context-file-row">
                            <code>{f.path}</code>
                            <span className="turn-footprint-diff">
                              <em className="is-add">+{f.insertions}</em>
                              <em className="is-del">-{f.deletions}</em>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {footprint.filesRead.length > 0 && (
                      <div className="turn-context-sublist">
                        <span className="turn-context-sublabel">
                          {t("footprint.sectionRead")}
                        </span>
                        <div className="turn-footprint-chips">
                          {footprint.filesRead.map((p) => (
                            <span key={p} className="turn-footprint-file">
                              <code>{p}</code>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {footprint.commandsRun.length > 0 && (
                      <div className="turn-context-sublist">
                        <span className="turn-context-sublabel">
                          {t("footprint.sectionCommands")}
                        </span>
                        {footprint.commandsRun.map((c, idx) => (
                          <div key={`${c.command}-${idx}`} className="turn-footprint-cmd">
                            <TerminalIcon size={12} />
                            <code>{c.command}</code>
                            <span
                              className={`turn-footprint-exit ${c.exitCode === 0 ? "is-ok" : "is-fail"}`}
                            >
                              exit {c.exitCode}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
            </div>
          </div>,
          document.body,
        )}

      {menuOpen &&
        createPortal(
          <div
            ref={menuPopoverRef}
            id={menuId}
            role="menu"
            aria-label={t("footer.moreActions")}
            className="turn-more-menu"
            style={menuPopoverStyle}
          >
            {canRollback && onRollback && (
              <button
                type="button"
                role="menuitem"
                className="turn-more-item"
                onClick={() => {
                  setMenuOpen(false);
                  onRollback();
                }}
              >
                <RotateCcwIcon size={13} />
                <span>{t("footer.rollbackToTurn")}</span>
              </button>
            )}

            {onRetry && (
              <button
                type="button"
                role="menuitem"
                className="turn-more-item"
                onClick={() => {
                  setMenuOpen(false);
                  onRetry();
                }}
              >
                <RefreshCwIcon size={13} />
                <span>{t("footer.retryTurn")}</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              className="turn-more-item"
              disabled={!answerText}
              onClick={() => {
                setMenuOpen(false);
                void handleCopy();
              }}
            >
              <CopyIcon size={13} />
              <span>{t("footer.copyReply")}</span>
            </button>
          </div>,
          document.body,
        )}
    </footer>
  );
}

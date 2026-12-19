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
import {
  computeElapsedMs,
  copyTextToClipboard,
  formatCompactTokens,
  formatContextPercent,
  formatDurationZh,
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

  const durationLabel = resolvedDurationMs ? formatDurationZh(resolvedDurationMs) : "";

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
    const cachedPart =
      usage.cachedInputTokens > 0
        ? `（含缓存 ${usage.cachedInputTokens.toLocaleString()}）`
        : "";
    const ctxPart =
      usage.contextWindow && usage.contextWindow > 0
        ? ` · 窗口 ${formatCompactTokens(usage.contextWindow)}`
        : "";
    return `输入 ${usage.inputTokens.toLocaleString()}${cachedPart} · 输出 ${usage.outputTokens.toLocaleString()} · 合计 ${totalTokens.toLocaleString()} tokens${ctxPart}`;
  }, [hasUsageTokens, totalTokens, usage]);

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
          <span>{copied ? "已复制" : "复制回复"}</span>
        </button>

        {showRetryInline && onRetry && (
          <button
            type="button"
            className="turn-footer-btn is-retry"
            onClick={onRetry}
          >
            <RotateCcwIcon size={13} />
            <span>重试</span>
          </button>
        )}
      </div>

      <div className="turn-footer-right">
        {(durationLabel || hasUsageTokens) && (
          <div className="turn-footer-metrics">
            {durationLabel && (
              <span className="turn-footer-duration">耗时 {durationLabel}</span>
            )}

            {hasUsageTokens && usage && (
              <span className="turn-footer-tokens" title={tokenTooltip}>
                <span>输入 {formatCompactTokens(usage.inputTokens)}</span>
                {usage.cachedInputTokens > 0 && (
                  <span className="turn-footer-cached">
                    (缓存 {formatCompactTokens(usage.cachedInputTokens)})
                  </span>
                )}
                <span className="turn-footer-dot" aria-hidden="true">
                  ·
                </span>
                <span>输出 {formatCompactTokens(usage.outputTokens)}</span>
                <span className="turn-footer-dot" aria-hidden="true">
                  ·
                </span>
                <strong className="turn-footer-total">
                  合计 {formatCompactTokens(totalTokens)} tokens
                </strong>
                {contextPctLabel && (
                  <>
                    <span className="turn-footer-dot" aria-hidden="true">
                      ·
                    </span>
                    <span className="turn-footer-context-pct">
                      上下文 {contextPctLabel}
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
            <span>上下文</span>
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
            aria-label="更多本轮操作"
            title="更多本轮操作"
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
            aria-label="本轮上下文详情"
            className="turn-context-popover"
            style={contextPopoverStyle}
          >
            <header className="turn-context-heading">
              <div className="turn-context-heading-main">
                <strong>本轮上下文</strong>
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
                aria-label="关闭上下文详情"
                onClick={() => setContextOpen(false)}
              >
                <XIcon size={14} />
              </button>
            </header>

            <div className="turn-context-body">
              <div className="turn-context-kv-grid">
                <div className="turn-context-kv">
                  <span>
                    <CpuIcon size={12} /> 模型配置
                  </span>
                  <code>
                    {[
                      modelId && modelId !== "default" ? modelId : "default",
                      reasoningEffort ? `推理 ${reasoningEffort}` : null,
                      agentMode && agentMode !== "default" ? agentMode : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </code>
                </div>
                {durationLabel && (
                  <div className="turn-context-kv">
                    <span>
                      <ClockIcon size={12} /> 耗时
                    </span>
                    <strong>{durationLabel}</strong>
                  </div>
                )}
              </div>

              {usage && (
                <div className="turn-context-usage-card">
                  <div className="turn-context-usage-row">
                    <span>输入 Tokens</span>
                    <strong>{usage.inputTokens.toLocaleString()}</strong>
                  </div>
                  {usage.cachedInputTokens > 0 && (
                    <div className="turn-context-usage-row">
                      <span>命中缓存</span>
                      <strong>{usage.cachedInputTokens.toLocaleString()}</strong>
                    </div>
                  )}
                  <div className="turn-context-usage-row">
                    <span>输出 Tokens</span>
                    <strong>{usage.outputTokens.toLocaleString()}</strong>
                  </div>
                  <div className="turn-context-usage-row is-total">
                    <span>合计消耗</span>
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
                    <span>L1 压缩检查点</span>
                    <span className="turn-context-badge">
                      覆盖 {activeCheckpoint.coveredTurnCount} 轮 · 节省{" "}
                      {formatCompactTokens(activeCheckpoint.savedTokens)}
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
                      <span>本轮文件与命令足迹</span>
                    </div>

                    {footprint.filesChanged.length > 0 && (
                      <div className="turn-context-sublist">
                        <span className="turn-context-sublabel">变更文件</span>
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
                        <span className="turn-context-sublabel">读取文件</span>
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
                        <span className="turn-context-sublabel">执行命令</span>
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
            aria-label="本轮更多操作"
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
                <span>回滚到此轮</span>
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
                <span>重试此轮</span>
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
              <span>复制回复</span>
            </button>
          </div>,
          document.body,
        )}
    </footer>
  );
}

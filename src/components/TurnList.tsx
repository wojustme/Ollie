import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { Virtuoso, type ListRange, type VirtuosoHandle } from "react-virtuoso";
import {
  extractPlainTextSnippet,
  formatTurnNavCounter,
  useI18n,
} from "../i18n";
import { storeActions } from "../ipc/store";
import type { TurnRecord } from "../ipc/types";

const VIRTUAL_RAIL_THRESHOLD = 80;
const TICK_HEIGHT = 24;
const POPOVER_LEAVE_DELAY_MS = 90;
const POPOVER_EDGE_PADDING_PX = 12;
const VISIBLE_TURN_TOP_THRESHOLD_PX = 36;
const EMPTY_SEQ_SET: ReadonlySet<number> = new Set();

function preventTickMouseDown(event: React.MouseEvent<HTMLButtonElement>) {
  event.preventDefault();
}

function isEditableElement(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function normalizeInlineText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function computeVisibleStartIndex(viewportEl: HTMLElement | null, fallbackIndex: number): number {
  if (!viewportEl) return fallbackIndex;
  const viewportTop = viewportEl.getBoundingClientRect().top;
  const items = viewportEl.querySelectorAll<HTMLElement>("[data-index]");
  let firstVisible: number | null = null;
  for (const el of items) {
    const idx = Number(el.dataset.index);
    if (!Number.isFinite(idx)) continue;
    const rect = el.getBoundingClientRect();
    const minVisible = Math.min(VISIBLE_TURN_TOP_THRESHOLD_PX, Math.max(1, rect.height * 0.5));
    if (rect.bottom > viewportTop + minVisible) {
      if (firstVisible === null || idx < firstVisible) {
        firstVisible = idx;
      }
    }
  }
  return firstVisible ?? fallbackIndex;
}

// SQLite stores turns with consecutive, one-based sequence numbers. Use these
// as stable virtual positions so even a search hit thousands of turns back
// only reads one page. Fast scrolls skip pages that leave the viewport.
function MissingTurn({ threadId, seq }: { threadId: string; seq: number }) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      void storeActions.loadTurnAt(threadId, seq).then((loaded) => {
        if (live) setFailed(!loaded);
      });
    }, 60);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [threadId, seq, retry]);
  return (
    <div className="turn-placeholder">
      <span className="mono">#{seq}</span>
      {failed ? (
        <button className="btn btn-sm" type="button" onClick={() => {
          setFailed(false);
          setRetry((n) => n + 1);
        }}>
          {t("retryLoad")}
        </button>
      ) : t("loadingHistory")}
    </div>
  );
}

const TurnListRow = React.memo(function TurnListRow({
  threadId,
  seq,
  turn,
  navigate,
  renderTurn,
  footer,
}: {
  threadId: string;
  seq: number;
  turn: TurnRecord | undefined;
  navigate: boolean;
  renderTurn: (turn: TurnRecord) => React.ReactNode;
  footer: React.ReactNode;
}) {
  return (
    <div className={navigate ? "conversation-column" : "arena-turn"}>
      {turn ? renderTurn(turn) : <MissingTurn threadId={threadId} seq={seq} />}
      {footer}
    </div>
  );
});

interface TurnListProps {
  threadId: string;
  turns: TurnRecord[];
  renderTurn: (turn: TurnRecord) => React.ReactNode;
  footer?: React.ReactNode;
  navigate?: boolean;
  targetSeq?: number | null;
  onAtBottomChange?: (atBottom: boolean) => void;
  scrollToBottomSignal?: number;
}

export function TurnList({
  threadId,
  turns,
  renderTurn,
  footer,
  navigate,
  targetSeq,
  onAtBottomChange,
  scrollToBottomSignal,
}: TurnListProps) {
  const { locale, t } = useI18n();
  const list = useRef<VirtuosoHandle>(null);
  const railVirtuoso = useRef<VirtuosoHandle>(null);
  const railRef = useRef<HTMLElement>(null);
  const railListRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const visibleSyncRafRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);

  const count = turns.at(-1)?.seq ?? 0;
  const bySeq = useMemo(() => new Map(turns.map((turn) => [turn.seq, turn])), [turns]);
  const useVirtualRail = count > VIRTUAL_RAIL_THRESHOLD;
  let runningSeqKey = "";
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.status === "running" || turn.status === "pending") {
      runningSeqKey = runningSeqKey ? `${runningSeqKey},${turn.seq}` : String(turn.seq);
    }
  }
  const runningSeqs = useMemo<ReadonlySet<number>>(
    () => (runningSeqKey ? new Set(runningSeqKey.split(",").map(Number)) : EMPTY_SEQ_SET),
    [runningSeqKey]
  );

  const [atBottom, setAtBottom] = useState(true);
  const [visibleStartIndex, setVisibleStartIndex] = useState(() =>
    targetSeq != null ? Math.max(0, Math.min(targetSeq, count) - 1) : Math.max(0, count - 1)
  );
  const rangeStartRef = useRef(visibleStartIndex);
  const [previewSeq, setPreviewSeq] = useState<number | null>(null);
  const [railFocused, setRailFocused] = useState(false);
  const [viewport, setViewport] = useState<HTMLElement | Window | null>(null);
  const followLatest = useRef(false);

  const activeSeq = count === 0
    ? 0
    : atBottom
      ? count
      : Math.max(1, Math.min(count, visibleStartIndex + 1));

  const cancelCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (pointerInsideRef.current) return;
      if (railRef.current?.contains(document.activeElement)) return;
      setPreviewSeq(null);
    }, POPOVER_LEAVE_DELAY_MS);
  }, [cancelCloseTimer]);

  const scheduleVisibleSync = useCallback((fallbackIndex?: number) => {
    if (fallbackIndex !== undefined) {
      rangeStartRef.current = fallbackIndex;
    }
    // While following a streamed answer the last tick is already active.
    // Avoid measuring every mounted row on each automatic scroll.
    if (followLatest.current || visibleSyncRafRef.current !== null) return;
    visibleSyncRafRef.current = window.requestAnimationFrame(() => {
      visibleSyncRafRef.current = null;
      if (followLatest.current) return;
      const scroller = viewport instanceof HTMLElement ? viewport : null;
      const next = computeVisibleStartIndex(scroller, rangeStartRef.current);
      setVisibleStartIndex((prev) => (prev === next ? prev : next));
    });
  }, [viewport]);

  useEffect(() => {
    return () => {
      cancelCloseTimer();
      if (visibleSyncRafRef.current !== null) {
        window.cancelAnimationFrame(visibleSyncRafRef.current);
        visibleSyncRafRef.current = null;
      }
    };
  }, [cancelCloseTimer]);

  // Keep visibleStartIndex synchronized smoothly on scroll as well as Virtuoso rangeChanged
  useEffect(() => {
    if (!navigate || !(viewport instanceof HTMLElement)) return;
    const onScroll = () => scheduleVisibleSync();
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      viewport.removeEventListener("scroll", onScroll);
    };
  }, [navigate, viewport, scheduleVisibleSync]);

  // Clamp or dismiss preview when turns shrink (e.g. revert) or thread resets
  useEffect(() => {
    if (previewSeq != null && (count === 0 || previewSeq > count)) {
      setPreviewSeq(null);
    }
  }, [count, previewSeq]);

  const scrollTickIntoView = useCallback((seq: number) => {
    if (seq < 1 || seq > count) return;
    if (useVirtualRail) {
      railVirtuoso.current?.scrollIntoView({ index: seq - 1 });
      return;
    }
    const listEl = railListRef.current;
    if (!listEl) return;
    const tickEl = listEl.querySelector<HTMLElement>(`[data-turn-tick="${seq}"]`);
    if (!tickEl) return;
    const top = tickEl.offsetTop;
    const bottom = top + tickEl.offsetHeight;
    if (top < listEl.scrollTop) {
      listEl.scrollTop = top;
    } else if (bottom > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = bottom - listEl.clientHeight;
    }
  }, [count, useVirtualRail]);

  const jumpTo = useCallback((seq: number) => {
    if (count === 0) return;
    const clamped = Math.max(1, Math.min(seq, count));
    // An explicit search/rail jump has a known destination. Start that page
    // before layout; the 60 ms debounce is only for transient scroll rows.
    void storeActions.loadTurnAt(threadId, clamped, true);
    rangeStartRef.current = clamped - 1;
    setVisibleStartIndex(clamped - 1);
    list.current?.scrollToIndex({ index: clamped - 1, align: "start" });
    scrollTickIntoView(clamped);
    scheduleVisibleSync(clamped - 1);
  }, [count, scheduleVisibleSync, scrollTickIntoView, threadId]);

  const handleRangeChanged = useCallback((range: ListRange) => {
    scheduleVisibleSync(range.startIndex);
  }, [scheduleVisibleSync]);

  useLayoutEffect(() => {
    // Virtuoso observes variable row sizes, including streamed code and tools.
    followLatest.current = atBottom && targetSeq == null;
    if (followLatest.current) list.current?.autoscrollToBottom();
  }, [turns, footer, atBottom, targetSeq]);

  // The scroll that left the bottom may have fired while we were following.
  useLayoutEffect(() => {
    if (navigate && !atBottom) scheduleVisibleSync();
  }, [navigate, atBottom, scheduleVisibleSync]);

  useEffect(() => {
    onAtBottomChange?.(atBottom);
  }, [atBottom, onAtBottomChange]);

  useEffect(() => {
    if (!scrollToBottomSignal || count === 0) return;
    list.current?.scrollToIndex({ index: "LAST", align: "end" });
    scrollTickIntoView(count);
  }, [scrollToBottomSignal, count, scrollTickIntoView]);

  // Keep active tick scrolled into view while browsing conversation normally
  useEffect(() => {
    if (!navigate || previewSeq !== null || activeSeq < 1) return;
    scrollTickIntoView(activeSeq);
  }, [activeSeq, navigate, previewSeq, scrollTickIntoView]);

  const updatePopoverPosition = useCallback(() => {
    if (previewSeq == null) return;
    const railEl = railRef.current;
    const popoverEl = popoverRef.current;
    if (!railEl || !popoverEl) return;
    const containerEl = railEl.closest<HTMLElement>(".conversation-body-wrap");
    if (!containerEl) return;

    const containerRect = containerEl.getBoundingClientRect();
    const tickEl = railEl.querySelector<HTMLElement>(`[data-turn-tick="${previewSeq}"]`);
    const popoverHeight = popoverEl.offsetHeight;

    let tickCenterY: number;
    if (tickEl) {
      const tickRect = tickEl.getBoundingClientRect();
      tickCenterY = (tickRect.top - containerRect.top) + tickRect.height / 2;
    } else {
      const railRect = railEl.getBoundingClientRect();
      tickCenterY = (railRect.top - containerRect.top) + railRect.height / 2;
    }

    const rawTop = tickCenterY - popoverHeight / 2;
    const maxTop = Math.max(
      POPOVER_EDGE_PADDING_PX,
      containerRect.height - popoverHeight - POPOVER_EDGE_PADDING_PX
    );
    const clampedTop = Math.max(POPOVER_EDGE_PADDING_PX, Math.min(rawTop, maxTop));
    popoverEl.style.top = `${Math.round(clampedTop)}px`;
  }, [previewSeq]);

  useLayoutEffect(() => {
    if (!(viewport instanceof HTMLElement)) return;
    const shell = viewport.closest<HTMLElement>(".conversation-shell");
    if (!shell) return;
    // Measure the usable column, excluding the scrollbar.
    // Both rewrapping rows and resizing a multiline draft can move the
    // bottom edge without changing the turn data.
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      if (width && followLatest.current) viewport.scrollTop = viewport.scrollHeight;
      updatePopoverPosition();
      scheduleVisibleSync();
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      shell.style.setProperty("--history-width", `${width}px`);
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--history-width");
    };
  }, [viewport, updatePopoverPosition, scheduleVisibleSync]);

  useLayoutEffect(() => {
    if (targetSeq == null || !count) return;
    jumpTo(Math.max(1, Math.min(targetSeq, count)));
    storeActions.clearScrollTarget();
  }, [jumpTo, targetSeq, count]);

  const previewTurn = previewSeq != null ? bySeq.get(previewSeq) : undefined;

  // Lazy-load paginated history if hovered/previewed seq is not yet loaded
  useEffect(() => {
    if (!navigate || previewSeq == null || previewTurn) return;
    const timer = window.setTimeout(() => {
      void storeActions.loadTurnAt(threadId, previewSeq);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [navigate, previewSeq, previewTurn, threadId]);

  const previewMeta = useMemo(() => {
    if (!previewTurn) return null;
    const isRunning = previewTurn.status === "running" || previewTurn.status === "pending";
    const statusTone = isRunning
      ? "running"
      : previewTurn.status === "completed"
        ? "completed"
        : previewTurn.status === "cancelled"
          ? "cancelled"
          : "failed";
    const statusLabel = isRunning
      ? t("turnStatusRunning")
      : previewTurn.status === "completed"
        ? t("turnStatusCompleted")
        : previewTurn.status === "cancelled"
          ? t("turnStatusCancelled")
          : t("turnStatusFailed");

    const promptText = normalizeInlineText(previewTurn.prompt);
    const question =
      previewTurn.reviewOfSeq != null
        ? t("reviewOf", { seq: previewTurn.reviewOfSeq })
        : promptText
          ? promptText
          : previewTurn.attachments.length === 1
            ? previewTurn.attachments[0]!.name
            : previewTurn.attachments.length > 1
              ? t("attachmentCount", { count: previewTurn.attachments.length })
              : t("turnNavEmptyPrompt");

    const rawSnippet =
      previewTurn.status === "failed" && previewTurn.errorMessage?.trim()
        ? previewTurn.errorMessage
        : previewTurn.assistantText.trim()
          ? previewTurn.assistantText
          : isRunning && previewTurn.reasoningText.trim()
            ? previewTurn.reasoningText
            : previewTurn.errorMessage?.trim()
              ? previewTurn.errorMessage
              : "";
    const snippet = extractPlainTextSnippet(rawSnippet);

    return { statusTone, statusLabel, question, snippet };
  }, [previewTurn, t]);

  useLayoutEffect(() => {
    if (previewSeq == null) return;
    updatePopoverPosition();
    const frame = window.requestAnimationFrame(updatePopoverPosition);
    return () => window.cancelAnimationFrame(frame);
  }, [previewSeq, previewMeta, count, updatePopoverPosition]);

  // Single unified keyboard handler for both hover-preview and focused-rail navigation
  useEffect(() => {
    if (!navigate || count === 0 || (previewSeq == null && !railFocused)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key;
      if (key !== "ArrowUp" && key !== "ArrowDown" && key !== "Enter" && key !== "Escape") {
        return;
      }
      const isRailFocused = Boolean(railRef.current?.contains(document.activeElement));
      if (!isRailFocused && (previewSeq == null || isEditableElement(document.activeElement))) {
        return;
      }

      if (key === "Escape") {
        if (previewSeq == null) return;
        event.preventDefault();
        cancelCloseTimer();
        setPreviewSeq(null);
        return;
      }

      if (key === "Enter") {
        if (previewSeq == null) return;
        event.preventDefault();
        jumpTo(previewSeq);
        return;
      }

      const focusedTickEl =
        isRailFocused && document.activeElement instanceof HTMLElement
          ? document.activeElement.closest<HTMLElement>("[data-turn-tick]")
          : null;
      const baseSeq =
        previewSeq ?? (Number(focusedTickEl?.dataset.turnTick) || activeSeq || 1);
      const delta = key === "ArrowUp" ? -1 : 1;
      const nextSeq = Math.max(1, Math.min(count, baseSeq + delta));
      event.preventDefault();
      cancelCloseTimer();
      setPreviewSeq(nextSeq);
      scrollTickIntoView(nextSeq);
      if (isRailFocused) {
        window.requestAnimationFrame(() => {
          railRef.current
            ?.querySelector<HTMLButtonElement>(`[data-turn-tick="${nextSeq}"]`)
            ?.focus({ preventScroll: true });
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeSeq, cancelCloseTimer, count, jumpTo, navigate, previewSeq, railFocused, scrollTickIntoView]);

  const handleRailMouseEnter = useCallback(() => {
    pointerInsideRef.current = true;
    cancelCloseTimer();
  }, [cancelCloseTimer]);

  const handleRailMouseLeave = useCallback(() => {
    pointerInsideRef.current = false;
    scheduleClose();
  }, [scheduleClose]);

  const handleRailFocus = useCallback(() => {
    setRailFocused(true);
  }, []);

  const handleRailBlur = useCallback((event: React.FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setRailFocused(false);
    if (!pointerInsideRef.current) {
      scheduleClose();
    }
  }, [scheduleClose]);

  const handleTickEnter = useCallback((seq: number) => {
    pointerInsideRef.current = true;
    cancelCloseTimer();
    setPreviewSeq(seq);
  }, [cancelCloseTimer]);

  const handleTickFocus = useCallback((seq: number) => {
    cancelCloseTimer();
    setRailFocused(true);
    setPreviewSeq(seq);
    scrollTickIntoView(seq);
  }, [cancelCloseTimer, scrollTickIntoView]);

  const handleTickClick = useCallback((seq: number, event: React.MouseEvent<HTMLButtonElement>) => {
    jumpTo(seq);
    if (event.detail !== 0) {
      cancelCloseTimer();
      setPreviewSeq(null);
      if (railRef.current?.contains(document.activeElement) && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    }
  }, [cancelCloseTimer, jumpTo]);

  const renderTickButton = useCallback((index: number) => {
    const seq = index + 1;
    const isActive = seq === activeSeq;
    const isPreviewed = seq === previewSeq;
    const isRunning = runningSeqs.has(seq);
    const cls = [
      "turn-tick-btn",
      isActive ? "is-active" : "",
      isPreviewed ? "is-previewed" : "",
      isRunning ? "is-running" : "",
    ].filter(Boolean).join(" ");

    return (
      <button
        key={seq}
        type="button"
        className={cls}
        style={{ height: TICK_HEIGHT }}
        data-turn-tick={seq}
        aria-label={formatTurnNavCounter(seq, count, locale)}
        aria-current={isActive ? "true" : undefined}
        onMouseDown={preventTickMouseDown}
        onMouseEnter={() => handleTickEnter(seq)}
        onFocus={() => handleTickFocus(seq)}
        onClick={(event) => handleTickClick(seq, event)}
      >
        <span className="turn-tick-bar" aria-hidden="true" />
      </button>
    );
  }, [activeSeq, count, handleTickClick, handleTickEnter, handleTickFocus, locale, previewSeq, runningSeqs]);

  const railButtons = useMemo(
    () => (navigate && count >= 1 && !useVirtualRail ? Array.from({ length: count }, (_, idx) => renderTickButton(idx)) : null),
    [count, navigate, renderTickButton, useVirtualRail]
  );

  const item = useCallback((index: number) => {
    const seq = index + 1;
    return (
      <TurnListRow
        threadId={threadId}
        seq={seq}
        turn={bySeq.get(seq)}
        navigate={!!navigate}
        renderTurn={renderTurn}
        footer={seq === count ? footer : undefined}
      />
    );
  }, [bySeq, count, footer, navigate, renderTurn, threadId]);

  const initial = targetSeq != null
    ? { index: Math.min(targetSeq, count) - 1, align: "start" as const }
    : { index: "LAST" as const, align: "end" as const };

  return (
    <>
      <Virtuoso
        className={navigate ? "conversation-scroll" : "arena-scroll"}
        ref={list}
        scrollerRef={navigate ? setViewport : undefined}
        totalCount={count}
        defaultItemHeight={280}
        increaseViewportBy={300}
        /* Seeking to LAST hides the list while a streaming first row changes height. */
        initialTopMostItemIndex={count === 1 && runningSeqs.has(1) ? 0 : initial}
        followOutput="auto"
        atBottomThreshold={64}
        atBottomStateChange={setAtBottom}
        rangeChanged={navigate ? handleRangeChanged : undefined}
        itemContent={item}
      />

      {navigate && count >= 1 && (
        <nav
          ref={railRef}
          className={`turn-tick-rail${previewSeq !== null ? " has-preview" : ""}`}
          aria-label={t("turnNavigator")}
          onMouseEnter={handleRailMouseEnter}
          onMouseLeave={handleRailMouseLeave}
          onFocus={handleRailFocus}
          onBlur={handleRailBlur}
        >
          {useVirtualRail ? (
            <Virtuoso
              ref={railVirtuoso}
              className="turn-tick-rail-virtual"
              totalCount={count}
              fixedItemHeight={TICK_HEIGHT}
              initialTopMostItemIndex={initial}
              followOutput="auto"
              onScroll={updatePopoverPosition}
              itemContent={renderTickButton}
            />
          ) : (
            <div
              ref={railListRef}
              className="turn-tick-rail-list"
              onScroll={updatePopoverPosition}
            >
              {railButtons}
            </div>
          )}
        </nav>
      )}

      {navigate && previewSeq !== null && count >= 1 && (
        <div
          ref={popoverRef}
          className="turn-tick-popover"
          role="tooltip"
          onMouseEnter={handleRailMouseEnter}
          onMouseLeave={handleRailMouseLeave}
        >
          <div className="turn-tick-popover-header">
            <span className="turn-tick-popover-counter">
              {formatTurnNavCounter(previewSeq, count, locale)}
            </span>
            {previewMeta && (
              <span className={`turn-tick-popover-status ${previewMeta.statusTone}`}>
                {previewMeta.statusLabel}
              </span>
            )}
          </div>

          {previewMeta ? (
            <>
              <div className="turn-tick-popover-question">{previewMeta.question}</div>
              {previewMeta.snippet && (
                <div className="turn-tick-popover-snippet">{previewMeta.snippet}</div>
              )}
            </>
          ) : (
            <div className="turn-tick-popover-loading">{t("turnNavLoading")}</div>
          )}

          <div className="turn-tick-popover-footer">
            <span>{t("turnNavClickHint")}</span>
            <span>{t("turnNavKeyHint")}</span>
          </div>
        </div>
      )}

      {navigate && !atBottom && !footer && (
        <button
          type="button"
          className="jump-bottom-btn"
          onClick={() => {
            list.current?.scrollToIndex({ index: "LAST", align: "end" });
            scrollTickIntoView(count);
          }}
        >
          <ArrowDown size={13} />
          <span>{t("jumpToBottom")}</span>
        </button>
      )}
    </>
  );
}

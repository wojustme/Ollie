import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useI18n } from "../i18n";
import { storeActions } from "../ipc/store";
import type { TurnRecord } from "../ipc/types";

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

interface TurnListProps {
  threadId: string;
  turns: TurnRecord[];
  renderTurn: (turn: TurnRecord) => React.ReactNode;
  footer?: React.ReactNode;
  navigate?: boolean;
  targetSeq?: number | null;
}

export function TurnList({ threadId, turns, renderTurn, footer, navigate, targetSeq }: TurnListProps) {
  const { t } = useI18n();
  const list = useRef<VirtuosoHandle>(null);
  const rail = useRef<VirtuosoHandle>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [viewport, setViewport] = useState<HTMLElement | Window | null>(null);
  const followLatest = useRef(false);
  const count = turns.at(-1)?.seq ?? 0;
  const bySeq = useMemo(() => new Map(turns.map((turn) => [turn.seq, turn])), [turns]);

  const jumpTo = useCallback((seq: number) => {
    // An explicit search/rail jump has a known destination. Start that page
    // before layout; the 60 ms debounce is only for transient scroll rows.
    void storeActions.loadTurnAt(threadId, seq, true);
    list.current?.scrollToIndex({ index: seq - 1, align: "start" });
    rail.current?.scrollIntoView({ index: seq - 1 });
  }, [threadId]);

  useLayoutEffect(() => {
    // Virtuoso observes variable row sizes, including streamed code and tools.
    followLatest.current = atBottom && targetSeq == null;
    if (followLatest.current) list.current?.autoscrollToBottom();
  }, [turns, footer, atBottom, targetSeq]);

  useLayoutEffect(() => {
    if (!(viewport instanceof HTMLElement)) return;
    const shell = viewport.closest<HTMLElement>(".conversation-shell");
    if (!shell) return;
    // Measure the usable column, excluding the navigator and scrollbar.
    // Both rewrapping rows and resizing a multiline draft can move the
    // bottom edge without changing the turn data.
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      if (width && followLatest.current) viewport.scrollTop = viewport.scrollHeight;
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      shell.style.setProperty("--history-width", `${width}px`);
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--history-width");
    };
  }, [viewport]);

  useLayoutEffect(() => {
    if (targetSeq == null || !count) return;
    jumpTo(Math.max(1, Math.min(targetSeq, count)));
    storeActions.clearScrollTarget();
  }, [jumpTo, targetSeq, count]);

  const item = useCallback((index: number) => {
    const seq = index + 1;
    const turn = bySeq.get(seq);
    return (
      <div className={navigate ? "conversation-column" : "arena-turn"}>
        {turn ? renderTurn(turn) : <MissingTurn threadId={threadId} seq={seq} />}
        {seq === count && footer}
      </div>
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
        initialTopMostItemIndex={initial}
        followOutput="auto"
        atBottomThreshold={64}
        atBottomStateChange={setAtBottom}
        itemContent={item}
      />
      {navigate && count >= 2 && (
        <nav className="turn-nav-rail" aria-label="Turn Navigator">
          <Virtuoso
            ref={rail}
            totalCount={count}
            fixedItemHeight={29}
            initialTopMostItemIndex={initial}
            followOutput="auto"
            itemContent={(index) => {
              const seq = index + 1;
              const turn = bySeq.get(seq);
              return (
                <button
                  type="button"
                  className={`turn-nav-dot${turn?.status === "running" ? " running" : ""}`}
                  title={turn ? `#${seq}: ${turn.prompt.slice(0, 60)}` : `#${seq}`}
                  onClick={() => jumpTo(seq)}
                >
                  {seq}
                </button>
              );
            }}
          />
        </nav>
      )}
      {navigate && !atBottom && (
        <button
          type="button"
          className="jump-bottom-btn"
          onClick={() => {
            list.current?.scrollToIndex({ index: "LAST", align: "end" });
            rail.current?.scrollToIndex({ index: "LAST", align: "end" });
          }}
        >
          <ArrowDown size={13} />
          <span>{t("jumpToBottom")}</span>
        </button>
      )}
    </>
  );
}

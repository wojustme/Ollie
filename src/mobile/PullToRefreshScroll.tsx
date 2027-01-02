import React, { useEffect, useRef, useState } from "react";
import { ArrowDown, Check, Loader2 } from "lucide-react";
import {
  computePullRefreshOffset,
  PULL_REFRESH_MAX_PX,
  PULL_REFRESH_THRESHOLD_PX,
} from "./model.ts";

export interface PullToRefreshScrollProps {
  className?: string;
  disabled?: boolean;
  onRefresh: () => Promise<boolean | void>;
  children: React.ReactNode;
}

type PullPhase = "idle" | "pulling" | "armed" | "refreshing" | "done";

const REFRESHING_HOLD_PX = 46;
const MIN_SPINNER_MS = 320;
const DONE_FLASH_MS = 360;

export const PullToRefreshScroll: React.FC<PullToRefreshScrollProps> = ({
  className = "om-scroll",
  disabled = false,
  onRefresh,
  children,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [pullHeight, setPullHeight] = useState(0);
  const [phase, setPhase] = useState<PullPhase>("idle");
  const [dragging, setDragging] = useState(false);

  const onRefreshRef = useRef(onRefresh);
  const disabledRef = useRef(disabled);
  const phaseRef = useRef<PullPhase>("idle");
  const pullHeightRef = useRef(0);
  const doneTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (doneTimerRef.current) window.clearTimeout(doneTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let tracking = false;
    let lockedAxis: "none" | "pull" | "ignore" = "none";
    let startY = 0;
    let startX = 0;

    const resetGesture = () => {
      tracking = false;
      lockedAxis = "none";
      setDragging(false);
    };

    const cancelPull = () => {
      const wasPulling = lockedAxis === "pull" || pullHeightRef.current > 0;
      resetGesture();
      if (wasPulling && phaseRef.current !== "refreshing") {
        pullHeightRef.current = 0;
        setPullHeight(0);
        phaseRef.current = "idle";
        setPhase("idle");
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        cancelPull();
        return;
      }
      if (
        disabledRef.current ||
        phaseRef.current === "refreshing" ||
        e.touches.length !== 1
      ) {
        tracking = false;
        return;
      }
      if (el.scrollTop > 1) {
        tracking = false;
        return;
      }
      const touch = e.touches[0]!;
      startY = touch.clientY;
      startX = touch.clientX;
      tracking = true;
      lockedAxis = "none";
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        cancelPull();
        return;
      }
      if (!tracking || e.touches.length !== 1) return;
      if (phaseRef.current === "refreshing") {
        resetGesture();
        return;
      }

      const touch = e.touches[0]!;
      const dy = touch.clientY - startY;
      const dx = touch.clientX - startX;

      if (lockedAxis === "none") {
        if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
        if (Math.abs(dx) > Math.abs(dy) || dy <= 0 || el.scrollTop > 1) {
          lockedAxis = "ignore";
          tracking = false;
          return;
        }
        lockedAxis = "pull";
        if (doneTimerRef.current) {
          window.clearTimeout(doneTimerRef.current);
          doneTimerRef.current = null;
        }
        setDragging(true);
      }

      if (lockedAxis !== "pull") return;

      if (dy <= 0) {
        pullHeightRef.current = 0;
        setPullHeight(0);
        setPhase("idle");
        return;
      }

      if (e.cancelable) {
        e.preventDefault();
      }
      const nextHeight = computePullRefreshOffset(
        dy,
        PULL_REFRESH_THRESHOLD_PX,
        PULL_REFRESH_MAX_PX
      );
      pullHeightRef.current = nextHeight;
      setPullHeight(nextHeight);
      setPhase(nextHeight >= PULL_REFRESH_THRESHOLD_PX ? "armed" : "pulling");
    };

    const onTouchEnd = () => {
      if (!tracking) return;
      const wasPulling = lockedAxis === "pull";
      const releasedHeight = pullHeightRef.current;
      resetGesture();
      if (!wasPulling) return;

      if (releasedHeight >= PULL_REFRESH_THRESHOLD_PX && !disabledRef.current) {
        phaseRef.current = "refreshing";
        setPhase("refreshing");
        pullHeightRef.current = REFRESHING_HOLD_PX;
        setPullHeight(REFRESHING_HOLD_PX);

        const startedAt = Date.now();
        void Promise.resolve()
          .then(() => onRefreshRef.current())
          .then((ok) => {
            if (!mountedRef.current) return;
            const elapsed = Date.now() - startedAt;
            const waitMs = Math.max(0, MIN_SPINNER_MS - elapsed);
            const finish = () => {
              if (!mountedRef.current) return;
              if (ok === false) {
                pullHeightRef.current = 0;
                setPullHeight(0);
                setPhase("idle");
                return;
              }
              setPhase("done");
              doneTimerRef.current = window.setTimeout(() => {
                doneTimerRef.current = null;
                if (!mountedRef.current) return;
                pullHeightRef.current = 0;
                setPullHeight(0);
                setPhase("idle");
              }, DONE_FLASH_MS);
            };
            if (waitMs > 0) {
              doneTimerRef.current = window.setTimeout(finish, waitMs);
            } else {
              finish();
            }
          })
          .catch(() => {
            if (!mountedRef.current) return;
            pullHeightRef.current = 0;
            setPullHeight(0);
            setPhase("idle");
          });
      } else {
        pullHeightRef.current = 0;
        setPullHeight(0);
        setPhase("idle");
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, []);

  const progress = Math.min(1, pullHeight / PULL_REFRESH_THRESHOLD_PX);
  const visible = pullHeight > 0 || phase === "refreshing" || phase === "done";

  return (
    <div ref={containerRef} className={className}>
      <div
        className={`om-ptr-indicator${dragging ? " dragging" : ""}${
          phase === "armed" ? " armed" : phase === "done" ? " done" : ""
        }`}
        style={{ height: `${pullHeight}px` }}
        aria-live="polite"
        aria-hidden={!visible}
      >
        {visible && (
          <div
            className="om-ptr-pill"
            style={{ opacity: phase === "pulling" ? Math.max(0.28, progress) : 1 }}
          >
            {phase === "refreshing" ? (
              <>
                <Loader2 size={14} className="om-spin" />
                <span>正在刷新…</span>
              </>
            ) : phase === "done" ? (
              <>
                <Check size={14} />
                <span>已刷新</span>
              </>
            ) : (
              <>
                <ArrowDown
                  size={14}
                  className="om-ptr-arrow"
                  style={{
                    transform:
                      phase === "armed"
                        ? "rotate(180deg)"
                        : `rotate(${Math.round(progress * 150)}deg)`,
                  }}
                />
                <span>{phase === "armed" ? "释放立即刷新" : "下拉刷新"}</span>
              </>
            )}
          </div>
        )}
      </div>
      {children}
    </div>
  );
};

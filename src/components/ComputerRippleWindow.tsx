import React, { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const CLICK_RIPPLE_EVENT = "ollie://click-ripple";
export const CLICK_RIPPLE_ANIMATION_MS = 360;
export const CLICK_RIPPLE_CLEANUP_MS = 400;

export type ClickRippleButton = "left" | "right" | "middle";

export interface ClickRipplePayload {
  button?: ClickRippleButton;
  clicks?: number;
  seq: number;
}

export interface NormalizedClickRipple {
  button: ClickRippleButton;
  clicks: number;
  seq: number;
}

export function normalizeClickRipplePayload(
  raw: Partial<ClickRipplePayload> | null | undefined
): NormalizedClickRipple | null {
  if (!raw || raw.seq === undefined || raw.seq === null) return null;
  const seq = Number(raw.seq);
  if (!Number.isFinite(seq) || seq < 0) return null;

  const rawButton =
    typeof raw.button === "string" ? raw.button.trim().toLowerCase() : "left";
  const button: ClickRippleButton =
    rawButton === "right" || rawButton === "middle" ? rawButton : "left";

  const rawClicks = Number(raw.clicks);
  const clicks =
    Number.isFinite(rawClicks) && rawClicks >= 1
      ? Math.min(Math.round(rawClicks), 3)
      : 1;

  return {
    button,
    clicks,
    seq: Math.trunc(seq),
  };
}

export function parseInitialClickRippleFromSearch(
  search: string
): NormalizedClickRipple | null {
  const params = new URLSearchParams(search);
  const seqRaw = params.get("seq");
  if (seqRaw === null || seqRaw.trim() === "") return null;

  const clicksRaw = params.get("clicks");
  return normalizeClickRipplePayload({
    seq: Number(seqRaw),
    button: (params.get("button") ?? undefined) as ClickRippleButton | undefined,
    clicks:
      clicksRaw !== null && clicksRaw.trim() !== ""
        ? Number(clicksRaw)
        : undefined,
  });
}

export const ComputerRippleWindow: React.FC = () => {
  const initialRippleRef = useRef<NormalizedClickRipple | null | undefined>(
    undefined
  );
  if (initialRippleRef.current === undefined) {
    initialRippleRef.current =
      typeof window !== "undefined"
        ? parseInitialClickRippleFromSearch(window.location.search)
        : null;
  }

  const [activeRipple, setActiveRipple] = useState<NormalizedClickRipple | null>(
    () => initialRippleRef.current ?? null
  );
  const lastSeqRef = useRef<number | null>(
    initialRippleRef.current?.seq ?? null
  );
  const cleanupTimerRef = useRef<number | null>(null);

  const scheduleCleanup = useCallback(() => {
    if (cleanupTimerRef.current !== null) {
      window.clearTimeout(cleanupTimerRef.current);
    }
    cleanupTimerRef.current = window.setTimeout(() => {
      cleanupTimerRef.current = null;
      setActiveRipple(null);
    }, CLICK_RIPPLE_CLEANUP_MS);
  }, []);

  const triggerRipple = useCallback(
    (raw: Partial<ClickRipplePayload> | null | undefined) => {
      const normalized = normalizeClickRipplePayload(raw);
      if (!normalized) return;
      if (lastSeqRef.current === normalized.seq) return;
      lastSeqRef.current = normalized.seq;
      setActiveRipple(normalized);
      scheduleCleanup();
    },
    [scheduleCleanup]
  );

  // Ensure transparent HUD root attribute is always applied
  useEffect(() => {
    const html = document.documentElement;
    html.dataset.hud = "click-ripple";
    return () => {
      if (html.dataset.hud === "click-ripple") {
        delete html.dataset.hud;
      }
    };
  }, []);

  // Schedule cleanup timer when mounted with an initial `?seq=` query parameter
  useEffect(() => {
    if (initialRippleRef.current) {
      scheduleCleanup();
    }
    return () => {
      if (cleanupTimerRef.current !== null) {
        window.clearTimeout(cleanupTimerRef.current);
        cleanupTimerRef.current = null;
      }
    };
  }, [scheduleCleanup]);

  // Listen for live Tauri click-ripple events
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listen<ClickRipplePayload>(CLICK_RIPPLE_EVENT, (event) => {
      if (disposed) return;
      triggerRipple(event.payload);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [triggerRipple]);

  return (
    <div className="computer-ripple-viewport" aria-hidden="true">
      {activeRipple && (
        <div
          key={activeRipple.seq}
          className={`computer-ripple-stage is-${activeRipple.button}${
            activeRipple.clicks >= 2 ? " is-multi" : ""
          }`}
          data-button={activeRipple.button}
          data-clicks={activeRipple.clicks}
          data-seq={activeRipple.seq}
        >
          {activeRipple.clicks >= 2 && (
            <span className="computer-ripple-ring-outer" />
          )}
          <span className="computer-ripple-ring" />
          <span className="computer-ripple-dot" />
        </div>
      )}
    </div>
  );
};

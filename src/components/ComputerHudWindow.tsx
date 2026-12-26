import React, { useEffect, useMemo, useRef, useState } from "react";
import { Square } from "lucide-react";
import { createTranslator, type Locale } from "../i18n";
import * as cmd from "../ipc/commands";
import {
  defaultEmergencyStopShortcut,
  formatComputerShortcut,
  isMacPlatform,
} from "../ipc/computer";
import type { ComputerControlStatus } from "../ipc/types";

function readInitialLocale(): Locale {
  try {
    const saved = window.localStorage.getItem("ollie:locale");
    if (saved === "zh-CN" || saved === "en-US") return saved;
  } catch {
    // ignore storage restrictions
  }
  if (typeof navigator !== "undefined" && /^zh/i.test(navigator.language)) {
    return "zh-CN";
  }
  return "en-US";
}

function resolveThemeFromStorage(): "light" | "dark" {
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem("ollie:theme");
  } catch {
    // ignore storage restrictions
  }
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  if (saved === "dark") return "dark";
  if (saved === "light") return "light";
  return prefersDark ? "dark" : "light";
}

export const ComputerHudWindow: React.FC = () => {
  const [locale, setLocale] = useState<Locale>(readInitialLocale);
  const [status, setStatus] = useState<ComputerControlStatus | null>(null);
  const [stopping, setStopping] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isMac = isMacPlatform();
  const t = useMemo(() => createTranslator(locale), [locale]);

  // Apply transparent HUD root attributes and keep theme synced
  useEffect(() => {
    const html = document.documentElement;
    html.dataset.hud = "computer";
    html.lang = locale;

    const applyTheme = () => {
      html.dataset.theme = resolveThemeFromStorage();
    };
    applyTheme();

    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === "ollie:theme") applyTheme();
      if (
        ev.key === "ollie:locale" &&
        (ev.newValue === "zh-CN" || ev.newValue === "en-US")
      ) {
        setLocale(ev.newValue);
      }
    };
    mq?.addEventListener("change", applyTheme);
    window.addEventListener("storage", onStorage);
    return () => {
      delete html.dataset.hud;
      mq?.removeEventListener("change", applyTheme);
      window.removeEventListener("storage", onStorage);
    };
  }, [locale]);

  // Fetch initial control status and subscribe to live engine events
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void cmd
      .getComputerControlStatus()
      .then((initial) => {
        if (!disposed) setStatus(initial);
      })
      .catch(() => {});

    void cmd
      .subscribeEngineEvents((event) => {
        if (disposed) return;
        if (event.type === "computer_control_changed") {
          setStatus(event.status);
          if (!event.status.active) setStopping(false);
        } else if (event.type === "settings_updated") {
          setLocale(event.settings.locale);
          const nextTheme = event.settings.theme;
          const prefersDark =
            window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
          document.documentElement.dataset.theme =
            nextTheme === "system"
              ? prefersDark
                ? "dark"
                : "light"
              : nextTheme;
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await cmd.emergencyStopComputer();
      try {
        const refreshed = await cmd.getComputerControlStatus();
        if (mountedRef.current) setStatus(refreshed);
      } catch {
        // ignore status refresh error
      }
    } catch {
      // ignore stop error
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  };

  const active = Boolean(status?.active);
  const targetLabel =
    status?.targetApp ||
    status?.targetWindowTitle ||
    t("computerDesktopFallback");
  const shortcutRaw =
    status?.emergencyStopShortcut || defaultEmergencyStopShortcut();
  const shortcutFormatted = formatComputerShortcut(shortcutRaw, isMac);
  const titleText = active
    ? t("computerHudControlling", { target: targetLabel })
    : t("computerHudIdle");

  return (
    <div className="computer-hud-viewport">
      <div
        className={`computer-hud-pill${active ? " is-active" : " is-idle"}`}
        role="status"
        aria-live="polite"
        title={status?.targetWindowTitle || titleText}
      >
        <span
          className={`computer-hud-dot${active ? " is-pulsing" : ""}`}
          aria-hidden="true"
        />

        <span className="computer-hud-text">{titleText}</span>

        {active && (status?.queuedCount ?? 0) > 0 && (
          <span className="computer-hud-queued mono">
            {t("computerHudQueued", { count: status!.queuedCount })}
          </span>
        )}

        <kbd className="computer-hud-kbd" title={shortcutRaw}>
          {shortcutFormatted}
        </kbd>

        <button
          type="button"
          className="computer-hud-stop"
          disabled={stopping}
          onClick={() => void handleStop()}
        >
          <Square size={9.5} fill="currentColor" />
          <span>{stopping ? t("computerHudStopping") : t("computerHudStop")}</span>
        </button>
      </div>
    </div>
  );
};

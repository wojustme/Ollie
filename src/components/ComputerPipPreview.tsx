import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ChevronDown, ChevronUp, Monitor, Square, X, ZoomIn } from "lucide-react";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import {
  defaultEmergencyStopShortcut,
  formatComputerShortcut,
  getScreenshotFileName,
  isMacPlatform,
} from "../ipc/computer";
import { pushToast, useStoreSelector } from "../ipc/store";

export const ComputerPipPreview: React.FC<{ threadId: string }> = ({ threadId }) => {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const status = useStoreSelector((s) => s.computerControlStatus);

  const [collapsed, setCollapsed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [imgSrc, setImgSrc] = useState<string | null>(null);

  const screenshotPath = status?.latestScreenshotPath ?? null;
  const active = !!status?.active;

  useEffect(() => {
    if (!active) {
      setStopping(false);
      setLightboxOpen(false);
      return;
    }
  }, [active]);

  useEffect(() => {
    if (!active || !screenshotPath) return;
    let cancelled = false;
    void cmd
      .readAttachmentDataUrl(screenshotPath)
      .then((dataUrl) => {
        if (!cancelled && dataUrl) setImgSrc(dataUrl);
      })
      .catch(() => {
        if (cancelled) return;
        try {
          setImgSrc(convertFileSrc(screenshotPath));
        } catch {
          // keep previous frame on transient read error
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, screenshotPath]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setLightboxOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxOpen]);

  if (!active || !status) return null;

  const isOtherThread = !!status.threadId && status.threadId !== threadId;
  const appLabel = status.targetApp?.trim() || (zh ? "桌面应用" : "Desktop App");
  const shortcutLabel = formatComputerShortcut(
    status.emergencyStopShortcut || defaultEmergencyStopShortcut(),
    isMacPlatform()
  );

  const handleStop = () => {
    if (stopping) return;
    setStopping(true);
    void cmd
      .emergencyStopComputer()
      .catch((err) => {
        pushToast(String(err), "error");
        setStopping(false);
      });
  };

  return (
    <>
      <aside
        className={`computer-pip${collapsed ? " is-collapsed" : ""}`}
        aria-label={zh ? "后台电脑操作实时预览" : "Live desktop control preview"}
      >
        <div className="computer-pip-head">
          <span className="computer-pip-dot" aria-hidden="true" />
          <Monitor size={12.5} className="computer-pip-icon" aria-hidden="true" />
          <div className="computer-pip-title-wrap">
            <span className="computer-pip-app" title={appLabel}>
              {appLabel}
            </span>
            <span className="computer-pip-state">
              {isOtherThread
                ? zh
                  ? "其他会话操作中"
                  : "Other chat"
                : zh
                  ? "后台操作中"
                  : "Controlling"}
            </span>
          </div>
          <div className="computer-pip-actions">
            <button
              type="button"
              className="computer-pip-icon-btn"
              title={collapsed ? (zh ? "展开预览" : "Expand preview") : (zh ? "收起预览" : "Collapse preview")}
              onClick={() => setCollapsed((v) => !v)}
            >
              {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            </button>
            <button
              type="button"
              className="computer-pip-stop-btn"
              disabled={stopping}
              title={zh ? `停止操作 (${shortcutLabel})` : `Stop (${shortcutLabel})`}
              onClick={handleStop}
            >
              <Square size={9.5} fill="currentColor" />
              <span>{stopping ? (zh ? "停止中" : "Stopping") : (zh ? "停止" : "Stop")}</span>
            </button>
          </div>
        </div>

        {!collapsed && (
          <div className="computer-pip-body">
            {imgSrc ? (
              <button
                type="button"
                className="computer-pip-thumb-btn"
                onClick={() => setLightboxOpen(true)}
                aria-label={t("toolViewScreenshot")}
              >
                <img
                  src={imgSrc}
                  alt={screenshotPath ? getScreenshotFileName(screenshotPath) : appLabel}
                  className="computer-pip-img"
                />
                <span className="computer-pip-zoom-badge" aria-hidden="true">
                  <ZoomIn size={12} />
                </span>
              </button>
            ) : (
              <div className="computer-pip-placeholder">
                <Monitor size={16} />
                <span>{zh ? "等待首帧画面…" : "Waiting for first frame…"}</span>
              </div>
            )}
            <div className="computer-pip-foot">
              <span className="computer-pip-window" title={status.targetWindowTitle ?? ""}>
                {status.targetWindowTitle?.trim() || (zh ? "无需切屏，正在实时同步画面" : "Live background preview")}
              </span>
              <kbd className="computer-pip-kbd mono">{shortcutLabel}</kbd>
            </div>
          </div>
        )}
      </aside>

      {lightboxOpen &&
        imgSrc &&
        createPortal(
          <div
            className="attachment-lightbox"
            role="dialog"
            aria-modal="true"
            onClick={() => setLightboxOpen(false)}
          >
            <div className="attachment-lightbox-content" onClick={(e) => e.stopPropagation()}>
              <div className="attachment-lightbox-bar">
                <span className="attachment-lightbox-title mono">
                  {appLabel}
                  {status.targetWindowTitle ? ` · ${status.targetWindowTitle}` : ""}
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setLightboxOpen(false)}
                  aria-label={t("lightboxClose")}
                >
                  <X size={13} />
                </button>
              </div>
              <div className="attachment-lightbox-body">
                <img src={imgSrc} alt={appLabel} className="attachment-lightbox-img" />
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};

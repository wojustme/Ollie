import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  CheckCircle2,
  Flashlight,
  FlashlightOff,
  Image as ImageIcon,
  Link2,
  QrCode,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  decodeQrFromImageData,
  decodeQrFromImageFile,
  decodeQrWithBarcodeDetector,
  extractOlliePairingUri,
  hasNativeBarcodeDetector,
} from "./qrDecoder.ts";
import { isMobileTauriRuntime, scanQrNative } from "./transport.ts";

export interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  /** Called with a validated `ollie://pair?...#s=...` URI once scanned or pasted. */
  onScanned: (uri: string) => void;
  /** Optional header title (defaults to "扫码连接桌面"). */
  title?: string;
  /** Skip calling `scanQrNative()` again when the caller already attempted native scan. */
  skipNativeScan?: boolean;
  /** Optional initial fallback mode when opening after a native scan failure/denial. */
  initialMode?: "permission_denied" | "fallback_only" | "web_camera";
  /** Optional initial error message (e.g. from native scan permission denial or non-Ollie QR). */
  initialError?: string | null;
}

type ModalMode =
  | "idle"
  | "native_launching"
  | "permission_denied"
  | "web_camera"
  | "fallback_only";

interface TorchTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
}

interface TorchConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
}

const MODAL_KEYFRAMES_CSS = `
@keyframes ollie-qr-sweep {
  0% { transform: translateY(0); opacity: 0.35; }
  12% { opacity: 0.95; }
  88% { opacity: 0.95; }
  100% { transform: translateY(226px); opacity: 0.35; }
}
.ollie-qr-icon-btn:active,
.ollie-qr-action-btn:active {
  transform: scale(0.96);
}
`;

export const QrScannerModal: React.FC<QrScannerModalProps> = ({
  open,
  onClose,
  onScanned,
  title = "扫码连接桌面",
  skipNativeScan = false,
  initialMode,
  initialError = null,
}) => {
  const [mode, setMode] = useState<ModalMode>("idle");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lockedSuccess, setLockedSuccess] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [pasteExpanded, setPasteExpanded] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [decodingPhoto, setDecodingPhoto] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const deliverTimerRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  const cameraRunIdRef = useRef(0);
  const scanDeliveredRef = useRef(false);
  const lastInvalidHintAtRef = useRef(0);
  const onCloseRef = useRef(onClose);
  const onScannedRef = useRef(onScanned);
  onCloseRef.current = onClose;
  onScannedRef.current = onScanned;

  const stopCamera = useCallback(() => {
    cameraRunIdRef.current += 1;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (deliverTimerRef.current !== null) {
      window.clearTimeout(deliverTimerRef.current);
      deliverTimerRef.current = null;
    }
    const stream = streamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setTorchSupported(false);
    setTorchOn(false);
  }, []);

  const deliverScannedUri = useCallback(
    (uri: string) => {
      if (scanDeliveredRef.current) return;
      scanDeliveredRef.current = true;
      setLockedSuccess(true);
      setErrorMessage(null);
      setStatusMessage("已识别配对码，正在加密连接…");
      stopCamera();
      deliverTimerRef.current = window.setTimeout(() => {
        deliverTimerRef.current = null;
        if (!activeRef.current) return;
        onScannedRef.current(uri);
        onCloseRef.current();
      }, 160);
    },
    [stopCamera]
  );

  // Start WebView / browser live camera loop when entering `web_camera` mode.
  const startWebCamera = useCallback(async (fallbackHint?: string | null) => {
    const runId = ++cameraRunIdRef.current;
    const isStale = () =>
      !activeRef.current || cameraRunIdRef.current !== runId || scanDeliveredRef.current;

    setErrorMessage(null);
    setStatusMessage(null);
    setLockedSuccess(false);

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      if (isStale()) return;
      setMode("fallback_only");
      setErrorMessage(
        fallbackHint || "当前浏览器环境不支持实时摄像头预览，可拍照选图或粘贴配对 URI。"
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      if (isStale()) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }

      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === "function") {
        const caps = track.getCapabilities() as TorchTrackCapabilities;
        setTorchSupported(Boolean(caps.torch));
      }

      setMode("web_camera");
      const useBarcodeDetector = await hasNativeBarcodeDetector();

      if (isStale()) {
        for (const t of stream.getTracks()) t.stop();
        if (streamRef.current === stream) {
          streamRef.current = null;
        }
        return;
      }

      // Wait one animation frame for <video> to attach after state transition.
      const attachAndLoop = () => {
        if (isStale() || !streamRef.current) {
          rafRef.current = null;
          return;
        }
        const video = videoRef.current;
        if (!video) {
          rafRef.current = requestAnimationFrame(attachAndLoop);
          return;
        }
        video.srcObject = stream;
        void video.play().catch(() => {});

        let lastScanTime = 0;
        let busy = false;

        const tick = (now: number) => {
          if (isStale() || !streamRef.current) {
            rafRef.current = null;
            return;
          }
          rafRef.current = requestAnimationFrame(tick);

          if (busy || now - lastScanTime < 130) return;
          const v = videoRef.current;
          if (!v || v.readyState < 2 || v.videoWidth < 21 || v.videoHeight < 21) return;

          lastScanTime = now;
          busy = true;

          void (async () => {
            try {
              let raw: string | null = null;
              if (useBarcodeDetector) {
                raw = await decodeQrWithBarcodeDetector(v);
              }
              if (!raw && !isStale()) {
                let canvas = canvasRef.current;
                if (!canvas) {
                  canvas = document.createElement("canvas");
                  canvasRef.current = canvas;
                }
                const maxEdge = 640;
                const scale = Math.min(1, maxEdge / Math.max(v.videoWidth, v.videoHeight));
                const cw = Math.max(21, Math.round(v.videoWidth * scale));
                const ch = Math.max(21, Math.round(v.videoHeight * scale));
                if (canvas.width !== cw || canvas.height !== ch) {
                  canvas.width = cw;
                  canvas.height = ch;
                }
                const ctx = canvas.getContext("2d", { willReadFrequently: true });
                if (ctx) {
                  ctx.drawImage(v, 0, 0, cw, ch);
                  raw = decodeQrFromImageData(ctx.getImageData(0, 0, cw, ch));
                }
              }

              if (raw && !isStale()) {
                const pairingUri = extractOlliePairingUri(raw);
                if (pairingUri) {
                  deliverScannedUri(pairingUri);
                } else if (Date.now() - lastInvalidHintAtRef.current > 1400) {
                  lastInvalidHintAtRef.current = Date.now();
                  setStatusMessage("检测到非 Ollie 二维码，请对准桌面「设置 → 远程控制」配对码");
                }
              }
            } finally {
              busy = false;
            }
          })();
        };

        rafRef.current = requestAnimationFrame(tick);
      };

      rafRef.current = requestAnimationFrame(attachAndLoop);
    } catch (err) {
      if (isStale()) return;
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setMode("permission_denied");
        setErrorMessage("相机权限未开启，请允许访问摄像头，或改用拍照选图 / 手动粘贴 URI。");
      } else {
        setMode("fallback_only");
        setErrorMessage(
          fallbackHint || "未能启动实时摄像头预览，可直接拍照选图识别或粘贴配对 URI。"
        );
      }
    }
  }, [deliverScannedUri]);

  // Orchestrate native iOS AVFoundation scanner vs WebView fallback on open.
  useEffect(() => {
    if (!open) {
      activeRef.current = false;
      stopCamera();
      setMode("idle");
      setStatusMessage(null);
      setErrorMessage(null);
      setLockedSuccess(false);
      setPasteExpanded(false);
      setPasteValue("");
      scanDeliveredRef.current = false;
      return;
    }

    let cancelled = false;
    activeRef.current = true;
    scanDeliveredRef.current = false;
    setErrorMessage(null);
    setStatusMessage(null);
    setLockedSuccess(false);
    setPasteExpanded(false);

    if (skipNativeScan) {
      if (initialMode === "permission_denied" || initialMode === "fallback_only") {
        setMode(initialMode);
        setErrorMessage(initialError ?? null);
      } else {
        void startWebCamera(initialError);
      }
    } else if (isMobileTauriRuntime()) {
      setMode("native_launching");
      void scanQrNative()
        .then((outcome) => {
          if (cancelled || !activeRef.current) return;
          if (outcome.status === "scanned") {
            const validated = extractOlliePairingUri(outcome.uri);
            if (validated) {
              scanDeliveredRef.current = true;
              onScannedRef.current(validated);
              onCloseRef.current();
            } else {
              setMode("fallback_only");
              setErrorMessage(
                "该二维码不是 Ollie 桌面配对码，请扫描桌面「设置 → 远程控制」中的二维码。"
              );
            }
          } else if (outcome.status === "cancelled") {
            onCloseRef.current();
          } else if (outcome.status === "permission_denied") {
            setMode("permission_denied");
            setErrorMessage(outcome.message);
          } else {
            // Android Tauri or non-iOS host -> smoothly fall back to WebView live camera!
            void startWebCamera(outcome.message);
          }
        })
        .catch(() => {
          if (!cancelled && activeRef.current) {
            void startWebCamera(initialError);
          }
        });
    } else {
      void startWebCamera(initialError);
    }

    return () => {
      cancelled = true;
      activeRef.current = false;
      stopCamera();
    };
  }, [open, skipNativeScan, initialMode, initialError, startWebCamera, stopCamera]);

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as TorchConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handlePhotoPicked = async (files: FileList | null) => {
    const file = files?.item(0);
    if (!file) return;
    setDecodingPhoto(true);
    setErrorMessage(null);
    setStatusMessage("正在识别图片中的二维码…");
    try {
      const raw = await decodeQrFromImageFile(file);
      if (!raw) {
        setStatusMessage(null);
        setErrorMessage("未在图片中识别到清晰的二维码，请靠近正拍或改用手动粘贴 URI。");
        return;
      }
      const pairingUri = extractOlliePairingUri(raw);
      if (!pairingUri) {
        setStatusMessage(null);
        setErrorMessage("该二维码不是 Ollie 桌面配对码，请扫描桌面「设置 → 远程控制」中的二维码。");
        return;
      }
      deliverScannedUri(pairingUri);
    } catch {
      setStatusMessage(null);
      setErrorMessage("图片解析失败，请重新拍照或粘贴配对 URI。");
    } finally {
      setDecodingPhoto(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handlePasteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const pairingUri = extractOlliePairingUri(pasteValue);
    if (!pairingUri) {
      setErrorMessage("请输入完整的 ollie://pair?...#s=... 配对 URI。");
      return;
    }
    deliverScannedUri(pairingUri);
  };

  const handleClose = () => {
    stopCamera();
    onClose();
  };

  if (!open || mode === "idle" || mode === "native_launching") {
    return null;
  }

  const isLiveCamera = mode === "web_camera";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 220,
        display: "flex",
        flexDirection: "column",
        background: isLiveCamera ? "#05070b" : "rgba(7, 10, 16, 0.88)",
        backdropFilter: isLiveCamera ? undefined : "blur(18px)",
        WebkitBackdropFilter: isLiveCamera ? undefined : "blur(18px)",
        color: "#f8fafc",
        overflow: "hidden",
      }}
    >
      <style>{MODAL_KEYFRAMES_CSS}</style>

      {/* Hidden photo/camera capture input for universal fallback */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        style={{ display: "none" }}
        onChange={(e) => void handlePhotoPicked(e.target.files)}
      />

      {/* Live WebView Camera Feed */}
      {isLiveCamera && (
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            background: "#000",
          }}
        />
      )}

      {/* Top Navigation Bar (Dynamic Island / Safe Area aware) */}
      <div
        style={{
          position: "relative",
          zIndex: 3,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: "calc(12px + env(safe-area-inset-top, 0px))",
          paddingLeft: "16px",
          paddingRight: "16px",
          paddingBottom: "12px",
          background: isLiveCamera
            ? "linear-gradient(180deg, rgba(5, 7, 11, 0.72) 0%, rgba(5, 7, 11, 0) 100%)"
            : "transparent",
        }}
      >
        <button
          type="button"
          className="ollie-qr-icon-btn"
          onClick={handleClose}
          aria-label="关闭扫码"
          style={{
            width: 44,
            height: 44,
            borderRadius: 22,
            border: "1px solid rgba(255,255,255,0.18)",
            background: "rgba(15, 23, 42, 0.66)",
            color: "#ffffff",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            WebkitTapHighlightColor: "transparent",
          }}
        >
          <X size={20} />
        </button>

        <div
          style={{
            fontSize: 17,
            fontWeight: 650,
            letterSpacing: "-0.01em",
            textShadow: "0 1px 6px rgba(0,0,0,0.45)",
          }}
        >
          {title}
        </div>

        {isLiveCamera && torchSupported ? (
          <button
            type="button"
            className="ollie-qr-icon-btn"
            onClick={() => void handleToggleTorch()}
            aria-label={torchOn ? "关闭手电筒" : "打开手电筒"}
            style={{
              width: 44,
              height: 44,
              borderRadius: 22,
              border: "1px solid rgba(255,255,255,0.18)",
              background: torchOn ? "#3b82f6" : "rgba(15, 23, 42, 0.66)",
              color: "#ffffff",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              WebkitTapHighlightColor: "transparent",
            }}
          >
            {torchOn ? <Flashlight size={19} /> : <FlashlightOff size={19} />}
          </button>
        ) : (
          <div style={{ width: 44, height: 44 }} aria-hidden="true" />
        )}
      </div>

      {/* Main Content Area */}
      {isLiveCamera ? (
        <div
          style={{
            position: "relative",
            zIndex: 2,
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "0 24px",
            pointerEvents: "none",
          }}
        >
          {/* Centered Reticle */}
          <div
            style={{
              position: "relative",
              width: 256,
              height: 256,
              borderRadius: 20,
              boxShadow: "0 0 0 9999px rgba(5, 7, 11, 0.56)",
              border: lockedSuccess
                ? "2px solid #22c55e"
                : "1px solid rgba(255, 255, 255, 0.24)",
            }}
          >
            {/* 4 Corner Brackets */}
            {(
              [
                { top: -2, left: -2, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 20 },
                { top: -2, right: -2, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 20 },
                { bottom: -2, left: -2, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 20 },
                { bottom: -2, right: -2, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 20 },
              ] as React.CSSProperties[]
            ).map((corner, idx) => (
              <span
                key={idx}
                aria-hidden="true"
                style={{
                  position: "absolute",
                  width: 30,
                  height: 30,
                  borderStyle: "solid",
                  borderWidth: 0,
                  borderColor: lockedSuccess ? "#22c55e" : "#3b82f6",
                  ...corner,
                }}
              />
            ))}

            {/* Animated Laser Sweep */}
            {!lockedSuccess && (
              <div
                aria-hidden="true"
                style={{
                  position: "absolute",
                  top: 14,
                  left: 14,
                  right: 14,
                  height: 2.5,
                  borderRadius: 999,
                  background:
                    "linear-gradient(90deg, rgba(59,130,246,0) 0%, rgba(96,165,250,0.95) 50%, rgba(59,130,246,0) 100%)",
                  animation: "ollie-qr-sweep 2.1s ease-in-out infinite alternate",
                }}
              />
            )}
          </div>

          <p
            style={{
              marginTop: 22,
              marginBottom: 0,
              fontSize: 14,
              fontWeight: 500,
              lineHeight: 1.45,
              textAlign: "center",
              color: "rgba(248, 250, 252, 0.92)",
              textShadow: "0 1px 6px rgba(0, 0, 0, 0.65)",
            }}
          >
            对准桌面 Ollie「设置 → 远程控制」中的配对二维码
          </p>

          {(statusMessage || errorMessage) && (
            <div
              role="status"
              style={{
                marginTop: 12,
                padding: "8px 14px",
                borderRadius: 999,
                background: lockedSuccess
                  ? "rgba(22, 163, 74, 0.92)"
                  : errorMessage
                    ? "rgba(220, 38, 38, 0.88)"
                    : "rgba(15, 23, 42, 0.82)",
                border: "1px solid rgba(255, 255, 255, 0.16)",
                fontSize: 13,
                fontWeight: 500,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                maxWidth: 320,
                textAlign: "center",
              }}
            >
              {lockedSuccess && <CheckCircle2 size={15} />}
              <span>{errorMessage ?? statusMessage}</span>
            </div>
          )}
        </div>
      ) : (
        /* Permission Denied or Camera-Unavailable Fallback Card */
        <div
          style={{
            position: "relative",
            zIndex: 2,
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px 20px",
            overflowY: "auto",
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: 360,
              borderRadius: 20,
              padding: "22px 20px",
              background: "var(--bg-surface, #151a24)",
              color: "var(--ink-primary, #f8fafc)",
              border: "1px solid var(--border-default, rgba(255,255,255,0.12))",
              boxShadow: "0 20px 44px rgba(0, 0, 0, 0.35)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  background:
                    mode === "permission_denied"
                      ? "var(--status-warn-soft, rgba(245, 158, 11, 0.16))"
                      : "var(--accent-soft, rgba(59, 130, 246, 0.16))",
                  color:
                    mode === "permission_denied"
                      ? "var(--status-warn, #f59e0b)"
                      : "var(--accent, #3b82f6)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                {mode === "permission_denied" ? <ShieldAlert size={22} /> : <QrCode size={22} />}
              </div>
              <div>
                <div style={{ fontSize: 16, fontWeight: 680 }}>
                  {mode === "permission_denied" ? "需要相机权限" : "选择扫码替代方式"}
                </div>
                <div
                  style={{
                    fontSize: 13,
                    color: "var(--ink-secondary, #94a3b8)",
                    marginTop: 2,
                    lineHeight: 1.4,
                  }}
                >
                  {errorMessage ??
                    "可拍照或从相册选择二维码图片识别，也可以直接粘贴桌面配对 URI。"}
                </div>
              </div>
            </div>

            {statusMessage && (
              <div
                style={{
                  fontSize: 13,
                  padding: "8px 12px",
                  borderRadius: 10,
                  background: "var(--accent-soft, rgba(59,130,246,0.14))",
                  color: "var(--accent, #3b82f6)",
                }}
              >
                {statusMessage}
              </div>
            )}

            <button
              type="button"
              className="ollie-qr-action-btn"
              disabled={decodingPhoto}
              onClick={() => fileInputRef.current?.click()}
              style={{
                width: "100%",
                minHeight: 46,
                borderRadius: 12,
                border: "none",
                background: "var(--accent-solid, #2563eb)",
                color: "#ffffff",
                fontSize: 15,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                cursor: "pointer",
                WebkitTapHighlightColor: "transparent",
              }}
            >
              <Camera size={18} />
              <span>{decodingPhoto ? "正在识别二维码…" : "拍照 / 从相册识别二维码"}</span>
            </button>

            <form onSubmit={handlePasteSubmit} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <label
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--ink-secondary, #94a3b8)",
                }}
              >
                或手动粘贴配对 URI
              </label>
              <input
                type="text"
                value={pasteValue}
                onChange={(e) => setPasteValue(e.target.value)}
                placeholder="ollie://pair?v=1&id=...#s=..."
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  minHeight: 44,
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid var(--border-default, rgba(148,163,184,0.35))",
                  background: "var(--bg-canvas, #0f141d)",
                  color: "var(--ink-primary, #f8fafc)",
                  fontSize: 16,
                  fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, monospace)",
                }}
              />
              <button
                type="submit"
                className="ollie-qr-action-btn"
                disabled={!pasteValue.trim()}
                style={{
                  width: "100%",
                  minHeight: 44,
                  borderRadius: 12,
                  border: "1px solid var(--border-default, rgba(148,163,184,0.3))",
                  background: "var(--bg-elevated, #1e2433)",
                  color: "var(--ink-primary, #f8fafc)",
                  fontSize: 15,
                  fontWeight: 600,
                  cursor: pasteValue.trim() ? "pointer" : "not-allowed",
                  opacity: pasteValue.trim() ? 1 : 0.55,
                  WebkitTapHighlightColor: "transparent",
                }}
              >
                使用 URI 连接桌面
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Bottom Action Bar in Live Camera Mode (Photo Pick & Manual Paste) */}
      {isLiveCamera && (
        <div
          style={{
            position: "relative",
            zIndex: 3,
            paddingTop: 12,
            paddingLeft: 16,
            paddingRight: 16,
            paddingBottom: "calc(16px + env(safe-area-inset-bottom, 0px))",
            background: "linear-gradient(0deg, rgba(5, 7, 11, 0.88) 0%, rgba(5, 7, 11, 0) 100%)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          {pasteExpanded && (
            <form
              onSubmit={handlePasteSubmit}
              style={{
                display: "flex",
                gap: 8,
                background: "rgba(15, 23, 42, 0.86)",
                border: "1px solid rgba(255,255,255,0.16)",
                borderRadius: 14,
                padding: 8,
              }}
            >
              <input
                type="text"
                value={pasteValue}
                onChange={(e) => setPasteValue(e.target.value)}
                placeholder="粘贴 ollie://pair?...#s=..."
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                style={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 40,
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: "1px solid rgba(255,255,255,0.16)",
                  background: "rgba(2, 6, 23, 0.72)",
                  color: "#f8fafc",
                  fontSize: 16,
                  fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, monospace)",
                }}
              />
              <button
                type="submit"
                className="ollie-qr-action-btn"
                disabled={!pasteValue.trim()}
                style={{
                  minHeight: 40,
                  padding: "0 14px",
                  borderRadius: 8,
                  border: "none",
                  background: "#2563eb",
                  color: "#ffffff",
                  fontSize: 14,
                  fontWeight: 600,
                  cursor: pasteValue.trim() ? "pointer" : "not-allowed",
                  opacity: pasteValue.trim() ? 1 : 0.55,
                }}
              >
                连接
              </button>
            </form>
          )}

          <div style={{ display: "flex", gap: 10 }}>
            <button
              type="button"
              className="ollie-qr-action-btn"
              disabled={decodingPhoto}
              onClick={() => fileInputRef.current?.click()}
              style={{
                flex: 1,
                minHeight: 46,
                borderRadius: 14,
                border: "1px solid rgba(255,255,255,0.18)",
                background: "rgba(15, 23, 42, 0.72)",
                color: "#f8fafc",
                fontSize: 14,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 7,
                cursor: "pointer",
                WebkitTapHighlightColor: "transparent",
              }}
            >
              <ImageIcon size={17} />
              <span>{decodingPhoto ? "识别中…" : "相册 / 拍照"}</span>
            </button>

            <button
              type="button"
              className="ollie-qr-action-btn"
              onClick={() => setPasteExpanded((v) => !v)}
              style={{
                flex: 1,
                minHeight: 46,
                borderRadius: 14,
                border: "1px solid rgba(255,255,255,0.18)",
                background: pasteExpanded ? "rgba(37, 99, 235, 0.85)" : "rgba(15, 23, 42, 0.72)",
                color: "#f8fafc",
                fontSize: 14,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 7,
                cursor: "pointer",
                WebkitTapHighlightColor: "transparent",
              }}
            >
              <Link2 size={17} />
              <span>粘贴 URI</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

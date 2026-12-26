import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileAudio, FolderOpen, Image, Paperclip, X, ZoomIn } from "lucide-react";
import { useI18n } from "../i18n";
import * as cmd from "../ipc/commands";
import { pushToast } from "../ipc/store";
import type { AttachmentRef } from "../ipc/types";

const MAX_THUMB_CACHE = 48;
const thumbCache = new Map<string, string | null>();
const inflightThumbs = new Map<string, Promise<string | null>>();

function getCachedThumb(path: string): string | null | undefined {
  if (!thumbCache.has(path)) return undefined;
  const val = thumbCache.get(path)!;
  thumbCache.delete(path);
  thumbCache.set(path, val);
  return val;
}

function setCachedThumb(path: string, value: string | null) {
  thumbCache.delete(path);
  thumbCache.set(path, value);
  while (thumbCache.size > MAX_THUMB_CACHE) {
    const oldest = thumbCache.keys().next().value;
    if (oldest !== undefined) thumbCache.delete(oldest);
    else break;
  }
}

function fetchThumbUrl(path: string): Promise<string | null> {
  const cached = getCachedThumb(path);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = inflightThumbs.get(path);
  if (existing) return existing;
  const promise = cmd
    .readAttachmentDataUrl(path)
    .then((url) => {
      setCachedThumb(path, url);
      return url;
    })
    .catch(() => {
      setCachedThumb(path, null);
      return null;
    })
    .finally(() => {
      inflightThumbs.delete(path);
    });
  inflightThumbs.set(path, promise);
  return promise;
}

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function ImageAttachmentThumb({
  file,
  hint,
  byPath,
  onOpen,
  onRemove,
}: {
  file: AttachmentRef;
  hint: string | null;
  byPath: boolean;
  onOpen: (src: string) => void;
  onRemove?: (file: AttachmentRef) => void;
}) {
  const { t } = useI18n();
  const [src, setSrc] = useState<string | null>(() => getCachedThumb(file.path) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    const cached = getCachedThumb(file.path);
    if (cached !== undefined) {
      setSrc(cached);
      return;
    }
    void fetchThumbUrl(file.path).then((url) => {
      if (live) setSrc(url);
    });
    return () => {
      live = false;
    };
  }, [file.path]);

  if (!src || failed) {
    return (
      <span
        className="attachment-chip"
        title={[file.name, file.mimeType, hint].filter(Boolean).join(" · ")}
      >
        <Image size={13} aria-hidden />
        <span>{t("imageAttachment")}</span>
        <span className="attachment-name">{file.name}</span>
        <span className="mono">{fileSize(file.sizeBytes)}</span>
        {byPath && hint && <span className="attachment-note">{hint}</span>}
        {onRemove && (
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label={t("removeAttachment", { name: file.name })}
            onClick={() => onRemove(file)}
          >
            <X size={11} />
          </button>
        )}
      </span>
    );
  }

  return (
    <div
      className="attachment-thumb-card"
      title={[file.name, fileSize(file.sizeBytes), hint].filter(Boolean).join(" · ")}
    >
      <button
        type="button"
        className="attachment-thumb-preview-btn"
        onClick={() => onOpen(src)}
        aria-label={file.name}
      >
        <img
          src={src}
          alt={file.name}
          className="attachment-thumb-img"
          onError={() => setFailed(true)}
        />
        <span className="attachment-thumb-zoom" aria-hidden="true">
          <ZoomIn size={13} />
        </span>
      </button>
      <div className="attachment-thumb-meta">
        <span className="attachment-name">{file.name}</span>
        <span className="mono attachment-thumb-size">{fileSize(file.sizeBytes)}</span>
      </div>
      {onRemove && (
        <button
          type="button"
          className="icon-btn icon-btn-sm attachment-thumb-remove"
          aria-label={t("removeAttachment", { name: file.name })}
          onClick={() => onRemove(file)}
        >
          <X size={11} />
        </button>
      )}
    </div>
  );
}

export function AttachmentList({
  files,
  agentId,
  onRemove,
}: {
  files: AttachmentRef[];
  agentId: string;
  onRemove?: (file: AttachmentRef) => void;
}) {
  const { t } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  const previousCount = useRef(files.length);
  const [lightbox, setLightbox] = useState<{ file: AttachmentRef; src: string } | null>(null);

  useLayoutEffect(() => {
    if (onRemove && row.current && files.length > previousCount.current) {
      row.current.scrollTop = row.current.scrollHeight;
    }
    previousCount.current = files.length;
  }, [files.length, onRemove]);

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setLightbox(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightbox]);

  if (!files.length) return null;

  return (
    <>
      <div ref={row} className="attachment-row">
        {files.map((file) => {
          const image = file.mimeType.startsWith("image/") && file.mimeType !== "image/svg+xml";
          const audio = file.mimeType.startsWith("audio/");
          const Icon = image ? Image : audio ? FileAudio : Paperclip;
          const native = agentId === "codex" || agentId === "antigravity";
          const media = image || audio;
          const byPath =
            native &&
            ((agentId === "codex" && audio) ||
              (!media &&
                (file.sizeBytes > 64 * 1024 ||
                  ["application/pdf", "application/zip", "application/octet-stream"].includes(
                    file.mimeType
                  ))));
          const typeLabel = image ? t("imageAttachment") : audio ? t("audioAttachment") : "";
          const hint = byPath ? t("mediaViaPath") : media && native ? t("mediaByCapability") : null;

          if (image) {
            return (
              <ImageAttachmentThumb
                key={file.attachmentId}
                file={file}
                hint={hint}
                byPath={byPath}
                onOpen={(src) => setLightbox({ file, src })}
                onRemove={onRemove}
              />
            );
          }

          return (
            <span
              key={file.attachmentId}
              className="attachment-chip"
              title={[file.name, file.mimeType, hint].filter(Boolean).join(" · ")}
            >
              <Icon size={13} aria-hidden />
              {typeLabel && <span>{typeLabel}</span>}
              <span className="attachment-name">{file.name}</span>
              <span className="mono">{fileSize(file.sizeBytes)}</span>
              {byPath && hint && <span className="attachment-note">{hint}</span>}
              {onRemove && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label={t("removeAttachment", { name: file.name })}
                  onClick={() => onRemove(file)}
                >
                  <X size={11} />
                </button>
              )}
            </span>
          );
        })}
      </div>

      {lightbox &&
        createPortal(
          <div
            className="lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={lightbox.file.name}
            onMouseDown={(ev) => {
              if (ev.target === ev.currentTarget) setLightbox(null);
            }}
          >
            <div className="lightbox-frame">
              <div className="lightbox-header">
                <div className="lightbox-title">
                  <span className="attachment-name">{lightbox.file.name}</span>
                  <span className="mono lightbox-size">{fileSize(lightbox.file.sizeBytes)}</span>
                </div>
                <div className="lightbox-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void cmd.revealInFileManager(lightbox.file.path).catch((err) => {
                        pushToast(String(err), "error");
                      });
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>{t("lightboxReveal")}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t("lightboxClose")}
                    onClick={() => setLightbox(null)}
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>
              <div className="lightbox-stage">
                <img
                  src={lightbox.src}
                  alt={lightbox.file.name}
                  className="lightbox-image"
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

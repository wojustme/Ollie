import { useLayoutEffect, useRef } from "react";
import { FileAudio, Image, Paperclip, X } from "lucide-react";
import { useI18n } from "../i18n";
import type { AttachmentRef } from "../ipc/types";

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function AttachmentList({
  files, agentId, onRemove,
}: {
  files: AttachmentRef[];
  agentId: string;
  onRemove?: (file: AttachmentRef) => void;
}) {
  const { t } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  const previousCount = useRef(files.length);
  useLayoutEffect(() => {
    if (onRemove && row.current && files.length > previousCount.current) {
      row.current.scrollTop = row.current.scrollHeight;
    }
    previousCount.current = files.length;
  }, [files.length, onRemove]);
  if (!files.length) return null;
  return (
    <div ref={row} className="attachment-row">
      {files.map((file) => {
        // SVG is sent as source text. Avoid advertising visual input for it.
        const image = file.mimeType.startsWith("image/") && file.mimeType !== "image/svg+xml";
        const audio = file.mimeType.startsWith("audio/");
        const Icon = image ? Image : audio ? FileAudio : Paperclip;
        const native = agentId === "codex" || agentId === "antigravity";
        const media = image || audio;
        // Keep known path-only cases visible in history, too. Dynamic capability
        // and content-dependent fallbacks are reported by the runtime.
        const byPath = native && ((agentId === "codex" && audio)
          || (!media && (file.sizeBytes > 64 * 1024
            || ["application/pdf", "application/zip", "application/octet-stream"].includes(file.mimeType))));
        const typeLabel = image ? t("imageAttachment") : audio ? t("audioAttachment") : "";
        const hint = byPath ? t("mediaViaPath") : media && native ? t("mediaByCapability") : null;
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
  );
}

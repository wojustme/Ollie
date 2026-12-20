/**
 * @file 多模态附件展示组件：输入框草稿预览条（`DraftAttachmentList`）与用户气泡附件列表（`TurnAttachmentList`）。
 *
 * 与 `ollied` 内容寻址存储（`/v2/blobs/:sha256`）的契约：
 * - 上传完成的附件通过 `buildBlobUrl` 构造鉴权下载链接（携带 `mime` 与可选 `token` 查询参数），
 *   使 `<img>` 与 `<a>` 在启用 Bearer Token 的 Tauri Sidecar 模式下也能直接加载缩略图；
 * - 草稿态支持本地 Object URL 即时预览、不确定/确定上传进度条、失败原地重试与单条移除。
 */
import type { TurnAttachmentRef } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import { FileTextIcon, ImageIcon, RotateCcwIcon, XIcon } from "../icons/Icons.tsx";

export type DraftAttachmentStatus = "uploading" | "ready" | "error";

export interface DraftAttachmentItem {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
  status: DraftAttachmentStatus;
  /** 本地预览 URL（Object URL / Data URL），在远端上传完成前提供零延迟缩略图 */
  previewUrl?: string | null | undefined;
  /** 上传成功后由 `POST /v2/blobs` 返回的 SHA-256 摘要 */
  blobSha256?: string | null | undefined;
  /** 可选上传百分比（0..100），为空时展示流式不确定进度条 */
  progress?: number | null | undefined;
  errorMessage?: string | null | undefined;
}

export interface DraftAttachmentListProps {
  items: readonly DraftAttachmentItem[];
  httpBaseUrl?: string | undefined;
  authToken?: string | null | undefined;
  disabled?: boolean | undefined;
  onRemove(id: string): void;
  onRetry?: ((id: string) => void) | undefined;
}

export interface TurnAttachmentListProps {
  attachments?: readonly TurnAttachmentRef[] | null | undefined;
  httpBaseUrl?: string | undefined;
  authToken?: string | null | undefined;
  className?: string | undefined;
}

/** 构造 `GET /v2/blobs/:sha256` 访问地址，附带 `mime` 响应类型提示与可选 Sidecar `token` */
export function buildBlobUrl(
  httpBaseUrl: string,
  blobSha256: string,
  mime?: string,
  authToken?: string | null,
): string {
  const base = httpBaseUrl.replace(/\/$/, "");
  const params = new URLSearchParams();
  if (mime) params.set("mime", mime);
  if (authToken) params.set("token", authToken);
  const query = params.toString();
  return `${base}/v2/blobs/${encodeURIComponent(blobSha256)}${query ? `?${query}` : ""}`;
}

/** 将字节数格式化为易读体积文案（B / KB / MB） */
export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function isImageMime(mime: string): boolean {
  return mime.toLowerCase().startsWith("image/");
}

/** 输入框上方的待发送附件条，支持图片缩略图、进度条、错误重试与移除 */
export function DraftAttachmentList({
  items,
  httpBaseUrl = "",
  authToken = null,
  disabled = false,
  onRemove,
  onRetry,
}: DraftAttachmentListProps) {
  const { t } = useI18n();
  if (items.length === 0) return null;

  return (
    <div className="draft-attachment-strip" role="list" aria-label={t("attachments.pendingAria")}>
      {items.map((item) => {
        const isImg = isImageMime(item.mime);
        const thumbSrc =
          item.previewUrl ||
          (isImg && item.blobSha256
            ? buildBlobUrl(httpBaseUrl, item.blobSha256, item.mime, authToken)
            : null);

        const progressPct =
          typeof item.progress === "number" && Number.isFinite(item.progress)
            ? Math.max(0, Math.min(100, Math.round(item.progress)))
            : null;

        return (
          <div
            key={item.id}
            role="listitem"
            className="draft-attachment-item"
            data-status={item.status}
          >
            <div className="draft-attachment-thumb" aria-hidden="true">
              {thumbSrc ? (
                <img src={thumbSrc} alt="" />
              ) : isImg ? (
                <ImageIcon size={16} />
              ) : (
                <FileTextIcon size={16} />
              )}
            </div>

            <div className="draft-attachment-copy">
              <span className="draft-attachment-name" title={item.name}>
                {item.name}
              </span>
              <span className="draft-attachment-meta">
                {item.status === "uploading"
                  ? progressPct !== null
                    ? t("attachments.uploadingPct", { pct: progressPct })
                    : t("attachments.uploading")
                  : item.status === "error"
                    ? item.errorMessage || t("attachments.uploadFailed")
                    : formatAttachmentSize(item.sizeBytes)}
              </span>
            </div>

            <div className="draft-attachment-actions">
              {item.status === "error" && onRetry && (
                <button
                  type="button"
                  className="draft-attachment-action-btn"
                  disabled={disabled}
                  title={`Retry uploading ${item.name}`}
                  aria-label={`Retry uploading ${item.name}`}
                  onClick={() => onRetry(item.id)}
                >
                  <RotateCcwIcon size={12} />
                </button>
              )}
              <button
                type="button"
                className="draft-attachment-action-btn"
                disabled={disabled}
                title={`Remove ${item.name}`}
                aria-label={`Remove ${item.name}`}
                onClick={() => onRemove(item.id)}
              >
                <XIcon size={12} />
              </button>
            </div>

            {item.status === "uploading" && (
              <span className="draft-attachment-progress" aria-hidden="true">
                <i
                  style={
                    progressPct !== null
                      ? { width: `${progressPct}%`, animation: "none" }
                      : undefined
                  }
                />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 用户消息气泡内的已提交附件列表：图片渲染缩略图卡片，普通文件渲染可下载胶囊 */
export function TurnAttachmentList({
  attachments,
  httpBaseUrl = "",
  authToken = null,
  className,
}: TurnAttachmentListProps) {
  if (!attachments || attachments.length === 0) return null;

  const classes = ["turn-attachment-list", className].filter(Boolean).join(" ");

  return (
    <div className={classes} role="list" aria-label="Turn attachments">
      {attachments.map((att, idx) => {
        const url = buildBlobUrl(httpBaseUrl, att.blobSha256, att.mime, authToken);
        const isImg = isImageMime(att.mime);
        const key = `${att.blobSha256}-${att.name}-${idx}`;

        if (isImg) {
          return (
            <a
              key={key}
              role="listitem"
              className="turn-attachment-image-card"
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              title={`${att.name} (${formatAttachmentSize(att.sizeBytes)})`}
            >
              <img src={url} alt={att.name} loading="lazy" />
              <span className="turn-attachment-image-caption">
                <ImageIcon size={11} />
                <span>{att.name}</span>
              </span>
            </a>
          );
        }

        return (
          <a
            key={key}
            role="listitem"
            className="turn-attachment-file-chip"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            download={att.name}
            title={`${att.name} (${formatAttachmentSize(att.sizeBytes)})`}
          >
            <FileTextIcon size={13} />
            <span className="turn-attachment-file-name">{att.name}</span>
            <span className="turn-attachment-file-size">
              {formatAttachmentSize(att.sizeBytes)}
            </span>
          </a>
        );
      })}
    </div>
  );
}

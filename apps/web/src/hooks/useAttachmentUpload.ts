/**
 * 附件与图片上传状态机 Hook（`/v2/blobs` 内容寻址存储）。
 *
 * 职责：
 * 1. 统一承接三种前端附件入口：工具栏曲别针选择、编辑器剪贴板粘贴、输入框容器拖拽释放；
 * 2. 将原始二进制流携带 `Content-Type`、`X-Ollie-Filename` 及可选 `Authorization: Bearer` 上传至 `POST /v2/blobs`；
 * 3. 管理草稿态附件列表（uploading / ready / error）、单文件失败重试与本地图片预览 ObjectURL 生命周期回收；
 * 4. 提供「乐观清空 -> 提交成功释放 / 提交失败回滚」快照接口，确保 RPC 异常时不丢失用户已上传附件。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import type { TurnAttachmentRef } from "@ollie/contracts";
import type { DraftAttachmentItem } from "../components/index.ts";
import { randomId } from "../workbench/helpers.ts";

export interface UseAttachmentUploadOptions {
  /** 守护进程 HTTP 根地址（为空时自动降级为同源相对路径 `/v2/blobs`）。 */
  httpBaseUrl: string;
  /** 可选鉴权 Bearer Token。 */
  authToken: string | null;
}

export interface ComposerDragHandlers {
  onDragEnter: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
}

export interface UseAttachmentUploadResult {
  /** 当前输入框上方的全部草稿附件（含上传中与失败项）。 */
  draftAttachments: DraftAttachmentItem[];
  /** 已成功落盘 `/v2/blobs`、可直接随 `turn.submit` 提交的附件引用列表。 */
  readyAttachments: TurnAttachmentRef[];
  /** 是否存在尚未上传完成的附件（用于提交按钮防提前触发）。 */
  hasUploadingAttachments: boolean;
  /** 文件是否正悬停在输入框拖拽区域上方。 */
  isDragOverComposer: boolean;
  /** 隐藏 `<input type="file" multiple />` 引用，供曲别针按钮触发。 */
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  /** 统一文件入队并并行启动上传。 */
  handleAttachFiles: (files: File[]) => void;
  /** `<input type="file">` 变更事件处理。 */
  handleFileInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  /** 移除单个草稿附件并回收对应预览 URL。 */
  handleRemoveDraftAttachment: (id: string) => void;
  /** 重试单个上传失败的草稿附件。 */
  handleRetryDraftAttachment: (id: string) => void;
  /** 绑定到 `.composer-shell` 的拖拽事件集合。 */
  dragHandlers: ComposerDragHandlers;
  /** 乐观清空草稿列表并返回快照，供 RPC 提交后决定释放或恢复。 */
  clearForSubmit: () => DraftAttachmentItem[];
  /** RPC 提交成功后彻底回收快照中的预览 ObjectURL 与原始 File 引用。 */
  disposeSubmittedSnapshot: (snapshot: readonly DraftAttachmentItem[]) => void;
  /** RPC 提交失败后恢复之前清空的草稿列表。 */
  restoreSnapshot: (snapshot: DraftAttachmentItem[]) => void;
}

export function useAttachmentUpload({
  httpBaseUrl,
  authToken,
}: UseAttachmentUploadOptions): UseAttachmentUploadResult {
  const [draftAttachments, setDraftAttachments] = useState<DraftAttachmentItem[]>([]);
  const [isDragOverComposer, setIsDragOverComposer] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const draftFilesRef = useRef<Map<string, File>>(new Map());
  const draftAttachmentsRef = useRef<DraftAttachmentItem[]>([]);
  /** 嵌套子元素拖拽计数器：避免鼠标经过内部节点时误触发 `dragleave` 闪烁。 */
  const dragDepthRef = useRef(0);

  draftAttachmentsRef.current = draftAttachments;

  // 组件卸载时释放所有尚未撤销的本地图片预览 ObjectURL，防止内存泄漏
  useEffect(() => {
    return () => {
      for (const item of draftAttachmentsRef.current) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      draftFilesRef.current.clear();
    };
  }, []);

  const uploadDraftAttachment = useCallback(
    async (id: string, file: File) => {
      setDraftAttachments((prev) =>
        prev.map((item) =>
          item.id === id
            ? { ...item, status: "uploading", progress: null, errorMessage: null }
            : item,
        ),
      );

      const base = httpBaseUrl.replace(/\/$/, "");
      const endpoint = `${base}/v2/blobs`;
      const headers: Record<string, string> = {
        "Content-Type": file.type || "application/octet-stream",
        "X-Ollie-Filename": encodeURIComponent(file.name || "attachment"),
      };
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }

      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: file,
        });

        if (!response.ok) {
          let message = `Upload failed (${response.status})`;
          try {
            const errBody = (await response.json()) as { error?: string };
            if (errBody.error) message = errBody.error;
          } catch {
            // 非 JSON 错误体直接回退状态码文案
          }
          throw new Error(message);
        }

        const uploaded = (await response.json()) as {
          sha256: string;
          sizeBytes?: number;
          mime?: string;
          name?: string;
        };

        setDraftAttachments((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: "ready",
                  blobSha256: uploaded.sha256,
                  sizeBytes: uploaded.sizeBytes ?? file.size,
                  mime: uploaded.mime || file.type || "application/octet-stream",
                  progress: 100,
                  errorMessage: null,
                }
              : item,
          ),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : "Upload failed";
        setDraftAttachments((prev) =>
          prev.map((item) =>
            item.id === id
              ? { ...item, status: "error", progress: null, errorMessage: message }
              : item,
          ),
        );
      }
    },
    [authToken, httpBaseUrl],
  );

  const handleAttachFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const queued: { id: string; file: File; item: DraftAttachmentItem }[] = [];

      for (const file of files) {
        const id = randomId("att");
        const mime = file.type || "application/octet-stream";
        const previewUrl = mime.startsWith("image/") ? URL.createObjectURL(file) : null;
        const name =
          file.name ||
          (mime.startsWith("image/")
            ? `pasted-image.${mime.split("/")[1] || "png"}`
            : "attachment");

        draftFilesRef.current.set(id, file);
        queued.push({
          id,
          file,
          item: {
            id,
            name,
            mime,
            sizeBytes: file.size,
            status: "uploading",
            previewUrl,
          },
        });
      }

      setDraftAttachments((prev) => [...prev, ...queued.map((q) => q.item)]);
      for (const entry of queued) {
        void uploadDraftAttachment(entry.id, entry.file);
      }
    },
    [uploadDraftAttachment],
  );

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const fileList = event.target.files;
      if (fileList && fileList.length > 0) {
        handleAttachFiles(Array.from(fileList));
      }
      // 重置 value，确保连续两次选择同名文件也能正常触发 onChange
      event.target.value = "";
    },
    [handleAttachFiles],
  );

  const handleRemoveDraftAttachment = useCallback((id: string) => {
    setDraftAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
    draftFilesRef.current.delete(id);
  }, []);

  const handleRetryDraftAttachment = useCallback(
    (id: string) => {
      const file = draftFilesRef.current.get(id);
      if (!file) return;
      void uploadDraftAttachment(id, file);
    },
    [uploadDraftAttachment],
  );

  const onDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOverComposer(true);
  }, []);

  const onDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!isDragOverComposer) {
        setIsDragOverComposer(true);
      }
    },
    [isDragOverComposer],
  );

  const onDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOverComposer(false);
    }
  }, []);

  const onDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDragOverComposer(false);
      const dropped = Array.from(event.dataTransfer.files ?? []);
      if (dropped.length > 0) {
        handleAttachFiles(dropped);
      }
    },
    [handleAttachFiles],
  );

  const dragHandlers = useMemo<ComposerDragHandlers>(
    () => ({ onDragEnter, onDragOver, onDragLeave, onDrop }),
    [onDragEnter, onDragLeave, onDragOver, onDrop],
  );

  const readyAttachments = useMemo<TurnAttachmentRef[]>(
    () =>
      draftAttachments
        .filter(
          (item): item is DraftAttachmentItem & { blobSha256: string } =>
            item.status === "ready" && Boolean(item.blobSha256),
        )
        .map((item) => ({
          name: item.name,
          mime: item.mime,
          sizeBytes: item.sizeBytes,
          blobSha256: item.blobSha256,
        })),
    [draftAttachments],
  );

  const hasUploadingAttachments = draftAttachments.some((item) => item.status === "uploading");

  const clearForSubmit = useCallback((): DraftAttachmentItem[] => {
    const snapshot = draftAttachmentsRef.current;
    if (snapshot.length > 0) {
      setDraftAttachments([]);
    }
    return snapshot;
  }, []);

  const disposeSubmittedSnapshot = useCallback((snapshot: readonly DraftAttachmentItem[]) => {
    for (const item of snapshot) {
      if (item.previewUrl) {
        URL.revokeObjectURL(item.previewUrl);
      }
      draftFilesRef.current.delete(item.id);
    }
  }, []);

  const restoreSnapshot = useCallback((snapshot: DraftAttachmentItem[]) => {
    if (snapshot.length > 0) {
      setDraftAttachments(snapshot);
    }
  }, []);

  return {
    draftAttachments,
    readyAttachments,
    hasUploadingAttachments,
    isDragOverComposer,
    fileInputRef,
    handleAttachFiles,
    handleFileInputChange,
    handleRemoveDraftAttachment,
    handleRetryDraftAttachment,
    dragHandlers,
    clearForSubmit,
    disposeSubmittedSnapshot,
    restoreSnapshot,
  };
}

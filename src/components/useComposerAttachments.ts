import { useEffect, useEffectEvent, useRef, type ClipboardEvent } from "react";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { useI18n } from "../i18n";
import { attachmentName, stageBatch, type AttachmentSource } from "../ipc/attachmentBatch";
import * as cmd from "../ipc/commands";
import type { composerDrafts } from "../ipc/drafts";
import { pushToast } from "../ipc/store";
import type { AttachmentRef } from "../ipc/types";

type ThreadDraft = ReturnType<typeof composerDrafts.forThread>;

export function useComposerAttachments(draft: ThreadDraft, busy: boolean, policy: "all" | "images" | "none") {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const textOnly = policy === "none";

  async function attach(sources?: AttachmentSource[]) {
    if (textOnly) {
      pushToast(t("ollieNoAttachments"), "warn");
      return;
    }
    const snapshot = draft.read();
    const finish = !busy && draft.begin(snapshot, "stage");
    if (!finish) {
      pushToast(t("attachBusy"), "warn");
      return;
    }
    let staged: AttachmentRef[] | null = null;
    try {
      const items = sources ?? await cmd.pickFiles(policy === "images");
      if (!items.length) return;
      if (policy === "images" && items.some(item =>
        !/\.(png|jpe?g|webp)$/i.test(typeof item === "string" ? item : attachmentName(item))
      )) {
        pushToast(t("ollieImageTypes"), "warn");
        return;
      }
      staged = await stageBatch(snapshot.attachments, items, cmd.stageAttachment);
      if (!staged) pushToast(t("attachmentsLimit"), "warn");
    } catch (err) {
      pushToast(t("attachmentFailed", { reason: err instanceof Error ? err.message : String(err) }), "error");
    } finally {
      finish(!!staged, staged ?? []);
    }
  }

  function onPaste(event: ClipboardEvent<HTMLDivElement>) {
    // Copy File references synchronously. The DataTransfer is protected
    // after this event. Ordinary text stays with WebKit's editor and undo.
    const files = Array.from(event.clipboardData.files);
    if (!files.length) {
      for (const item of Array.from(event.clipboardData.items)) {
        const file = item.kind === "file" && item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    event.preventDefault();
    void attach(files);
  }

  const onDrag = useEffectEvent((event: DragDropEvent) => {
    const root = box.current;
    if (!root) return;
    // Wry's WKWebView backend reports AppKit points even on Retina. On
    // Windows the physical position must be converted to CSS pixels.
    const scale = /Mac/.test(navigator.platform) ? 1 : window.devicePixelRatio;
    const target = event.type === "leave" ? null :
      document.elementFromPoint(event.position.x / scale, event.position.y / scale);
    const inside = root.contains(target) && !target?.closest(".composer-popover");
    const hover = inside && !busy && !textOnly && !draft.read().pending && event.type !== "drop";
    root.classList.toggle("is-dropping", hover);
    if (inside && event.type === "drop" && event.paths.length) void attach(event.paths);
  });

  // Browser preview receives Files from the DOM. On desktop only use the
  // native path event so a single drop can never stage two copies.
  const onBrowserDrag = useEffectEvent((event: DragEvent) => {
    const root = box.current;
    const data = event.dataTransfer;
    if (!root || !data?.types.includes("Files")) return;
    event.preventDefault();
    if (event.type === "dragover") {
      root.classList.toggle("is-dropping", !busy && !textOnly && !draft.read().pending);
    } else {
      if (event.relatedTarget instanceof Node && root.contains(event.relatedTarget)) return;
      root.classList.remove("is-dropping");
      if (event.type === "drop" && data.files.length) void attach(Array.from(data.files));
    }
  });

  useEffect(() => {
    if (!cmd.isTauriRuntime()) {
      const controller = new AbortController();
      for (const name of ["dragover", "dragleave", "drop"] as const) {
        box.current?.addEventListener(name, onBrowserDrag, { signal: controller.signal });
      }
      return () => controller.abort();
    }
    let active = true;
    const subscription = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (active) onDrag(payload);
    });
    void subscription.catch((error) => console.error("Could not listen for file drops", error));
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  return { box, onPaste, pickFiles: () => attach() };
}

import { useEffect, useEffectEvent, useRef, type ClipboardEvent } from "react";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { useI18n } from "../i18n";
import { stageBatch, type AttachmentSource } from "../ipc/attachmentBatch";
import * as cmd from "../ipc/commands";
import type { composerDrafts } from "../ipc/drafts";
import { pushToast } from "../ipc/store";
import type { AttachmentRef } from "../ipc/types";

type ThreadDraft = ReturnType<typeof composerDrafts.forThread>;

export function useComposerAttachments(draft: ThreadDraft, busy: boolean, remote = false) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);

  async function attach(sources?: AttachmentSource[]) {
    if (remote) {
      pushToast(t("sshNoFiles"), "warn");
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
      const items = sources ?? await cmd.pickFiles();
      if (!items.length) return;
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
    const hover = inside && !remote && !busy && !draft.read().pending && event.type !== "drop";
    root.classList.toggle("is-dropping", hover);
    if (inside && event.type === "drop" && event.paths.length) void attach(event.paths);
  });

  useEffect(() => {
    if (!cmd.isTauriRuntime()) return;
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

import { useState } from "react";
import { Download, FolderOpen, LoaderCircle } from "lucide-react";
import { useI18n } from "../../i18n";
import { exportThreadPatch, isTauriRuntime, revealInFileManager } from "../../ipc/commands";
import { pushToast } from "../../ipc/store";

export function ExportThreadPatch({ threadId }: { threadId: string }) {
  const zh = useI18n().locale === "zh-CN";
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState<string | null>(null);
  if (!isTauriRuntime()) return null;

  async function handleClick() {
    if (busy) return;
    setBusy(true);
    try {
      const saved = path ?? await exportThreadPatch(threadId);
      if (!saved) {
        pushToast(zh ? "没有可导出的改动" : "No changes to export", "info");
        return;
      }
      setPath(saved);
      await revealInFileManager(saved);
    } catch (err) {
      pushToast(String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className="btn btn-xs"
      title={path ?? (zh
        ? "导出从共同祖先到当前工作树的补丁，包含二进制文件，不含未跟踪的忽略文件和独立暂存版本"
        : "Save a binary-capable patch from the merge base to the working tree. Ignored untracked files and index-only versions are excluded.")}
      disabled={busy}
      onClick={() => void handleClick()}
    >
      {busy ? <LoaderCircle size={12} className="spin" /> : path ? <FolderOpen size={12} /> : <Download size={12} />}
      {path ? (zh ? "显示补丁" : "Show patch") : (zh ? "导出补丁" : "Export patch")}
    </button>
  );
}

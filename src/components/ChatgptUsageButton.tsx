import { ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n";
import { openChatgptUsage } from "../ipc/chatgpt";
import { pushToast, useStoreSelector } from "../ipc/store";

export function ChatgptUsageButton({ className = "config-link-btn" }: { className?: string }) {
  const { t } = useI18n();
  const preview = useStoreSelector(s => s.isPreviewMode);
  const openUsage = () => {
    if (preview) return pushToast(t("chatgptUsagePreview"));
    void openChatgptUsage().catch(reason => pushToast(String(reason), "warn"));
  };
  return (
    <button type="button" className={className} onClick={openUsage}>
      {t("chatgptManageUsage")}<ArrowUpRight size={13} aria-hidden />
    </button>
  );
}

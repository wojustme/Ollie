import React, { useCallback, useMemo } from "react";
import { useI18n } from "../i18n";
import { renderMarkdownCached } from "../utils/markdown";

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
}

export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(
  ({ content, streaming = false }) => {
    const { t } = useI18n();
    const copyLabel = t("copyCode");
    const copiedLabel = t("copied");

    const html = useMemo(
      () => renderMarkdownCached(content, copyLabel, !streaming),
      [content, copyLabel, streaming]
    );

    const handleClick = useCallback(
      (ev: React.MouseEvent<HTMLDivElement>) => {
        const target = ev.target as HTMLElement | null;
        const btn = target?.closest<HTMLButtonElement>("[data-copy-code]");
        if (!btn) return;
        const encoded = btn.getAttribute("data-copy-code");
        if (!encoded) return;
        const codeText = decodeURIComponent(encoded);
        void navigator.clipboard?.writeText(codeText).then(() => {
          const prev = btn.textContent;
          btn.textContent = copiedLabel;
          window.setTimeout(() => {
            btn.textContent = prev ?? copyLabel;
          }, 1400);
        });
      },
      [copiedLabel, copyLabel]
    );

    if (!content && streaming) {
      return (
        <div className="markdown-body">
          <span className="streaming-cursor" />
        </div>
      );
    }

    return (
      <div className="markdown-body" onClick={handleClick}>
        <div dangerouslySetInnerHTML={{ __html: html }} />
        {streaming && <span className="streaming-cursor" />}
      </div>
    );
  }
);

import React, { useLayoutEffect, useMemo, useRef } from "react";
import { useI18n } from "../i18n";
import { renderMarkdownCached, updateMarkdownStream, type MarkdownStream } from "../utils/markdown";

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
}

const MarkdownBlock = React.memo(({ source, cache = false }: { source: string; cache?: boolean }) => {
  const { t } = useI18n();
  const { html, folded } = renderMarkdownCached(source, t("copyCode"), t("expandBlock"), cache);
  return (
    <div
      dangerouslySetInnerHTML={{ __html: html }}
      ref={(root) => {
        if (!root || !folded.length) return;
        const sync = (details: HTMLDetailsElement) => {
          const code = details.querySelector<HTMLElement>("code[data-folded]");
          if (code) code.textContent = details.open ? folded[Number(code.dataset.folded)] ?? "" : "";
        };
        // Native toggle doesn't bubble. An open block may also receive more
        // streamed text without a change to the placeholder HTML.
        const toggle = (ev: Event) => {
          if (ev.target instanceof HTMLDetailsElement) sync(ev.target);
        };
        root.querySelectorAll<HTMLDetailsElement>("details[open]").forEach(sync);
        root.addEventListener("toggle", toggle, true);
        return () => root.removeEventListener("toggle", toggle, true);
      }}
      onClick={(ev) => {
        const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-copy-code]");
        const code = btn?.closest(".md-code-block")?.querySelector("code");
        if (!btn || !code) return;
        const index = code.dataset.folded;
        const text = index === undefined ? code.textContent : folded[Number(index)];
        if (text == null) return;
        void navigator.clipboard?.writeText(text).then(() => {
          btn.textContent = t("copied");
          window.setTimeout(() => {
            btn.textContent = t("copyCode");
          }, 1400);
        });
      }}
    />
  );
});

const CompletedBlocks = React.memo(({ blocks }: Pick<MarkdownStream, "blocks">) =>
  blocks.map((source, index) => <MarkdownBlock key={index} source={source} />)
);

export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(
  ({ content, streaming = false }) => {
    const previous = useRef<MarkdownStream | null>(null);
    const stream = useMemo(
      () => streaming ? updateMarkdownStream(previous.current, content) : null,
      [content, streaming]
    );
    useLayoutEffect(() => {
      previous.current = stream;
    }, [stream]);

    return (
      <div className="markdown-body">
        {stream ? (
          <>
            <CompletedBlocks blocks={stream.blocks} />
            {stream.tail.length > 8192 ? (
              <pre className="md-stream-tail">…{stream.tail.slice(-4096)}</pre>
            ) : (
              <MarkdownBlock source={stream.tail} />
            )}
            <span className="streaming-cursor" />
          </>
        ) : (
          <MarkdownBlock source={content} cache />
        )}
      </div>
    );
  }
);

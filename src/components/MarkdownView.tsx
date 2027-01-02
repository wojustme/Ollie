import React, { useLayoutEffect, useMemo, useRef } from "react";
import { useI18n } from "../i18n";
import { renderMarkdownCached, updateMarkdownStream, type MarkdownStream } from "../utils/markdown";
import { highlightCodeHtml } from "../utils/syntax";

export interface MarkdownFileClick {
  path: string;
  line?: number;
  openExternal: boolean;
}

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
  onOpenFile?: (click: MarkdownFileClick) => void;
}

const MarkdownBlock = React.memo(
  ({
    source,
    cache = false,
    onOpenFile,
  }: {
    source: string;
    cache?: boolean;
    onOpenFile?: (click: MarkdownFileClick) => void;
  }) => {
    const { t } = useI18n();
    const { html, folded } = renderMarkdownCached(source, t("copyCode"), t("expandBlock"), cache);
    return (
      <div
        dangerouslySetInnerHTML={{ __html: html }}
        ref={(root) => {
          if (!root || !folded.length) return;
          const sync = (details: HTMLDetailsElement) => {
            const code = details.querySelector<HTMLElement>("code[data-folded]");
            if (!code) return;
            if (details.open) {
              const raw = folded[Number(code.dataset.folded)] ?? "";
              code.innerHTML = highlightCodeHtml(raw, code.dataset.lang ?? "text");
            } else {
              code.textContent = "";
            }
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
          const target = ev.target as HTMLElement;
          const fileEl = target.closest<HTMLElement>("[data-file-ref]");
          if (fileEl && onOpenFile) {
            const path = fileEl.dataset.fileRef;
            if (path) {
              ev.preventDefault();
              const line = fileEl.dataset.fileLine ? Number(fileEl.dataset.fileLine) : undefined;
              onOpenFile({ path, line, openExternal: ev.metaKey || ev.ctrlKey });
              return;
            }
          }
          const btn = target.closest<HTMLButtonElement>("[data-copy-code]");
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
  }
);

const CompletedBlocks = React.memo(
  ({
    blocks,
    onOpenFile,
  }: Pick<MarkdownStream, "blocks"> & { onOpenFile?: (click: MarkdownFileClick) => void }) =>
    blocks.map((source, index) => (
      <MarkdownBlock key={index} source={source} onOpenFile={onOpenFile} />
    ))
);

export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(
  ({ content, streaming = false, onOpenFile }) => {
    const previous = useRef<MarkdownStream | null>(null);
    const stream = useMemo(
      () => (streaming ? updateMarkdownStream(previous.current, content, { appendOnly: true }) : null),
      [content, streaming]
    );
    useLayoutEffect(() => {
      previous.current = stream;
    }, [stream]);

    return (
      <div className={`markdown-body${onOpenFile ? " has-file-links" : ""}`}>
        {stream ? (
          <>
            <CompletedBlocks blocks={stream.blocks} onOpenFile={onOpenFile} />
            {stream.tail.length > 8192 ? (
              <pre className="md-stream-tail">…{stream.tail.slice(-4096)}</pre>
            ) : (
              <MarkdownBlock source={stream.tail} onOpenFile={onOpenFile} />
            )}
            <span className="streaming-cursor" />
          </>
        ) : (
          <MarkdownBlock source={content} cache onOpenFile={onOpenFile} />
        )}
      </div>
    );
  }
);

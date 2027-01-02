import React, { useLayoutEffect, useMemo, useRef } from "react";
import {
  renderMarkdownCached,
  updateMarkdownStream,
  type MarkdownStream,
} from "../utils/markdown.ts";
import { highlightCodeHtml } from "../utils/syntax.ts";

export interface MobileMarkdownProps {
  content: string;
  streaming?: boolean;
  className?: string;
}

function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => execCommandCopy(text));
  }
  return Promise.resolve(execCommandCopy(text));
}

function execCommandCopy(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    ta.style.fontSize = "16px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const MobileMarkdownBlock = React.memo(
  ({ source, cache = false }: { source: string; cache?: boolean }) => {
    const { html, folded } = renderMarkdownCached(source, "复制", "展开代码", cache);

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
          const toggle = (ev: Event) => {
            if (ev.target instanceof HTMLDetailsElement) sync(ev.target);
          };
          root.querySelectorAll<HTMLDetailsElement>("details[open]").forEach(sync);
          root.addEventListener("toggle", toggle, true);
          return () => root.removeEventListener("toggle", toggle, true);
        }}
        onClick={(ev) => {
          const target = ev.target as HTMLElement;
          const btn = target.closest<HTMLButtonElement>("[data-copy-code]");
          const code = btn?.closest(".md-code-block")?.querySelector("code");
          if (!btn || !code) return;
          const index = code.dataset.folded;
          const text = index === undefined ? code.textContent : folded[Number(index)];
          if (text == null) return;
          void copyTextWithFallback(text).then((copied) => {
            if (!copied) return;
            btn.textContent = "已复制";
            window.setTimeout(() => {
              btn.textContent = "复制";
            }, 1400);
          });
        }}
      />
    );
  }
);

const CompletedBlocks = React.memo(({ blocks }: Pick<MarkdownStream, "blocks">) => (
  <>
    {blocks.map((source, index) => (
      <MobileMarkdownBlock key={index} source={source} />
    ))}
  </>
));

export const MobileMarkdown: React.FC<MobileMarkdownProps> = React.memo(
  ({ content, streaming = false, className }) => {
    const previous = useRef<MarkdownStream | null>(null);
    const stream = useMemo(
      () =>
        streaming
          ? updateMarkdownStream(previous.current, content, { appendOnly: true })
          : null,
      [content, streaming]
    );
    useLayoutEffect(() => {
      previous.current = stream;
    }, [stream]);

    return (
      <div
        className={`markdown-body om-markdown${streaming ? " is-streaming" : ""}${className ? ` ${className}` : ""}`}
      >
        {stream ? (
          <>
            <CompletedBlocks blocks={stream.blocks} />
            {stream.tail.length > 8192 ? (
              <pre className="md-stream-tail">…{stream.tail.slice(-4096)}</pre>
            ) : (
              <MobileMarkdownBlock source={stream.tail} />
            )}
            <span className="streaming-cursor" aria-hidden="true" />
          </>
        ) : (
          <MobileMarkdownBlock source={content} cache />
        )}
      </div>
    );
  }
);

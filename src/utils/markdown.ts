import { Marked, type Tokens } from "marked";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function createConfiguredMarked(copyLabel: string): Marked {
  const instance = new Marked({
    gfm: true,
    breaks: true,
  });

  instance.use({
    renderer: {
      code(token: Tokens.Code) {
        const lang = (token.lang ?? "").trim() || "text";
        const encoded = encodeURIComponent(token.text);
        return (
          `<div class="md-code-block">` +
          `<div class="md-code-header">` +
          `<span>${escapeHtml(lang)}</span>` +
          `<button type="button" class="md-copy-btn" data-copy-code="${encoded}">${escapeHtml(copyLabel)}</button>` +
          `</div>` +
          `<pre><code class="language-${escapeHtml(lang)}">${escapeHtml(token.text)}</code></pre>` +
          `</div>`
        );
      },
      link(token: Tokens.Link) {
        const href = token.href ?? "";
        const safeHref = /^https?:\/\/|^mailto:/i.test(href) ? href : "#";
        const inner = this.parser.parseInline(token.tokens);
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noreferrer">${inner}</a>`;
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.text);
      },
    },
  });

  return instance;
}

const markedByLabel = new Map<string, Marked>();
const renderedCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 600;

export function renderMarkdownCached(
  source: string,
  copyLabel: string,
  cacheable: boolean
): string {
  if (!source) return "";
  const cacheKey = `${copyLabel}\u0000${source}`;
  if (cacheable) {
    const hit = renderedCache.get(cacheKey);
    if (hit !== undefined) return hit;
  }

  let parser = markedByLabel.get(copyLabel);
  if (!parser) {
    parser = createConfiguredMarked(copyLabel);
    markedByLabel.set(copyLabel, parser);
  }

  const html = parser.parse(source, { async: false });
  if (cacheable) {
    if (renderedCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = renderedCache.keys().next().value;
      if (oldestKey !== undefined) renderedCache.delete(oldestKey);
    }
    renderedCache.set(cacheKey, html);
  }
  return html;
}

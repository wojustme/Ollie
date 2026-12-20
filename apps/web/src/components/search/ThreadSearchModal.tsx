/**
 * @file 跨会话全文搜索弹窗（Cmd/Ctrl + K），直接调用 `ollied` 的 `search.threads` RPC 查询。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ThreadSearchHit } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import { MessageSquareIcon, SearchIcon, XIcon } from "../icons/Icons.tsx";

export interface ThreadSearchModalProps {
  open: boolean;
  onClose(): void;
  onSearch(query: string): Promise<ThreadSearchHit[]>;
  onSelectThread(threadId: string): void;
}

export function ThreadSearchModal({
  open,
  onClose,
  onSearch,
  onSelectThread,
}: ThreadSearchModalProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ThreadSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void onSearch(trimmed)
        .then((res) => {
          if (!cancelled) setHits(res);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onSearch]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="project-modal search-modal" role="dialog" aria-modal="true" aria-label={t("search.aria")}>
        <div className="search-modal-bar">
          <SearchIcon size={16} />
          <input
            ref={inputRef}
            type="text"
            className="search-modal-input"
            placeholder={t("search.placeholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="button" className="directory-dialog-close" onClick={onClose} aria-label={t("search.close")}>
            <XIcon size={16} />
          </button>
        </div>

        <div className="search-modal-results">
          {!query.trim() ? (
            <div className="list-empty-hint">{t("search.emptyHint")}</div>
          ) : loading ? (
            <div className="list-empty-hint">{t("palette.searching")}</div>
          ) : hits.length === 0 ? (
            <div className="list-empty-hint">
              {t("search.noResults", { query: query.trim() })}
            </div>
          ) : (
            hits.map((hit, idx) => (
              <button
                key={`${hit.threadId}-${hit.turnId ?? idx}`}
                type="button"
                className="search-hit-row"
                onClick={() => {
                  onSelectThread(hit.threadId);
                  onClose();
                }}
              >
                <div className="search-hit-head">
                  <MessageSquareIcon size={13} />
                  <strong>{hit.threadTitle}</strong>
                  <span className="badge muted">{hit.matchedIn}</span>
                </div>
                <p className="search-hit-snippet">{hit.snippet}</p>
              </button>
            ))
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}

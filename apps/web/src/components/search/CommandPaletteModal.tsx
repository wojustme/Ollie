/**
 * @file 全局命令面板与跨会话全文搜索弹窗（`⌘K` / `Ctrl+K`）。
 *
 * 能力：
 * - 实时防抖调用 `search.threads` 检索全部会话标题、Prompt、回答正文与工具足迹；
 * - 集成高频工作台快捷命令（新建会话、切换标签页、管理 BYOS 账号、切换守护进程 Profile、进入 Arena 对比）。
 */

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ThreadSearchHit } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import {
  GitCompareIcon,
  GlobeIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  XIcon,
} from "../icons/Icons.tsx";

export interface CommandPaletteAction {
  id: string;
  label: string;
  hint?: string;
  icon: "new" | "diff" | "arena" | "accounts" | "profile" | "chat" | "language";
  onRun(): void;
}

export interface CommandPaletteModalProps {
  open: boolean;
  onClose(): void;
  onSearchThreads(query: string): Promise<ThreadSearchHit[]>;
  onSelectHit(hit: ThreadSearchHit): void;
  actions: readonly CommandPaletteAction[];
}

export function CommandPaletteModal({
  open,
  onClose,
  onSearchThreads,
  onSelectHit,
  actions,
}: CommandPaletteModalProps) {
  const { t } = useI18n();
  const headingId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ThreadSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void onSearchThreads(trimmed)
        .then((res) => {
          if (!cancelled) setHits(res);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onSearchThreads]);

  if (!open) return null;

  const qLower = query.trim().toLowerCase();
  const filteredActions = qLower
    ? actions.filter(
        (a) =>
          a.label.toLowerCase().includes(qLower) ||
          (a.hint?.toLowerCase().includes(qLower) ?? false),
      )
    : actions;

  const renderIcon = (kind: CommandPaletteAction["icon"]) => {
    switch (kind) {
      case "new":
        return <PlusIcon size={14} />;
      case "diff":
        return <GitCompareIcon size={14} />;
      case "arena":
        return <SparklesIcon size={14} />;
      case "accounts":
        return <KeyRoundIcon size={14} />;
      case "profile":
        return <SettingsIcon size={14} />;
      case "chat":
        return <MessageSquareIcon size={14} />;
      case "language":
        return <GlobeIcon size={14} />;
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="project-modal command-palette-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <div className="palette-search-bar">
          <SearchIcon size={16} />
          <input
            ref={inputRef}
            id={headingId}
            type="text"
            className="palette-search-input"
            placeholder={t("palette.placeholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className="directory-dialog-close"
            aria-label={t("palette.close")}
            onClick={onClose}
          >
            <XIcon size={15} />
          </button>
        </div>

        <div className="palette-results-body">
          {query.trim().length > 0 && (
            <div className="palette-section">
              <div className="palette-section-title">
                <span>{t("palette.matchesTitle")}</span>
                <span>
                  {searching ? t("palette.searching") : t("palette.hitsCount", { count: hits.length })}
                </span>
              </div>
              {hits.length === 0 && !searching ? (
                <div className="palette-empty">{t("palette.noMatches")}</div>
              ) : (
                hits.map((hit) => (
                  <button
                    key={`${hit.threadId}-${hit.turnId ?? "title"}-${hit.matchedIn}`}
                    type="button"
                    className="palette-row"
                    onClick={() => {
                      onSelectHit(hit);
                      onClose();
                    }}
                  >
                    <MessageSquareIcon size={14} />
                    <div className="palette-row-body">
                      <div className="palette-row-head">
                        <strong>{hit.threadTitle}</strong>
                        <span className="palette-match-badge">
                          {hit.matchedIn}
                          {hit.turnSeq !== null ? ` · #${hit.turnSeq}` : ""}
                        </span>
                      </div>
                      <span className="palette-row-snippet">{hit.snippet}</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          )}

          {filteredActions.length > 0 && (
            <div className="palette-section">
              <div className="palette-section-title">
                <span>{t("palette.quickCommands")}</span>
              </div>
              {filteredActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  className="palette-row"
                  onClick={() => {
                    act.onRun();
                    onClose();
                  }}
                >
                  {renderIcon(act.icon)}
                  <div className="palette-row-body">
                    <strong>{act.label}</strong>
                    {act.hint && <span className="palette-row-snippet">{act.hint}</span>}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}

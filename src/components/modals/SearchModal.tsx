import React, { useEffect, useMemo, useState } from "react";
import { Search, MessageSquare } from "lucide-react";
import { formatRelativeTime, useI18n } from "../../i18n";
import * as cmd from "../../ipc/commands";
import { storeActions, useStoreSelector } from "../../ipc/store";
import { sshLabel } from "../../ipc/ssh";
import type { SearchHit } from "../../ipc/types";

export const SearchModal: React.FC = () => {
  const { t, locale } = useI18n();
  const projects = useStoreSelector((s) => s.projects);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of projects) map[p.projectId] = p.ssh ? p.name + " · " + sshLabel(p.ssh.target) : p.name;
    return map;
  }, [projects]);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      setSelectedIdx(0);
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void cmd
        .searchThreads(q, 24)
        .then((res) => {
          if (!live) return;
          setHits(res);
          setSelectedIdx(0);
        })
        .catch(() => {
          if (!live) return;
          setHits([]);
          setSelectedIdx(0);
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, 160);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  const openHit = (hit: SearchHit) => {
    storeActions.selectThread(hit.threadId, {
      tab: "chat",
      turnSeq: hit.turnSeq,
    });
    storeActions.closeModal();
  };

  const handleKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      setSelectedIdx((i) => Math.min(Math.max(0, hits.length - 1), i + 1));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (ev.key === "Enter" && hits[selectedIdx]) {
      ev.preventDefault();
      openHit(hits[selectedIdx]!);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) storeActions.closeModal();
      }}
    >
      <div className="palette-dialog" onKeyDown={handleKeyDown}>
        <div className="palette-input-row">
          <Search size={16} style={{ color: "var(--ink-muted)" }} />
          <input
            type="text"
            className="palette-input"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("searchPlaceholder")}
          />
          <span className="kbd">ESC</span>
        </div>

        <div className="palette-list">
          {!query.trim() ? (
            <div style={{ padding: 20, textAlign: "center", color: "var(--ink-muted)", fontSize: 12.5 }}>
              {t("searchPlaceholder")}
            </div>
          ) : loading && hits.length === 0 ? (
            <div style={{ padding: 20, textAlign: "center", color: "var(--ink-muted)", fontSize: 12.5 }}>
              {t("checking")}
            </div>
          ) : hits.length === 0 ? (
            <div style={{ padding: 20, textAlign: "center", color: "var(--ink-muted)", fontSize: 12.5 }}>
              {t("noSearchResults")}
            </div>
          ) : (
            hits.map((hit, idx) => {
              const projectName = hit.projectId ? projectNameById[hit.projectId] : null;
              return (
                <button
                  key={`${hit.threadId}_${hit.turnId ?? "title"}_${idx}`}
                  type="button"
                  className={`palette-item${idx === selectedIdx ? " selected" : ""}`}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => openHit(hit)}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <MessageSquare size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <strong style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {hit.threadTitle}
                      </strong>
                      {hit.projectId === null ? (
                        <span className="badge badge-accent">{t("directChat")}</span>
                      ) : (
                        projectName && (
                          <span className="badge badge-neutral">{projectName}</span>
                        )
                      )}
                      {hit.turnSeq != null && (
                        <span className="badge badge-neutral mono">#{hit.turnSeq}</span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {hit.snippet}
                    </div>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--ink-muted)", flexShrink: 0 }}>
                    {formatRelativeTime(hit.updatedAt, locale)}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};

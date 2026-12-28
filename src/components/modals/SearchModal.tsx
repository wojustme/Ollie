import React, { useEffect, useMemo, useState } from "react";
import { Search, MessageSquare } from "lucide-react";
import { formatRelativeTime, useI18n } from "../../i18n";
import * as cmd from "../../ipc/commands";
import { storeActions, useStoreSelector } from "../../ipc/store";
import { sshLabel } from "../../ipc/ssh";
import { BUILTIN_AGENT_IDS, type SearchHit } from "../../ipc/types";
import { getAgentMeta } from "../../utils/agents";
import { Select } from "../Select";

export const SearchModal: React.FC = () => {
  const { t, locale } = useI18n();
  const projects = useStoreSelector((s) => s.projects);
  const threads = useStoreSelector((s) => s.threads);
  const customAgents = useStoreSelector((s) => s.customAgents);
  const [projectId, setProjectId] = useState("*");
  const [agentId, setAgentId] = useState("");
  const [visibility, setVisibility] = useState("all");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of projects) map[p.projectId] = p.ssh ? p.name + " · " + sshLabel(p.ssh.target) : p.name;
    return map;
  }, [projects]);
  const agentIds = useMemo(() => Array.from(new Set([
    ...BUILTIN_AGENT_IDS,
    "ollie",
    ...customAgents.map((a) => a.agentId),
    ...threads.map((thread) => thread.activeAgentId),
  ])), [customAgents, threads]);
  const archived = useMemo(() => new Set(threads.filter((th) => th.archived).map((th) => th.threadId)), [threads]);

  useEffect(() => {
    const q = query.trim();
    setHits([]);
    setSelectedIdx(0);
    setFailed(false);
    if (!q) {
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void cmd
        .searchThreads(q, 24, {
          projectId: projectId === "*" ? undefined : projectId,
          agentId: agentId || undefined,
          archived: visibility === "all" ? undefined : visibility === "archived",
        })
        .then((res) => {
          if (live) setHits(res);
        })
        .catch(() => {
          if (live) setFailed(true);
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, 160);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, projectId, agentId, visibility]);

  const openHit = (hit: SearchHit) => {
    storeActions.selectThread(hit.threadId, {
      tab: "chat",
      turnSeq: hit.turnSeq,
    });
    storeActions.closeModal();
  };

  const handleKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.nativeEvent.isComposing || loading) return;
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
      <div className="palette-dialog">
        <div className="palette-input-row">
          <Search size={16} style={{ color: "var(--ink-muted)" }} />
          <input
            type="text"
            className="palette-input"
            autoFocus
            value={query}
            onKeyDown={handleKeyDown}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("searchPlaceholder")}
          />
          <span className="kbd">ESC</span>
        </div>
        <div className="search-filters">
          <Select
            size="compact"
            ariaLabel={t("projects")}
            value={projectId}
            onChange={setProjectId}
            options={[
              { value: "*", label: t("searchAllProjects") },
              { value: "", label: t("directChats") },
              ...Object.entries(projectNameById).map(([value, label]) => ({ value, label })),
            ]}
          />
          <Select
            size="compact"
            ariaLabel={t("agentsManageTitle")}
            value={agentId}
            onChange={setAgentId}
            options={[
              { value: "", label: t("searchAllAgents") },
              ...agentIds.map((value) => ({ value, label: getAgentMeta(value, customAgents).name })),
            ]}
          />
          <Select
            size="compact"
            ariaLabel={t("searchArchiveFilter")}
            value={visibility}
            onChange={setVisibility}
            options={[
              { value: "all", label: t("searchAllThreads") },
              { value: "open", label: t("searchUnarchived") },
              { value: "archived", label: t("archivedThreads") },
            ]}
          />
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
              {t(failed ? "searchFailed" : "noSearchResults")}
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
                      {archived.has(hit.threadId) && <span className="badge badge-neutral">{t("archivedThreads")}</span>}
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

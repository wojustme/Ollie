import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  LocateFixed,
  Search,
  Sparkles,
  Wrench,
  X,
  ZoomIn,
} from "lucide-react";
import { formatTokenMetric, formatTurnTimestamp, useI18n } from "../../i18n";
import * as cmd from "../../ipc/commands";
import { extractScreenshotPath, getScreenshotFileName } from "../../ipc/computer";
import { pushToast, storeActions, useStoreSelector } from "../../ipc/store";
import type { ThreadTrajectoryPage, TurnRecord } from "../../ipc/types";
import { mergeTrajectoryPage, TRAJECTORY_PAGE_SIZE, turnsInTrajectoryPage } from "./paging";
import type { MarkdownFileClick } from "../../components/MarkdownView";
import { extractFileRefFromSummary } from "../../utils/filePaths";
import { copyPromisedText } from "../../utils/clipboard";
import {
  buildTrajectoryViewModel,
  exportTrajectoryJson,
  exportTrajectoryMarkdown,
  filterTrajectoryRows,
  formatTrajectoryDuration,
  parseModelRequestMessages,
  type TrajectoryBadgeKind,
  type TrajectoryRow,
} from "./model";
import { TrajectorySwimlane } from "./TrajectorySwimlane";
import "./trajectory.css";

interface TrajectoryViewProps {
  threadId: string;
  threadTitle: string;
  turns: readonly TurnRecord[];
  allowDiff: boolean;
  onViewDiff: (seq: number) => void;
  onOpenFile?: (click: MarkdownFileClick) => void;
  onAtBottomChange?: (atBottom: boolean) => void;
  footer?: React.ReactNode;
}

interface TrajectoryVirtuosoContext {
  footer?: React.ReactNode;
}

const TrajectoryFooter: React.FC<{ context?: TrajectoryVirtuosoContext }> = ({ context }) =>
  context?.footer ? <div className="traj-footer">{context.footer}</div> : null;

const TRAJECTORY_VIRTUOSO_COMPONENTS = {
  Footer: TrajectoryFooter,
};

function tryFormatJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return raw;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function useScreenshotPreview(screenshotPath: string | null) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!screenshotPath) {
      setSrc(null);
      return;
    }
    let live = true;
    void cmd
      .readAttachmentDataUrl(screenshotPath)
      .then((url) => {
        if (!live) return;
        if (url) {
          setSrc(url);
          return;
        }
        if (cmd.isTauriRuntime()) {
          try {
            setSrc(convertFileSrc(screenshotPath));
            return;
          } catch {
            // fall through
          }
        }
        setFailed(true);
      })
      .catch(() => {
        if (!live) return;
        if (cmd.isTauriRuntime()) {
          try {
            setSrc(convertFileSrc(screenshotPath));
            return;
          } catch {
            // fall through
          }
        }
        setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [screenshotPath]);

  return { src, failed, onError: () => setFailed(true) };
}

const ScreenshotLightbox: React.FC<{
  path: string;
  src: string | null;
  failed: boolean;
  onError: () => void;
  onClose: () => void;
}> = ({ path, src, failed, onError, onClose }) => {
  const { t } = useI18n();
  const fileName = getScreenshotFileName(path);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return createPortal(
    <div
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={fileName}
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="lightbox-frame">
        <div className="lightbox-header">
          <div className="lightbox-title">
            <span className="attachment-name">{fileName}</span>
            <span className="mono lightbox-size" title={path}>
              {path}
            </span>
          </div>
          <div className="lightbox-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void cmd.revealInFileManager(path).catch((err) => {
                  pushToast(String(err), "error");
                });
              }}
            >
              <FolderOpen size={13} />
              <span>{t("lightboxReveal")}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("lightboxClose")}
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="lightbox-stage">
          {src && !failed ? (
            <img src={src} alt={fileName} className="lightbox-image" onError={onError} />
          ) : (
            <div className="tool-screenshot-fallback">
              <ImageIcon size={24} />
              <span>{t("toolScreenshotUnavailable")}</span>
              <span className="mono">{path}</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

const TrajectoryRowDetail: React.FC<{
  row: TrajectoryRow;
  allowDiff: boolean;
  onViewDiff: (seq: number) => void;
  onOpenFile?: (click: MarkdownFileClick) => void;
}> = React.memo(({ row, allowDiff, onViewDiff, onOpenFile }) => {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const [copied, setCopied] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [modelTab, setModelTab] = useState<"messages" | "tools" | "raw">("messages");

  const parsedMessages = useMemo(
    () => (row.modelCall ? parseModelRequestMessages(row.modelCall.requestPreview) : []),
    [row.modelCall]
  );

  const screenshotPath = useMemo(
    () => (row.toolCall ? extractScreenshotPath(row.toolCall.name, row.toolCall.outputPreview) : null),
    [row.toolCall]
  );
  const screenshot = useScreenshotPreview(screenshotPath);
  const fileRef = useMemo(
    () => (row.toolCall && onOpenFile ? extractFileRefFromSummary(row.toolCall.inputSummary) : null),
    [row.toolCall, onOpenFile]
  );

  const copyPayload = useMemo(() => {
    if (row.modelCall?.requestPreview) {
      return tryFormatJson(row.modelCall.requestPreview);
    }
    if (row.toolCall) {
      return JSON.stringify(
        {
          callId: row.toolCall.callId,
          parentCallId: row.toolCall.parentCallId ?? null,
          name: row.toolCall.name,
          status: row.toolCall.status,
          input: row.toolCall.inputSummary,
          output: row.toolCall.outputPreview,
        },
        null,
        2
      );
    }
    return row.detailText || row.primaryText;
  }, [row]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(copyPayload).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  const timeRange = [
    formatTurnTimestamp(row.timestamp),
    row.completedAt ? formatTurnTimestamp(row.completedAt) : null,
  ]
    .filter(Boolean)
    .join(" → ");

  return (
    <div className="traj-detail-panel">
      <div className="traj-detail-meta">
        <div className="traj-detail-meta-left mono">
          <span>
            {zh ? `第 ${row.turnSeq} 轮` : `Turn #${row.turnSeq}`}
            {row.toolCall ? ` · ${row.toolCall.callId}` : ""}
            {row.toolCall?.parentCallId ? ` ↳ ${row.toolCall.parentCallId}` : ""}
          </span>
          {timeRange && <span>· {timeRange}</span>}
          {row.durationMs != null && (
            <span>· {formatTrajectoryDuration(row.durationMs, locale)}</span>
          )}
          {row.assistantPhase && (
            <span className="traj-detail-phase">
              {row.assistantPhase === "reasoning"
                ? zh ? "内部推理 (Reasoning)" : "Reasoning"
                : zh ? "可见回复 (Text)" : "Reply"}
            </span>
          )}
        </div>
        <div className="traj-detail-actions">
          {(row.toolCall?.name.startsWith("ollie_tool_computer_") ||
            row.toolCall?.name.startsWith("computer_")) &&
            row.toolCall.outputPreview.includes("code=permission_denied") && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={() => storeActions.openSettings("mcp")}
              >
                <span>{zh ? "前往授权" : "Grant Permissions"}</span>
              </button>
            )}
          {fileRef && onOpenFile && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={(ev) =>
                onOpenFile({
                  path: fileRef.path,
                  line: fileRef.line,
                  openExternal: ev.metaKey || ev.ctrlKey,
                })
              }
            >
              <ExternalLink size={11.5} />
              <span>{fileRef.path}</span>
            </button>
          )}
          {allowDiff && row.hasSnapshot && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => onViewDiff(row.turnSeq)}
            >
              <FileDiff size={11.5} />
              <span>{t("viewTurnDiff")}</span>
            </button>
          )}
          <button type="button" className="btn btn-xs" onClick={handleCopy}>
            {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
            <span>{copied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy")}</span>
          </button>
        </div>
      </div>

      {screenshotPath && (
        <div className="tool-screenshot-card traj-detail-screenshot">
          {screenshot.src && !screenshot.failed ? (
            <button
              type="button"
              className="tool-screenshot-thumb-btn"
              onClick={() => setLightboxOpen(true)}
              aria-label={t("toolViewScreenshot")}
            >
              <img
                src={screenshot.src}
                alt={getScreenshotFileName(screenshotPath)}
                className="tool-screenshot-thumb-img"
                onError={screenshot.onError}
              />
              <span className="tool-screenshot-zoom-badge" aria-hidden="true">
                <ZoomIn size={13} />
              </span>
            </button>
          ) : (
            <div className="tool-screenshot-missing">
              <ImageIcon size={15} />
              <span>{t("toolScreenshotUnavailable")}</span>
            </div>
          )}
          <div className="tool-screenshot-meta">
            <span className="mono tool-screenshot-path" title={screenshotPath}>
              {getScreenshotFileName(screenshotPath)}
            </span>
            <div className="tool-screenshot-actions">
              {screenshot.src && !screenshot.failed && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setLightboxOpen(true)}
                >
                  <ImageIcon size={11.5} />
                  <span>{t("toolViewScreenshot")}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  void cmd.revealInFileManager(screenshotPath).catch((err) => {
                    pushToast(String(err), "error");
                  });
                }}
              >
                <FolderOpen size={11.5} />
                <span>{t("lightboxReveal")}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {row.modelCall ? (
        <div className="traj-model-inspector">
          <div className="traj-model-summary-strip">
            <span className="traj-chip mono">{row.modelCall.model}</span>
            <span className="traj-chip mono">{row.modelCall.protocol}</span>
            {row.modelCall.effort && (
              <span className="traj-chip mono">effort: {row.modelCall.effort}</span>
            )}
            {row.modelCall.hasImage && (
              <span className="traj-chip is-accent">
                <ImageIcon size={11} />
                <span>{zh ? "含瞬态截图" : "With screenshot"}</span>
              </span>
            )}
            {row.modelCall.inputTokens != null && (
              <span className="traj-chip mono">
                in {row.modelCall.estimatedTokens ? "~" : ""}
                {formatTokenMetric(row.modelCall.inputTokens)}
                {row.modelCall.cacheReadTokens
                  ? ` (cache ${formatTokenMetric(row.modelCall.cacheReadTokens)})`
                  : ""}
                {row.modelCall.outputTokens
                  ? ` · out ${formatTokenMetric(row.modelCall.outputTokens)}`
                  : ""}
              </span>
            )}
          </div>

          <div className="traj-model-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={modelTab === "messages"}
              className={`traj-model-tab${modelTab === "messages" ? " is-active" : ""}`}
              onClick={() => setModelTab("messages")}
            >
              {zh ? `消息上下文 (${parsedMessages.length})` : `Messages (${parsedMessages.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={modelTab === "tools"}
              className={`traj-model-tab${modelTab === "tools" ? " is-active" : ""}`}
              onClick={() => setModelTab("tools")}
            >
              {zh
                ? `声明工具 (${row.modelCall.toolNames.length})`
                : `Declared Tools (${row.modelCall.toolNames.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={modelTab === "raw"}
              className={`traj-model-tab${modelTab === "raw" ? " is-active" : ""}`}
              onClick={() => setModelTab("raw")}
            >
              {zh ? "原始请求 JSON" : "Raw Request JSON"}
            </button>
          </div>

          {modelTab === "messages" && (
            <div className="traj-model-messages">
              {parsedMessages.length > 0 ? (
                parsedMessages.map((msg, idx) => (
                  <div key={idx} className={`traj-msg-item${msg.isImage ? " is-image" : ""}`}>
                    <span className={`traj-msg-role traj-msg-role-${msg.role.replace(/[^a-z_]/gi, "")}`}>
                      {msg.role}
                    </span>
                    <pre className="traj-msg-body mono">{msg.content}</pre>
                  </div>
                ))
              ) : (
                <div className="traj-model-empty">
                  {zh ? "暂无可解析的请求消息体" : "No request messages captured"}
                </div>
              )}
            </div>
          )}

          {modelTab === "tools" && (
            <div className="traj-model-tools-list">
              {row.modelCall.toolNames.length > 0 ? (
                row.modelCall.toolNames.map((name) => (
                  <span
                    key={name}
                    className={`traj-tool-chip mono${row.modelCall!.returnedTools.includes(name) ? " is-called" : ""}`}
                  >
                    {name}
                  </span>
                ))
              ) : (
                <div className="traj-model-empty">
                  {zh ? "本次请求未声明任何工具（纯文本请求）" : "No tools declared on this request"}
                </div>
              )}
            </div>
          )}

          {modelTab === "raw" && (
            <pre className="traj-detail-pre mono">
              {row.modelCall.requestPreview
                ? tryFormatJson(row.modelCall.requestPreview)
                : zh
                  ? "无请求体快照"
                  : "No request snapshot"}
            </pre>
          )}
        </div>
      ) : row.toolCall ? (
        <div className="traj-detail-tool-grid">
          <div className="traj-detail-block">
            <div className="traj-detail-block-title">{t("toolInputSummary")}</div>
            <pre className="traj-detail-pre mono">
              {row.toolCall.inputSummary.trim()
                ? tryFormatJson(row.toolCall.inputSummary)
                : t("toolNoDetails")}
            </pre>
          </div>
          <div className="traj-detail-block">
            <div className="traj-detail-block-title">{t("toolOutputPreview")}</div>
            <pre className={`traj-detail-pre mono${row.isError ? " is-error" : ""}`}>
              {row.toolCall.outputPreview.trim()
                ? tryFormatJson(row.toolCall.outputPreview)
                : row.isRunning
                  ? t("toolWaiting")
                  : t("toolNoOutput")}
            </pre>
          </div>
        </div>
      ) : (
        <pre className={`traj-detail-pre mono${row.isError ? " is-error" : ""}`}>
          {row.detailText || row.primaryText}
        </pre>
      )}

      {lightboxOpen && screenshotPath && (
        <ScreenshotLightbox
          path={screenshotPath}
          src={screenshot.src}
          failed={screenshot.failed}
          onError={screenshot.onError}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  );
});

function badgeLabel(kind: TrajectoryBadgeKind, zh: boolean): string {
  switch (kind) {
    case "system":
      return zh ? "系统" : "System";
    case "context":
      return zh ? "上下文" : "Context";
    case "user":
      return zh ? "用户" : "User";
    case "model":
      return zh ? "模型" : "Model";
    case "assistant":
      return "Ollie";
    case "tool":
      return zh ? "工具" : "Tool";
    case "sub_tool":
      return zh ? "子工具" : "Sub-tool";
  }
}

function downloadBlob(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const TrajectoryView: React.FC<TrajectoryViewProps> = ({
  threadId,
  threadTitle,
  turns,
  allowDiff,
  onViewDiff,
  onOpenFile,
  onAtBottomChange,
  footer,
}) => {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const liveTrajectoryByTurn = useStoreSelector((s) => s.liveTrajectoryByTurn);
  const trajectoryVersion = useStoreSelector(
    (s) => s.trajectoryVersionByThread[threadId] ?? 0
  );

  const [persisted, setPersisted] = useState<ThreadTrajectoryPage | null>(null);
  const [reload, setReload] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [serverQuery, setServerQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setServerQuery(searchQuery.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);
  const viewKey = JSON.stringify([threadId, serverQuery, onlyErrors]);
  const [navigation, setNavigation] = useState<{ key: string; cursors: (number | null)[] }>({ key: viewKey, cursors: [null] });
  const cursors = navigation.key === viewKey ? navigation.cursors : [null];
  const beforeSeq = cursors.at(-1) ?? null;
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);

  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const exportWrapRef = useRef<HTMLDivElement>(null);
  const pendingJumpRowIdRef = useRef<string | null>(null);

  // Only the visible page crosses IPC. Completed objects retain identity so
  // streaming updates reuse their derived rows and search strings.
  useEffect(() => {
    let live = true;
    setLoadError(null);
    if (!persisted || persisted.threadId !== threadId) {
      setLoading(true);
      setExpandedIds(new Set());
      setActiveRowId(null);
    }
    setLoading(true);
    void cmd
      .getThreadTrajectoryPage(threadId, beforeSeq, TRAJECTORY_PAGE_SIZE, serverQuery, onlyErrors)
      .then((res) => {
        if (!live) return;
        if (beforeSeq !== null && persisted?.threadId === threadId && persisted.historyEpoch !== res.historyEpoch) {
          setNavigation({ key: viewKey, cursors: [null] });
          setPersisted(null);
          return;
        }
        setPersisted((previous) => mergeTrajectoryPage(previous, res));
        setLoading(false);
      })
      .catch((err) => {
        if (!live) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [threadId, trajectoryVersion, beforeSeq, reload, serverQuery, onlyErrors]);

  useEffect(() => {
    setExpandedIds(new Set());
    setActiveRowId(null);
  }, [threadId, beforeSeq]);

  // Collapse expanded DOM details on sustained window blur to match Ollie's memory policy
  useEffect(() => {
    let timer: number | null = null;
    const onBlur = () => {
      timer = window.setTimeout(() => {
        setExpandedIds((prev) => (prev.size > 0 ? new Set() : prev));
      }, 3000);
    };
    const onFocus = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Keyboard shortcuts: Cmd/Ctrl+F focuses trajectory search
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!exportOpen) return;
    const closeOutside = (ev: MouseEvent) => {
      if (exportWrapRef.current && !exportWrapRef.current.contains(ev.target as Node)) {
        setExportOpen(false);
      }
    };
    document.addEventListener("mousedown", closeOutside);
    return () => document.removeEventListener("mousedown", closeOutside);
  }, [exportOpen]);

  const vm = useMemo(
    () =>
      buildTrajectoryViewModel(
        persisted?.threadId === threadId ? persisted : null,
        turnsInTrajectoryPage(persisted?.threadId === threadId ? persisted : null, turns, beforeSeq === null, !!serverQuery || onlyErrors),
        liveTrajectoryByTurn
      ),
    [persisted, threadId, turns, liveTrajectoryByTurn, beforeSeq, serverQuery, onlyErrors]
  );

  const liveNowMs = useLiveNow(vm.runningStartedAt !== null);
  const liveDurationMs = useMemo(() => {
    let total = vm.summary.activeDurationMs;
    if (vm.runningStartedAt) {
      const start = Date.parse(vm.runningStartedAt);
      if (Number.isFinite(start) && liveNowMs > start) {
        total += liveNowMs - start;
      }
    }
    return total;
  }, [vm.summary.activeDurationMs, vm.runningStartedAt, liveNowMs]);

  const { matchedIds, filteredRows, isFiltered } = useMemo(
    () => filterTrajectoryRows(vm.rows, searchQuery, onlyErrors),
    [vm.rows, searchQuery, onlyErrors]
  );

  // Execute deferred jump after filter clears
  useEffect(() => {
    const targetId = pendingJumpRowIdRef.current;
    if (!targetId) return;
    const idx = filteredRows.findIndex((r) => r.rowId === targetId);
    if (idx >= 0) {
      pendingJumpRowIdRef.current = null;
      setActiveRowId(targetId);
      requestAnimationFrame(() => {
        virtuosoRef.current?.scrollToIndex({
          index: idx,
          align: "center",
          behavior: "smooth",
        });
      });
    }
  }, [filteredRows]);

  // Auto-follow bottom during live streaming when user hasn't scrolled up or expanded a row
  const prevRowCountRef = useRef(0);
  useEffect(() => {
    if (
      vm.runningStartedAt &&
      !isFiltered &&
      atBottom &&
      expandedIds.size === 0 &&
      filteredRows.length > prevRowCountRef.current
    ) {
      virtuosoRef.current?.scrollToIndex({
        index: filteredRows.length - 1,
        align: "end",
        behavior: "auto",
      });
    }
    prevRowCountRef.current = filteredRows.length;
  }, [filteredRows.length, vm.runningStartedAt, isFiltered, atBottom, expandedIds.size]);

  const handleSwimlaneSelect = useCallback(
    (rowId: string) => {
      const idx = filteredRows.findIndex((r) => r.rowId === rowId);
      if (idx >= 0) {
        setActiveRowId(rowId);
        virtuosoRef.current?.scrollToIndex({
          index: idx,
          align: "center",
          behavior: "smooth",
        });
      } else {
        // Clear filter so user can locate the clicked swimlane block in full context
        pendingJumpRowIdRef.current = rowId;
        setSearchQuery("");
        setOnlyErrors(false);
      }
    },
    [filteredRows]
  );

  const handleLocateInContext = useCallback((rowId: string) => {
    pendingJumpRowIdRef.current = rowId;
    setSearchQuery("");
    setOnlyErrors(false);
  }, []);

  const toggleExpand = useCallback((rowId: string) => {
    setActiveRowId(rowId);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  }, []);

  const handleExport = async (mode: "copy-md" | "download-md" | "download-json") => {
    setExportOpen(false);
    setExporting(true);
    try {
      // Full history is deliberately loaded only for an explicit export, never
      // for page navigation, filtering, streaming or a turn-completed event.
      const result = cmd.getThreadTrajectory(threadId)
        .then((full) => buildTrajectoryViewModel(full, turns, liveTrajectoryByTurn));
      if (mode === "copy-md") {
        await copyPromisedText(result.then((vm) => exportTrajectoryMarkdown(vm, threadTitle, locale)));
        pushToast(zh ? "已复制完整脱敏轨迹" : "Full sanitized trajectory copied", "info");
        return;
      }
      const exported = await result;
      const slug =
        threadTitle
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 40) || "trajectory";
      if (mode === "download-md") {
        downloadBlob(
          `${slug}-trajectory.md`,
          exportTrajectoryMarkdown(exported, threadTitle, locale),
          "text/markdown;charset=utf-8"
        );
      } else {
        downloadBlob(
          `${slug}-trajectory.json`,
          exportTrajectoryJson(exported, threadTitle),
          "application/json;charset=utf-8"
        );
      }
    } catch (error) {
      pushToast(String(error), "error");
    } finally {
      setExporting(false);
    }
  };

  const virtuosoContext = useMemo<TrajectoryVirtuosoContext>(() => ({ footer }), [footer]);

  const tokenTooltip =
    vm.summary.totalInputTokens > 0 || vm.summary.totalOutputTokens > 0
      ? zh
        ? `累计输入 ${formatTokenMetric(vm.summary.totalInputTokens)} · 缓存 ${formatTokenMetric(vm.summary.totalCacheReadTokens)} · 输出 ${formatTokenMetric(vm.summary.totalOutputTokens)}`
        : `Input ${formatTokenMetric(vm.summary.totalInputTokens)} · Cache ${formatTokenMetric(vm.summary.totalCacheReadTokens)} · Output ${formatTokenMetric(vm.summary.totalOutputTokens)}`
      : undefined;

  const callsTooltip = zh
    ? `顶层工具调用 ${vm.summary.callCount} 次 · 模型推理/回复步数 ${vm.summary.modelSteps}`
    : `${vm.summary.callCount} top-level tool calls · ${vm.summary.modelSteps} model steps`;

  if (loading && vm.rows.length === 0) {
    return (
      <div className="empty-state">
        <p>{t("loadingHistory")}</p>
      </div>
    );
  }

  if (loadError && vm.rows.length === 0) {
    return (
      <div className="empty-state">
        <p>{loadError}</p>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setReload((value) => value + 1);
          }}
        >
          {t("retryLoad")}
        </button>
      </div>
    );
  }

  return (
    <div className="traj-root">
      <div className="traj-toolbar" aria-label={zh ? "轨迹分页" : "Trajectory pages"}>
        <button className="btn btn-sm" disabled={loading || !persisted?.hasMore}
          onClick={() => {
            const first = persisted?.turns[0]?.seq;
            if (first !== undefined) setNavigation({ key: viewKey, cursors: [...cursors, first] });
          }}>{zh ? "更早" : "Older"}</button>
        <span className="mono">
          {persisted?.threadId === threadId
            ? `#${persisted.turns[0]?.seq ?? 0}–#${persisted.turns.at(-1)?.seq ?? 0}` : "…"}
          {" · "}{zh ? "全会话搜索 · 每页最多 40 轮 · 导出包含全部轨迹" : "Search all turns · Up to 40 turns per page · Export includes full history"}
        </span>
        <button className="btn btn-sm" disabled={loading || cursors.length <= 1}
          onClick={() => setNavigation({ key: viewKey, cursors: cursors.slice(0, -1) })}>{zh ? "较新" : "Newer"}</button>
        <button className="btn btn-sm" disabled={loading || beforeSeq === null}
          onClick={() => setNavigation({ key: viewKey, cursors: [null] })}>{zh ? "最新" : "Latest"}</button>
        {exporting && <span role="status">{zh ? "正在导出完整轨迹…" : "Exporting full trajectory…"}</span>}
        {loadError && <button className="btn btn-sm" onClick={() => setReload((value) => value + 1)}>{t("retryLoad")}</button>}
      </div>
      {/* Sticky Metrics, Filter, Search & Export Header */}
      <div className="traj-toolbar">
        <div className="traj-metrics">
          <span className="traj-metric" title={tokenTooltip}>
            <Clock size={13} />
            <span>{zh ? "时长" : "Duration"}</span>
            <strong className="mono">{formatTrajectoryDuration(liveDurationMs, locale)}</strong>
          </span>
          <span className="traj-metric">
            <FileText size={13} />
            <span>{zh ? "轮次" : "Turns"}</span>
            <strong className="mono">{vm.summary.turnCount}</strong>
          </span>
          <span className="traj-metric" title={callsTooltip}>
            <Wrench size={13} />
            <span>{zh ? "调用" : "Calls"}</span>
            <strong className="mono">{vm.summary.callCount}</strong>
          </span>
          <span className="traj-metric">
            <Layers size={13} />
            <span>{zh ? "子调用" : "Sub-calls"}</span>
            <strong className="mono">{vm.summary.subCallCount}</strong>
          </span>
        </div>

        <div className="traj-toolbar-right">
          <button
            type="button"
            className={`traj-filter-chip${onlyErrors ? " is-active" : ""}${vm.summary.errorCount > 0 ? " has-errors" : ""}`}
            aria-pressed={onlyErrors}
            onClick={() => setOnlyErrors((v) => !v)}
          >
            <AlertCircle size={12.5} />
            <span>{zh ? "仅看异常" : "Errors only"}</span>
            {vm.summary.errorCount > 0 && (
              <span className="mono traj-error-count">{vm.summary.errorCount}</span>
            )}
          </button>

          <div className="traj-search-box">
            <Search size={13} className="traj-search-icon" />
            <input
              ref={searchInputRef}
              maxLength={128}
              type="text"
              className="traj-search-input"
              value={searchQuery}
              placeholder={zh ? "搜索" : "Search"}
              aria-label={zh ? "搜索轨迹" : "Search trajectory"}
              onChange={(ev) => setSearchQuery(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Escape") {
                  setSearchQuery("");
                  ev.currentTarget.blur();
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="traj-search-clear"
                aria-label={zh ? "清除搜索" : "Clear search"}
                onClick={() => setSearchQuery("")}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="dropdown-wrap" ref={exportWrapRef}>
            <button
              type="button"
              className="btn btn-sm traj-export-btn"
              disabled={exporting}
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((v) => !v)}
            >
              <Download size={13} />
              <span>{zh ? "导出" : "Export"}</span>
              <ChevronDown size={12} />
            </button>
            {exportOpen && (
              <div className="dropdown-menu traj-export-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="dropdown-item"
                  onClick={() => handleExport("copy-md")}
                >
                  <Copy size={13} />
                  <span>{zh ? "复制脱敏 Markdown" : "Copy sanitized Markdown"}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="dropdown-item"
                  onClick={() => handleExport("download-md")}
                >
                  <FileText size={13} />
                  <span>{zh ? "导出 Markdown (.md)" : "Export Markdown (.md)"}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="dropdown-item"
                  onClick={() => handleExport("download-json")}
                >
                  <Download size={13} />
                  <span>{zh ? "导出 JSON (.json)" : "Export JSON (.json)"}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Sticky 3-Track Stepped Swimlane */}
      {vm.rows.length > 0 && (
        <TrajectorySwimlane
          rows={vm.rows}
          matchedIds={matchedIds}
          isFiltered={isFiltered}
          activeRowId={activeRowId}
          onSelectRow={handleSwimlaneSelect}
        />
      )}

      {/* Virtualized Trajectory Rows */}
      <div className="traj-list-wrap">
        {filteredRows.length === 0 ? (
          <div className="traj-empty">
            <p>
              {isFiltered
                ? zh
                  ? "当前筛选条件下没有匹配的轨迹步骤"
                  : "No trajectory steps match the current filter"
                : zh
                  ? "当前会话暂无执行轨迹"
                  : "No execution trajectory yet"}
            </p>
            {isFiltered && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setSearchQuery("");
                  setOnlyErrors(false);
                }}
              >
                {zh ? "清除筛选" : "Clear filters"}
              </button>
            )}
          </div>
        ) : (
          <Virtuoso
            ref={virtuosoRef}
            className="traj-virtuoso"
            data={filteredRows}
            context={virtuosoContext}
            computeItemKey={(_, row) => row.rowId}
            atBottomThreshold={48}
            atBottomStateChange={(bottom) => {
              setAtBottom(bottom);
              onAtBottomChange?.(bottom);
            }}
            components={TRAJECTORY_VIRTUOSO_COMPONENTS}
            itemContent={(_, row) => {
              const isExpanded = expandedIds.has(row.rowId);
              const isActive = activeRowId === row.rowId;
              const isSplitRow = (row.lane === "tool" && !!row.toolCall) || !!row.modelCall;
              const isReasoning = row.assistantPhase === "reasoning";
              return (
                <div
                  className={`traj-item${row.isFirstInTurn && row.turnSeq > 1 ? " is-turn-start" : ""}${isActive ? " is-active" : ""}${isExpanded ? " is-expanded" : ""}`}
                >
                  <div
                    className="traj-row"
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpand(row.rowId)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        toggleExpand(row.rowId);
                      }
                    }}
                  >
                    {/* Left Turn Gutter & Status Dot */}
                    <div className="traj-gutter">
                      {row.isFirstInTurn ? (
                        <button
                          type="button"
                          className="traj-turn-link"
                          title={zh ? `在对话视图查看第 ${row.turnSeq} 轮` : `Open turn #${row.turnSeq} in Chat`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            storeActions.setConversationView("chat", row.turnSeq);
                          }}
                        >
                          {zh ? `第 ${row.turnSeq} 轮` : `Turn ${row.turnSeq}`}
                        </button>
                      ) : (
                        <span className="traj-turn-spacer" />
                      )}
                      <span
                        className={`traj-dot${
                          row.isError
                            ? " is-error"
                            : row.isRunning
                              ? " is-running"
                              : row.lane === "model"
                                ? " is-model"
                                : ""
                        }`}
                        aria-hidden="true"
                      />
                    </div>

                    {/* Semantic Role Pill */}
                    <span className={`traj-badge traj-badge-${row.badge}`}>
                      {badgeLabel(row.badge, zh)}
                    </span>

                    {/* Content Area: Two-column for Tool/Sub-tool/ModelCall, Single-column for others */}
                    {isSplitRow ? (
                      <div className={`traj-tool-cells mono${row.badge === "sub_tool" ? " is-sub" : ""}${row.badge === "model" ? " is-model-call" : ""}`}>
                        <span className="traj-tool-input" title={row.primaryText}>
                          <span className="traj-tool-name">{row.toolName ?? row.primaryText}</span>
                          {(row.modelCall?.hasImage || row.hasScreenshot) && (
                            <span
                              className="traj-inline-img-pill"
                              title={
                                row.modelCall?.hasImage
                                  ? zh
                                    ? "附带瞬态截图观察"
                                    : "Includes screenshot observation"
                                  : zh
                                    ? "含截图预览（展开查看）"
                                    : "Contains screenshot preview (expand to view)"
                              }
                            >
                              <ImageIcon size={10.5} />
                            </span>
                          )}
                          {row.toolArgs && (
                            <span className="traj-tool-args"> {row.toolArgs}</span>
                          )}
                        </span>
                        <span
                          className={`traj-tool-output${row.isError ? " is-error" : ""}`}
                          title={row.secondaryText}
                        >
                          {row.secondaryText ? (
                            <>
                              <span className="traj-tool-arrow" aria-hidden="true">→</span>
                              <span>{row.secondaryText}</span>
                            </>
                          ) : ""}
                        </span>
                      </div>
                    ) : (
                      <div
                        className={`traj-text-cell${isReasoning ? " is-reasoning" : ""}${row.badge === "user" ? " is-user" : ""}${row.isError ? " is-error" : ""}`}
                        title={row.primaryText}
                      >
                        {isReasoning && (
                          <Sparkles size={11.5} className="traj-reasoning-icon" aria-hidden="true" />
                        )}
                        <span className="traj-text-preview">{row.primaryText}</span>
                      </div>
                    )}

                    {/* Right actions: Locate in Context (when filtered) + Expand Chevron */}
                    <div className="traj-row-right">
                      {isFiltered && (
                        <button
                          type="button"
                          className="traj-locate-btn"
                          title={zh ? "清除筛选并定位回完整上下文" : "Locate in full trajectory"}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            handleLocateInContext(row.rowId);
                          }}
                        >
                          <LocateFixed size={12} />
                          <span>{zh ? "上下文" : "Context"}</span>
                        </button>
                      )}
                      <span className="traj-row-dur mono">
                        {row.durationMs != null
                          ? formatTrajectoryDuration(row.durationMs, locale)
                          : ""}
                      </span>
                      <span className="traj-row-chevron" aria-hidden="true">
                        {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </span>
                    </div>
                  </div>

                  {isExpanded && (
                    <TrajectoryRowDetail
                      row={row}
                      allowDiff={allowDiff}
                      onViewDiff={onViewDiff}
                      onOpenFile={onOpenFile}
                    />
                  )}
                </div>
              );
            }}
          />
        )}

        {!atBottom && filteredRows.length > 0 && (
          <button
            type="button"
            className="traj-jump-bottom"
            onClick={() => {
              virtuosoRef.current?.scrollToIndex({
                index: filteredRows.length - 1,
                align: "end",
                behavior: "smooth",
              });
            }}
          >
            <ArrowDown size={13} />
            <span>{zh ? "最新步骤" : "Latest"}</span>
          </button>
        )}
      </div>
    </div>
  );
};

export default TrajectoryView;

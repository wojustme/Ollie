import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import "./git-diff.css";
import {
  RefreshCw,
  RotateCcw,
  History,
  GitMerge,
  FileDiff,
  MessageSquare,
  CheckCircle2,
  X,
  Maximize2,
  PanelRight,
  PanelLeft,
  Plus,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  ChevronLeft,
  Ellipsis,
  Copy,
  Square,
  List,
  FolderTree,
  Folder,
  FolderOpen,
  Search,
  Check,
  UnfoldVertical,
  FoldVertical,
} from "lucide-react";
import "./diff-pro.css";
import { diffFilesLayout } from "../ipc/diffLayout";
import {
  adjacentFile,
  directoryProgress,
  filterDiffFiles,
  formatReviewCommentsPrompt,
  ignoreWhitespaceRows,
  remapPatchRow,
  visibleDiffTree,
  type InlineReviewComment,
} from "./diffReview";
import { ComposerPopover } from "../components/ComposerPopover";
import { LandingModal } from "../components/modals/LandingModal";
import { useI18n } from "../i18n";
import { Select } from "../components/Select";
import { SshLocation, SshOffline, useSshOnline } from "../components/SshStatus";
import * as cmd from "../ipc/commands";
import {
  buildDiffFileTree,
  buildFoldedSplitDiffRows,
  computeIntralineMap,
  createPatchLoader,
  flattenDiffFileTree,
  foldContextRows,
  parseUnifiedPatch,
  patchWindow,
  ROW_HEIGHT,
  reviewKey,
  type DiffSegment,
  type FlatDiffTreeRow,
  type FoldedDiffRow,
  type ParsedDiffRow,
  type SplitDiffRow,
} from "../ipc/patches";
import { currentComposerDraft, pushToast, storeActions, subscribeForgetThreads, useStoreSelector } from "../ipc/store";
import { effectiveMode, foreground, patchBudget } from "../ipc/performance";
import { useForeground } from "../usePerformance";
import { detectLanguageFromPath, highlightCodeHtml } from "../utils/syntax";
import type {
  DiffFileEntry,
  DiffFileStatus,
  WorktreeDiffResponse,
} from "../ipc/types";

type DiffViewLayout = "unified" | "split";
type DiffFileViewMode = "tree" | "flat";

const EMPTY_GAP_SET: ReadonlySet<number> = new Set();
const EMPTY_STR_SET: ReadonlySet<string> = new Set();

// Persist reviewed checkboxes per thread across drawer/full switches and thread navigation.
const MAX_REVIEWED_THREADS = 64;
const reviewedByThread = new Map<string, Map<string, string>>();
let persistedFileViewMode: DiffFileViewMode = "tree";

export function forgetDiffReviewedThread(threadId: string) {
  reviewedByThread.delete(threadId);
}

subscribeForgetThreads((ids) => {
  for (const id of ids) forgetDiffReviewedThread(id);
});

function splitPathParts(path: string): { basename: string; dir: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { basename: path, dir: "" };
  return { basename: path.slice(idx + 1), dir: path.slice(0, idx) };
}

function renderDiffCodeHtml(
  row: ParsedDiffRow,
  lang: string,
  segments?: DiffSegment[]
): string {
  const body = row.type === "add" || row.type === "del" || row.type === "ctx"
    ? row.text.slice(1)
    : row.text;
  if (!segments || segments.length <= 1) {
    return highlightCodeHtml(body, lang);
  }
  const emClass = row.type === "add" ? "diff-em-add" : "diff-em-del";
  return segments
    .map((seg) => {
      const inner = highlightCodeHtml(seg.text, lang);
      return seg.emphasized ? `<span class="${emClass}">${inner}</span>` : inner;
    })
    .join("");
}

const GapPatchRow = React.memo(
  ({
    colSpan,
    index,
    label,
    onExpand,
  }: {
    colSpan: number;
    index: number;
    label: string;
    onExpand: () => void;
  }) => (
    <tr className="diff-row-gap" aria-rowindex={index + 1}>
      <td colSpan={colSpan} className="diff-gap-cell">
        <button
          type="button"
          className="diff-gap-btn"
          onClick={onExpand}
          title={label}
          aria-label={label}
        >
          <span className="diff-gap-btn-inner">
            <UnfoldVertical size={12} className="diff-gap-icon" aria-hidden="true" />
            <span>{label}</span>
          </span>
        </button>
      </td>
    </tr>
  )
);

const PatchRow = React.memo(
  ({
    row,
    index,
    lang,
    segments,
    onQuote,
    quoteTitle,
  }: {
    row: ParsedDiffRow;
    index: number;
    lang: string;
    segments?: DiffSegment[];
    onQuote?: (line: number) => void;
    quoteTitle?: string;
  }) => {
    const sign = row.type === "add" ? "+" : row.type === "del" ? "-" : "";
    const lineForQuote = row.newLine ?? row.oldLine;
    const html = useMemo(() => renderDiffCodeHtml(row, lang, segments), [row, lang, segments]);
    return (
      <tr className={`diff-row-${row.type}`} aria-rowindex={index + 1}>
        <td className="diff-line-num">
          {lineForQuote != null && onQuote && (
            <button
              type="button"
              className="diff-quote-btn"
              title={quoteTitle}
              aria-label={quoteTitle}
              onClick={() => onQuote(lineForQuote)}
            >
              <Plus size={11} />
            </button>
          )}
          {row.oldLine ?? ""}
        </td>
        <td className="diff-line-num">{row.newLine ?? ""}</td>
        <td className="diff-line-sign" aria-hidden="true">{sign}</td>
        <td
          className="diff-line-code"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </tr>
    );
  }
);

const SplitPatchRow = React.memo(
  ({
    item,
    index,
    lang,
    intraline,
    onQuote,
    quoteTitle,
  }: {
    item: SplitDiffRow;
    index: number;
    lang: string;
    intraline: Map<number, DiffSegment[]>;
    onQuote?: (line: number) => void;
    quoteTitle?: string;
  }) => {
    const isPair = item.kind === "pair";
    const left = isPair ? item.left : undefined;
    const right = isPair ? item.right : undefined;
    const leftSegs = left ? intraline.get(left.idx) : undefined;
    const rightSegs = right ? intraline.get(right.idx) : undefined;
    const leftHtml = useMemo(
      () => (left ? renderDiffCodeHtml(left.row, lang, leftSegs) : ""),
      [left, lang, leftSegs]
    );
    const rightHtml = useMemo(
      () =>
        right
          ? left && right.row === left.row && rightSegs === leftSegs
            ? leftHtml
            : renderDiffCodeHtml(right.row, lang, rightSegs)
          : "",
      [right, lang, rightSegs, left, leftSegs, leftHtml]
    );
    if (item.kind === "hunk" || item.kind === "meta") {
      return (
        <tr className={`diff-row-${item.kind}`} aria-rowindex={index + 1}>
          <td colSpan={6} className="diff-line-code">
            {item.text}
          </td>
        </tr>
      );
    }
    const leftCls = left ? `diff-row-${left.row.type}` : "diff-cell-empty";
    const rightCls = right ? `diff-row-${right.row.type}` : "diff-cell-empty";
    const rightLine = right?.row.newLine ?? right?.row.oldLine ?? null;

    return (
      <tr aria-rowindex={index + 1}>
        <td className={`diff-line-num ${leftCls}`}>{left?.row.oldLine ?? ""}</td>
        <td className={`diff-line-sign ${leftCls}`} aria-hidden="true">
          {left?.row.type === "del" ? "-" : ""}
        </td>
        <td
          className={`diff-split-cell-code ${leftCls}`}
          title={left?.row.text.slice(1)}
          dangerouslySetInnerHTML={{ __html: leftHtml }}
        />
        <td className={`diff-line-num diff-split-divider ${rightCls}`}>
          {rightLine != null && onQuote && (
            <button
              type="button"
              className="diff-quote-btn"
              title={quoteTitle}
              aria-label={quoteTitle}
              onClick={() => onQuote(rightLine)}
            >
              <Plus size={11} />
            </button>
          )}
          {right?.row.newLine ?? ""}
        </td>
        <td className={`diff-line-sign ${rightCls}`} aria-hidden="true">
          {right?.row.type === "add" ? "+" : ""}
        </td>
        <td
          className={`diff-split-cell-code ${rightCls}`}
          title={right?.row.text.slice(1)}
          dangerouslySetInnerHTML={{ __html: rightHtml }}
        />
      </tr>
    );
  }
);

const PatchTable = React.memo(
  ({
    rows,
    width,
    filePath,
    layout,
    expandedGaps,
    onExpandGap,
    onQuoteLine,
    hunkJumpRef,
  }: {
    rows: ParsedDiffRow[];
    width: number;
    filePath: string;
    layout: DiffViewLayout;
    expandedGaps: ReadonlySet<number>;
    onExpandGap: (gapId: number) => void;
    onQuoteLine: (line: number) => void;
    hunkJumpRef: React.MutableRefObject<((dir: 1 | -1) => void) | null>;
  }) => {
    const { locale, t } = useI18n();
    const isZh = locale === "zh-CN";
    const lang = useMemo(() => detectLanguageFromPath(filePath), [filePath]);
    const basename = useMemo(() => splitPathParts(filePath).basename, [filePath]);
    const intraline = useMemo(() => computeIntralineMap(rows), [rows]);
    const foldedRows = useMemo(
      () => foldContextRows(rows, expandedGaps),
      [rows, expandedGaps]
    );
    const splitRows = useMemo(
      () => (layout === "split" ? buildFoldedSplitDiffRows(foldedRows) : null),
      [layout, foldedRows]
    );
    const totalCount = splitRows ? splitRows.length : foldedRows.length;
    const hunkIndices = useMemo(() => {
      const list: number[] = [];
      if (splitRows) {
        splitRows.forEach((r, idx) => {
          if (r.kind === "hunk") list.push(idx);
        });
      } else {
        foldedRows.forEach((item, idx) => {
          if (item.kind === "row" && item.row.type === "hunk") list.push(idx);
        });
      }
      return list;
    }, [foldedRows, splitRows]);

    const formatGapLabel = useCallback(
      (count: number) =>
        isZh
          ? `展开 ${count} 行未变更上下文`
          : `Expand ${count} unchanged ${count === 1 ? "line" : "lines"}`,
      [isZh]
    );

    const viewport = useRef<HTMLDivElement>(null);
    const [height, setHeight] = useState(640);
    const [scroll, setScroll] = useState(0);
    const shown = splitRows ?? foldedRows;
    const previous = useRef({ rows, filePath, shown });
    const scrollTop = useRef(0);
    const range = patchWindow(totalCount, scroll, height);

    useLayoutEffect(() => {
      const pane = viewport.current!;
      const observer = new ResizeObserver(([entry]) => {
        if (entry) setHeight(entry.contentRect.height);
      });
      const measure = () => {
        scrollTop.current = pane.scrollTop;
        setScroll(Math.floor(pane.scrollTop / (8 * ROW_HEIGHT)) * 8 * ROW_HEIGHT);
      };
      observer.observe(pane);
      pane.addEventListener("scroll", measure, { passive: true });
      return () => {
        observer.disconnect();
        pane.removeEventListener("scroll", measure);
      };
    }, []);

    useLayoutEffect(() => {
      const pane = viewport.current!;
      const last = previous.current;
      previous.current = { rows, filePath, shown };
      if (last.rows !== rows || last.filePath !== filePath) {
        pane.scrollTo(0, 0);
      } else if (shown !== last.shown) {
        const top = Math.floor(scrollTop.current / ROW_HEIGHT);
        const mapped = remapPatchRow(last.shown, shown, top);
        pane.scrollTop = mapped * ROW_HEIGHT + scrollTop.current % ROW_HEIGHT;
      }
      scrollTop.current = pane.scrollTop;
      setScroll(Math.floor(pane.scrollTop / (8 * ROW_HEIGHT)) * 8 * ROW_HEIGHT);
    }, [rows, filePath, shown]);

    useLayoutEffect(() => {
      const pane = viewport.current;
      if (!pane) return;
      const maxScroll = Math.max(0, totalCount * ROW_HEIGHT - height);
      if (scroll > maxScroll) {
        const clamped =
          Math.floor(Math.min(pane.scrollTop, maxScroll) / (8 * ROW_HEIGHT)) * 8 * ROW_HEIGHT;
        setScroll(Math.max(0, clamped));
      }
    }, [totalCount, height, scroll]);

    useEffect(() => {
      hunkJumpRef.current = (dir: 1 | -1) => {
        const pane = viewport.current;
        if (!pane || hunkIndices.length === 0) return;
        const curRow = Math.floor(pane.scrollTop / ROW_HEIGHT);
        let target: number | undefined;
        if (dir === 1) {
          target = hunkIndices.find((idx) => idx > curRow + 1) ?? hunkIndices[0];
        } else {
          for (let i = hunkIndices.length - 1; i >= 0; i--) {
            if (hunkIndices[i]! < curRow - 1) {
              target = hunkIndices[i];
              break;
            }
          }
          if (target === undefined) target = hunkIndices[hunkIndices.length - 1];
        }
        if (target !== undefined) {
          pane.scrollTo({
            top: Math.max(0, target * ROW_HEIGHT - ROW_HEIGHT),
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          });
        }
      };
      return () => {
        hunkJumpRef.current = null;
      };
    }, [hunkIndices, hunkJumpRef]);

    const poolSize = Math.max(1, range.end - range.first);

    if (splitRows) {
      return (
        <div ref={viewport} className="diff-viewer-wrap" tabIndex={0} role="region" aria-label={filePath}>
          <table className="diff-split-table" aria-rowcount={splitRows.length}>
            <colgroup>
              <col style={{ width: 44 }} />
              <col style={{ width: 20 }} />
              <col />
              <col style={{ width: 44 }} />
              <col style={{ width: 20 }} />
              <col />
            </colgroup>
            <tbody>
              <tr aria-hidden="true" style={{ height: range.first * ROW_HEIGHT }} />
              {splitRows.slice(range.first, range.end).map((item, slot) => {
                const displayIdx = range.first + slot;
                const slotKey = displayIdx % poolSize;
                if (item.kind === "gap" && item.gapId !== undefined && item.count !== undefined) {
                  const gapId = item.gapId;
                  return (
                    <GapPatchRow
                      key={`gap-${slotKey}`}
                      colSpan={6}
                      index={displayIdx}
                      label={formatGapLabel(item.count)}
                      onExpand={() => onExpandGap(gapId)}
                    />
                  );
                }
                const rightLine = item.right?.row.newLine ?? item.right?.row.oldLine ?? null;
                return (
                  <SplitPatchRow
                    key={`row-${slotKey}`}
                    item={item}
                    index={displayIdx}
                    lang={lang}
                    intraline={intraline}
                    onQuote={onQuoteLine}
                    quoteTitle={
                      rightLine != null
                        ? t("diffQuoteLine", { file: basename, line: rightLine })
                        : undefined
                    }
                  />
                );
              })}
              <tr
                aria-hidden="true"
                style={{ height: Math.max(0, splitRows.length - range.end) * ROW_HEIGHT }}
              />
            </tbody>
          </table>
        </div>
      );
    }

    return (
      <div ref={viewport} className="diff-viewer-wrap" tabIndex={0} role="region" aria-label={filePath}>
        <table
          className="diff-table"
          aria-rowcount={foldedRows.length}
          style={{ minWidth: `calc(140px + ${width}ch)` }}
        >
          <tbody>
            <tr aria-hidden="true" style={{ height: range.first * ROW_HEIGHT }} />
            {foldedRows.slice(range.first, range.end).map((item, slot) => {
              const displayIdx = range.first + slot;
              const slotKey = displayIdx % poolSize;
              if (item.kind === "gap") {
                return (
                  <GapPatchRow
                    key={`gap-${slotKey}`}
                    colSpan={4}
                    index={displayIdx}
                    label={formatGapLabel(item.count)}
                    onExpand={() => onExpandGap(item.gapId)}
                  />
                );
              }
              const line = item.row.newLine ?? item.row.oldLine;
              return (
                <PatchRow
                  key={`row-${slotKey}`}
                  row={item.row}
                  index={displayIdx}
                  lang={lang}
                  segments={intraline.get(item.idx)}
                  onQuote={onQuoteLine}
                  quoteTitle={
                    line != null
                      ? t("diffQuoteLine", { file: basename, line })
                      : undefined
                  }
                />
              );
            })}
            <tr
              aria-hidden="true"
              style={{ height: Math.max(0, foldedRows.length - range.end) * ROW_HEIGHT }}
            />
          </tbody>
        </table>
      </div>
    );
  }
);

function statusLetter(status: DiffFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
  }
}

interface GitDiffPaneProps {
  mode: "full" | "drawer";
  canSplit: boolean;
  fullWidth: number;
}

export const GitDiffPane: React.FC<GitDiffPaneProps> = ({ mode: paneMode, canSplit, fullWidth }) => {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const activeThreadId = useStoreSelector((s) => s.activeThreadId);
  const thread = useStoreSelector((s) =>
    s.activeThreadId ? s.threads.find((th) => th.threadId === s.activeThreadId) ?? null : null
  );
  const project = useStoreSelector((s) => {
    const active = s.activeThreadId
      ? s.threads.find((th) => th.threadId === s.activeThreadId) ?? null
      : null;
    return active?.projectId
      ? s.projects.find((p) => p.projectId === active.projectId) ?? null
      : null;
  });
  const diffTurnSeq = useStoreSelector((s) => s.diffTurnSeq);
  const diffSelectedFile = useStoreSelector((s) => s.diffSelectedFile);
  const modalOpen = useStoreSelector((s) => s.activeModal !== null);
  const perfMode = useStoreSelector(effectiveMode);
  const budget = patchBudget(perfMode, useForeground());
  const lastSnapshot = useStoreSelector((s) =>
    s.activeThreadId ? s.turnsByThread[s.activeThreadId]?.at(-1)?.postSnapshotRef : null
  );
  const historyEpoch = thread?.historyEpoch;
  const online = useSshOnline(project?.ssh);
  const isSsh = Boolean(project?.ssh);
  const hasProject = !!project && online;
  const pending = useStoreSelector((s) => !!activeThreadId &&
    !!(s.preparingThreads[activeThreadId] || s.forkingThreads[activeThreadId]));
  const busy = pending || !!thread && ["running", "awaiting_approval", "awaiting_question"].includes(thread.status);


  const [snapshotSeqs, setSnapshotSeqs] = useState<number[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [viewLayout, setViewLayout] = useState<DiffViewLayout>("unified");
  const [fileViewMode, setFileViewMode] = useState<DiffFileViewMode>(persistedFileViewMode);
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewedRevision, setReviewedRevision] = useState(0);
  const [unreviewedOnly, setUnreviewedOnly] = useState(false);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [reviewComments, setReviewComments] = useState<InlineReviewComment[]>([]);
  const [pendingComment, setPendingComment] = useState<{ path: string; line: number; text: string } | null>(null);
  const [dockedOpen, setDockedOpen] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [preferredFilesWidth, setFilesWidth] = useState(260);
  const { canDock, max: maxFilesWidth, width: filesWidth } = diffFilesLayout(fullWidth, preferredFilesWidth);
  const filesOpen = canDock ? dockedOpen : pickerOpen;
  const setFilesOpen = canDock ? setDockedOpen : setPickerOpen;
  const filesButtonRef = useRef<HTMLButtonElement>(null);
  const fileList = useRef<VirtuosoHandle>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const filesAsideRef = useRef<HTMLElement | null>(null);
  const filesDragRef = useRef<{ pointerId: number; offset: number } | null>(null);
  const hunkJumpRef = useRef<((dir: 1 | -1) => void) | null>(null);

  const changeFileViewMode = useCallback((next: DiffFileViewMode) => {
    persistedFileViewMode = next;
    setFileViewMode(next);
  }, []);

  useLayoutEffect(() => {
    if (!canDock) filesDragRef.current = null;
    else setPickerOpen(false);
  }, [canDock]);

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    filesButtonRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (canDock || !pickerOpen) return;
    filesAsideRef.current?.querySelector("input")?.focus({ preventScroll: true });
    function outside(event: Event) {
      if (!(event.target instanceof Node) || filesAsideRef.current?.contains(event.target) ||
          filesButtonRef.current?.contains(event.target)) return;
      setPickerOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        closePicker();
      }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [canDock, pickerOpen, closePicker]);

  useEffect(() => {
    if (!activeThreadId || !hasProject) {
      setSnapshotSeqs([]);
      return;
    }
    let live = true;
    void cmd
      .listSnapshotSeqs(activeThreadId)
      .then((seqs) => {
        if (live) setSnapshotSeqs(seqs.reverse());
      })
      .catch((err) => {
        if (live) pushToast(String(err), "error");
      });
    return () => {
      live = false;
    };
  }, [activeThreadId, hasProject, lastSnapshot, refresh, historyEpoch]);

  const scopeOptions = useMemo(
    () => [
      { value: "live", label: t("liveWorkingTree") },
      ...snapshotSeqs.map((seq) => ({
        value: String(seq),
        label: t("turnSnapshot", { seq }),
      })),
    ],
    [snapshotSeqs, t]
  );

  const summarySeqRef = useRef(0);
  const [summary, setSummary] = useState<{
    id: number;
    seq: number | null;
    diff: WorktreeDiffResponse;
    statsHydrated: boolean;
  } | null>(null);
  const [hydratedStats, setHydratedStats] = useState<{
    summaryId: number;
    totalAdditions: number;
    totalDeletions: number;
    byPath: ReadonlyMap<string, { additions: number; deletions: number }>;
  } | null>(null);
  const [patch, setPatch] = useState<{ file: DiffFileEntry; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const activeSummary = summary?.seq === diffTurnSeq ? summary : null;
  const diff = activeSummary?.diff ?? null;
  const activeStats =
    activeSummary && hydratedStats?.summaryId === activeSummary.id ? hydratedStats : null;
  const statsPending = Boolean(activeSummary && !activeSummary.statsHydrated && !activeStats);
  const totalAdditions = activeStats ? activeStats.totalAdditions : diff?.totalAdditions ?? 0;
  const totalDeletions = activeStats ? activeStats.totalDeletions : diff?.totalDeletions ?? 0;
  const loading = !diff && !loadError;
  const [selectedPath, setSelectedPath] = useState<string | null>(diffSelectedFile);
  const previewPath = useEffectEvent(() => diffSelectedFile ?? selectedPath ?? "");

  // Sync external file jump target from store
  useEffect(() => {
    if (diffSelectedFile) {
      setFilterQuery("");
      setUnreviewedOnly(false);
      setCollapsedDirs(new Set());
      setPickerOpen(false);
      setSelectedPath(diffSelectedFile);
      storeActions.setDiffSelectedFile(null);
    }
  }, [diffSelectedFile]);

  const [landingThread, setLandingThread] = useState<string | null>(null);
  const landOpen = !!landingThread && landingThread === activeThreadId;
  useEffect(() => {
    if (!online || busy) {
      setLandingThread(null);
    }
  }, [online, busy]);
  useEffect(() => setLandingThread(null), [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId || !hasProject) {
      setLoadError(null);
      setSummary(null);
      setHydratedStats(null);
      setPatch(null);
      return;
    }
    const summaryId = ++summarySeqRef.current;
    let live = true;
    setLoadError(null);
    setSummary(null);
    setHydratedStats(null);
    setPatch(null);
    // Two-stage local summary: skip --numstat in Stage 1 so the full file list
    // and first 128 KiB preview patch render immediately, then hydrate counts
    // against the pinned headRef without resetting diff/selectPatch references.
    const stage1Options = isSsh ? undefined : { includeStats: false };
    void cmd
      .getThreadDiffSummary(activeThreadId, diffTurnSeq, previewPath(), stage1Options)
      .then((stage1) => {
        if (!live) return;
        const hasStats =
          isSsh ||
          stage1.files.length === 0 ||
          stage1.totalAdditions > 0 ||
          stage1.totalDeletions > 0 ||
          stage1.files.some((f) => f.additions > 0 || f.deletions > 0);
        setSummary({
          id: summaryId,
          seq: diffTurnSeq,
          diff: stage1,
          statsHydrated: hasStats,
        });
        if (diffTurnSeq == null) {
          storeActions.setDiffCount(activeThreadId, stage1.files.length, hasStats
            ? { additions: stage1.totalAdditions, deletions: stage1.totalDeletions }
            : undefined);
        }
        if (!hasStats) {
          void cmd
            .getThreadDiffSummary(activeThreadId, diffTurnSeq, undefined, {
              includeStats: true,
              headRef: diffTurnSeq == null && stage1.headRef ? stage1.headRef : null,
            })
            .then((stage2) => {
              if (!live) return;
              const byPath = new Map<string, { additions: number; deletions: number }>();
              for (const f of stage2.files) {
                byPath.set(f.path, { additions: f.additions, deletions: f.deletions });
              }
              if (diffTurnSeq == null && stage2.files.length === stage1.files.length &&
                  stage1.files.every((file) => byPath.has(file.path))) {
                storeActions.setDiffCount(activeThreadId, stage1.files.length, {
                  additions: stage2.totalAdditions, deletions: stage2.totalDeletions,
                });
              }
              setHydratedStats({
                summaryId,
                totalAdditions: stage2.totalAdditions,
                totalDeletions: stage2.totalDeletions,
                byPath,
              });
            })
            .catch(() => {
              if (!live) return;
              setHydratedStats({
                summaryId,
                totalAdditions: stage1.totalAdditions,
                totalDeletions: stage1.totalDeletions,
                byPath: new Map(),
              });
            });
        }
      })
      .catch((err) => {
        if (live) setLoadError(String(err));
      });
    return () => {
      live = false;
    };
  }, [activeThreadId, hasProject, isSsh, diffTurnSeq, refresh, lastSnapshot, historyEpoch]);

  // Keep only matching revisions in this view. Replacing a file at the
  // same path or switching to an earlier turn cannot inherit a newer mark.
  const reviewedSet: ReadonlySet<string> = useMemo(() => {
    void reviewedRevision;
    const marks = activeThreadId && reviewedByThread.get(activeThreadId);
    if (!marks || !diff) return EMPTY_STR_SET;
    return new Set(diff.files
      .filter((file) => marks.get(file.path) === reviewKey(file, diff.baseRef, diff.headRef))
      .map((file) => file.path));
  }, [activeThreadId, diff, reviewedRevision]);

  const totalFilesCount = diff?.files.length ?? 0;
  const reviewedCount = reviewedSet.size;

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const filteredFiles = useMemo(
    () => diff ? filterDiffFiles(diff.files, normalizedFilter, reviewedSet, unreviewedOnly) : [],
    [diff, normalizedFilter, reviewedSet, unreviewedOnly]
  );
  const fileTree = useMemo(
    () => fileViewMode === "tree" && diff ? buildDiffFileTree(diff.files) : [],
    [fileViewMode, diff]
  );
  const progress = useMemo(() => directoryProgress(fileTree, reviewedSet), [fileTree, reviewedSet]);
  const visibleTree = useMemo(
    () => filteredFiles === diff?.files ? fileTree : visibleDiffTree(fileTree, new Set(filteredFiles)),
    [diff, fileTree, filteredFiles]
  );
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(EMPTY_STR_SET);
  useEffect(() => setSearchCollapsed(EMPTY_STR_SET), [normalizedFilter, unreviewedOnly]);
  const filtering = !!normalizedFilter || unreviewedOnly;
  const flatTreeRows = useMemo(
    () => flattenDiffFileTree(visibleTree, filtering ? searchCollapsed : collapsedDirs),
    [visibleTree, filtering, searchCollapsed, collapsedDirs]
  );
  const toggleDir = (dirPath: string) => {
    const update = filtering ? setSearchCollapsed : setCollapsedDirs;
    update((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };
  const navFiles = useMemo(() => fileViewMode === "flat" ? filteredFiles : flatTreeRows
    .filter((row): row is Extract<FlatDiffTreeRow, { kind: "file" }> => row.kind === "file")
    .map((row) => row.node.file), [fileViewMode, flatTreeRows, filteredFiles]);

  const selectedFile = useMemo(
    () => filteredFiles.find((file) => file.path === selectedPath) ?? filteredFiles[0] ?? null,
    [filteredFiles, selectedPath]
  );
  const currentReviewed = !!selectedFile && reviewedSet.has(selectedFile.path);
  const canMoveFile = navFiles.length > 1 || (navFiles.length === 1 && navFiles[0] !== selectedFile);
  const clearFilters = () => {
    setFilterQuery("");
    setUnreviewedOnly(false);
  };
  const listIndex = useMemo(() => {
    if (!selectedFile) return -1;
    return fileViewMode === "tree"
      ? flatTreeRows.findIndex((row) => row.kind === "file" && row.node.file === selectedFile)
      : filteredFiles.indexOf(selectedFile);
  }, [selectedFile, fileViewMode, flatTreeRows, filteredFiles]);

  useEffect(() => {
    if (!filesOpen || listIndex < 0) return;
    const frame = requestAnimationFrame(() => fileList.current?.scrollIntoView({ index: listIndex }));
    return () => cancelAnimationFrame(frame);
  }, [listIndex, filesOpen, fileViewMode, selectedFile]);

  const toggleReviewed = useCallback(
    (file: DiffFileEntry) => {
      if (!activeThreadId || !diff) return;
      const marks = reviewedByThread.get(activeThreadId) ?? new Map<string, string>();
      const key = reviewKey(file, diff.baseRef, diff.headRef);
      if (marks.get(file.path) === key) marks.delete(file.path);
      else {
        marks.set(file.path, key);
        if (unreviewedOnly && file === selectedFile) {
          const next = adjacentFile(navFiles, file.path, 1);
          if (next && next !== file) setSelectedPath(next.path);
        }
      }
      reviewedByThread.delete(activeThreadId);
      if (marks.size > 0) {
        reviewedByThread.set(activeThreadId, marks);
        while (reviewedByThread.size > MAX_REVIEWED_THREADS) {
          const oldest = reviewedByThread.keys().next().value;
          if (oldest === undefined) break;
          reviewedByThread.delete(oldest);
        }
      }
      setReviewedRevision((v) => v + 1);
    },
    [activeThreadId, diff, unreviewedOnly, selectedFile, navFiles]
  );

  const selectPatch = useMemo(() => {
    if (!activeThreadId || !diff || !online) return null;
    return createPatchLoader(async (file) => {
      const response = await cmd.getThreadFileDiff(
        activeThreadId,
        diffTurnSeq,
        file.path,
        file.oldPath,
        diffTurnSeq == null ? diff.headRef : null,
        true
      );
      return response.files.find((f) => f.path === file.path)?.patch ?? "";
    });
  }, [activeThreadId, diff, diffTurnSeq, online]);

  useEffect(() => {
    selectPatch?.setCapacity(budget.files);
  }, [selectPatch, budget.files]);

  const chooseFile = useCallback(
    (file: DiffFileEntry) => {
      if (pickerOpen) closePicker();
      const text = file.patch || selectPatch?.cached(file);
      if (text === undefined) {
        setPatch(null);
        setSelectedPath(file.path);
        return;
      }
      flushSync(() => {
        setSelectedPath(file.path);
        setPatch({ file, text });
      });
    },
    [selectPatch, pickerOpen, closePicker]
  );

  const moveFile = useCallback((direction: 1 | -1) => {
    const next = adjacentFile(navFiles, selectedFile?.path ?? null, direction);
    if (next) chooseFile(next);
  }, [navFiles, selectedFile, chooseFile]);

  useEffect(() => {
    if (import.meta.env.VITE_OLLIE_BENCH !== "1" || !selectPatch || !diff) return;
    window.ollieBenchSelect = (path) => chooseFile(diff.files.find((f) => f.path === path)!);
    window.ollieBenchCached = (index) => selectPatch.peek(diff.files[index]!) !== undefined;
    return () => {
      delete window.ollieBenchSelect;
      delete window.ollieBenchCached;
    };
  }, [selectPatch, diff, chooseFile]);

  useEffect(() => {
    if (!selectPatch || !selectedFile || selectedFile.patch || patch?.file === selectedFile) return;
    return selectPatch({
      file: selectedFile,
      show: (text) => setPatch({ file: selectedFile, text }),
      fail: (err) => {
        pushToast(String(err), "error");
        setPatch({ file: selectedFile, text: "" });
      },
    });
  }, [selectPatch, selectedFile, patch?.file]);

  const patchText = selectedFile?.patch || (patch?.file === selectedFile ? patch.text : null);
  const parsedPatch = useMemo(() => {
    if (!patchText) return null;
    const parsed = parseUnifiedPatch(patchText);
    if (!ignoreWhitespace) return parsed;
    return { ...parsed, rows: ignoreWhitespaceRows(parsed.rows) };
  }, [patchText, ignoreWhitespace]);
  const patchTruncated = Boolean(
    patchText && (patchText.includes("patch truncated") || patchText.includes("truncated after"))
  );

  // Per-file expanded context gaps (auto-resets synchronously when file/patch changes)
  const currentFilePath = selectedFile?.path ?? "";
  const [gapState, setGapState] = useState<{
    path: string;
    text: string | null;
    ids: ReadonlySet<number>;
  }>({
    path: "",
    text: null,
    ids: EMPTY_GAP_SET,
  });
  const expandedGaps =
    gapState.path === currentFilePath && gapState.text === patchText
      ? gapState.ids
      : EMPTY_GAP_SET;

  const allGapIds = useMemo(() => {
    if (!parsedPatch) return [];
    return foldContextRows(parsedPatch.rows, EMPTY_GAP_SET)
      .filter((item): item is Extract<FoldedDiffRow, { kind: "gap" }> => item.kind === "gap")
      .map((item) => item.gapId);
  }, [parsedPatch]);

  const hasCollapsedGaps = useMemo(
    () => allGapIds.some((id) => !expandedGaps.has(id)),
    [allGapIds, expandedGaps]
  );

  const handleExpandGap = useCallback(
    (gapId: number) => {
      setGapState((prev) => {
        const same = prev.path === currentFilePath && prev.text === patchText;
        const next = new Set(same ? prev.ids : []);
        next.add(gapId);
        return { path: currentFilePath, text: patchText, ids: next };
      });
    },
    [currentFilePath, patchText]
  );

  const handleToggleAllContext = useCallback(() => {
    setGapState((prev) => {
      const same = prev.path === currentFilePath && prev.text === patchText;
      const current = same ? prev.ids : EMPTY_GAP_SET;
      const anyCollapsed = allGapIds.some((id) => !current.has(id));
      return {
        path: currentFilePath,
        text: patchText,
        ids: anyCollapsed ? new Set(allGapIds) : EMPTY_GAP_SET,
      };
    });
  }, [currentFilePath, patchText, allGapIds]);

  useEffect(() => {
    if (!budget.preload || !diff || !selectedFile || !selectPatch || patchText === null) return;
    const next = adjacentFile(navFiles, selectedFile.path, 1);
    if (!next || next === selectedFile) return;
    const timer = window.setTimeout(() => {
      if (foreground()) selectPatch.preload(next);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [budget.preload, diff, selectedFile, selectPatch, patchText, navFiles]);

  // Drawer shortcuts are scoped to the focused pane so they never steal composer input.
  useEffect(() => {
    if (modalOpen || landOpen || !diff || diff.files.length === 0) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (ev.isComposing || ev.defaultPrevented || target?.closest('[role="combobox"][aria-expanded="true"], .diff-more-menu') ||
          (paneMode === "drawer" && !paneRef.current?.contains(target))) return;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.key === "n") {
        ev.preventDefault();
        hunkJumpRef.current?.(1);
      } else if (ev.key === "p") {
        ev.preventDefault();
        hunkJumpRef.current?.(-1);
      } else if (ev.key === "r" && !ev.repeat && selectedFile) {
        ev.preventDefault();
        toggleReviewed(selectedFile);
      } else if (ev.key === "j" || ev.key === "k") {
        ev.preventDefault();
        moveFile(ev.key === "j" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paneMode, modalOpen, landOpen, diff, selectedFile, moveFile, toggleReviewed]);

  const sendTextToComposer = useCallback(
    (snippet: string, toastMessage: string) => {
      if (!activeThreadId) return;
      const threadDraft = currentComposerDraft(activeThreadId);
      const current = threadDraft.read().prompt;
      const needsGap = current.length > 0 && !/\s$/.test(current);
      threadDraft.setPrompt(`${current}${needsGap ? "\n" : ""}${snippet}`);
      pushToast(toastMessage, "info");
      if (paneMode === "full") {
        storeActions.toggleDiffDrawer(canSplit);
      }
      requestAnimationFrame(() => {
        const editor = document.querySelector<HTMLElement>(".composer-textarea");
        editor?.focus();
      });
    },
    [activeThreadId, paneMode, canSplit]
  );

  const handleQuoteLine = useCallback(
    (line: number) => {
      if (!activeThreadId || !selectedFile) return;
      setPendingComment({ path: selectedFile.path, line, text: "" });
    },
    [activeThreadId, selectedFile]
  );

  const handleQuickQuote = useCallback(
    (path: string, line: number) => {
      const refStr = `${path}:L${line}`;
      sendTextToComposer(`\`${refStr}\` `, t("diffQuotedToast", { ref: refStr }));
      setPendingComment(null);
    },
    [sendTextToComposer, t]
  );

  const handleAddReviewComment = useCallback(() => {
    if (!pendingComment) return;
    const body = pendingComment.text.trim();
    if (!body) {
      handleQuickQuote(pendingComment.path, pendingComment.line);
      return;
    }
    setReviewComments((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        path: pendingComment.path,
        line: pendingComment.line,
        text: body,
      },
    ]);
    setPendingComment(null);
  }, [pendingComment, handleQuickQuote]);

  const handleSendAllReviewComments = useCallback(() => {
    if (reviewComments.length === 0) return;
    const formatted = formatReviewCommentsPrompt(reviewComments, locale);
    const count = reviewComments.length;
    setReviewComments([]);
    sendTextToComposer(
      formatted,
      isZh ? `已将 ${count} 条审阅批注填入输入框` : `Inserted ${count} review comment(s) into composer`
    );
  }, [reviewComments, locale, isZh, sendTextToComposer]);

  const handleFilesPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (filesDragRef.current || ev.button !== 0 || !ev.isPrimary) return;
    ev.preventDefault();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    filesDragRef.current = { pointerId: ev.pointerId, offset: filesWidth - ev.clientX };
  };

  const handleFilesResize = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (filesDragRef.current?.pointerId !== ev.pointerId || !filesAsideRef.current) return;
    const next = diffFilesLayout(fullWidth, ev.clientX + filesDragRef.current.offset).width;
    filesAsideRef.current.style.width = `${next}px`;
    if (ev.type === "pointerup") {
      filesDragRef.current = null;
      setFilesWidth(next);
    }
  };

  const handleFilesCancel = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (filesDragRef.current?.pointerId !== ev.pointerId) return;
    filesDragRef.current = null;
    if (filesAsideRef.current) filesAsideRef.current.style.width = `${filesWidth}px`;
  };

  const copyPatch = async () => {
    if (!patchText) return;
    try {
      await navigator.clipboard.writeText(patchText);
      pushToast(t("copied"));
    } catch (error) {
      pushToast(String(error), "error");
    }
  };

  if (!thread) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <FileDiff size={22} />
        </div>
        <h3>{t("noThreadSelectedTitle")}</h3>
      </div>
    );
  }

  if (!thread.projectId) {
    return (
      <div className="empty-state">
        <div className="empty-state-icon">
          <MessageSquare size={22} />
        </div>
        <h3>{t("directChatNoDiffTitle")}</h3>
        <p>{t("directChatNoDiffSubtitle")}</p>
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginTop: 8 }}
          onClick={() => storeActions.setActiveTab("chat")}
        >
          <MessageSquare size={14} />
          <span>{t("backToChat")}</span>
        </button>
      </div>
    );
  }

  if (!online) {
    return <div className="empty-state"><SshOffline projectId={thread.projectId} diff /></div>;
  }

  return (
    <div className="diff-pane" ref={paneRef}>
      {project?.ssh && (
        <SshLocation ssh={project.ssh} path={thread.worktreePath} branch={thread.worktreeBranch} />
      )}
      <div className="diff-toolbar">
        <div className="diff-toolbar-left">
          <button
            type="button"
            ref={filesButtonRef}
            className={`icon-btn diff-files-toggle${filesOpen ? " active" : ""}`}
            disabled={!totalFilesCount}
            aria-expanded={!!totalFilesCount && filesOpen}
            title={t("diffToggleFiles")}
            aria-label={t("diffToggleFiles")}
            onClick={() => setFilesOpen((v) => !v)}
          >
            <PanelLeft size={14} />
            {totalFilesCount > 0 && <span>{totalFilesCount}</span>}
          </button>

          <Select
            size="compact"
            value={diffTurnSeq == null ? "live" : String(diffTurnSeq)}
            onChange={(val) => {
              storeActions.setDiffTurnSeq(val === "live" ? null : Number(val));
            }}
            ariaLabel={isZh ? "变更范围" : "Diff scope"}
            menuMinWidth={220}
            options={scopeOptions}
          />
        </div>

        <div className="diff-toolbar-right">
          {paneMode === "full" && (
            <div className="diff-view-switch" role="group" aria-label={isZh ? "对比视图" : "Diff view"}>
              <button
                type="button"
                className={`diff-view-btn${viewLayout === "unified" ? " active" : ""}`}
                aria-pressed={viewLayout === "unified"}
                onClick={() => setViewLayout("unified")}
              >
                {t("diffViewUnified")}
              </button>
              <button
                type="button"
                className={`diff-view-btn${viewLayout === "split" ? " active" : ""}`}
                aria-pressed={viewLayout === "split"}
                onClick={() => setViewLayout("split")}
              >
                {t("diffViewSplit")}
              </button>
            </div>
          )}

          <button
            type="button"
            className="icon-btn"
            disabled={!parsedPatch}
            title={t("diffPrevHunk")}
            aria-label={t("diffPrevHunk")}
            onClick={() => hunkJumpRef.current?.(-1)}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={!parsedPatch}
            title={t("diffNextHunk")}
            aria-label={t("diffNextHunk")}
            onClick={() => hunkJumpRef.current?.(1)}
          >
            <ChevronDown size={14} />
          </button>

          <button
            type="button"
            className="icon-btn"
            disabled={loading}
            title={t("refreshDiff")}
            aria-label={t("refreshDiff")}
            onClick={() => setRefresh((n) => n + 1)}
          >
            <RefreshCw size={13.5} />
          </button>

          <ComposerPopover
            label={isZh ? "更多变更操作" : "More diff actions"}
            panelClass="diff-more-menu"
            alignRight
            trigger={<Ellipsis size={16} />}
          >
            {(dismiss) => (
              <>
                <button type="button" className="compose-menu-item" disabled={!patchText}
                  onClick={() => { dismiss(); void copyPatch(); }}>
                  <Copy size={14} />
                  {isZh ? "复制当前文件补丁" : "Copy file patch"}
                </button>
                {thread.worktreePath && (
                  <button type="button" className="compose-menu-item" disabled={busy}
                    onClick={() => { dismiss(); setLandingThread(thread.threadId); }}>
                    <GitMerge size={14} />
                    {t("landWorktree")}
                  </button>
                )}
                {project?.isGitRepo && (thread.worktreePath || project.worktreePolicy === "shared_in_place") && (
                  <button type="button" className="compose-menu-item" disabled={busy}
                    title={isZh ? "从 Git 救援快照恢复文件" : "Restore files from Git rescue snapshots"}
                    onClick={() => { dismiss(); storeActions.openModal({ type: "recovery", threadId: thread.threadId }); }}>
                    <History size={14} />
                    {isZh ? "救援快照" : "Rescue snapshots"}
                  </button>
                )}
                {diffTurnSeq != null && diff && (
                  <button type="button" className="compose-menu-item diff-revert" disabled={busy}
                    onClick={() => {
                      dismiss();
                      storeActions.openModal({ type: "recovery", threadId: thread.threadId, seq: diffTurnSeq });
                    }}>
                    <RotateCcw size={14} />
                    {t("revertToTurn")} #{diffTurnSeq}
                  </button>
                )}
              </>
            )}
          </ComposerPopover>
          {paneMode === "drawer" ? (
            <button type="button" className="icon-btn"
              title={t("diffExpandFull")} aria-label={t("diffExpandFull")}
              onClick={() => storeActions.setActiveTab("diff")}>
              <Maximize2 size={14} />
            </button>
          ) : canSplit && (
            <button type="button" className="icon-btn"
              title={t("diffCollapseSplit")} aria-label={t("diffCollapseSplit")}
              onClick={() => storeActions.toggleDiffDrawer(true)}>
              <PanelRight size={14} />
            </button>
          )}
          <button type="button" className="icon-btn"
            title={t(paneMode === "drawer" ? "diffCloseDrawer" : "backToChat")}
            aria-label={t(paneMode === "drawer" ? "diffCloseDrawer" : "backToChat")}
            onClick={() => storeActions.toggleDiffDrawer(false)}>
            <X size={15} />
          </button>
        </div>
      </div>

      {totalFilesCount > 0 && (
        <div className="diff-reviewed-progress">
          <span className="diff-summary-stats mono" title={t("filesChanged", { count: totalFilesCount })}>
            <span>{statsPending ? "+…" : `+${totalAdditions}`}</span>
            <span>{statsPending ? "−…" : `−${totalDeletions}`}</span>
          </span>
          <span className={`diff-reviewed-label${reviewedCount === totalFilesCount ? " all-done" : ""}`}
            role="status">
            {isZh ? `已审阅 ${reviewedCount}/${totalFilesCount}` : `${reviewedCount}/${totalFilesCount} reviewed`}
          </span>
          <div className="diff-reviewed-bar" aria-hidden="true">
            <div className={`diff-reviewed-bar-fill${reviewedCount === totalFilesCount ? " all-done" : ""}`}
              style={{ width: `${(reviewedCount / totalFilesCount) * 100}%` }} />
          </div>
          {normalizedFilter && (
            <button type="button" className="diff-filter-chip" title={filterQuery}
              aria-label={isZh ? "清除文件筛选" : "Clear file filter"} onClick={() => setFilterQuery("")}>
              <span>{filterQuery}</span><X size={12} />
            </button>
          )}
          <label className="diff-unreviewed">
            <input type="checkbox" checked={unreviewedOnly} onChange={(event) => setUnreviewedOnly(event.target.checked)} />
            {isZh ? "只看未审" : "Unreviewed only"}
          </label>
        </div>
      )}

      {loading || loadError ? (
        <div className="empty-state">
          <p>{loadError ?? t("loadingDiff")}</p>
        </div>
      ) : !diff || diff.files.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">
            <CheckCircle2 size={22} />
          </div>
          <h3>{t("noDiffChanges")}</h3>
          <p>{t("noDiffSubtitle")}</p>
        </div>
      ) : (
        <div className="diff-split">
          {filesOpen && (
            <>
              <aside
                ref={filesAsideRef}
                className={`diff-files-sidebar diff-pro-sidebar${canDock ? "" : " is-picker"}`}
                aria-label={isZh ? "变更文件" : "Changed files"}
                style={canDock ? { width: filesWidth } : undefined}
              >
                <div className="diff-sidebar-header">
                  <div className="diff-sidebar-controls">
                    <div className="diff-filter-box">
                      <Search size={12} className="diff-filter-icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="diff-filter-input"
                        value={filterQuery}
                        onChange={(e) => setFilterQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            if (filterQuery) {
                              e.preventDefault();
                              setFilterQuery("");
                            } else if (canDock) e.currentTarget.blur();
                          }
                        }}
                        placeholder={isZh ? "筛选文件…" : "Filter files…"}
                        aria-label={isZh ? "筛选文件" : "Filter files"}
                      />
                      {filterQuery && (
                        <button
                          type="button"
                          className="diff-filter-clear"
                          onClick={() => setFilterQuery("")}
                          title={isZh ? "清除筛选" : "Clear filter"}
                          aria-label={isZh ? "清除筛选" : "Clear filter"}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>

                    <div
                      className="diff-tree-switch"
                      role="group"
                      aria-label={isZh ? "文件列表视图" : "File list view"}
                    >
                      <button
                        type="button"
                        className={`diff-tree-switch-btn${fileViewMode === "flat" ? " active" : ""}`}
                        onClick={() => changeFileViewMode("flat")}
                        title={isZh ? "平铺列表视图" : "Flat list view"}
                        aria-label={isZh ? "平铺列表视图" : "Flat list view"}
                        aria-pressed={fileViewMode === "flat"}
                      >
                        <List size={12.5} />
                      </button>
                      <button
                        type="button"
                        className={`diff-tree-switch-btn${fileViewMode === "tree" ? " active" : ""}`}
                        onClick={() => changeFileViewMode("tree")}
                        title={isZh ? "目录树视图" : "Directory tree view"}
                        aria-label={isZh ? "目录树视图" : "Directory tree view"}
                        aria-pressed={fileViewMode === "tree"}
                      >
                        <FolderTree size={12.5} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="diff-files-list-wrap">
                  {filteredFiles.length === 0 ? (
                    <div className="diff-filter-empty">
                      <span>{unreviewedOnly && reviewedCount === totalFilesCount
                        ? (isZh ? "已审阅全部文件" : "All files reviewed")
                        : (isZh ? "没有匹配的文件" : "No matching files")}</span>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={clearFilters}
                      >
                        {isZh ? "清除筛选" : "Clear filter"}
                      </button>
                    </div>
                  ) : fileViewMode === "tree" ? (
                    <Virtuoso
                      ref={fileList}
                      key="tree"
                      style={{ flex: 1, minHeight: 0 }}
                      data={flatTreeRows}
                      fixedItemHeight={30}
                      itemContent={(_, item) => {
                        const indentPx = 4 + Math.min(item.depth, 5) * 11;
                        if (item.kind === "dir") {
                          const count = progress.get(item.node.path)!;
                          const dirReviewed = count.reviewed === count.total;
                          const label = isZh ? `已审阅 ${count.reviewed}/${count.total}` : `${count.reviewed}/${count.total} reviewed`;
                          return (
                            <div key={`dir:${item.node.path}`} className="diff-virtuoso-slot-tree">
                              <button
                                type="button"
                                className={`diff-tree-dir-row${dirReviewed ? " is-reviewed" : ""}`}
                                style={{ paddingLeft: indentPx }}
                                onClick={() => toggleDir(item.node.path)}
                                title={`${item.node.path} · ${label}`}
                                aria-expanded={!item.collapsed}
                              >
                                <span className="diff-tree-chevron" aria-hidden="true">
                                  {item.collapsed ? (
                                    <ChevronRight size={12} />
                                  ) : (
                                    <ChevronDown size={12} />
                                  )}
                                </span>
                                {item.collapsed ? (
                                  <Folder size={13} className="diff-tree-folder-icon" aria-hidden="true" />
                                ) : (
                                  <FolderOpen size={13} className="diff-tree-folder-icon" aria-hidden="true" />
                                )}
                                <span className="diff-tree-dir-name">{item.node.name}</span>
                                <span className="diff-tree-dir-count" aria-label={label}>
                                  {count.reviewed}/{count.total}
                                </span>
                              </button>
                            </div>
                          );
                        }

                        const file = item.node.file;
                        const fileStats = activeStats?.byPath.get(file.path);
                        const additions = fileStats ? fileStats.additions : file.additions;
                        const deletions = fileStats ? fileStats.deletions : file.deletions;
                        const active = selectedFile?.path === file.path;
                        const reviewed = reviewedSet.has(file.path);
                        const reviewLabel = reviewed
                          ? isZh
                            ? "取消已审阅标记"
                            : "Unmark as reviewed"
                          : isZh
                            ? "标记为已审阅"
                            : "Mark as reviewed";
                        return (
                          <div key={`file:${file.path}`} className="diff-virtuoso-slot-tree">
                            <div
                              className={`diff-tree-file-row${active ? " active" : ""}${
                                reviewed ? " is-reviewed" : ""
                              }`}
                              style={{ paddingLeft: indentPx }}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={reviewed}
                                className={`diff-reviewed-check${reviewed ? " checked" : ""}`}
                                title={reviewLabel}
                                aria-label={`${reviewLabel}: ${file.path}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleReviewed(file);
                                }}
                              >
                                {reviewed && <Check size={10.5} strokeWidth={3} />}
                              </button>
                              <button
                                type="button"
                                aria-current={active ? "true" : undefined}
                                className="diff-tree-file-btn"
                                onClick={() => chooseFile(file)}
                                title={file.path}
                              >
                                <span className={`diff-status-char ${file.status}`}>
                                  {statusLetter(file.status)}
                                </span>
                                <span className="diff-tree-file-name">{item.node.name}</span>
                                {!statsPending && (
                                  <span className="diff-file-stats">
                                    <span style={{ color: "var(--status-ok)" }}>+{additions}</span>
                                    <span style={{ color: "var(--status-danger)" }}>
                                      -{deletions}
                                    </span>
                                  </span>
                                )}
                              </button>
                            </div>
                          </div>
                        );
                      }}
                    />
                  ) : (
                    <Virtuoso
                      ref={fileList}
                      key="flat"
                      style={{ flex: 1, minHeight: 0 }}
                      data={filteredFiles}
                      fixedItemHeight={42}
                      itemContent={(_, file) => {
                        const fileStats = activeStats?.byPath.get(file.path);
                        const additions = fileStats ? fileStats.additions : file.additions;
                        const deletions = fileStats ? fileStats.deletions : file.deletions;
                        const active = selectedFile?.path === file.path;
                        const reviewed = reviewedSet.has(file.path);
                        const { basename, dir } = splitPathParts(file.path);
                        const reviewLabel = reviewed
                          ? isZh
                            ? "取消已审阅标记"
                            : "Unmark as reviewed"
                          : isZh
                            ? "标记为已审阅"
                            : "Mark as reviewed";
                        return (
                          <div key={file.path} className="diff-virtuoso-slot-flat">
                            <div
                              className={`diff-file-row${active ? " active" : ""}${
                                reviewed ? " is-reviewed" : ""
                              }`}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={reviewed}
                                className={`diff-reviewed-check${reviewed ? " checked" : ""}`}
                                title={reviewLabel}
                                aria-label={`${reviewLabel}: ${file.path}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleReviewed(file);
                                }}
                              >
                                {reviewed && <Check size={10.5} strokeWidth={3} />}
                              </button>
                              <button
                                type="button"
                                aria-current={active ? "true" : undefined}
                                className="diff-file-select-btn"
                                onClick={() => chooseFile(file)}
                                title={file.path}
                              >
                                <span className={`diff-status-char ${file.status}`}>
                                  {statusLetter(file.status)}
                                </span>
                                <span className="diff-file-labels">
                                  <span className="diff-file-basename">{basename}</span>
                                  {dir && <span className="diff-file-dir">{dir}</span>}
                                </span>
                                {!statsPending && (
                                  <span className="diff-file-stats">
                                    <span style={{ color: "var(--status-ok)" }}>+{additions}</span>
                                    <span style={{ color: "var(--status-danger)" }}>
                                      -{deletions}
                                    </span>
                                  </span>
                                )}
                              </button>
                            </div>
                          </div>
                        );
                      }}
                    />
                  )}
                </div>
              </aside>
              {canDock && <div
                className="diff-files-resizer"
                role="separator"
                tabIndex={0}
                aria-label={isZh ? "文件列表宽度" : "File list width"}
                aria-orientation="vertical"
                aria-valuemin={220}
                aria-valuemax={maxFilesWidth}
                aria-valuenow={filesWidth}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  setFilesWidth(diffFilesLayout(fullWidth, filesWidth + (event.key === "ArrowLeft" ? -24 : 24)).width);
                }}
                onPointerDown={handleFilesPointerDown}
                onPointerMove={handleFilesResize}
                onPointerUp={handleFilesResize}
                onPointerCancel={handleFilesCancel}
                onLostPointerCapture={handleFilesCancel}
              />}
            </>
          )}

          {!selectedFile ? (
            <div className="empty-state diff-filter-results">
              <h3>{unreviewedOnly && reviewedCount === totalFilesCount
                ? (isZh ? "已审阅全部文件" : "All files reviewed")
                : (isZh ? "没有匹配的文件" : "No matching files")}</h3>
              <button type="button" className="btn btn-sm" onClick={clearFilters}>
                {isZh ? "显示全部文件" : "Show all files"}
              </button>
            </div>
          ) : (
            <div className="diff-viewer">
              <div className="diff-file-header">
                <div className="diff-file-steps">
                  <button type="button" className="icon-btn icon-btn-sm" disabled={!canMoveFile}
                    title={isZh ? "上一个文件 (K)" : "Previous file (K)"}
                    aria-label={isZh ? "上一个文件" : "Previous file"} onClick={() => moveFile(-1)}>
                    <ChevronLeft size={14} />
                  </button>
                  <button type="button" className="icon-btn icon-btn-sm" disabled={!canMoveFile}
                    title={isZh ? "下一个文件 (J)" : "Next file (J)"}
                    aria-label={isZh ? "下一个文件" : "Next file"} onClick={() => moveFile(1)}>
                    <ChevronRight size={14} />
                  </button>
                </div>
                <span className="mono diff-file-path"
                  title={selectedFile.oldPath ? `${selectedFile.oldPath} → ${selectedFile.path}` : selectedFile.path}>
                  <bdi dir="ltr">{selectedFile.oldPath ? `${selectedFile.oldPath} → ${selectedFile.path}` : selectedFile.path}</bdi>
                </span>
                <span className="mono diff-file-counts">
                  {statsPending
                    ? "…"
                    : `+${activeStats?.byPath.get(selectedFile.path)?.additions ?? selectedFile.additions} / -${activeStats?.byPath.get(selectedFile.path)?.deletions ?? selectedFile.deletions}`}
                </span>
                <div className="diff-header-actions">
                  {patchTruncated && (
                    <button
                      type="button"
                      className="diff-header-pill"
                      onClick={() => {
                        const cmdText = `git diff -- ${JSON.stringify(selectedFile.path)}`;
                        void navigator.clipboard.writeText(cmdText);
                        pushToast(
                          isZh ? `已复制完整 Diff 命令：${cmdText}` : `Copied full diff command: ${cmdText}`,
                          "info"
                        );
                      }}
                      title={isZh ? "补丁已截断，复制本地 git diff 命令查看完整内容" : "Patch truncated — copy git diff command for full output"}
                    >
                      <Copy size={12} />
                      <span>{isZh ? "复制完整 Diff 命令" : "Copy git diff"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={ignoreWhitespace}
                    className={`diff-header-pill${ignoreWhitespace ? " is-reviewed" : ""}`}
                    onClick={() => setIgnoreWhitespace((v) => !v)}
                    title={isZh ? "折叠仅空白差异的修改行 (-w)" : "Collapse whitespace-only line changes (-w)"}
                  >
                    <span>{isZh ? "忽略空白" : "Ignore whitespace"}</span>
                  </button>
                  {allGapIds.length > 0 && (
                    <button
                      type="button"
                      className="diff-header-pill diff-context-toggle"
                      aria-label={hasCollapsedGaps
                        ? (isZh ? "展开全部上下文" : "Expand context")
                        : (isZh ? "折叠上下文" : "Fold context")}
                      onClick={handleToggleAllContext}
                      title={
                        hasCollapsedGaps
                          ? isZh
                            ? "展开当前文件全部折叠上下文"
                            : "Expand all folded context in this file"
                          : isZh
                            ? "重新折叠未变更上下文"
                            : "Fold unchanged context in this file"
                      }
                    >
                      {hasCollapsedGaps ? (
                        <>
                          <UnfoldVertical size={12} />
                          <span>{isZh ? "展开全部上下文" : "Expand context"}</span>
                        </>
                      ) : (
                        <>
                          <FoldVertical size={12} />
                          <span>{isZh ? "折叠上下文" : "Fold context"}</span>
                        </>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={currentReviewed}
                    className={`diff-header-pill${currentReviewed ? " is-reviewed" : ""}`}
                    onClick={() => toggleReviewed(selectedFile)}
                    title={currentReviewed
                      ? (isZh ? "取消已审阅标记 (R)" : "Unmark as reviewed (R)")
                      : (isZh ? "标记为已审阅 (R)" : "Mark as reviewed (R)")}
                  >
                    {currentReviewed ? <Check size={13} strokeWidth={2.5} /> : <Square size={12} />}
                    <span>{currentReviewed
                      ? (isZh ? "已审阅" : "Reviewed")
                      : (isZh ? "标记为已审阅" : "Mark as reviewed")}</span>
                  </button>
                </div>
              </div>
              {pendingComment && (
                <form
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-subtle)",
                    background: "var(--bg-muted)",
                    flexWrap: "wrap",
                  }}
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    handleAddReviewComment();
                  }}
                >
                  <span className="mono" style={{ fontSize: 12, color: "var(--accent)", fontWeight: 600 }}>
                    {pendingComment.path}:L{pendingComment.line}
                  </span>
                  <input
                    className="input"
                    autoFocus
                    style={{ flex: 1, minWidth: 200, height: 30, fontSize: 12 }}
                    value={pendingComment.text}
                    onChange={(e) => setPendingComment({ ...pendingComment, text: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setPendingComment(null);
                      }
                    }}
                    placeholder={isZh ? "输入行内审阅批注（留空回车将直接引用该行到对话）…" : "Add inline review comment (empty Enter quotes line directly)…"}
                  />
                  <button type="submit" className="btn btn-primary btn-xs">
                    {pendingComment.text.trim()
                      ? (isZh ? "加入批注队列" : "Add comment")
                      : (isZh ? "直接引用到对话" : "Quote to chat")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => handleQuickQuote(pendingComment.path, pendingComment.line)}
                  >
                    {isZh ? "仅引用行号" : "Quote line"}
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label={t("cancel")}
                    onClick={() => setPendingComment(null)}
                  >
                    <X size={13} />
                  </button>
                </form>
              )}
              {reviewComments.length > 0 && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border-subtle)",
                    background: "var(--bg-surface)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 12, fontWeight: 600 }}>
                      <MessageSquare size={12} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                      {isZh
                        ? `待发送审阅批注 (${reviewComments.length})`
                        : `Queued review comments (${reviewComments.length})`}
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => setReviewComments([])}
                      >
                        {isZh ? "清空" : "Clear"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-xs"
                        onClick={handleSendAllReviewComments}
                      >
                        {isZh
                          ? `发送全部 ${reviewComments.length} 条批注到对话`
                          : `Send all ${reviewComments.length} comments to chat`}
                      </button>
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 110, overflowY: "auto" }}>
                    {reviewComments.map((item) => (
                      <div
                        key={item.id}
                        style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}
                      >
                        <span className="mono" style={{ color: "var(--accent)", flexShrink: 0 }}>
                          {item.path}:L{item.line}
                        </span>
                        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={item.text}>
                          {item.text}
                        </span>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          aria-label={isZh ? "移除批注" : "Remove comment"}
                          onClick={() => setReviewComments((prev) => prev.filter((c) => c.id !== item.id))}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {parsedPatch ? (
                <PatchTable
                  rows={parsedPatch.rows}
                  width={parsedPatch.width}
                  filePath={selectedFile.path}
                  layout={paneMode === "drawer" ? "unified" : viewLayout}
                  expandedGaps={expandedGaps}
                  onExpandGap={handleExpandGap}
                  onQuoteLine={handleQuoteLine}
                  hunkJumpRef={hunkJumpRef}
                />
              ) : (
                <div className="empty-state">
                  <p>{patchText === null ? t("loadingDiff") : t("unrenderablePatch")}</p>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {landOpen && (
        <LandingModal
          thread={thread}
          ssh={project?.ssh}
          defaultBranch={project?.defaultBranch ?? "main"}
          onClose={() => setLandingThread(null)}
          onLanded={() => {
            storeActions.setDiffTurnSeq(null);
            setRefresh((n) => n + 1);
          }}
        />
      )}
    </div>
  );
};

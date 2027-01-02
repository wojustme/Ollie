import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, AppWindow, ArrowUpRight, Check, ChevronDown, Code2, Columns2, Copy,
  Download, Folder, GitCompareArrows, History, ImageDown, Maximize2, Minimize2,
  Monitor, MousePointer2, Pencil, RotateCcw, ShieldCheck, Smartphone,
  SquareDashedMousePointer, Tablet, Trash2, X,
} from "lucide-react";
import type { AgentExecutionMode, ProjectRecord, PrototypeRevision, PrototypeSummary } from "../ipc/generated";
import {
  deletePrototype,
  exportPrototype,
  getPrototype,
  promotePrototypeToProject,
  renamePrototype,
  restorePrototype,
} from "../ipc/commands";
import { isBuiltinAgent } from "../ipc/builtin";
import { isBuiltinMcpCli } from "../ipc/ollieTools";
import { errorMessage } from "../ipc/errors";
import { storeActions, useStoreSelector } from "../ipc/store";
import { useI18n } from "../i18n";
import { draftPrototype } from "./PrototypeCard";
import { PrototypeFrame, type FrameHandle } from "./PrototypeFrame";
import { requestPrototypeCanvasOpen } from "./canvasBridge";
import {
  computeLineDiff,
  implementationPrompt,
  PROTOTYPE_VIEWPORTS,
  repairPrompt,
  type PickedElement,
  type PrototypeDevice,
} from "./model";
import type { usePrototypes } from "./usePrototypes";
import "./canvas.css";

type Catalog = ReturnType<typeof usePrototypes>;
type CompareTarget = { prototypeId: string; version: number };

const WIDTH_STORAGE_KEY = "ollie:protoCanvasWidth";
const DEVICE_STORAGE_KEY = "ollie:protoCanvasDevice";

function loadStoredPercent(): number {
  try {
    const raw = Number(window.localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 32 && raw <= 72) return Math.round(raw);
  } catch { /* ignore storage restrictions */ }
  return 57;
}

function loadStoredDevice(): PrototypeDevice {
  try {
    const raw = window.localStorage.getItem(DEVICE_STORAGE_KEY);
    if (raw === "desktop" || raw === "tablet" || raw === "phone") return raw;
  } catch { /* ignore storage restrictions */ }
  return "desktop";
}

function useSource(item: PrototypeSummary | undefined, reset: number) {
  const [state, setState] = useState<{ key: string; data?: PrototypeRevision; error?: string }>();
  const key = item && JSON.stringify([item.threadId, item.prototypeId, item.version, item.createdAt, reset]);
  useEffect(() => {
    if (!item || !key) return;
    let live = true;
    void getPrototype(item.threadId, item.prototypeId, item.version).then(
      data => { if (live) setState({ key, data }); },
      error => { if (live) setState({ key, error: errorMessage(error) }); },
    );
    return () => { live = false; };
  }, [key]);
  return state?.key === key ? state : undefined;
}

export const PrototypeCanvas = React.memo(function PrototypeCanvas({
  catalog,
  item,
  canEdit,
  canImplement = canEdit,
  isBuiltin = true,
  executionMode = "supervised",
  project,
  busy,
  onSwitchMode,
}: {
  catalog: Catalog;
  item: PrototypeSummary;
  canEdit: boolean;
  canImplement?: boolean;
  isBuiltin?: boolean;
  executionMode?: AgentExecutionMode;
  project?: ProjectRecord | null;
  busy: boolean;
  onSwitchMode?: (mode: AgentExecutionMode) => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const t = (cn: string, en: string) => zh ? cn : en;
  const projects = useStoreSelector(s => s.projects);
  const customAgents = useStoreSelector(s => s.customAgents);
  const settings = useStoreSelector(s => s.settings);
  const [device, setDevice] = useState<PrototypeDevice>(loadStoredDevice);
  const [large, setLarge] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [code, setCode] = useState(false);
  const [diffView, setDiffView] = useState(true);
  const [picking, setPicking] = useState(false);
  const [compare, setCompare] = useState<CompareTarget | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [planHint, setPlanHint] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [frameIssue, setFrameIssue] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [reset, setReset] = useState(0);
  const frame = useRef<FrameHandle>(null);
  const panel = useRef<HTMLElement>(null);
  const dragWidthRef = useRef<number | null>(null);
  const switcherRef = useRef<HTMLDivElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);

  const versions = useMemo(
    () => catalog.items.filter(i => i.prototypeId === item.prototypeId).sort((a, b) => b.version - a.version),
    [catalog.items, item.prototypeId],
  );
  const latest = versions[0];
  const otherCandidates = useMemo(
    () => catalog.items
      .filter(i => !(i.prototypeId === item.prototypeId && i.version === item.version))
      .sort((a, b) => {
        const aSame = a.prototypeId === item.prototypeId ? 0 : 1;
        const bSame = b.prototypeId === item.prototypeId ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
        return b.createdAt.localeCompare(a.createdAt) || b.version - a.version;
      }),
    [catalog.items, item.prototypeId, item.version],
  );
  const other = compare
    ? catalog.items.find(i =>
        i.prototypeId === compare.prototypeId &&
        i.version === compare.version &&
        !(i.prototypeId === item.prototypeId && i.version === item.version))
    : undefined;
  const primary = useSource(item, reset);
  const secondary = useSource(other, reset);
  const { width, height } = PROTOTYPE_VIEWPORTS[device];
  const { select, setTargets, targets, open, latestByPrototype } = catalog;
  const [percent, setPercent] = useState(loadStoredPercent);
  const current = useRef(item);
  current.current = item;
  const prevTargetsRef = useRef(targets);

  useEffect(() => {
    const prev = prevTargetsRef.current;
    prevTargetsRef.current = targets;
    if (prev.length > targets.length && targets.length > 0) {
      const remaining = new Set(targets.map(tItem => tItem.selector));
      for (let i = prev.length - 1; i >= 0; i--) {
        if (!remaining.has(prev[i]!.selector)) frame.current?.removePick(i);
      }
    }
  }, [targets]);

  useEffect(() => {
    setPicking(false);
    setConfirm(false);
    setConfirmDelete(false);
    setRenaming(false);
    setPlanHint(false);
    setFrameIssue(null);
    setNotice("");
    setFailure("");
    setCompare(prev => prev && prev.prototypeId === item.prototypeId && prev.version === item.version ? null : prev);
  }, [item.prototypeId, item.version, item.createdAt]);

  useEffect(() => {
    if (!canEdit) setPicking(false);
  }, [canEdit]);

  useEffect(() => {
    if (executionMode !== "plan") setPlanHint(false);
  }, [executionMode]);

  useEffect(() => {
    if (!switcherOpen && !projectMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const targetNode = ev.target as Node;
      if (switcherOpen && !switcherRef.current?.contains(targetNode)) setSwitcherOpen(false);
      if (projectMenuOpen && !projectMenuRef.current?.contains(targetNode)) setProjectMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [switcherOpen, projectMenuOpen]);

  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (renaming) setRenaming(false);
      else if (switcherOpen) setSwitcherOpen(false);
      else if (projectMenuOpen) setProjectMenuOpen(false);
      else if (picking) setPicking(false);
      else if (confirm) setConfirm(false);
      else if (confirmDelete) setConfirmDelete(false);
      else if (large) setLarge(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [renaming, switcherOpen, projectMenuOpen, picking, confirm, confirmDelete, large]);

  const diffResult = useMemo(() => {
    if (!code || !diffView || !other || !primary?.data || !secondary?.data) return null;
    return computeLineDiff(secondary.data.html, primary.data.html);
  }, [code, diffView, other, primary?.data, secondary?.data]);

  const toTarget = useCallback((detail: PickedElement) => ({
    item,
    device,
    selector: detail.selector,
    ...(detail.role ? { role: detail.role } : {}),
    ...(detail.classes ? { classes: detail.classes } : {}),
    ...(detail.label ? { label: detail.label } : {}),
  }), [item, device]);

  const handlePick = useCallback((selector: string | null, detail?: PickedElement | null) => {
    setPicking(false);
    if (!selector || !canEdit) return;
    select(toTarget(detail ?? { selector }));
    setLarge(false);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".composer-textarea")?.focus());
  }, [canEdit, select, toTarget]);

  const handlePickMulti = useCallback((pickedItems: PickedElement[], done: boolean) => {
    if (!canEdit) return;
    setTargets(pickedItems.map(toTarget));
    if (done) {
      setPicking(false);
      setLarge(false);
      requestAnimationFrame(() => document.querySelector<HTMLElement>(".composer-textarea")?.focus());
    }
  }, [canEdit, setTargets, toTarget]);

  if (!latest) return null;

  const clampPercent = (value: number) => Math.max(32, Math.min(72, Math.round(value)));

  const resize = (value: number) => {
    const next = clampPercent(value);
    setPercent(next);
    try { window.localStorage.setItem(WIDTH_STORAGE_KEY, String(next)); } catch { /* ignore */ }
  };

  const changeDevice = (next: PrototypeDevice) => {
    if (next === device) return;
    clearSelection();
    setDevice(next);
    setZoom(false);
    try { window.localStorage.setItem(DEVICE_STORAGE_KEY, next); } catch { /* ignore */ }
  };

  const clearSelection = () => { setPicking(false); select(null); };
  const editHint = t("使用支持工具调用的内置 Ollie Agent，等待当前任务结束后可修改", "Editing requires an idle built-in Ollie Agent with tools.");
  const run = async (action: () => Promise<string>) => {
    setWaiting(true); setNotice(""); setFailure(""); setConfirm(false); setConfirmDelete(false);
    try {
      const message = await action();
      if (current.current === item) setNotice(message);
    } catch (error) {
      if (current.current === item) setFailure(errorMessage(error));
    } finally { setWaiting(false); }
  };

  const save = (png: boolean) => void run(async () => {
    if (!primary?.data || (png && !frame.current)) return "";
    const image = png ? await frame.current!.capture() : undefined;
    if (current.current !== item) return "";
    return await exportPrototype({ ...primary.data, summary: item }, image) ? t("已导出", "Exported") : "";
  });

  const restore = () => void run(async () => {
    await restorePrototype(item, latest.version);
    clearSelection();
    setCompare(null);
    catalog.reload();
    return "";
  });

  const commitRename = () => {
    const trimmed = renameDraft.trim();
    setRenaming(false);
    if (!trimmed || trimmed === item.title) return;
    void run(async () => {
      await renamePrototype(item.threadId, item.prototypeId, trimmed);
      catalog.reload();
      return t("已重命名", "Renamed");
    });
  };

  const removePrototype = () => void run(async () => {
    await deletePrototype(item.threadId, item.prototypeId);
    clearSelection();
    setCompare(null);
    open(null);
    catalog.reload();
    return "";
  });

  const handleCopyHtml = () => {
    if (!primary?.data) return;
    void navigator.clipboard?.writeText(primary.data.html).then(() => {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    }).catch(() => {
      setFailure(t("复制失败", "Failed to copy"));
    });
  };

  const handlePromoteToProject = (targetProject: ProjectRecord) => {
    setProjectMenuOpen(false);
    void run(async () => {
      const res = await promotePrototypeToProject(
        item.threadId,
        item.prototypeId,
        item.version,
        targetProject.projectId,
      );
      clearSelection();
      setLarge(false);
      requestPrototypeCanvasOpen(res.thread.threadId, res.prototype);
      storeActions.selectThread(res.thread.threadId, { tab: "chat" });
      void storeActions.loadTurns(res.thread.threadId);
      const usesPrototypeMcp =
        settings.prototypeUse?.enabled !== false &&
        (isBuiltinAgent(res.thread.activeAgentId, customAgents) ||
          (!targetProject.ssh && isBuiltinMcpCli(res.thread.activeAgentId)));
      draftPrototype(res.thread.threadId, implementationPrompt(zh, res.prototype, { cliAgent: !usesPrototypeMcp }));
      return "";
    });
  };

  const handleImplementInProject = () => {
    clearSelection();
    setLarge(false);
    if ((panel.current?.parentElement?.clientWidth ?? 651) <= 650) open(null);
    if (executionMode === "plan") setPlanHint(true);
    draftPrototype(item.threadId, implementationPrompt(zh, item, { cliAgent: !isBuiltin }));
  };

  const compareValue = other ? `${other.prototypeId}:${other.version}` : "";
  const compareSelect = () => (
    <select
      aria-label={t("对比版本", "Compare version")}
      value={compareValue}
      disabled={waiting}
      onChange={event => {
        const raw = event.target.value;
        const sep = raw.lastIndexOf(":");
        if (sep < 0) return;
        const pid = raw.slice(0, sep);
        const ver = Number(raw.slice(sep + 1));
        setCompare({ prototypeId: pid, version: ver });
      }}
    >
      {otherCandidates.map(v => {
        const isOtherProto = v.prototypeId !== item.prototypeId;
        const isProtoLatest = latestByPrototype.some(l => l.prototypeId === v.prototypeId && l.version === v.version);
        const label = isOtherProto
          ? `${v.title} · V${v.version}${isProtoLatest ? t(" · 最新", " · Latest") : ""}`
          : `V${v.version}${v === latest ? t(" · 最新", " · Latest") : ""}${v.restoredFrom ? t(` · 恢复自 V${v.restoredFrom}`, ` · From V${v.restoredFrom}`) : ""}`;
        return <option key={`${v.prototypeId}:${v.version}`} value={`${v.prototypeId}:${v.version}`}>{label}</option>;
      })}
    </select>
  );

  const versionSelect = () => (
    <select
      aria-label={t("画布版本", "Canvas version")}
      value={item.version}
      disabled={waiting}
      onChange={event => {
        const next = versions.find(i => i.version === Number(event.target.value));
        if (!next) return;
        if (other && other.prototypeId === next.prototypeId && other.version === next.version) {
          setCompare({ prototypeId: item.prototypeId, version: item.version });
        }
        open(next);
      }}
    >
      {versions.map(v => (
        <option key={v.version} value={v.version}>
          V{v.version}{v === latest ? t(" · 最新", " · Latest") : ""}
          {v.restoredFrom ? t(` · 恢复自 V${v.restoredFrom}`, ` · From V${v.restoredFrom}`) : ""}
        </option>
      ))}
    </select>
  );

  const toggleCompare = () => {
    if (other) {
      setCompare(null);
      return;
    }
    const candidate =
      versions.find(v => v.version < item.version) ??
      versions.find(v => v.version !== item.version) ??
      otherCandidates[0];
    if (candidate) setCompare({ prototypeId: candidate.prototypeId, version: candidate.version });
  };

  function renderSourcePane(source: ReturnType<typeof useSource>) {
    if (source?.error) return <div className="prototype-error" role="alert">{source.error}</div>;
    if (!source?.data) return <div className="prototype-loading">{t("正在读取…", "Loading…")}</div>;
    const showingDiff = Boolean(diffResult && other);
    return (
      <div className="proto-source-wrap">
        <div className="proto-source-bar">
          {showingDiff && other ? (
            <>
              <GitCompareArrows size={13} />
              {compareSelect()}
              <span>→</span>
              <strong>V{item.version}</strong>
              <span className="proto-diff-stats">
                <span className="is-add">+{diffResult!.added}</span>
                <span className="is-del">-{diffResult!.removed}</span>
              </span>
            </>
          ) : (
            <>
              <Code2 size={13} />
              <strong>V{item.version}</strong>
              <span>{source.data.html.split(/\r?\n/).length} {t("行", "lines")}</span>
            </>
          )}
          <span className="prototype-toolbar-spacer" />
          {other && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              aria-pressed={diffView}
              onClick={() => setDiffView(v => !v)}
            >
              <GitCompareArrows size={12} />
              {diffView ? t("完整源码", "Full source") : t("HTML 差异", "HTML Diff")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={handleCopyHtml}
          >
            {copiedCode ? <Check size={12} /> : <Copy size={12} />}
            {copiedCode ? t("已复制", "Copied") : t("复制 HTML", "Copy HTML")}
          </button>
        </div>
        {showingDiff && diffResult ? (
          <>
            <div className="proto-diff" role="region" aria-label={t("HTML 源码差异", "HTML source diff")}>
              {diffResult.lines.map((line, idx) => (
                <div
                  key={idx}
                  className={`proto-diff-line${line.kind === "add" ? " is-add" : line.kind === "del" ? " is-del" : ""}`}
                >
                  <span className="proto-diff-gutter">{line.oldLine ?? ""}</span>
                  <span className="proto-diff-gutter">{line.newLine ?? ""}</span>
                  <span className="proto-diff-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
                  <span className="proto-diff-text">{line.text}</span>
                </div>
              ))}
            </div>
            {diffResult.truncated && (
              <div className="proto-diff-truncated">
                {t("差异行数较多，已截断显示前 4000 行。", "Diff output truncated at 4,000 lines.")}
              </div>
            )}
          </>
        ) : (
          <pre className="prototype-source proto-canvas-source"><code>{source.data.html}</code></pre>
        )}
      </div>
    );
  }

  function pane(value: PrototypeSummary, source: ReturnType<typeof useSource>, isOther: boolean) {
    return (
      <div key={isOther ? "other" : "current"} className="proto-view">
        {other && !(code && diffView) && (
          <div className="proto-view-caption">
            {isOther ? t("对照", "Reference") : t("当前", "Current")}
            {isOther ? compareSelect() : <strong>V{value.version}</strong>}
          </div>
        )}
        <div className="proto-stage">
          {!isOther && code ? renderSourcePane(source) :
            source?.error ? <div className="prototype-error" role="alert">{source.error}</div> :
            !source?.data ? <div className="prototype-loading">{t("正在读取…", "Loading…")}</div> :
            <PrototypeFrame
              key={source.key}
              html={source.data.html}
              title={value.title}
              device={device}
              zh={zh}
              zoom={zoom}
              handle={isOther ? undefined : frame}
              picking={!isOther && picking}
              selected={!isOther && targets.length > 0}
              onIssue={isOther ? undefined : setFrameIssue}
              onPick={isOther ? undefined : handlePick}
              onPickMulti={isOther ? undefined : handlePickMulti}
            />}
        </div>
      </div>
    );
  }

  const showUnifiedDiff = Boolean(code && diffView && other);
  const canUpgradePlan = Boolean(project && project.maxExecutionMode !== "plan" && onSwitchMode);

  return <>
    <div
      className="proto-resize"
      role="separator"
      aria-label={t("画布宽度", "Canvas width")}
      aria-orientation="vertical"
      aria-valuemin={32}
      aria-valuemax={72}
      aria-valuenow={percent}
      tabIndex={0}
      onDoubleClick={() => resize(57)}
      onKeyDown={e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        resize(percent + (e.key === "ArrowLeft" ? 3 : -3));
      }}
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        dragWidthRef.current = percent;
      }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId) || !panel.current?.parentElement) return;
        const rect = panel.current.parentElement.getBoundingClientRect();
        if (rect.width <= 0) return;
        const next = clampPercent((rect.right - e.clientX) / rect.width * 100);
        dragWidthRef.current = next;
        panel.current.style.width = `${next}%`;
        e.currentTarget.setAttribute("aria-valuenow", String(next));
      }}
      onPointerUp={e => {
        if (dragWidthRef.current === null) return;
        const committed = dragWidthRef.current;
        dragWidthRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        resize(committed);
      }}
      onPointerCancel={e => {
        if (dragWidthRef.current === null) return;
        dragWidthRef.current = null;
        if (panel.current) panel.current.style.width = `${percent}%`;
        e.currentTarget.setAttribute("aria-valuenow", String(percent));
      }}
    />
    <aside
      ref={panel}
      className={`proto-panel${large ? " is-large" : ""}${zoom ? " is-zoomed" : ""}`}
      style={{ width: percent + "%" }}
      aria-label={t("原型画布", "Prototype canvas")}
    >
      <header className="proto-title">
        <AppWindow size={18} />
        {renaming ? (
          <div className="proto-rename">
            <input
              type="text"
              className="proto-rename-input"
              aria-label={t("重命名原型", "Rename prototype")}
              value={renameDraft}
              maxLength={120}
              autoFocus
              onChange={e => setRenameDraft(e.target.value)}
              onBlur={commitRename}
              onKeyDown={e => {
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") setRenaming(false);
              }}
            />
          </div>
        ) : latestByPrototype.length > 1 ? (
          <div className="proto-switcher" ref={switcherRef}>
            <button
              type="button"
              className="proto-switcher-trigger"
              aria-haspopup="menu"
              aria-expanded={switcherOpen}
              title={item.title}
              onClick={() => setSwitcherOpen(v => !v)}
            >
              <span>{item.title}</span>
              <ChevronDown size={13} />
            </button>
            {switcherOpen && (
              <div className="proto-switcher-menu" role="menu" aria-label={t("切换原型", "Switch prototype")}>
                {latestByPrototype.map(proto => (
                  <button
                    key={proto.prototypeId}
                    type="button"
                    role="menuitem"
                    className={`proto-switcher-item${proto.prototypeId === item.prototypeId ? " is-active" : ""}`}
                    onClick={() => {
                      setSwitcherOpen(false);
                      if (proto.prototypeId !== item.prototypeId) open(proto);
                    }}
                  >
                    <strong>{proto.title}</strong>
                    <small>V{proto.version}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <strong title={item.title}>{item.title}</strong>
        )}
        {versionSelect()}
        <span className="proto-title-actions">
          <button
            type="button"
            className="icon-btn"
            disabled={busy || waiting || renaming}
            title={t("重命名原型", "Rename prototype")}
            aria-label={t("重命名原型", "Rename prototype")}
            onClick={() => {
              setRenameDraft(item.title);
              setRenaming(true);
            }}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={busy || waiting}
            title={t("删除原型", "Delete prototype")}
            aria-label={t("删除原型", "Delete prototype")}
            onClick={() => { setConfirm(false); setConfirmDelete(v => !v); }}
          >
            <Trash2 size={13} />
          </button>
        </span>
        <button
          type="button"
          className="icon-btn"
          title={large ? t("返回分栏", "Split view") : t("放大画布", "Expand canvas")}
          onClick={() => setLarge(!large)}
        >
          {large ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t("关闭画布", "Close canvas")}
          onClick={() => open(null)}
        >
          <X size={17} />
        </button>
      </header>

      <div className="proto-actions">
        <div className="prototype-devices">
          <button
            type="button"
            aria-pressed={!picking && !code}
            title={t("交互", "Interact")}
            onClick={() => { setPicking(false); setCode(false); }}
          >
            <MousePointer2 size={14} />
          </button>
          <button
            type="button"
            aria-pressed={picking}
            disabled={!canEdit || !primary?.data || waiting}
            title={canEdit ? t("点击元素，Cmd/Ctrl+点击多选，↑/[ 选父级", "Click element, Cmd/Ctrl+click multi-select, ↑/[ parent") : editHint}
            onClick={() => { setConfirm(false); setConfirmDelete(false); setCode(false); setPicking(!picking); }}
          >
            <SquareDashedMousePointer size={15} />{t("点选修改", "Select")}
          </button>
        </div>
        <div className="prototype-devices">
          {(["desktop", "tablet", "phone"] as const).map(d => (
            <button
              key={d}
              type="button"
              aria-pressed={device === d}
              title={d === "desktop" ? t("桌面", "Desktop") : d === "tablet" ? t("平板", "Tablet") : t("手机", "Phone")}
              disabled={waiting}
              onClick={() => changeDevice(d)}
            >
              {d === "desktop" ? <Monitor size={15} /> : d === "tablet" ? <Tablet size={15} /> : <Smartphone size={15} />}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          aria-pressed={zoom}
          title={`${width} × ${height}`}
          onClick={() => setZoom(!zoom)}
        >
          {zoom ? "100%" : t("适配", "Fit")}
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t("重置演示", "Reset demo")}
          disabled={waiting}
          onClick={() => { clearSelection(); setFrameIssue(null); setNotice(""); setFailure(""); setReset(n => n + 1); }}
        >
          <RotateCcw size={14} />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          aria-pressed={code}
          disabled={!primary?.data || waiting}
          title={t("查看原型源码", "View prototype source")}
          onClick={() => { setPicking(false); setCode(v => !v); }}
        >
          <Code2 size={14} />{t("源码", "Source")}
        </button>
        <span className="prototype-toolbar-spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={otherCandidates.length === 0}
          aria-pressed={!!other}
          title={t("并排对比两个版本或不同方案", "Compare two versions or prototypes")}
          onClick={toggleCompare}
        >
          <Columns2 size={14} />{t("对比", "Compare")}
        </button>
      </div>

      {busy && (
        <div className="proto-generating" role="status">
          <span className="proto-generating-dot" aria-hidden="true" />
          <span>{t("正在生成或更新原型…", "Generating or updating prototype…")}</span>
        </div>
      )}

      {picking && (
        <div className="proto-hint" role="status">
          <span>
            {t(
              "点击选择元素，Cmd/Ctrl+点击多选（最多 5 个），↑/[ 选父级，Enter 完成，Esc 取消",
              "Click to select, Cmd/Ctrl+click for multi-select (up to 5), ↑/[ for parent, Enter to finish, Esc to cancel",
            )}
          </span>
          {targets.length > 0 && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={() => {
                setPicking(false);
                setLarge(false);
                requestAnimationFrame(() => document.querySelector<HTMLElement>(".composer-textarea")?.focus());
              }}
            >
              {t(`完成 (${targets.length})`, `Done (${targets.length})`)}
            </button>
          )}
        </div>
      )}

      <div className="proto-views">
        {other && !showUnifiedDiff && pane(other, secondary, true)}
        {pane(item, primary, false)}
      </div>

      {frameIssue && !code && (
        <div className="proto-issue-bar" role="status">
          <AlertTriangle size={14} />
          <span>{frameIssue}</span>
          {canEdit && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => {
                setLarge(false);
                draftPrototype(item.threadId, repairPrompt(zh, item, frameIssue));
              }}
            >
              {t("修复预览", "Repair preview")}
            </button>
          )}
        </div>
      )}

      {planHint && executionMode === "plan" && (
        <div className="proto-hint" role="status">
          <span>
            {canUpgradePlan
              ? t("当前为只读计划模式，切换为监督模式后可直接修改项目文件。", "Currently in read-only Plan mode. Switch to Supervised mode to edit project files.")
              : t("当前项目仅允许只读计划模式，Agent 将先输出实施计划。", "This project is limited to read-only Plan mode; the agent will provide an implementation plan.")}
          </span>
          {canUpgradePlan && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={() => {
                onSwitchMode?.("supervised");
                setPlanHint(false);
              }}
            >
              {t("切到监督模式", "Switch to Supervised")}
            </button>
          )}
          <button type="button" className="icon-btn" aria-label={t("关闭提示", "Dismiss")} onClick={() => setPlanHint(false)}>
            <X size={13} />
          </button>
        </div>
      )}

      {confirm && (
        <div className="proto-hint">
          <span>{t(`将 V${item.version} 复制为 V${latest.version + 1}，保留所有历史。`, `Copy V${item.version} to V${latest.version + 1} and keep all history.`)}</span>
          <button type="button" className="btn btn-xs" onClick={() => setConfirm(false)}>{t("取消", "Cancel")}</button>
          <button type="button" className="btn btn-primary btn-xs" disabled={busy || waiting} onClick={restore}>{t("确认恢复", "Restore copy")}</button>
        </div>
      )}

      {confirmDelete && (
        <div className="proto-hint is-danger">
          <span>{t(`确认删除「${item.title}」的全部 ${versions.length} 个版本？此操作不可撤销。`, `Delete all ${versions.length} version(s) of "${item.title}"? This cannot be undone.`)}</span>
          <button type="button" className="btn btn-xs" onClick={() => setConfirmDelete(false)}>{t("取消", "Cancel")}</button>
          <button type="button" className="btn btn-danger btn-xs" disabled={busy || waiting} onClick={removePrototype}>{t("确认删除", "Delete")}</button>
        </div>
      )}

      {failure && <div className="prototype-error" role="alert">{failure}</div>}

      <footer className="proto-bottom">
        <span className="proto-safe"><ShieldCheck size={13} />{t("模拟数据 · 未联网", "Offline mock")}</span>
        {notice && <span className="proto-result" role="status"><Check size={12} />{notice}</span>}
        <span className="prototype-toolbar-spacer" />
        {item.version < latest.version && (
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            disabled={busy || waiting}
            onClick={() => { setConfirmDelete(false); setConfirm(true); }}
          >
            <History size={13} />{t("恢复此版", "Restore")}
          </button>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={!primary?.data || waiting}
          onClick={() => save(false)}
          title={t("导出独立交互页面", "Export standalone HTML")}
        >
          <Download size={13} />HTML
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={!primary?.data || code || waiting}
          onClick={() => save(true)}
          title={t("导出当前视口快照", "Export current viewport")}
        >
          <ImageDown size={13} />PNG
        </button>
        {project ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={!canImplement || waiting}
            title={!canImplement ? t("等待当前任务结束后可实施", "Wait for the active task to finish") : t("填入实施草稿，发送前可编辑", "Prepare an editable draft")}
            onClick={handleImplementInProject}
          >
            {t("按原型实现", "Implement")}<ArrowUpRight size={13} />
          </button>
        ) : (
          <div className="proto-project-anchor" ref={projectMenuRef}>
            {projectMenuOpen && (
              <div className="proto-project-popover" role="menu" aria-label={t("选择目标项目", "Choose target project")}>
                <div className="proto-project-popover-title">{t("选择项目新建实施会话", "Implement in project")}</div>
                {projects.map(p => (
                  <button
                    key={p.projectId}
                    type="button"
                    role="menuitem"
                    className="proto-project-option"
                    disabled={waiting}
                    onClick={() => handlePromoteToProject(p)}
                  >
                    <strong><Folder size={12} style={{ marginRight: 5, verticalAlign: -1 }} />{p.name}</strong>
                    <small>{p.repoRootPath}</small>
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canImplement || waiting || projects.length === 0}
              title={projects.length === 0
                ? t("请先添加项目", "Add a project first")
                : t("选择项目并带入此原型开始实现", "Promote this prototype into a project thread")}
              onClick={() => setProjectMenuOpen(v => !v)}
            >
              {t("选择项目实现", "Implement in project")}<ArrowUpRight size={13} />
            </button>
          </div>
        )}
      </footer>
    </aside>
  </>;
});

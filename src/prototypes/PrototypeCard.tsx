import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ChevronDown, PanelRightOpen, Code2, Maximize2, Monitor, Pencil, Play, RotateCcw, ShieldCheck, Smartphone, Square, Tablet, X } from "lucide-react";
import type { PrototypeRevision, PrototypeSummary } from "../ipc/generated";
import { getPrototype } from "../ipc/commands";
import { errorMessage } from "../ipc/errors";
import { composerDrafts } from "../ipc/drafts";
import { useI18n } from "../i18n";
import { prototypePrompt, type PrototypeDevice } from "./model";
import { PrototypeFrame } from "./PrototypeFrame";
import "./prototypes.css";

/** Populate a draft; never send, grant access or discard existing user text. */
export function draftPrototype(threadId: string, prompt: string) {
  const draft = composerDrafts.forThread(threadId);
  const snapshot = draft.read();
  if (snapshot.pending || snapshot.reEdit) return;
  const current = snapshot.prompt;
  draft.setPrompt(current.trim() ? `${current}\n\n${prompt}` : prompt);
  requestAnimationFrame(() => document.querySelector<HTMLElement>(".composer-textarea")?.focus());
}

export function PrototypeCard({ item, versions, autoOpen, canEdit, openCanvas, canvasOpen }: {
  item: PrototypeSummary; versions: PrototypeSummary[]; autoOpen: boolean; canEdit: boolean;
  openCanvas: (item: PrototypeSummary) => void; canvasOpen: boolean;
}) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const sortedVersions = useMemo(
    () => [...versions].sort((a, b) => b.version - a.version),
    [versions],
  );
  const latest = sortedVersions[0] ?? item;
  const [selected, setSelected] = useState(item.version);
  const [active, setActive] = useState(autoOpen);
  useEffect(() => { if (canvasOpen) { setActive(false); setExpanded(false); } }, [canvasOpen]);
  useEffect(() => {
    if (!sortedVersions.some(v => v.version === selected)) {
      setSelected(latest.version);
    }
  }, [sortedVersions, selected, latest.version]);
  const [device, setDevice] = useState<PrototypeDevice>("desktop");
  const [source, setSource] = useState<PrototypeRevision | null>(null);
  const [error, setError] = useState("");
  const [reset, setReset] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [code, setCode] = useState(false);
  const bodyId = useId();
  const isCollapsed = !expanded && collapsed;
  const card = useRef<HTMLElement>(null);
  const [inlineHeight, setInlineHeight] = useState(200);
  const dialog = useRef<HTMLDialogElement>(null);
  const selectedItem = sortedVersions.find(v => v.version === selected) ?? latest;
  const key = `${item.threadId}:${item.prototypeId}:${selectedItem.version}`;
  const matching = source?.summary.version === selectedItem.version && source.summary.prototypeId === item.prototypeId
    && source.summary.threadId === item.threadId ? source : null;

  useEffect(() => {
    if (!active) return;
    let current = true;
    setError("");
    void getPrototype(item.threadId, item.prototypeId, selectedItem.version).then(
      result => { if (current) setSource(result); },
      failure => { if (current) setError(errorMessage(failure)); },
    );
    return () => { current = false; };
  }, [key, active, reset, item.threadId, item.prototypeId, selectedItem.version]);

  useEffect(() => {
    if (!expanded || !dialog.current) return;
    const before = document.activeElement as HTMLElement | null;
    dialog.current.showModal();
    return () => before?.focus();
  }, [expanded]);

  const edit = (repair = false) => {
    setExpanded(false);
    draftPrototype(item.threadId, prototypePrompt(zh, selectedItem) + (repair
      ? (zh ? "请检查预览错误、移除外部依赖，并修复交互。不要把模拟行为接入真实服务。" : "Check preview errors, remove external dependencies and repair interactions. Keep all behavior simulated.")
      : ""));
  };
  const headerBody = (
    <>
      <AppWindow size={19} className="prototype-header-icon" />
      <div className="prototype-heading">
        <strong>{selectedItem.title}</strong>
        <span>
          {zh ? "交互原型" : "Interactive prototype"} · V{selectedItem.version}
          {selectedItem.restoredFrom ? (zh ? ` · 恢复自 V${selectedItem.restoredFrom}` : ` · From V${selectedItem.restoredFrom}`) : ""}
        </span>
      </div>
      <span className="prototype-mock"><ShieldCheck size={12} />{zh ? "模拟数据 · 未连接真实服务" : "Mock data · no real services"}</span>
    </>
  );
  const content = (
    <section
      ref={card}
      className={`prototype-card${expanded ? " is-expanded" : ""}${isCollapsed ? " is-collapsed" : ""}`}
      aria-label={zh ? "交互原型" : "Interactive prototype"}
    >
      {expanded ? (
        <header className="prototype-header">
          {headerBody}
          <button type="button" className="icon-btn" aria-label={zh ? "关闭预览" : "Close preview"} onClick={() => setExpanded(false)}><X size={17} /></button>
        </header>
      ) : (
        <header className="prototype-header-wrap">
          <button
            type="button"
            className="prototype-header prototype-header-toggle"
            aria-expanded={!isCollapsed}
            aria-controls={bodyId}
            title={isCollapsed ? (zh ? "展开交互原型" : "Expand interactive prototype") : (zh ? "折叠交互原型" : "Collapse interactive prototype")}
            onClick={() => setCollapsed(v => !v)}
          >
            {headerBody}
            <ChevronDown size={16} className="prototype-chevron" aria-hidden="true" />
          </button>
        </header>
      )}
      <div id={bodyId} className="prototype-accordion" aria-hidden={isCollapsed || undefined} inert={isCollapsed || undefined}>
        <div className="prototype-accordion-inner">
          <div className="prototype-toolbar">
            {(!canvasOpen || expanded) && <div className="prototype-devices" role="group" aria-label={zh ? "预览尺寸" : "Preview size"}>
              <button type="button" aria-pressed={device === "desktop"} onClick={() => setDevice("desktop")}><Monitor size={14} />{zh ? "桌面" : "Desktop"}</button>
              <button type="button" aria-pressed={device === "tablet"} onClick={() => setDevice("tablet")}><Tablet size={14} />{zh ? "平板" : "Tablet"}</button>
              <button type="button" aria-pressed={device === "phone"} onClick={() => setDevice("phone")}><Smartphone size={14} />{zh ? "手机" : "Phone"}</button>
            </div>}
            <select aria-label={zh ? "原型版本" : "Prototype version"} value={selectedItem.version}
              onChange={e => { setSelected(Number(e.target.value)); setActive(true); }}>
              {sortedVersions.map(v => (
                <option key={v.version} value={v.version}>
                  V{v.version}
                  {v === latest ? (zh ? " · 最新" : " · Latest") : ""}
                  {v.version === item.version && v !== latest ? (zh ? " · 本轮" : " · this turn") : ""}
                  {v.restoredFrom ? (zh ? ` · 恢复自 V${v.restoredFrom}` : ` · From V${v.restoredFrom}`) : ""}
                </option>
              ))}
            </select>
            <span className="prototype-toolbar-spacer" />
            {!expanded && <button type="button" className="btn btn-sm" onClick={() => openCanvas(selectedItem)}>
              <PanelRightOpen size={14} />{zh ? "打开画布" : "Open canvas"}</button>}
            {active && <>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setReset(n => n + 1)}><RotateCcw size={13} />{zh ? "重置" : "Reset"}</button>
              <button type="button" className="btn btn-ghost btn-xs" aria-pressed={code} onClick={() => setCode(v => !v)}><Code2 size={13} />{zh ? "源码" : "Source"}</button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setActive(false); setExpanded(false); }}><Square size={12} />{zh ? "停止预览" : "Stop"}</button>
            </>}
            {!expanded && !canvasOpen && <button type="button" className="btn btn-ghost btn-xs" onClick={() => {
              setInlineHeight(card.current?.getBoundingClientRect().height ?? 200);
              setActive(true); setExpanded(true);
            }}><Maximize2 size={13} />{zh ? "展开" : "Expand"}</button>}
          </div>
          {!active && canvasOpen ? null : !active ? <button type="button" className="prototype-cover" onClick={() => setActive(true)}>
            <Play size={25} /><strong>{zh ? "打开交互预览" : "Open interactive preview"}</strong>
            <span>{zh ? "已保存到此会话，可随时重开" : "Saved in this conversation; reopen any time"}</span>
          </button> : error ? <div className="prototype-error" role="alert">
            <strong>{zh ? "无法读取这个版本" : "Cannot load this version"}</strong><span>{error}</span>
            <button type="button" className="btn btn-xs" onClick={() => setReset(n => n + 1)}>{zh ? "重新读取" : "Retry"}</button>
          </div> : !matching ? <div className="prototype-loading" role="status">{zh ? "读取已保存的版本…" : "Loading saved version…"}</div>
            : code ? <pre className="prototype-source"><code>{matching.html}</code></pre>
            : <PrototypeFrame key={`${key}:${reset}`} html={matching.html} device={device} title={selectedItem.title} zh={zh} />}
          <footer className="prototype-footer">
            <span>{zh ? "按钮只改变演示状态，不操作真实设备或项目。" : "Controls only change the demo, never real devices or projects."}</span>
            <div>
              {active && <button type="button" className="btn btn-ghost btn-xs" disabled={!canEdit} onClick={() => edit(true)}>{zh ? "请修复预览" : "Ask for repair"}</button>}
              <button type="button" className="btn btn-sm" disabled={!canEdit} title={!canEdit ? (zh ? "请开启交互原型或切换到支持的智能体后继续修改" : "Enable Interactive Prototype or switch to a supported agent to edit") : undefined}
                onClick={() => edit()}><Pencil size={13} />{zh ? "继续修改" : "Keep editing"}</button>
            </div>
          </footer>
        </div>
      </div>
    </section>
  );
  return expanded ? <>
    <div className="prototype-expanded-placeholder" style={{ height: inlineHeight }}>{item.title} · {zh ? "已展开预览" : "Preview expanded"}</div>
    {createPortal(<dialog ref={dialog} aria-label={selectedItem.title} className="prototype-dialog" onCancel={() => setExpanded(false)}>{content}</dialog>, document.body)}
  </> : content;
}

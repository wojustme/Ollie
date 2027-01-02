import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from '../ipc/transport';
import {
  ChevronDown, ChevronRight, ChevronUp, Copy, FileCode2, FileSearch, FileText, Folder, FolderOpen,
  MessageSquarePlus, Pencil, RefreshCw, Save, Search, ShieldAlert, X,
} from "lucide-react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useI18n } from "../i18n";
import { isTauriRuntime } from "../ipc/commands";
import { pushToast } from "../ipc/store";
import { detectLanguageFromPath, highlightCodeHtml } from "../utils/syntax";
import type { Scope } from "./model";
import "./files.css";

type Props = Scope & { onInsert: (text: string) => void };
type FileEntry = { path: string; directory: boolean };
type Listing = { entries: FileEntry[]; truncated: boolean };
type Preview = { size: number; text: string | null; truncated: boolean };
type SearchHit = { path: string; line: number; snippet: string };
type TextSearch = { hits: SearchHit[]; truncated: boolean };

const demo = new Map([
  ["README.md", "# Ollie\n\nA desktop workspace for programming agents.\n\n## Development\n\nRun `pnpm dev` to preview the interface."],
  ["package.json", JSON.stringify({ name: "ollie-desktop", scripts: {
    dev: "vite", build: "tsc --noEmit && vite build", typecheck: "tsc --noEmit", "test:frontend": "node --test",
  } }, null, 2)],
  ["pnpm-lock.yaml", "lockfileVersion: '9.0'"],
  ["src/App.tsx", 'import { Header } from "./panes/Header";\nimport { Sidebar } from "./panes/Sidebar";\n\nexport function App() {\n  return <main><Header /><Sidebar /></main>;\n}'],
  ["src/panes/Header.tsx", 'export function Header() {\n  return <header>Ollie</header>;\n}'],
  ["src/panes/Sidebar.tsx", 'export function Sidebar() {\n  return <aside>Projects</aside>;\n}'],
  ["src/styles.css", "body {\n  margin: 0;\n  background: var(--bg-canvas);\n}"],
  ["crates/ollie-engine/src/workspace.rs", "use std::path::Path;\n\npub fn available(root: &Path) -> bool {\n    root.is_dir()\n}"],
]);

async function list(scope: Scope, path: string, query: string): Promise<Listing> {
  if (isTauriRuntime()) return invoke("list_workbench_files", { ...scope, path, query });
  const nodes = new Map<string, boolean>();
  const prefix = path ? path + "/" : "";
  for (const name of demo.keys()) {
    if (query) {
      if (name.toLowerCase().includes(query.toLowerCase())) nodes.set(name, false);
    } else if (name.startsWith(prefix)) {
      const child = name.slice(prefix.length).split("/")[0]!;
      nodes.set(prefix + child, name !== prefix + child);
    }
  }
  const entries = Array.from(nodes, ([path, directory]) => ({ path, directory }));
  entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path));
  return { entries, truncated: false };
}

async function read(scope: Scope, path: string): Promise<Preview> {
  if (isTauriRuntime()) return invoke("read_workbench_file", { ...scope, path });
  const text = demo.get(path) ?? "";
  return { text, size: new TextEncoder().encode(text).length, truncated: false };
}

async function searchContent(scope: Scope, query: string): Promise<TextSearch> {
  if (isTauriRuntime()) {
    return invoke("search_workbench_content", { ...scope, query, caseSensitive: false });
  }
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  for (const [path, text] of demo.entries()) {
    text.split("\n").forEach((line, idx) => {
      if (line.toLowerCase().includes(needle)) {
        hits.push({ path, line: idx + 1, snippet: line.trim().slice(0, 140) });
      }
    });
  }
  return { hits, truncated: false };
}

async function saveFile(scope: Scope, path: string, content: string): Promise<number> {
  if (isTauriRuntime()) {
    return invoke("write_workbench_file", { ...scope, path, content });
  }
  demo.set(path, content);
  return new TextEncoder().encode(content).length;
}

// Discovery supplies hints only. Don't follow nested manifests, execute scripts
// or infer commands from a binary, incomplete or unreadable package file.
export async function discoverProjectFiles(scope: Scope): Promise<{ names: string[]; packageJson?: string | null }> {
  const { entries } = await list(scope, "", "");
  const names = entries.filter((e) => !e.directory).map((e) => e.path);
  if (!names.includes("package.json")) return { names };
  const pkg = await read(scope, "package.json").catch(() => null);
  return { names, packageJson: pkg && !pkg.truncated ? pkg.text : null };
}

function sensitivePath(path: string) {
  return /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|auth\.json|credentials(?:\.json)?|id_(?:rsa|dsa|ed25519|ecdsa)|[^/]+\.(?:pem|key|p12|pfx))$/i.test(path);
}

type TreeProps = {
  scope: Scope;
  path: string;
  query: string;
  selected: string;
  onSelect: (path: string) => void;
  depth: number;
};

function FileTree(props: TreeProps) {
  const { scope, path, query, depth, selected, onSelect } = props;
  const zh = useI18n().locale === "zh-CN";
  const [listing, setListing] = useState<Listing>();
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      list(scope, path, query).then(
        (data) => { if (current) setListing(data); },
        (e) => { if (current) setError(String(e)); }
      );
    }, query ? 175 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [scope, path, query]);

  if (error) return <div className="wb-files-note" role="alert">{error}</div>;
  if (!listing) return <div className="wb-files-note">{zh ? "加载中…" : "Loading…"}</div>;
  return (
    <>
      {listing.entries.map((entry) => {
        const open = expanded.has(entry.path);
        const base = entry.path.split("/").at(-1)!;
        const Icon = entry.directory ? (open ? FolderOpen : Folder) : FileText;
        return (
          <div key={entry.path}>
            <button type="button" title={entry.path} className="wb-files-row"
              style={{ paddingInlineStart: 8 + Math.min(depth, 8) * 13 }}
              aria-expanded={entry.directory ? open : undefined}
              aria-current={entry.path === selected ? "true" : undefined}
              onClick={() => {
                if (!entry.directory) return onSelect(entry.path);
                const next = new Set(expanded);
                if (open) next.delete(entry.path);
                else next.add(entry.path);
                setExpanded(next);
              }}>
              {entry.directory ? (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : !query && <span />}
              <Icon size={14} />
              <span><bdi>{base}</bdi>{query && <small><bdi>{entry.path}</bdi></small>}</span>
            </button>
            {open && <FileTree {...props} path={entry.path} depth={depth + 1} />}
          </div>
        );
      })}
      {!listing.entries.length && (
        <div className="wb-files-note">{query
          ? (zh ? "无匹配文件" : "No matching files")
          : (zh ? "空目录" : "Empty directory")}</div>
      )}
      {listing.truncated && <div className="wb-files-note">{zh ? "仅显示部分结果" : "Partial results"}</div>}
    </>
  );
}

function FilePreview({ scope, path, onInsert, jumpLine, jumpSeq = 0 }: {
  scope: Scope;
  path: string;
  onInsert: Props["onInsert"];
  jumpLine?: number;
  jumpSeq?: number;
}) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [revealed, setRevealed] = useState(() => !sensitivePath(path));
  const [selection, setSelection] = useState<{ anchor: number; end: number } | undefined>(
    jumpLine ? { anchor: jumpLine, end: jumpLine } : undefined
  );
  const [search, setSearch] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  const code = useRef<VirtuosoHandle>(null);
  const lastHandledJumpSeqRef = useRef(0);
  useEffect(() => {
    if (!revealed) return;
    let current = true;
    read(scope, path).then(
      (data) => { if (current) setPreview(data); },
      (e) => { if (current) setError(String(e)); }
    );
    return () => { current = false; };
  }, [scope, path, revealed]);

  const hasPreviewText = Boolean(preview?.text);
  useEffect(() => {
    if (!jumpLine || !jumpSeq || !hasPreviewText || editing) return;
    if (lastHandledJumpSeqRef.current === jumpSeq) return;
    lastHandledJumpSeqRef.current = jumpSeq;
    setSelection({ anchor: jumpLine, end: jumpLine });
    const frame = requestAnimationFrame(() => {
      code.current?.scrollToIndex({ index: Math.max(0, jumpLine - 1), align: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpLine, jumpSeq, hasPreviewText, editing]);

  const lines = useMemo(() => preview?.text?.split(/\r?\n/) ?? [], [preview]);
  const matches = useMemo(() => {
    const result: number[] = [];
    if (search) {
      const needle = search.toLowerCase();
      lines.forEach((line, i) => { if (line.toLowerCase().includes(needle)) result.push(i); });
    }
    return result;
  }, [search, lines]);
  const current = matches[index];
  useEffect(() => {
    if (current !== undefined) code.current?.scrollToIndex({ index: current, align: "center" });
  }, [current, search]);
  useEffect(() => {
    if (!preview?.text || editing) return;
    const shortcut = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f" ||
        e.defaultPrevented || document.querySelector("[role=dialog]")) return;
      e.preventDefault();
      setSearch((s) => s ?? "");
      searchBox.current?.select();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [preview, editing]);

  const canEdit = Boolean(revealed && preview && preview.text !== null && !preview.truncated);
  const dirty = editing && draftText !== (preview?.text ?? "");

  const handleSave = async () => {
    if (!editing || saving || !dirty) return;
    setSaving(true);
    try {
      const bytes = await saveFile(scope, path, draftText);
      setPreview({ size: bytes, text: draftText, truncated: false });
      setEditing(false);
      pushToast(zh ? `已保存 ${path}` : `Saved ${path}`, "info");
    } catch (err) {
      pushToast(String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  function navigate(step: number) {
    if (matches.length) {
      const next = (index + matches.length + step) % matches.length;
      setIndex(next);
      if (next === index) code.current?.scrollToIndex({ index: matches[next]!, align: "center" });
    }
    searchBox.current?.focus();
  }
  const language = detectLanguageFromPath(path);
  const start = selection ? Math.min(selection.anchor, selection.end) : 0;
  const end = selection ? Math.max(selection.anchor, selection.end) : 0;
  const range = start ? "L" + start + (end > start ? "-L" + end : "") : "";
  const ref = path + (range ? ":" + range : "");
  const copy = zh ? "复制相对路径" : "Copy relative path";
  const quote = zh ? "引用到对话" : "Reference in chat";
  const find = zh ? "在文件中查找" : "Find in file";
  const hideFind = () => { setSearch(null); setIndex(0); };
  const size = preview && (preview.size < 1024 ? preview.size + " B" : (preview.size / 1024).toFixed(1) + " KiB");
  return (
    <>
      <div className="wb-files-header">
        <bdi className="mono" title={path}>{path}</bdi>
        {size && <small>{size}</small>}
        {dirty && <small style={{ color: "var(--status-warn)" }}>{zh ? "未保存" : "Unsaved"}</small>}
        {canEdit && !editing && (
          <button
            type="button"
            className="btn btn-sm"
            title={zh ? "编辑此文件" : "Edit this file"}
            onClick={() => {
              setDraftText(preview?.text ?? "");
              setEditing(true);
              setSearch(null);
            }}
          >
            <Pencil size={13} />{zh ? "编辑" : "Edit"}
          </button>
        )}
        {editing && (
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!dirty || saving}
              onClick={() => void handleSave()}
            >
              <Save size={13} />{saving ? (zh ? "保存中…" : "Saving…") : (zh ? "保存" : "Save")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={() => setEditing(false)}
            >
              {zh ? "取消" : "Cancel"}
            </button>
          </>
        )}
        {!editing && !!preview?.text && <button type="button" className="icon-btn" title={find} aria-label={find}
          aria-expanded={search !== null}
          onClick={() => search === null ? setSearch("") : hideFind()}><Search size={14} /></button>}
        <button type="button" className="icon-btn" title={copy} aria-label={copy} onClick={async () => {
          try {
            await navigator.clipboard.writeText(path);
            pushToast(t("copied"));
          } catch {
            pushToast(zh ? "复制失败" : "Copy failed", "error");
          }
        }}><Copy size={14} /></button>
        <button type="button" className="btn btn-sm" disabled={!preview} title={ref}
          onClick={() => {
            // Delimit paths containing backticks as one Markdown code span.
            const delimiter = "`".repeat(1 + Math.max(0, ...(ref.match(/`+/g) ?? []).map((m) => m.length)));
            const pad = delimiter.length > 1 ? " " : "";
            onInsert(delimiter + pad + ref + pad + delimiter);
          }}>
          <MessageSquarePlus size={14} />{quote}{range && " · " + range}
        </button>
      </div>
      {!revealed ? (
        <div className="wb-files-empty">
          <ShieldAlert size={26} />
          {zh ? "此文件可能含有凭据。" : "This file may contain credentials."}
          <button type="button" className="btn btn-sm" onClick={() => setRevealed(true)}>
            {zh ? "在本机预览" : "Preview locally"}
          </button>
        </div>
      ) : error ? <div className="wb-files-note" role="alert">{error}</div> :
        !preview ? <div className="wb-files-note">{zh ? "加载中…" : "Loading…"}</div> :
        preview.text === null ? <div className="wb-files-note">{zh ? "此文件无法以 UTF-8 文本预览" : "No UTF-8 text preview for this file"}</div> :
        editing ? (
          <textarea
            className="mono"
            spellCheck={false}
            value={draftText}
            disabled={saving}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void handleSave();
              } else if (e.key === "Escape" && !dirty) {
                e.stopPropagation();
                setEditing(false);
              }
            }}
            style={{
              flex: 1,
              minHeight: 0,
              width: "100%",
              resize: "none",
              border: "none",
              outline: "none",
              padding: "10px 14px",
              fontSize: 12.5,
              lineHeight: 1.55,
              background: "var(--bg-elevated)",
              color: "var(--ink-primary)",
            }}
          />
        ) :
        !preview.text ? <div className="wb-files-note">{zh ? "空文件" : "Empty file"}</div> :
        <>
          {search !== null && <div className="wb-files-header wb-files-find">
            <label className="wb-files-filter">
              <Search size={14} />
              <input aria-label={find} autoFocus ref={searchBox} placeholder={find} value={search} onChange={(e) => {
                setSearch(e.target.value);
                setIndex(0);
              }} onKeyDown={(e) => {
                if (e.key === "Escape") { e.stopPropagation(); hideFind(); }
                if (e.key === "Enter") navigate(e.shiftKey ? -1 : 1);
              }} />
              {search && <small role="status">{matches.length ? index + 1 : 0}/{matches.length} {zh ? "行" : "lines"}</small>}
            </label>
            <button type="button" className="icon-btn" disabled={!matches.length}
              aria-label={zh ? "上一匹配行" : "Previous matching line"} onClick={() => navigate(-1)}><ChevronUp size={14} /></button>
            <button type="button" className="icon-btn" disabled={!matches.length}
              aria-label={zh ? "下一匹配行" : "Next matching line"} onClick={() => navigate(1)}><ChevronDown size={14} /></button>
            <button type="button" className="icon-btn" aria-label={zh ? "关闭查找" : "Close search"} onClick={hideFind}><X size={14} /></button>
          </div>}
          {preview.truncated && <div className="wb-files-note">{zh ? "仅显示前 256 KiB" : "Showing the first 256 KiB"}</div>}
          <Virtuoso ref={code} className="wb-files-code" style={{ flex: 1, minHeight: 0 }} data={lines}
            fixedItemHeight={22}
            itemContent={(i, line) => {
              const number = i + 1;
              const selected = number >= start && number <= end;
              return (
                <div className="wb-files-line" data-selected={selected} data-match={current === i}>
                  <button type="button" title={zh ? "点击行号引用，按住 Shift 选择多行" : "Click to reference a line, Shift-click for a range"}
                    aria-pressed={selected}
                    onClick={(e) => setSelection(e.shiftKey && selection
                      ? { anchor: selection.anchor, end: number }
                      : number === start && number === end ? undefined : { anchor: number, end: number })}>
                    {number}
                  </button>
                  {line.length > 4096 || typeof language !== "string" ? <code>{line}</code> :
                    <code dangerouslySetInnerHTML={{ __html: highlightCodeHtml(line, language) }} />}
                </div>
              );
            }} />
        </>}
    </>
  );
}

function ContentSearchList({
  scope,
  query,
  selected,
  onPick,
}: {
  scope: Scope;
  query: string;
  selected: string;
  onPick: (path: string, line: number) => void;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [result, setResult] = useState<TextSearch | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult(null);
      setError("");
      return;
    }
    let live = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      searchContent(scope, trimmed)
        .then((res) => {
          if (live) {
            setResult(res);
            setError("");
          }
        })
        .catch((err) => {
          if (live) setError(String(err));
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, 220);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [scope, query]);

  if (!query.trim()) {
    return (
      <div className="wb-files-note">
        {zh ? "输入关键字搜索整个工作区代码内容…" : "Type a query to search file contents across the workspace…"}
      </div>
    );
  }
  if (loading && !result) return <div className="wb-files-note">{zh ? "搜索中…" : "Searching…"}</div>;
  if (error) return <div className="wb-files-note" role="alert">{error}</div>;
  if (!result || result.hits.length === 0) {
    return <div className="wb-files-note">{zh ? "没有匹配的代码行" : "No matching lines"}</div>;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {result.hits.map((hit, i) => (
        <button
          key={`${hit.path}:${hit.line}:${i}`}
          type="button"
          className="wb-files-item"
          aria-current={selected === hit.path ? "true" : undefined}
          onClick={() => onPick(hit.path, hit.line)}
          style={{ flexDirection: "column", alignItems: "flex-start", gap: 2, paddingBlock: 6 }}
          title={`${hit.path}:${hit.line}`}
        >
          <span className="mono" style={{ fontSize: 11.5, color: "var(--accent)", width: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>
            {hit.path}:{hit.line}
          </span>
          <span className="mono" style={{ fontSize: 11, color: "var(--ink-secondary)", width: "100%", overflow: "hidden", textOverflow: "ellipsis" }}>
            {hit.snippet}
          </span>
        </button>
      ))}
      {result.truncated && (
        <div className="wb-files-note">{zh ? "仅显示前 100 条匹配" : "Showing first 100 matches"}</div>
      )}
    </div>
  );
}

function Browser({ projectId, threadId, onInsert }: Props) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const scope = useMemo(() => ({ projectId, threadId }), [projectId, threadId]);
  const [searchMode, setSearchMode] = useState<"files" | "content">("files");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [jumpTarget, setJumpTarget] = useState<{ path: string; line: number; seq: number } | null>(null);
  const [revision, setRevision] = useState(0);
  const search =
    searchMode === "content"
      ? zh ? "全文搜索代码内容…" : "Search file contents…"
      : zh ? "按文件名或路径搜索" : "Search by name or path";
  const clear = zh ? "清空搜索" : "Clear search";
  return (
    <div className="wb-files">
      <aside>
        <div className="wb-files-header">
          <button
            type="button"
            className={`icon-btn${searchMode === "content" ? " active" : ""}`}
            aria-pressed={searchMode === "content"}
            title={zh ? "切换文件名搜索 / 全文内容搜索" : "Toggle filename vs full-text content search"}
            onClick={() => setSearchMode((m) => (m === "files" ? "content" : "files"))}
          >
            <FileSearch size={14} />
          </button>
          <label className="wb-files-filter">
            <Search size={14} />
            <input aria-label={search} placeholder={search} value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.stopPropagation();
                  setQuery("");
                }
              }} />
            {query && <button type="button" className="icon-btn" aria-label={clear} title={clear}
              onClick={() => setQuery("")}><X size={13} /></button>}
          </label>
          <button type="button" className="icon-btn" title={t("refreshDiff")} aria-label={t("refreshDiff")}
            onClick={() => setRevision((v) => v + 1)}><RefreshCw size={14} /></button>
        </div>
        <div className="wb-files-tree">
          {searchMode === "content" ? (
            <ContentSearchList
              key={revision}
              scope={scope}
              query={query}
              selected={selected}
              onPick={(path, line) => {
                setSelected(path);
                setJumpTarget((prev) => ({ path, line, seq: (prev?.seq ?? 0) + 1 }));
              }}
            />
          ) : (
            <FileTree key={revision + ":" + query.trim()} query={query.trim()} scope={scope} depth={0}
              onSelect={(p) => { setSelected(p); setJumpTarget(null); }} selected={selected} path="" />
          )}
        </div>
      </aside>
      <section>
        {selected
          ? <FilePreview
              key={revision + ":" + selected}
              path={selected}
              scope={scope}
              onInsert={onInsert}
              jumpLine={jumpTarget?.path === selected ? jumpTarget.line : undefined}
              jumpSeq={jumpTarget?.path === selected ? jumpTarget.seq : 0}
            />
          : <div className="wb-files-empty"><FileCode2 size={30} strokeWidth={1.4} />
            {zh ? "选择文件以预览内容" : "Select a file to preview"}</div>}
      </section>
    </div>
  );
}

export function FilesPanel(props: Props) {
  return <Browser key={JSON.stringify([props.projectId, props.threadId])} {...props} />;
}

import { useEffect, useRef, useState } from "react";
import { Brain, FileUp, Library, Pencil, Plus, Trash2 } from "lucide-react";
import { Select } from "../../../components/Select";
import {
  deleteOllieContextItem, listOllieContext, readSkillFile, saveOllieContextItem, type OllieContextItem,
} from "../../../ipc/ollieContext";
import { useStoreSelector } from "../../../ipc/store";
import "./ollieContext.css";

type Editor = { id: string | null; content: string; name: string | null };

export function OllieContextPanel({ zh }: { zh: boolean }) {
  const projects = useStoreSelector(s => s.projects);
  const [scope, setScope] = useState("");
  const [items, setItems] = useState<OllieContextItem[] | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const personal = zh ? "个人偏好" : "Personal preferences";
  const scopes = [{ value: "", label: personal }, ...projects.filter(p => !p.ssh).map(p => ({
    value: p.projectId, label: p.name, description: p.repoRootPath,
  }))];
  const notes = items?.filter(item => !item.skillName && item.projectId === (scope || null)) ?? [];
  const skills = items?.filter(item => item.skillName) ?? [];
  const disabled = busy || !!editor || !items;
  const skillEditor = editor && editor.name !== null;

  useEffect(() => {
    let active = true;
    setError("");
    setItems(null);
    listOllieContext(scope || null, true).then(
      result => { if (active) setItems(result); },
      reason => { if (active) setError(String(reason)); },
    );
    return () => { active = false; };
  }, [scope, revision]);

  function start(next: Editor | null) {
    setEditor(next);
    setDeleting("");
    setError("");
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  function refresh() {
    start(null);
    setRevision(n => n + 1);
  }

  function form(draft: Editor) {
    const skill = draft.name !== null;
    return (
      <form className="ollie-context-form" onSubmit={event => {
        event.preventDefault();
        if (busy) return;
        void run(async () => {
          await saveOllieContextItem({
            id: draft.id, projectId: skill ? null : scope || null,
            skillName: draft.name?.trim() ?? null, content: skill ? draft.content : draft.content.trim(),
          });
          refresh();
        });
      }}>
        {skill && <input className="input" maxLength={64} autoFocus required
          aria-label={zh ? "技能名称" : "Skill name"} placeholder={zh ? "技能名称" : "Skill name"}
          value={draft.name ?? ""} onChange={e => setEditor({ ...draft, name: e.target.value })} />}
        <textarea className="textarea" autoFocus={!skill} readOnly={skill} disabled={busy}
          aria-label={skill ? "SKILL.md" : zh ? "记忆内容" : "Memory"}
          placeholder={scope
            ? zh ? "例如，项目使用 pnpm，测试放在对应模块内。" : "For example, use pnpm and keep tests next to the module."
            : zh ? "例如，用中文回答，先给出结论。" : "For example, reply in English and start with the conclusion."}
          value={draft.content} onChange={e => setEditor({ ...draft, content: e.target.value })} />
        <div className="ollie-context-actions">
          <small>{skill ? (zh ? "请核对完整内容后导入" : "Review all text before importing")
            : zh ? "每个范围最多 16 条，合计 8 KiB" : "Up to 16 notes and 8 KiB per scope"}</small>
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => start(null)}>
            {zh ? "取消" : "Cancel"}
          </button>
          <button type="submit" className="btn btn-sm btn-primary"
            disabled={busy || !draft.content.trim() || (skill && !draft.name?.trim())}>
            {skill ? zh ? "确认导入" : "Import skill" : zh ? "保存记忆" : "Save memory"}
          </button>
        </div>
      </form>
    );
  }

  function row(item: OllieContextItem) {
    const remove = zh ? "删除" : "Delete";
    const edit = zh ? "编辑" : "Edit";
    const label = item.skillName || item.content.slice(0, 36);
    return (
      <div key={item.id} className="ollie-detail-row">
        {item.skillName || item.content.length > 140
          ? <details><summary>{item.skillName || item.content.slice(0, 80) + "…"}</summary>
              <pre>{item.content}</pre></details>
          : <div className="ollie-context-note">{item.content}</div>}
        {deleting === item.id ? (
          <>
            <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setDeleting("")}>
              {zh ? "取消" : "Cancel"}
            </button>
            <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => void run(async () => {
              await deleteOllieContextItem(item.id);
              refresh();
            })}>{zh ? "确认删除" : "Confirm deletion"}</button>
          </>
        ) : (
          <>
            {!item.skillName && <button className="icon-btn" disabled={disabled} title={edit}
              aria-label={edit + " " + label} onClick={() => start({ id: item.id, content: item.content, name: null })}>
              <Pencil size={14} />
            </button>}
            <button className="icon-btn" disabled={disabled} title={remove} aria-label={remove + " " + label}
              onClick={() => setDeleting(item.id)}><Trash2 size={14} /></button>
          </>
        )}
      </div>
    );
  }

  return <>
    {error && <div className="llm-error" role="alert">{error}
      {!items && <button className="btn btn-sm" onClick={refresh}>{zh ? "重试" : "Retry"}</button>}
    </div>}
    <section className="agents-detail-card ollie-detail ollie-context-card">
      <header>
        <h3><Brain size={16} />{zh ? "跨会话记忆" : "Memory across chats"}</h3>
        <button className="btn btn-sm" disabled={disabled} onClick={() => start({ id: null, content: "", name: null })}>
          <Plus size={14} />{zh ? "添加记忆" : "Add memory"}
        </button>
      </header>
      <p>{zh
        ? "仅保存你添加的内容。每次发送时，Ollie Agent 会将个人偏好和当前项目记忆发给模型，包括待发消息。请勿保存密钥。"
        : "Only notes you add are saved. Every Ollie Agent request, including queued sends, shares your preferences and matching project notes with the model. Keep secrets out."}</p>
      <div className="ollie-context-scope">
        <Select options={scopes} value={scope} disabled={busy || !!editor} size="compact"
          ariaLabel={zh ? "记忆范围" : "Memory scope"} maxWidth="100%"
          onChange={value => { if (scope !== value) { setItems(null); setScope(value); start(null); } }} />
        <span>{scope ? zh ? "仅此项目" : "This project only" : zh ? "所有单聊和本地项目" : "All direct chats and local projects"}</span>
      </div>
      {editor && !skillEditor && form(editor)}
      {items && !notes.length && !editor && <p>{zh ? "该范围还没有记忆。" : "No memories in this scope."}</p>}
      {notes.filter(item => item.id !== editor?.id).map(row)}
    </section>
    <section className="agents-detail-card ollie-detail ollie-context-card">
      <header>
        <h3><Library size={16} />{zh ? "本地技能" : "Local skills"}</h3>
        <button className="btn btn-sm" disabled={disabled} onClick={() => file.current?.click()}>
          <FileUp size={14} />{zh ? "导入 SKILL.md" : "Import SKILL.md"}
        </button>
        <input hidden ref={file} type="file" accept=".md" onChange={e => {
          const selected = e.target.files?.[0];
          e.target.value = "";
          if (selected) void run(async () => start({ id: null, ...await readSkillFile(selected) }));
        }} />
      </header>
      <p>{zh
        ? "保存一份本地副本，最多 64 KiB。仅当你在输入框的「技能」中选用时，完整文字才会随该条消息发给模型。不会导入脚本或自动授予工具权限。"
        : "Save a local copy up to 64 KiB. All text goes to the model only when you select it in Skills for a message. No scripts are imported or tool access granted."}</p>
      {skillEditor && form(editor)}
      {skills.map(row)}
    </section>
  </>;
}

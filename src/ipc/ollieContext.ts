import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./commands.ts";

export interface OllieContextItem {
  id: string;
  projectId: string | null;
  skillName: string | null;
  content: string;
}
type Input = Omit<OllieContextItem, "id"> & { id: string | null };

// Like model settings, browser preview is session-only. Do not persist notes in localStorage.
const preview: OllieContextItem[] = [];

export async function listOllieContext(projectId: string | null, withContent: boolean): Promise<OllieContextItem[]> {
  if (isTauriRuntime()) return invoke("list_ollie_context", { projectId, withContent });
  return preview.filter(item => !item.projectId || item.projectId === projectId)
    .map(item => ({ ...item, content: withContent ? item.content : "" }));
}

export async function saveOllieContextItem(input: Input) {
  if (isTauriRuntime()) return invoke<void>("save_ollie_context_item", input);
  const index = preview.findIndex(item => item.id === input.id);
  if (input.id && (index < 0 || preview[index]?.skillName || preview[index]?.projectId !== input.projectId))
    throw new Error("Reload your notes.");
  if (input.skillName && preview.some(item => item.skillName?.toLowerCase() === input.skillName?.toLowerCase()))
    throw new Error("技能名称已存在。 / Skill name already used.");
  const item = { ...input, id: input.id || crypto.randomUUID() };
  if (index < 0) preview.push(item);
  else preview[index] = item;
}

export async function deleteOllieContextItem(id: string) {
  if (isTauriRuntime()) return invoke<void>("delete_ollie_context_item", { id });
  const index = preview.findIndex(item => item.id === id);
  if (index >= 0) preview.splice(index, 1);
}

// Never invoke a YAML loader or evaluate frontmatter. Name is only an editable
// default label. The user reviews exactly the UTF-8 text that will be stored.
export async function readSkillFile(file: File) {
  const invalid = new Error("请选择不超过 64 KiB 的 UTF-8 SKILL.md 文件。 / Choose a UTF-8 SKILL.md up to 64 KiB.");
  if (file.name.toLowerCase() !== "skill.md" || file.size > 65536) throw invalid;
  let content: string;
  try { content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw invalid; }
  if (!content.trim() || content.includes("\0")) throw invalid;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  const name = /^name:[ \t]*(.+)$/im.exec(frontmatter ?? "")?.[1]?.trim().replace(/^(['"])(.+)\1$/, "$2")
    || /^#\s+(.+)$/m.exec(content)?.[1]?.trim() || "";
  return { name: name.slice(0, 64), content };
}

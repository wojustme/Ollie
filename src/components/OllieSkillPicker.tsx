import { useEffect, useState } from "react";
import { BookOpen, Check, FileText, Settings2, X } from "lucide-react";
import { useI18n } from "../i18n";
import { listOllieContext, type OllieContextItem } from "../ipc/ollieContext";
import { storeActions } from "../ipc/store";
import type { SendMessageInput } from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";

export type SelectedSkill = NonNullable<SendMessageInput["ollieSkill"]>;

interface Props {
  projectId: string | null;
  disabled: boolean;
  selected?: SelectedSkill;
  pick: (skill: SelectedSkill | null) => void;
}

export function useOllieContextItems(projectId: string | null) {
  const [items, setItems] = useState<OllieContextItem[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let mounted = true;
    setItems([]);
    setError("");
    listOllieContext(projectId, false).then(
      result => { if (mounted) setItems(result); },
      reason => { if (mounted) setError(String(reason)); },
    );
    return () => { mounted = false; };
  }, [projectId]);
  return {
    memories: items.filter(item => !item.skillName),
    skills: items.filter(item => item.skillName),
    error,
  };
}

export function OllieSkillList({ projectId, selected, disabled, pick, onClose }: Props & { onClose?: () => void }) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const { memories, skills, error } = useOllieContextItems(projectId);
  const note = zh ? `发送时会附上 ${memories.length} 条个人或项目记忆。`
    : `${memories.length} saved memories will accompany this message.`;
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!!memories.length && <p>{note}</p>}
      <p>{skills.length
        ? zh ? "本轮可选一个技能，完整文字将发给模型。" : "Choose one skill for this message. Its full text goes to the model."
        : zh ? "导入 SKILL.md 后，可在这里按消息选用。" : "Import a SKILL.md file, then select it here for a message."}</p>
      {skills.map(item => {
        const active = selected?.id === item.id;
        return <button key={item.id} type="button" className="ollie-tools-option" disabled={disabled} aria-pressed={active}
          onClick={() => { pick(active ? null : { id: item.id, name: item.skillName! }); onClose?.(); }}>
          <FileText size={15} /><strong>{item.skillName}</strong><i>{active && <Check size={12} />}</i>
        </button>;
      })}
      <button type="button" className="ollie-tools-settings"
        onClick={() => { onClose?.(); storeActions.openSettings("agents", "context"); }}>
        <Settings2 size={14} />{zh ? "管理记忆与技能" : "Manage memory & skills"}
      </button>
    </>
  );
}

export function OllieSkillPicker({ projectId, selected, disabled, pick }: Props) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const { memories } = useOllieContextItems(projectId);
  const label = t("agentTabContext");
  const note = zh ? `发送时会附上 ${memories.length} 条个人或项目记忆。`
    : `${memories.length} saved memories will accompany this message.`;
  return (
    <ComposerPopover label={label} disabled={disabled}
      title={memories.length ? label + " · " + note : label}
      buttonClass={`ollie-tools-trigger${selected ? " has-tools" : ""}`}
      panelClass="ollie-tools-panel ollie-skills-panel"
      trigger={<><BookOpen size={14} /><span>{zh ? "技能" : "Skills"}</span>
        {!!memories.length && <small title={note}>{memories.length}</small>}</>}>
      {close => <>
        <div className="ollie-tools-header">
          <strong>{label}</strong>
          <button type="button" className="icon-btn config-close" title={t("done")} aria-label={t("done")} onClick={close}>
            <X size={15} />
          </button>
        </div>
        <OllieSkillList projectId={projectId} selected={selected} disabled={disabled} pick={pick} onClose={close} />
      </>}
    </ComposerPopover>
  );
}

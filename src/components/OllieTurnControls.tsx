import { useEffect, useState } from "react";
import { ListChecks, MessageSquarePlus, Pause, Play, Send } from "lucide-react";
import { useI18n } from "../i18n";
import { pushToast, storeActions } from "../ipc/store";
import { steeringInput, STEER_BYTES } from "../ipc/ollieSteering";
import type { TurnRecord } from "../ipc/types";
import "./ollie-turn-controls.css";

interface Props {
  threadId: string;
  turn: TurnRecord | null;
  awaitingApproval: boolean;
}

interface Instruction {
  turnId: string;
  plan: boolean;
  text: string;
  initialSteps: string;
}

export function OllieTurnControls({ threadId, turn, awaitingApproval }: Props) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const [draft, setDraft] = useState<Instruction | null>(null);
  const [pending, setPending] = useState(false);
  const turnId = turn?.turnId;
  const paused = turn?.olliePaused;
  useEffect(() => {
    if (turnId && paused === undefined) void storeActions.loadOlliePause(threadId, turnId);
  }, [threadId, turnId, paused]);

  if (!turn && !draft) return null;

  const steps = turn?.planItems ?? [];
  const finished = steps.filter(item => item.status === "completed").length;
  const current = steps.find(item => item.status === "in_progress");
  const initialSteps = steps.map(item => item.title).join("\n");
  const stale = !!draft && draft.turnId !== turnId;
  const changed = draft?.plan && !stale && draft.initialSteps !== initialSteps;
  const input = draft && steeringInput(draft.text, draft.plan, zh);
  const canSubmit = input && !input.issue && !stale && !awaitingApproval && !pending;
  const pauseHint = zh
    ? "下一个步骤前暂停。正在执行的请求或命令会继续。"
    : "Pause before the next step. Requests and commands already in progress will continue.";
  const gateHint = zh ? "请先处理本轮审批。" : "Resolve the pending approval first.";
  const addLabel = zh ? "追加指令" : "Add instruction";
  const planLabel = steps.length ? (zh ? "调整计划" : "Edit plan") : (zh ? "制定计划" : "Set plan");

  function edit(plan: boolean) {
    if (turnId) setDraft({ turnId, plan, text: plan ? initialSteps : "", initialSteps });
  }

  async function send() {
    if (!canSubmit || !draft || !input) return;
    setPending(true);
    const accepted = await storeActions.steerTurn(threadId, input.note, undefined, draft.turnId);
    setPending(false);
    if (accepted) {
      setDraft(null);
      pushToast(zh ? "已向本轮追加指令" : "Instruction added to this turn");
    }
  }

  return (
    <section className="conversation-column ollie-turn-controls" aria-label={zh ? "本轮任务" : "Current task"}>
      {turnId && (
        <div className="ollie-turn-actions">
          <div className="ollie-turn-progress" role="status">
            {steps.length > 0 && <>
              <progress value={finished} max={steps.length} aria-label={t("planProgress")} />
              <strong>{finished}/{steps.length}</strong>
            </>}
            <span title={current?.title}>{paused
              ? (zh ? "已设置暂停" : "Pause requested")
              : awaitingApproval ? (zh ? "待审批" : "Awaiting approval")
              : current?.title || t("turnStatusRunning")}</span>
          </div>
          {!draft && <>
            <button type="button" onClick={() => edit(false)} disabled={pending || awaitingApproval}
              title={awaitingApproval ? gateHint : addLabel}>
              <MessageSquarePlus size={14} />{addLabel}
            </button>
            <button type="button" onClick={() => edit(true)} disabled={pending || awaitingApproval}
              title={awaitingApproval ? gateHint : planLabel}>
              <ListChecks size={15} />{planLabel}
            </button>
          </>}
          <button type="button" disabled={pending} className={paused ? "is-resume" : ""}
            title={paused ? (zh ? "继续执行本轮任务" : "Resume this task") : pauseHint}
            onClick={async () => {
              setPending(true);
              await storeActions.setOlliePaused(threadId, turnId, !paused);
              setPending(false);
            }}>
            {paused ? <Play size={13} /> : <Pause size={13} />}
            {paused ? (zh ? "继续" : "Resume") : (zh ? "暂停" : "Pause")}
          </button>
        </div>
      )}
      {paused && <div className="ollie-turn-hint">{pauseHint}</div>}
      {draft && input && (
        <div className="ollie-instruction">
          <label>
            <strong>{draft.plan ? planLabel : addLabel}</strong>
            <span>{draft.plan
              ? (zh ? "每行一步，最多 12 步。Ollie 收到后更新计划。" : "One step per line, up to 12. Ollie will revise the plan.")
              : (zh ? "仅向本轮发送文字，保持现有权限。" : "Text only, using the current turn’s permissions.")}</span>
            <textarea autoFocus rows={draft.plan ? Math.min(5, Math.max(3, steps.length)) : 2}
              placeholder={draft.plan
                ? (zh ? "检查相关代码\n修复问题\n验证结果" : "Inspect the code\nFix the issue\nVerify results")
                : (zh ? "补充本轮任务的要求…" : "Add guidance to this turn…")}
              readOnly={pending || !!stale} value={draft.text}
              onChange={e => setDraft({ ...draft, text: e.target.value })} />
          </label>
          <div className="ollie-instruction-footer">
            <span role="status" className={(input.issue && draft.text.trim()) || stale || changed || awaitingApproval ? "is-warn" : ""}>
              {stale ? (zh ? "该轮已结束，可复制未发送的内容。" : "This turn ended. You can copy your unsent text.")
                : awaitingApproval ? gateHint
                : input.issue === "steps" ? (zh ? "最多 12 步，每步不超过 160 字，不能含控制字符。" : "Up to 12 steps, each up to 160 characters with no control characters.")
                : input.issue === "size" ? (zh ? "指令超过 4096 字节，请缩短。" : "Shorten the instruction to 4096 bytes.")
                : changed ? (zh ? "任务清单已有更新，发送前请核对。" : "The plan has changed. Check before sending.")
                : (zh ? `${input.bytes} / ${STEER_BYTES} 字节` : `${input.bytes} / ${STEER_BYTES} bytes`)}
            </span>
            <button type="button" className="btn btn-sm" disabled={pending} onClick={() => setDraft(null)}>
              {t("cancel")}
            </button>
            {!stale && <button type="button" className="btn btn-sm btn-primary" disabled={!canSubmit} onClick={() => void send()}>
              <Send size={12} />{zh ? "发送到本轮" : "Send to this turn"}
            </button>}
          </div>
        </div>
      )}
    </section>
  );
}

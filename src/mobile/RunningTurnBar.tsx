import React, { useEffect, useState } from "react";
import {
  ListChecks,
  Loader2,
  MessageSquarePlus,
  OctagonX,
  Pause,
  Play,
  Send,
  X,
} from "lucide-react";
import { STEER_BYTES, steeringInput } from "../ipc/ollieSteering.ts";
import type { CustomAgentConfig, TurnRecord } from "../ipc/types.ts";
import { isMobileBuiltinAgent } from "./model.ts";

export interface RunningTurnBarProps {
  threadId: string;
  turnId: string;
  activeTurn: TurnRecord | null;
  customAgents: CustomAgentConfig[];
  awaitingApproval: boolean;
  canWrite: boolean;
  canControl: boolean;
  onSteer: (threadId: string, turnId: string, note: string) => Promise<void>;
  onSetOlliePaused: (threadId: string, turnId: string, paused: boolean) => Promise<void>;
  onCancel: (threadId: string, turnId: string) => Promise<void>;
}

interface OllieDraft {
  turnId: string;
  plan: boolean;
  text: string;
  initialSteps: string;
}

export const RunningTurnBar: React.FC<RunningTurnBarProps> = ({
  threadId,
  turnId,
  activeTurn,
  customAgents,
  awaitingApproval,
  canWrite,
  canControl,
  onSteer,
  onSetOlliePaused,
  onCancel,
}) => {
  const [draft, setDraft] = useState<OllieDraft | null>(null);
  const [steering, setSteering] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (!confirmStop) return;
    const timer = window.setTimeout(() => setConfirmStop(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmStop]);

  useEffect(() => {
    setConfirmStop(false);
    setDraft((prev) => (prev && prev.turnId !== turnId ? null : prev));
  }, [turnId]);

  const isBuiltin = Boolean(
    activeTurn && isMobileBuiltinAgent(activeTurn.agentId, customAgents)
  );
  const paused = Boolean(activeTurn?.olliePaused);
  const plan = activeTurn?.planItems ?? [];
  const doneCount = plan.filter((p) => p.status === "completed").length;
  const currentStep = plan.find((p) => p.status === "in_progress")?.title;
  const initialSteps = plan.map((p) => p.title).join("\n");

  const statusLabel = paused
    ? "已设置暂停"
    : awaitingApproval
      ? "等待权限审批…"
      : currentStep
        ? `${doneCount}/${plan.length} · ${currentStep}`
        : plan.length > 0
          ? `执行计划 ${doneCount}/${plan.length}`
          : "Agent 正在执行本轮任务…";

  const stale = Boolean(draft && draft.turnId !== turnId);
  const planChanged = Boolean(draft?.plan && !stale && draft.initialSteps !== initialSteps);
  const parsed = draft ? steeringInput(draft.text, draft.plan, true) : null;
  const canSubmitDraft = Boolean(
    parsed && !parsed.issue && !stale && !awaitingApproval && !steering && canWrite
  );

  const openOllieDraft = (asPlan: boolean) => {
    setDraft({
      turnId,
      plan: asPlan,
      text: asPlan ? initialSteps : "",
      initialSteps,
    });
  };

  const handleSubmitOllieDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitDraft || !draft || !parsed) return;
    setSteering(true);
    try {
      await onSteer(threadId, draft.turnId, parsed.note);
      setDraft(null);
    } catch {
      // Parent notifies errors; keep steering draft open without unhandled rejection.
    } finally {
      setSteering(false);
    }
  };

  return (
    <div className="om-running-bar" role="status">
      <div className="om-running-row">
        <div className="om-running-status">
          <Loader2 size={14} className="om-spin" color="var(--om-blue)" />
          <span className="om-running-status-text">{statusLabel}</span>
        </div>

        <div className="om-running-btns">
          {isBuiltin && !draft && (
            <>
              <button
                type="button"
                className="om-btn sm"
                disabled={!canWrite || awaitingApproval || steering}
                title={awaitingApproval ? "请先处理本轮审批" : "向本轮追加指令"}
                onClick={() => openOllieDraft(false)}
              >
                <MessageSquarePlus size={13} />
                <span>追加指令</span>
              </button>
              <button
                type="button"
                className="om-btn sm"
                disabled={!canWrite || awaitingApproval || steering}
                title={awaitingApproval ? "请先处理本轮审批" : plan.length ? "调整计划" : "制定计划"}
                onClick={() => openOllieDraft(true)}
              >
                <ListChecks size={13.5} />
                <span>{plan.length ? "调整计划" : "制定计划"}</span>
              </button>
            </>
          )}

          {isBuiltin && canControl && (
            <button
              type="button"
              className={`om-btn sm${paused ? " blue" : ""}`}
              disabled={!canWrite || togglingPause}
              title={
                paused
                  ? "继续执行本轮任务"
                  : "下一个步骤前暂停。正在执行的请求或命令会继续。"
              }
              onClick={async () => {
                setTogglingPause(true);
                try {
                  await onSetOlliePaused(threadId, turnId, !paused);
                } catch {
                  // Parent notifies errors; avoid unhandled rejection.
                } finally {
                  setTogglingPause(false);
                }
              }}
            >
              {paused ? <Play size={12.5} /> : <Pause size={12.5} />}
              <span>{paused ? "继续" : "暂停"}</span>
            </button>
          )}

          {canControl && (
            <button
              type="button"
              className={`om-btn sm ${confirmStop ? "danger-solid" : "danger"}`}
              disabled={!canWrite || stopping}
              onClick={async () => {
                if (!confirmStop) {
                  setConfirmStop(true);
                  return;
                }
                setStopping(true);
                try {
                  await onCancel(threadId, turnId);
                  setConfirmStop(false);
                } catch {
                  // Parent notifies errors; avoid unhandled rejection.
                } finally {
                  setStopping(false);
                }
              }}
            >
              <OctagonX size={13} />
              <span>{stopping ? "停止中…" : confirmStop ? "确认急停" : "急停"}</span>
            </button>
          )}
        </div>
      </div>

      {isBuiltin && paused && (
        <div className="om-running-hint">
          下一个步骤前暂停。正在执行的请求或命令会继续。
        </div>
      )}

      {isBuiltin && draft && parsed && (
        <form className="om-steer-box" onSubmit={(e) => void handleSubmitOllieDraft(e)}>
          <div className="om-steer-head">
            <div className="om-steer-head-copy">
              <strong>
                {draft.plan ? (plan.length ? "调整计划" : "制定计划") : "追加指令"}
              </strong>
              <span>
                {draft.plan
                  ? "每行一步，最多 12 步。Ollie 收到后更新计划。"
                  : "仅向本轮发送文字，保持现有权限。"}
              </span>
            </div>
            <button
              type="button"
              className="om-icon-btn"
              style={{ width: 26, height: 26 }}
              aria-label="取消"
              disabled={steering}
              onClick={() => setDraft(null)}
            >
              <X size={14} />
            </button>
          </div>

          <textarea
            className="om-steer-textarea"
            rows={draft.plan ? Math.min(5, Math.max(3, plan.length)) : 2}
            placeholder={
              draft.plan
                ? "检查相关代码\n修复问题\n验证结果"
                : "补充本轮任务的要求…"
            }
            readOnly={steering || stale}
            value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
          />

          <div className="om-steer-foot">
            <span
              className={
                (parsed.issue && draft.text.trim()) || stale || planChanged || awaitingApproval
                  ? "om-steer-status warn"
                  : "om-steer-status"
              }
            >
              {stale
                ? "该轮已结束，可复制未发送的内容。"
                : awaitingApproval
                  ? "请先处理本轮审批。"
                  : parsed.issue === "steps"
                    ? "最多 12 步，每步不超过 160 字，不能含控制字符。"
                    : parsed.issue === "size"
                      ? "指令超过 4096 字节，请缩短。"
                      : planChanged
                        ? "任务清单已有更新，发送前请核对。"
                        : `${parsed.bytes} / ${STEER_BYTES} 字节`}
            </span>

            {!stale && (
              <button
                type="submit"
                className="om-btn sm blue"
                disabled={!canSubmitDraft}
              >
                {steering ? <Loader2 size={13} className="om-spin" /> : <Send size={13} />}
                <span>发送到本轮</span>
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
};

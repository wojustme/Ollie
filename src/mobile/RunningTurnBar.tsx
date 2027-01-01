import React, { useEffect, useState } from "react";
import { Loader2, MessageSquarePlus, OctagonX, Send, X } from "lucide-react";
import type { TurnRecord } from "../ipc/types.ts";

export interface RunningTurnBarProps {
  threadId: string;
  turnId: string;
  activeTurn: TurnRecord | null;
  awaitingApproval: boolean;
  canWrite: boolean;
  canControl: boolean;
  onSteer: (threadId: string, turnId: string, note: string) => Promise<void>;
  onCancel: (threadId: string, turnId: string) => Promise<void>;
}

export const RunningTurnBar: React.FC<RunningTurnBarProps> = ({
  threadId,
  turnId,
  activeTurn,
  awaitingApproval,
  canWrite,
  canControl,
  onSteer,
  onCancel,
}) => {
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [steering, setSteering] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (!confirmStop) return;
    const timer = window.setTimeout(() => setConfirmStop(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmStop]);

  useEffect(() => {
    setConfirmStop(false);
    setSteerOpen(false);
    setSteerText("");
  }, [turnId]);

  const plan = activeTurn?.planItems ?? [];
  const doneCount = plan.filter((p) => p.status === "completed").length;
  const currentStep = plan.find((p) => p.status === "in_progress")?.title;

  const statusLabel = awaitingApproval
    ? "等待权限审批…"
    : currentStep
      ? `${doneCount}/${plan.length} · ${currentStep}`
      : plan.length > 0
        ? `执行计划 ${doneCount}/${plan.length}`
        : "Agent 正在执行本轮任务…";

  return (
    <div className="om-running-bar" role="status">
      <div className="om-running-row">
        <div className="om-running-status">
          <Loader2 size={14} className="om-spin" color="var(--om-blue)" />
          <span className="om-running-status-text">{statusLabel}</span>
        </div>

        <div className="om-running-btns">
          <button
            type="button"
            className="om-btn sm"
            disabled={!canWrite || awaitingApproval}
            onClick={() => setSteerOpen((v) => !v)}
          >
            <MessageSquarePlus size={13} />
            <span>插话</span>
          </button>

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

      {steerOpen && (
        <form
          className="om-steer-box"
          onSubmit={async (e) => {
            e.preventDefault();
            const note = steerText.trim();
            if (!note || steering || !canWrite) return;
            setSteering(true);
            try {
              await onSteer(threadId, turnId, note);
              setSteerText("");
              setSteerOpen(false);
            } finally {
              setSteering(false);
            }
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 12, fontWeight: 650, color: "var(--om-ink-2)" }}>
              向本轮追加实时指令（不中断当前权限）
            </span>
            <button
              type="button"
              className="om-icon-btn"
              style={{ width: 24, height: 24 }}
              aria-label="关闭插话"
              onClick={() => setSteerOpen(false)}
            >
              <X size={14} />
            </button>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type="text"
              className="om-input"
              style={{ minHeight: 36, fontSize: 14 }}
              placeholder="例如：跳过 E2E，只跑单元测试…"
              value={steerText}
              disabled={steering}
              onChange={(e) => setSteerText(e.target.value)}
            />
            <button
              type="submit"
              className="om-btn sm blue"
              disabled={!steerText.trim() || steering || !canWrite}
            >
              <Send size={13} />
              <span>发送</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

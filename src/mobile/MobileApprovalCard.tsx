import React, { useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { approvalChoices } from "../ipc/approvals.ts";
import type { ApprovalRequest, ProjectRecord, ThreadRecord } from "../ipc/types.ts";
import { asRecord } from "../ipc/wire.ts";
import type { RemoteApprovalDecision } from "./model.ts";

const EXTERNAL_TOOL_TITLES: Record<string, string> = {
  web: "联网检索",
  browser: "内置浏览器",
  computer: "桌面控制",
  mcp: "MCP 工具",
  parallel: "并行子代理",
};

function isPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((p) => typeof p === "string" && p.length > 0);
}

function visibleArgs(text: string): string {
  return text.replace(
    /[\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
  );
}

function renderApprovalDiff(diff: string) {
  const lines = diff.split("\n", 801);
  if (lines.length > 800) return diff;
  return lines.map((line, i) => {
    const cls = line.startsWith("+")
      ? "om-diff-line-add"
      : line.startsWith("-")
        ? "om-diff-line-del"
        : line.startsWith("@@")
          ? "om-diff-line-hunk"
          : undefined;
    return (
      <span key={i} className={cls}>
        {line}
        {i < lines.length - 1 ? "\n" : ""}
      </span>
    );
  });
}

function isTargetVisible(card: HTMLElement): boolean {
  for (const sel of [".om-approval-head", ".om-approval-summary"]) {
    const part = card.querySelector<HTMLElement>(sel);
    if (!part) continue;
    const rect = part.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    if (rect.top < 0 || rect.bottom > window.innerHeight) return false;
  }
  return true;
}

export interface MobileApprovalCardProps {
  approval: ApprovalRequest;
  thread?: ThreadRecord;
  project?: ProjectRecord;
  canWrite: boolean;
  canApprove: boolean;
  allowElevation: boolean;
  threadTitle?: string;
  onJumpToThread?: (threadId: string) => void;
  onResolve: (
    approvalId: string,
    decision: RemoteApprovalDecision,
    expectedTurnId: string
  ) => Promise<void>;
}

export const MobileApprovalCard: React.FC<MobileApprovalCardProps> = React.memo(
  ({
    approval,
    thread,
    project,
    canWrite,
    canApprove,
    allowElevation,
    threadTitle,
    onJumpToThread,
    onResolve,
  }) => {
    const rootRef = useRef<HTMLDivElement>(null);
    const [showRaw, setShowRaw] = useState(false);
    const [busy, setBusy] = useState(false);

    const choices = approvalChoices(approval, thread, project);
    const { read, write, network, cwd, reason, scope } = asRecord(approval.detail);
    const canShowProfile =
      scope === "turn" &&
      typeof cwd === "string" &&
      typeof network === "boolean" &&
      isPaths(read) &&
      isPaths(write) &&
      (network || read.length + write.length > 0);

    const riskBadgeClass =
      approval.riskLevel === "high"
        ? "red"
        : approval.riskLevel === "medium"
          ? "amber"
          : "blue";
    const riskLabel =
      approval.riskLevel === "high"
        ? "高风险"
        : approval.riskLevel === "medium"
          ? "中风险"
          : "低风险";

    const canAllowTurn = choices.canAllowTurn && allowElevation;
    const canAllowSession = choices.canAllowSession && allowElevation;
    const canRemember = choices.canRemember && allowElevation;
    const interactive = canWrite && canApprove && approval.status === "pending" && !busy;

    const decide = async (decision: RemoteApprovalDecision) => {
      if (!interactive) return;
      const card = rootRef.current;
      if (card && decision !== "deny" && !isTargetVisible(card)) {
        card.scrollIntoView({ block: "nearest", behavior: "smooth" });
        return;
      }
      setBusy(true);
      try {
        await onResolve(approval.approvalId, decision, approval.turnId);
      } finally {
        setBusy(false);
      }
    };

    const heading = choices.profile
      ? "额外权限申请"
      : choices.action?.kind === "edit"
        ? `文件修改 · ${choices.action.path}`
        : choices.action?.kind === "shell"
          ? "执行终端命令"
          : choices.action?.kind === "external"
            ? `${EXTERNAL_TOOL_TITLES[choices.action.category] ?? choices.action.category} · ${choices.action.target}`
            : approval.toolName;

    return (
      <div ref={rootRef} className="om-approval-card">
        <div className="om-approval-head">
          <div className="om-approval-title-group">
            <div className="om-approval-title">
              <ShieldAlert size={15} color="var(--om-amber)" />
              <span>{heading}</span>
              <span className={`om-badge ${riskBadgeClass}`}>{riskLabel}</span>
              <span className="om-badge om-mono">#{approval.shortCode}</span>
            </div>
            {threadTitle && onJumpToThread && (
              <button
                type="button"
                className="om-btn ghost sm"
                style={{ alignSelf: "flex-start", padding: "0 4px", minHeight: 24, fontSize: 12 }}
                onClick={() => onJumpToThread(approval.threadId)}
              >
                <span>{threadTitle}</span>
                <ArrowUpRight size={12} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="om-btn ghost sm"
            style={{ minHeight: 26, padding: "0 6px" }}
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>详情</span>
          </button>
        </div>

        {/* Target Summary / Diff / Shell / Profile */}
        {choices.action?.kind === "edit" ? (
          <pre className="om-approval-summary">{renderApprovalDiff(choices.action.diff)}</pre>
        ) : choices.action?.kind === "shell" ? (
          <pre className="om-approval-summary">
            {`$ ${visibleArgs(choices.action.command)}\ncwd: ${choices.action.cwd}`}
          </pre>
        ) : choices.action?.kind === "external" ? (
          <pre className="om-approval-summary">
            {visibleArgs(JSON.stringify(choices.action.args, null, 2))}
          </pre>
        ) : canShowProfile ? (
          <div className="om-approval-profile">
            {typeof reason === "string" && reason && <div>原因：{reason}</div>}
            <div className="om-mono">目录：{cwd}</div>
            {read.length > 0 && <div className="om-mono">读取：{read.join(", ")}</div>}
            {write.length > 0 && <div className="om-mono">写入：{write.join(", ")}</div>}
            <div>网络：{network ? "允许本轮联网" : "禁止联网"}</div>
          </div>
        ) : (
          <pre className="om-approval-summary">
            {visibleArgs(approval.targetSummary || approval.toolName)}
          </pre>
        )}

        {showRaw && (
          <pre className="om-approval-summary" style={{ maxHeight: 140 }}>
            {visibleArgs(JSON.stringify(approval.detail, null, 2))}
          </pre>
        )}

        {/* Desktop-Parity Multi-Scope Action Buttons */}
        <div className="om-approval-actions">
          {choices.canAllow && (
            <button
              type="button"
              className="om-btn primary"
              disabled={!interactive}
              onClick={() => void decide("allow_once")}
            >
              <Check size={14} />
              <span>{choices.allowLabel || "允许本次"}</span>
            </button>
          )}

          {canAllowTurn && (
            <button
              type="button"
              className="om-btn blue"
              disabled={!interactive}
              onClick={() => void decide("allow_turn")}
            >
              <CheckCheck size={14} />
              <span>允许本轮</span>
            </button>
          )}

          {canAllowSession && (
            <button
              type="button"
              className="om-btn warn"
              disabled={!interactive}
              onClick={() => void decide("allow_session")}
            >
              <ShieldCheck size={14} />
              <span>自动执行</span>
            </button>
          )}

          {canRemember && (
            <button
              type="button"
              className="om-btn warn"
              disabled={!interactive}
              onClick={() => void decide("allow_always")}
            >
              <ShieldCheck size={14} />
              <span>{choices.rememberLabel || "始终允许"}</span>
            </button>
          )}

          <button
            type="button"
            className="om-btn danger"
            disabled={!interactive}
            onClick={() => void decide("deny")}
          >
            <X size={14} />
            <span>拒绝</span>
          </button>
        </div>

        {!allowElevation && (choices.canAllowTurn || choices.canRemember) && (
          <div className="om-approval-note">
            当前手机设备在桌面端关闭了「持久授权」，仅开放单次放行与拒绝。
          </div>
        )}
      </div>
    );
  }
);

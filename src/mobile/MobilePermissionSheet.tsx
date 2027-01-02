import React, { useState } from "react";
import { BookOpen, Check, Lock, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import type { AgentExecutionMode, ProjectRecord, ThreadRecord } from "../ipc/types.ts";
import {
  canLowerModeTo,
  canSelectModeOnMobile,
  EXECUTION_MODE_ORDER,
} from "./model.ts";
import { BottomSheet } from "./BottomSheet.tsx";
import { MODE_META } from "./utils.ts";

export interface MobilePermissionSheetProps {
  open: boolean;
  onClose: () => void;
  thread: ThreadRecord;
  project: ProjectRecord | null;
  allowElevation: boolean;
  disabled: boolean;
  onChangeMode: (mode: AgentExecutionMode) => Promise<void>;
}

const MODE_ICONS = {
  plan: BookOpen,
  supervised: Shield,
  accept_edits: ShieldCheck,
  auto: ShieldAlert,
};

export const MobilePermissionSheet: React.FC<MobilePermissionSheetProps> = ({
  open,
  onClose,
  thread,
  project,
  allowElevation,
  disabled,
  onChangeMode,
}) => {
  const [saving, setSaving] = useState(false);

  const lockReason = (mode: AgentExecutionMode): string | null => {
    if (canSelectModeOnMobile(thread.executionMode, mode, project, thread.activeAgentId, allowElevation)) {
      return null;
    }
    if (!allowElevation && !canLowerModeTo(thread.executionMode, mode)) {
      return "桌面端已为该手机关闭「模式提权」，仅允许降档";
    }
    if (project?.ssh && thread.activeAgentId !== "ollie" && mode !== "plan" && mode !== "supervised") {
      return "SSH 外部 CLI 仅支持「仅规划」或「每次确认」";
    }
    if (project?.maxExecutionMode) {
      return `受项目安全上限限制（最高 ${MODE_META[project.maxExecutionMode].shortLabel}）`;
    }
    return "当前会话不可切换至该模式";
  };

  return (
    <BottomSheet open={open} title="执行权限模式" onClose={onClose}>
      <div className="om-option-list">
        {EXECUTION_MODE_ORDER.map((mode) => {
          const Icon = MODE_ICONS[mode];
          const meta = MODE_META[mode];
          const active = thread.executionMode === mode;
          const locked = lockReason(mode);
          return (
            <button
              key={mode}
              type="button"
              className={`om-option-row${active ? " active" : ""}`}
              disabled={disabled || saving || Boolean(locked)}
              onClick={async () => {
                if (active) {
                  onClose();
                  return;
                }
                setSaving(true);
                try {
                  await onChangeMode(mode);
                  onClose();
                } catch {
                  // Parent notifies errors; keep sheet open without unhandled rejection.
                } finally {
                  setSaving(false);
                }
              }}
            >
              <div className="om-option-copy">
                <span className="om-option-name">
                  <Icon size={15} />
                  <span>{meta.label}</span>
                  {locked && <Lock size={12} color="var(--om-ink-3)" />}
                </span>
                <span className="om-option-desc">{locked ?? meta.desc}</span>
              </div>
              {active && <Check size={16} color="var(--om-blue)" />}
            </button>
          );
        })}
      </div>

      <div className="om-approval-note">
        安全边界：远程操作始终与桌面项目权限上限及桌面端工具授权设置保持一致。
      </div>
    </BottomSheet>
  );
};

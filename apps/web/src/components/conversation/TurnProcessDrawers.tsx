/**
 * @file 助手回复卡正文上方的双层可折叠过程抽屉（思考与进展 + N 项工具操作）。
 *
 * 设计规范（对应助手卡片视觉中区）：
 * 1. **思考与进展抽屉（`TurnThinkingDrawer`）**：当存在 `thinkingText` 或回合运行中时渲染，
 *    默认折叠保持卡片扫描密度，展开后在限高滚动区展示流式增量思考文本；
 * 2. **工具操作抽屉（`TurnToolsDrawer`）**：当存在至少 1 条 `TurnToolActivity` 时渲染，
 *    运行中动态展示 `正在执行工具 (k/N)…`，完成后展示 `N 项工具操作`；每项工具支持状态图标、
 *    等宽工具名、单行摘要、耗时及可折叠 `--code-paper` 输出预览；
 * 3. **组合容器（`TurnProcessDrawers`）**：垂直堆叠两层抽屉（`gap: 8px`），无过程数据时返回 `null`。
 */
import { useId, useState } from "react";
import type { TurnToolActivity } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import { CheckIcon, ChevronRightIcon, XIcon } from "../icons/Icons.tsx";
import { formatActivityElapsed } from "./turnFormatters.ts";

export interface TurnThinkingDrawerProps {
  /** 流式或落盘的推理思考文本 */
  thinkingText?: string | null | undefined;
  /** 回合是否处于运行态（用于显示左侧呼吸灯与空态占位文案） */
  isRunning?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  /** 右侧辅助标签，默认 `过程记录` */
  statusLabel?: string | undefined;
}

export interface TurnToolsDrawerProps {
  /** 本轮捕获的工具调用活动列表（按调用顺序排列） */
  activities: readonly TurnToolActivity[];
  isRunning?: boolean | undefined;
  defaultOpen?: boolean | undefined;
}

export interface TurnProcessDrawersProps {
  thinkingText?: string | null | undefined;
  activities?: readonly TurnToolActivity[] | undefined;
  isRunning?: boolean | undefined;
  defaultThinkingOpen?: boolean | undefined;
  defaultToolsOpen?: boolean | undefined;
}

/** 抽屉 1：思考与进展（流式推理过程记录） */
export function TurnThinkingDrawer({
  thinkingText,
  isRunning = false,
  defaultOpen = false,
  statusLabel,
}: TurnThinkingDrawerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const trimmed = thinkingText?.trim() ?? "";

  if (!trimmed && !isRunning) return null;

  return (
    <div className="turn-drawer" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="turn-drawer-trigger"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="turn-drawer-left">
          <ChevronRightIcon size={14} className="turn-drawer-chevron" />
          {isRunning && <span className="turn-drawer-pulse" aria-hidden="true" />}
          <span className="turn-drawer-title">{t("drawers.thinkingTitle")}</span>
        </span>
        <span className="turn-drawer-meta">{statusLabel ?? t("drawers.processLog")}</span>
      </button>

      {open && (
        <div id={bodyId} className="turn-drawer-body turn-thinking-body">
          {trimmed ? (
            <div className="turn-thinking-text">{trimmed}</div>
          ) : (
            <div className="turn-thinking-placeholder">
              <span className="running-pulse" />
              <span>{t("drawers.thinkingPlaceholder")}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 抽屉 2：N 项工具操作（含执行态计数、失败高亮与可折叠输出预览） */
export function TurnToolsDrawer({
  activities,
  isRunning = false,
  defaultOpen = false,
}: TurnToolsDrawerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();

  if (activities.length === 0) return null;

  let runningCount = 0;
  let failedCount = 0;
  let completedCount = 0;
  for (const act of activities) {
    if (act.status === "running") runningCount += 1;
    else if (act.status === "failed") failedCount += 1;
    else completedCount += 1;
  }

  const activeRunning = isRunning && runningCount > 0;
  const activeStep = Math.min(activities.length, completedCount + failedCount + 1);
  const titleText = activeRunning
    ? t("drawers.toolsRunning", { step: activeStep, total: activities.length })
    : activities.length === 1
      ? t("drawers.toolsCountSingle")
      : t("drawers.toolsCount", { count: activities.length });

  const rightStatus = activeRunning
    ? t("drawers.toolsStatusRunning")
    : failedCount > 0
      ? t("drawers.toolsStatusFailed", { count: failedCount })
      : t("drawers.toolsStatusDone");

  return (
    <div
      className="turn-drawer"
      data-open={open ? "true" : "false"}
      data-has-failure={failedCount > 0 ? "true" : undefined}
    >
      <button
        type="button"
        className="turn-drawer-trigger"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="turn-drawer-left">
          <ChevronRightIcon size={14} className="turn-drawer-chevron" />
          {activeRunning && <span className="turn-drawer-pulse" aria-hidden="true" />}
          <span className="turn-drawer-title">{titleText}</span>
        </span>
        <span
          className={`turn-drawer-meta${failedCount > 0 ? " is-danger" : ""}`}
        >
          {rightStatus}
        </span>
      </button>

      {open && (
        <div id={bodyId} className="turn-drawer-body turn-tools-body">
          <ul className="turn-tool-list">
            {activities.map((activity) => {
              const elapsed = formatActivityElapsed(activity.startedAt, activity.finishedAt);
              const preview = activity.outputPreview?.trim() ?? "";
              return (
                <li
                  key={activity.callId}
                  className="turn-tool-row"
                  data-status={activity.status}
                >
                  <div className="turn-tool-head">
                    <span className="turn-tool-status-slot" aria-hidden="true">
                      {activity.status === "running" ? (
                        <span className="running-pulse" />
                      ) : activity.status === "failed" ? (
                        <span className="turn-tool-icon is-failed">
                          <XIcon size={11} strokeWidth={2.4} />
                        </span>
                      ) : (
                        <span className="turn-tool-icon is-completed">
                          <CheckIcon size={11} strokeWidth={2.4} />
                        </span>
                      )}
                    </span>

                    <code className="turn-tool-name">{activity.toolName}</code>
                    <span className="turn-tool-summary" title={activity.summary}>
                      {activity.summary}
                    </span>
                    {elapsed && <span className="turn-tool-elapsed">{elapsed}</span>}
                  </div>

                  {preview && (
                    <details className="turn-tool-output">
                      <summary>{t("drawers.viewOutput")}</summary>
                      <pre className="turn-tool-output-pre">{preview}</pre>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

/** 助手回复卡正文上方的过程抽屉组合容器 */
export function TurnProcessDrawers({
  thinkingText,
  activities = [],
  isRunning = false,
  defaultThinkingOpen = false,
  defaultToolsOpen = false,
}: TurnProcessDrawersProps) {
  const showThinking = Boolean(thinkingText?.trim()) || isRunning;
  const showTools = activities.length > 0;

  if (!showThinking && !showTools) return null;

  return (
    <div className="turn-process-drawers">
      {showThinking && (
        <TurnThinkingDrawer
          thinkingText={thinkingText}
          isRunning={isRunning}
          defaultOpen={defaultThinkingOpen}
        />
      )}
      {showTools && (
        <TurnToolsDrawer
          activities={activities}
          isRunning={isRunning}
          defaultOpen={defaultToolsOpen}
        />
      )}
    </div>
  );
}

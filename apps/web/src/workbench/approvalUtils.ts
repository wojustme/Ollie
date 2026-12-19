/**
 * 权限审批倒计时、风险详情预览与浏览器标签页标题格式化工具（`approvalUtils.ts`）。
 */

export interface ApprovalCountdownState {
  remainingMs: number;
  totalMs: number;
  /** 剩余时间百分比（0..100），用于驱动倒计时进度条。 */
  percent: number;
  label: string;
  expired: boolean;
  /** 剩余不足 30 秒时标记紧急态。 */
  urgent: boolean;
}

/** 计算待审批记录的实时倒计时进度与展示文案。 */
export function computeApprovalCountdown(
  expiresAt: string | undefined,
  createdAt: string | undefined,
  nowMs: number,
): ApprovalCountdownState | null {
  if (!expiresAt) return null;
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs)) return null;

  const createdMs = createdAt ? Date.parse(createdAt) : Number.NaN;
  const totalMs =
    !Number.isNaN(createdMs) && expiresMs > createdMs
      ? expiresMs - createdMs
      : 5 * 60_000;
  const remainingMs = Math.max(0, expiresMs - nowMs);
  const expired = remainingMs <= 0;
  const percent = expired ? 0 : Math.min(100, Math.max(0, (remainingMs / totalMs) * 100));
  const urgent = !expired && remainingMs <= 30_000;

  let label: string;
  if (expired) {
    label = "Expired";
  } else {
    const totalSeconds = Math.ceil(remainingMs / 1000);
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    label = mins > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s left` : `${secs}s left`;
  }

  return {
    remainingMs,
    totalMs,
    percent,
    label,
    expired,
    urgent,
  };
}

/** 提取 `riskDetail` 中的命令摘要与格式化 JSON 文本，便于审批卡片展开审阅。 */
export function formatRiskDetailPreview(
  riskDetail: Record<string, unknown> | undefined | null,
): {
  commandPreview: string | null;
  jsonText: string | null;
} {
  if (!riskDetail || Object.keys(riskDetail).length === 0) {
    return { commandPreview: null, jsonText: null };
  }

  const candidateKeys = ["command", "cmd", "script", "path", "filePath", "url"];
  let commandPreview: string | null = null;
  for (const key of candidateKeys) {
    const val = riskDetail[key];
    if (typeof val === "string" && val.trim().length > 0) {
      commandPreview = val.trim();
      break;
    }
  }

  let jsonText: string | null = null;
  try {
    jsonText = JSON.stringify(riskDetail, null, 2);
  } catch {
    jsonText = null;
  }

  return { commandPreview, jsonText };
}

/** 根据待审批数生成纯浏览器模式下的 `document.title` 文案。 */
export function formatApprovalDocumentTitle(
  pendingCount: number,
  baseTitle = "Ollie",
): string {
  if (pendingCount > 0) {
    return `(${pendingCount}) Approval Required · ${baseTitle}`;
  }
  return baseTitle;
}

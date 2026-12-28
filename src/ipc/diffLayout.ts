// Widths are in CSS pixels inside .app-pane-body (after the project sidebar).
export const DIFF_MIN = 420;
export const DIFF_MAX = 960;
const CHAT_MIN = 520;
const DIFF_DEFAULT = 540;

export function preferredDiffWidth(raw: string | number | null) {
  if (raw === null || (typeof raw === "string" && !raw.trim())) return DIFF_DEFAULT;
  const width = Number(raw);
  return Number.isFinite(width)
    ? Math.max(DIFF_MIN, Math.min(DIFF_MAX, Math.round(width)))
    : DIFF_DEFAULT;
}

export function diffLayout(available: number, preferred: number) {
  const max = Math.min(DIFF_MAX, Math.floor(available) - CHAT_MIN);
  return {
    canSplit: max >= DIFF_MIN,
    max,
    width: Math.min(preferredDiffWidth(preferred), Math.max(DIFF_MIN, max)),
  };
}

export function diffFilesLayout(fullWidth: number, preferred: number) {
  // In a drawer or compact full view the file picker overlays the patch.
  const max = Math.min(440, Math.floor(fullWidth) - 500);
  return { canDock: max >= 220, max, width: Math.max(220, Math.min(max, Math.round(preferred))) };
}

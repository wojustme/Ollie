export const CHROME_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

export function parseCustomExtensionIds(raw: string): {
  ids: string[];
  invalidId: string | null;
} {
  const tokens = raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const ids: string[] = [];

  for (const token of tokens) {
    const normalized = token.toLowerCase();
    if (!CHROME_EXTENSION_ID_PATTERN.test(normalized)) {
      return { ids: [], invalidId: token };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ids.push(normalized);
    }
  }

  return { ids, invalidId: null };
}

export function formatCustomExtensionIds(ids?: string[] | null): string {
  return (ids ?? []).join("\n");
}

export function normalizeChromeTargetId(
  targetId: string | null | undefined
): string | null {
  const trimmed = targetId?.trim();
  return trimmed ? trimmed : null;
}

/**
 * 问答轮次导航纯函数工具：
 * - 提取预览浮层纯文本摘要（剥离 Markdown 标记与图片语法，不执行 Markdown 渲染）；
 * - 根据阅读参考线与底部吸附状态判定当前高亮轮次索引。
 */

/** 将 Markdown 文本压缩为纯文本单行摘要，供轮次导航悬浮预览使用。 */
export function extractTurnPreviewExcerpt(value: string, limit: number): string {
  if (!value || limit <= 0) return "";
  return value
    .replace(/!\[([^\]]*)\]\([^\n]*?\)/g, (_m, alt: string) => (alt.trim() ? `[图片 ${alt.trim()}]` : "[图片]"))
    .replace(/\[([^\]]+)\]\([^\n]*?\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?)/gm, "")
    .replace(/```[^\n]*\n?/g, "")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

/**
 * 依据各轮次顶部坐标、阅读参考线位置与是否贴底，计算当前激活的轮次索引。
 * - 若列表为空返回 `-1`；
 * - 若已滚动贴底（`atBottom === true`），直接高亮最后一轮；
 * - 否则返回最后一个顶部坐标 `<= readingLine` 的轮次（均在参考线下方时回落至第 0 轮）。
 */
export function resolveActiveTurnIndex(
  itemTops: readonly number[],
  readingLine: number,
  atBottom: boolean,
): number {
  if (itemTops.length === 0) return -1;
  if (atBottom) return itemTops.length - 1;
  let current = 0;
  for (let i = 0; i < itemTops.length; i += 1) {
    if (itemTops[i]! > readingLine) break;
    current = i;
  }
  return current;
}

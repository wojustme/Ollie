import type { PrototypeSummary, TurnRecord } from "../ipc/generated.ts";

export type PrototypeDevice = "desktop" | "tablet" | "phone";
export const PROTOTYPE_VIEWPORTS = {
  desktop: { width: 1100, height: 720 },
  tablet: { width: 768, height: 1024 },
  phone: { width: 390, height: 780 },
} as const;

const VALID_DEVICES = new Set<PrototypeDevice>(["desktop", "tablet", "phone"]);
const ROLE_RE = /^[a-z-]{1,32}$/;
const CLASS_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]{0,31}$/;
const SELECTOR_PART_RE = /^[a-z][a-z0-9-]{0,39}(?:#[a-zA-Z_][a-zA-Z0-9_-]{0,47}|:nth-of-type\([1-9][0-9]{0,5}\))$/;

export function isPrototypeWriteTool(name: string): boolean {
  return /(?:^|__|\/|:|\.)(?:ollie_tool_)?(?:publish_prototype|patch_prototype)$/.test(name);
}

const toolCallsProtoKeyCache = new WeakMap<TurnRecord["toolCalls"], string>();

function prototypeToolCallsKey(toolCalls: TurnRecord["toolCalls"]): string {
  const cached = toolCallsProtoKeyCache.get(toolCalls);
  if (cached !== undefined) return cached;
  let out = "";
  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i]!;
    if (!isPrototypeWriteTool(call.name)) continue;
    out = out ? `${out},${call.callId}:${call.status}` : `${call.callId}:${call.status}`;
  }
  toolCallsProtoKeyCache.set(toolCalls, out);
  return out;
}

export function prototypeRefreshKey(turns: readonly TurnRecord[]): string {
  return turns
    .map((turn) => `${turn.turnId}:${turn.status}:${prototypeToolCallsKey(turn.toolCalls)}`)
    .join("|");
}

/** Each historical turn keeps its own latest snapshot, never a future version. */
export function prototypesForTurn(items: readonly PrototypeSummary[], turnId: string): PrototypeSummary[] {
  const found = new Map<string, PrototypeSummary>();
  for (const item of items) {
    const prior = found.get(item.prototypeId);
    if (item.turnId !== turnId || (prior && !prior.restoredFrom && item.restoredFrom)) continue;
    if (!prior || (prior.restoredFrom && !item.restoredFrom) || item.version > prior.version) {
      found.set(item.prototypeId, item);
    }
  }
  return [...found.values()];
}

export function prototypePrompt(zh: boolean, item?: PrototypeSummary, sourceTurn?: number): string {
  if (item) {
    return zh
      ? `继续修改交互原型 ${item.prototypeId}，参考版本 V${item.version}。先读取原型和最新版本，再在同一个原型上保存新版本；保留其他交互，不修改项目文件。\n修改要求：`
      : `Update interactive prototype ${item.prototypeId}, using V${item.version} as the starting point. Read the source and latest version, then save a new version of the same prototype. Preserve other interactions; do not edit project files.\nChanges: `;
  }
  return zh
    ? `${sourceTurn ? `根据第 #${sourceTurn} 轮的方案，` : ""}生成可交互的界面原型，直接展示预览，不要用字符线框图或源码代替。使用模拟数据，不连接真实服务，不修改项目文件。\n${sourceTurn ? "" : "设计需求："}`
    : `${sourceTurn ? `Based on the proposal in turn #${sourceTurn}, create` : "Create"} an interactive UI prototype and show its preview, not ASCII wireframes or source code. Use mock data, no real services, and do not edit project files.\n${sourceTurn ? "" : "Design: "}`;
}

export function requestsPrototype(prompt: string): boolean {
  return /效果图|原型|可点击|能点的|可交互|prototype|mock-?up|wireframe|interactive preview/i.test(prompt);
}

/** Only these display-only messages cross the sandbox boundary. Never actions. */
export function prototypeStatus(data: unknown, session: string): { kind: "rendered" | "error" | "blocked"; message: string } | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (value.type !== "ollie-prototype-status" || value.session !== session ||
      !["rendered", "error", "blocked"].includes(String(value.kind)) ||
      typeof value.message !== "string") return null;
  return { kind: value.kind as "rendered" | "error" | "blocked", message: value.message.slice(0, 400) };
}

export type PickedElement = {
  selector: string;
  role?: string;
  classes?: string[];
  label?: string;
};

export type PrototypeTarget = PickedElement & {
  item: PrototypeSummary;
  device: PrototypeDevice;
};

function sanitizePickLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f<>{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48)
    .trim();
  return cleaned || undefined;
}

function sanitizeClasses(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const token of raw) {
    if (out.length >= 4) break;
    if (typeof token === "string" && CLASS_RE.test(token) && !out.includes(token)) out.push(token);
  }
  return out.length ? out : undefined;
}

function isValidSelector(selector: unknown): selector is string {
  if (typeof selector !== "string" || !selector) return false;
  const parts = selector.split(" > ");
  return parts.length <= 10 && parts.every(part => SELECTOR_PART_RE.test(part));
}

/** Reconstruct a CSS locator from bounded structural fields, never from frame text. */
export function pickedSelector(path: unknown): string | null {
  if (!Array.isArray(path) || !path.length || path.length > 10) return null;
  const parts: string[] = [];
  for (const node of path) {
    if (!node || typeof node.tag !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(node.tag) ||
      typeof node.id !== "string" || (node.id && !/^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/.test(node.id)) ||
      !Number.isInteger(node.index) || node.index < 1 || node.index > 100000) return null;
    parts.push(node.id ? node.tag + "#" + node.id : node.tag + ":nth-of-type(" + node.index + ")");
  }
  return parts.join(" > ");
}

/** Validate a structured pick payload with bounded selector + sanitized semantic hints. */
export function pickedTarget(payload: unknown): PickedElement | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  const selector = pickedSelector(raw.path);
  if (!selector) return null;
  const result: PickedElement = { selector };
  if (typeof raw.role === "string" && ROLE_RE.test(raw.role)) result.role = raw.role;
  const classes = sanitizeClasses(raw.classes);
  if (classes) result.classes = classes;
  const label = sanitizePickLabel(raw.label);
  if (label) result.label = label;
  return result;
}

function serializeAnchor(target: PickedElement): Record<string, unknown> {
  const anchor: Record<string, unknown> = { selector: target.selector };
  if (target.role && ROLE_RE.test(target.role)) anchor.role = target.role;
  const classes = sanitizeClasses(target.classes);
  if (classes) anchor.classes = classes;
  const label = sanitizePickLabel(target.label);
  if (label) anchor.label = label;
  return anchor;
}

function parseAnchor(raw: unknown): PickedElement | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidSelector(obj.selector)) return null;
  const anchor: PickedElement = { selector: obj.selector };
  if (obj.role !== undefined) {
    if (typeof obj.role !== "string" || !ROLE_RE.test(obj.role)) return null;
    anchor.role = obj.role;
  }
  if (obj.classes !== undefined) {
    if (!Array.isArray(obj.classes) || !obj.classes.length || obj.classes.length > 4 ||
        !obj.classes.every(c => typeof c === "string" && CLASS_RE.test(c))) return null;
    anchor.classes = [...obj.classes];
  }
  if (obj.label !== undefined) {
    if (typeof obj.label !== "string") return null;
    const clean = sanitizePickLabel(obj.label);
    if (!clean || clean !== obj.label) return null;
    anchor.label = clean;
  }
  return anchor;
}

export function targetedPrompt(zh: boolean, targets: PrototypeTarget | readonly PrototypeTarget[], prompt: string) {
  const list = Array.isArray(targets) ? targets.slice(0, 5) : [targets];
  if (!list.length) return prompt;
  const first = list[0]!;
  const ref = list.length === 1
    ? JSON.stringify({
      prototypeId: first.item.prototypeId,
      version: first.item.version,
      device: first.device,
      ...serializeAnchor(first),
    })
    : JSON.stringify({
      prototypeId: first.item.prototypeId,
      version: first.item.version,
      device: first.device,
      targets: list.map(serializeAnchor),
    });
  const intro = list.length > 1
    ? (zh
      ? "局部修改交互原型。先读取指定版本，定位所选多个区域，只修改这些区域，保留其余布局和交互。以最新版本号为基准，向同一原型追加完整新版本，不修改项目文件。"
      : "Edit the selected regions of this interactive prototype. Read the specified version and preserve all other layout and interactions. Append the complete result to the same prototype using its latest baseVersion. Do not edit project files.")
    : (zh
      ? "局部修改交互原型。先读取指定版本，定位所选区域，只修改该区域，保留其余布局和交互。以最新版本号为基准，向同一原型追加完整新版本，不修改项目文件。"
      : "Edit the selected region of this interactive prototype. Read the specified version and preserve all other layout and interactions. Append the complete result to the same prototype using its latest baseVersion. Do not edit project files.");
  return intro + "\n<prototype-selection>" + ref + "</prototype-selection>\n" + prompt;
}

export function implementationPrompt(zh: boolean, item: PrototypeSummary, opts?: { cliAgent?: boolean }) {
  if (opts?.cliAgent) {
    return zh
      ? `请按交互原型「${item.title}」（${item.prototypeId} V${item.version}）实现项目功能。请先阅读已导出或随消息提供的原型 HTML 参考文件，核对项目现状与已有权限，保留布局和交互。不要执行原型源码，也不要生成新版原型。权限不足时请先给出实施计划。`
      : `Implement interactive prototype "${item.title}" (${item.prototypeId} V${item.version}) in the project. Read the materialized prototype HTML reference provided with this request as design reference, check the project and existing permissions, and preserve layout and behavior. Do not execute its source or publish another prototype. Provide a plan if permissions are insufficient.`;
  }
  return zh
    ? `请按交互原型 ${item.prototypeId} 的 V${item.version} 实现项目功能。先用 ollie_tool_read_prototype 读取该版本作为设计参考，核对项目现状与已有权限，保留布局和交互。不要执行原型源码，也不要生成新版原型。权限不足时请先给出实施计划。`
    : `Implement interactive prototype ${item.prototypeId} V${item.version} in the project. Use ollie_tool_read_prototype for this version as design reference, check the project and existing permissions, and preserve layout and behavior. Do not execute its source or publish another prototype. Provide a plan if permissions are insufficient.`;
}

export function repairPrompt(zh: boolean, item: PrototypeSummary, issue: string): string {
  const detail = issue.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ").trim().slice(0, 400);
  const base = prototypePrompt(zh, item);
  if (zh) {
    return detail
      ? `${base}修复以下预览错误，移除外部依赖并确保交互正常（保持模拟数据，不连接真实服务）：\n${detail}`
      : `${base}请检查预览错误、移除外部依赖，并修复交互。不要把模拟行为接入真实服务。`;
  }
  return detail
    ? `${base}Fix the following preview error, remove external dependencies, and ensure interactions work (keep all behavior simulated, no real services):\n${detail}`
    : `${base}Check preview errors, remove external dependencies, and repair interactions. Keep all behavior simulated.`;
}

export function isImplementationPrompt(prompt: string): boolean {
  return /(?:^|\n)(?:请按交互原型|Implement interactive prototype)/.test(prompt);
}

// Compact only exact Ollie-generated references. Keep arbitrary user text intact.
export function selectionInPrompt(prompt: string, items: readonly PrototypeSummary[]) {
  const marker = "\n<prototype-selection>";
  const end = "</prototype-selection>\n";
  const start = prompt.indexOf(marker);
  const stop = prompt.indexOf(end);
  if (start < 0 || stop <= start || stop > 2800) return null;
  try {
    const ref = JSON.parse(prompt.slice(start + marker.length, stop));
    if (!ref || typeof ref !== "object") return null;
    const item = items.find(i => i.prototypeId === ref.prototypeId && i.version === ref.version);
    if (!item || !VALID_DEVICES.has(ref.device)) return null;
    const device = ref.device as PrototypeDevice;
    let parsedTargets: PrototypeTarget[];
    if (Array.isArray(ref.targets)) {
      if (ref.targets.length < 2 || ref.targets.length > 5) return null;
      const anchors: PrototypeTarget[] = [];
      for (const entry of ref.targets) {
        const anchor = parseAnchor(entry);
        if (!anchor) return null;
        anchors.push({ item, device, ...anchor });
      }
      parsedTargets = anchors;
    } else {
      const anchor = parseAnchor(ref);
      if (!anchor) return null;
      parsedTargets = [{ item, device, ...anchor }];
    }
    const text = prompt.slice(stop + end.length);
    const arg = parsedTargets.length === 1 ? parsedTargets[0]! : parsedTargets;
    if (!text || ![true, false].some(zh => targetedPrompt(zh, arg, text) === prompt)) return null;
    return { target: parsedTargets[0]!, targets: parsedTargets, text, context: prompt.slice(0, stop + end.length) };
  } catch { return null; }
}

export type DiffLineKind = "context" | "add" | "del";
export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
};
export type LineDiffResult = {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
};

const MAX_LCS_CELLS = 250_000;
const MAX_DIFF_LINES = 4_000;

/** Lightweight pure-TS line diff capped safely for prototype HTML comparison. */
export function computeLineDiff(before: string, after: string): LineDiffResult {
  const oldLines = before === "" ? [] : before.split(/\r?\n/);
  const newLines = after === "" ? [] : after.split(/\r?\n/);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  const push = (kind: DiffLineKind, text: string, oldLine: number | null, newLine: number | null) => {
    if (kind === "add") added++;
    else if (kind === "del") removed++;
    if (lines.length < MAX_DIFF_LINES) {
      lines.push({ kind, text, oldLine, newLine });
    } else {
      truncated = true;
    }
  };

  for (let i = 0; i < prefix; i++) {
    push("context", oldLines[i]!, i + 1, i + 1);
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0) {
    for (let j = 0; j < n; j++) push("add", midNew[j]!, null, prefix + j + 1);
  } else if (n === 0) {
    for (let i = 0; i < m; i++) push("del", midOld[i]!, prefix + i + 1, null);
  } else if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        push("context", midOld[i]!, prefix + i + 1, prefix + j + 1);
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        push("del", midOld[i]!, prefix + i + 1, null);
        i++;
      } else {
        push("add", midNew[j]!, null, prefix + j + 1);
        j++;
      }
    }
    while (i < m) {
      push("del", midOld[i]!, prefix + i + 1, null);
      i++;
    }
    while (j < n) {
      push("add", midNew[j]!, null, prefix + j + 1);
      j++;
    }
  } else {
    // Safe bounded lookahead fallback for very large completely rewritten files.
    const WINDOW = 32;
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        push("context", midOld[i]!, prefix + i + 1, prefix + j + 1);
        i++;
        j++;
        continue;
      }
      let matchNew = -1;
      for (let k = 1; k <= WINDOW && j + k < n; k++) {
        if (midOld[i] === midNew[j + k]) { matchNew = j + k; break; }
      }
      let matchOld = -1;
      for (let k = 1; k <= WINDOW && i + k < m; k++) {
        if (midOld[i + k] === midNew[j]) { matchOld = i + k; break; }
      }
      if (matchNew !== -1 && (matchOld === -1 || matchNew - j <= matchOld - i)) {
        while (j < matchNew) { push("add", midNew[j]!, null, prefix + j + 1); j++; }
      } else if (matchOld !== -1) {
        while (i < matchOld) { push("del", midOld[i]!, prefix + i + 1, null); i++; }
      } else {
        push("del", midOld[i]!, prefix + i + 1, null);
        push("add", midNew[j]!, null, prefix + j + 1);
        i++;
        j++;
      }
    }
    while (i < m) { push("del", midOld[i]!, prefix + i + 1, null); i++; }
    while (j < n) { push("add", midNew[j]!, null, prefix + j + 1); j++; }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = oldLines.length - suffix + k;
    const ni = newLines.length - suffix + k;
    push("context", oldLines[oi]!, oi + 1, ni + 1);
  }

  return { lines, added, removed, truncated };
}

export function slugifyPrototypeTitle(title: string): string {
  const cleaned = title
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64)
    .replace(/[._-]+$/g, "");
  return cleaned || "Ollie";
}

export function prototypeDownloadName(title: string, version: number, png?: boolean): string {
  return `${slugifyPrototypeTitle(title)}-v${version}.${png ? "png" : "html"}`;
}

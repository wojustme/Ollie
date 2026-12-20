/**
 * 语言偏好解析与持久化纯函数工具（支持 `en` 与 `zh-CN`）。
 */

import type { Locale } from "./messages.ts";

export const LOCALE_STORAGE_KEY = "ollie:locale";

export interface LocaleStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 将任意语言标签归一化为受支持的 `Locale`（无法识别返回 `null`）。 */
export function normalizeLocale(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!trimmed) return null;
  if (trimmed === "zh" || trimmed.startsWith("zh-")) return "zh-CN";
  if (trimmed === "en" || trimmed.startsWith("en-")) return "en";
  return null;
}

/**
 * 解析初始界面语言：
 * 1. 优先读取 `localStorage` 中用户手动选择的语言；
 * 2. 否则按浏览器/系统语言自动匹配（`zh*` -> `zh-CN`，其余默认 `en`）。
 */
export function resolveInitialLocale(
  storage?: LocaleStorageLike | null,
  navigatorLanguage?: string | null,
): Locale {
  if (storage) {
    try {
      const stored = normalizeLocale(storage.getItem(LOCALE_STORAGE_KEY));
      if (stored) return stored;
    } catch {
      // 隐私模式或受限环境忽略存储异常
    }
  }
  return normalizeLocale(navigatorLanguage) ?? "en";
}

/** 将用户选择的语言持久化到存储（异常静默忽略）。 */
export function writeStoredLocale(
  storage: LocaleStorageLike | null | undefined,
  locale: Locale,
): Locale {
  if (storage) {
    try {
      storage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // ignore
    }
  }
  return locale;
}

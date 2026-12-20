/**
 * React 多语言上下文（`I18nProvider` / `useI18n`）。
 * 支持英文（`en`）与简体中文（`zh-CN`）实时切换并持久化至 `localStorage`。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  resolveInitialLocale,
  writeStoredLocale,
} from "./localeStorage.ts";
import {
  translateMessage,
  type Locale,
  type MessageKey,
} from "./messages.ts";

export type TranslateFn = (
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

/** 多语言上下文暴露的当前语言、切换方法与模板翻译函数。 */
export interface I18nContextValue {
  /** 当前生效界面语言（`en` 或 `zh-CN`）。 */
  locale: Locale;
  /** 显式切换语言并持久化至本地存储。 */
  setLocale: (next: Locale) => void;
  /** 在英文与简体中文之间快速互切。 */
  toggleLocale: () => void;
  /** 根据消息 Key 与可选插值参数返回当前语言文案。 */
  t: TranslateFn;
}

const defaultT: TranslateFn = (key, params) => translateMessage("en", key, params);

const I18nContext = createContext<I18nContextValue>({
  locale: "en",
  setLocale: () => {},
  toggleLocale: () => {},
  t: defaultT,
});

/** 应用顶层多语言 Provider：初始化语言偏好、同步 `document.documentElement.lang` 并持久化变更。 */
export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() =>
    resolveInitialLocale(
      typeof window !== "undefined" ? window.localStorage : null,
      typeof navigator !== "undefined" ? navigator.language : null,
    ),
  );

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    writeStoredLocale(typeof window !== "undefined" ? window.localStorage : null, next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next: Locale = prev === "zh-CN" ? "en" : "zh-CN";
      writeStoredLocale(typeof window !== "undefined" ? window.localStorage : null, next);
      return next;
    });
  }, []);

  const t = useCallback<TranslateFn>(
    (key, params) => translateMessage(locale, key, params),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, toggleLocale, t }),
    [locale, setLocale, toggleLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** 在组件中读取当前界面语言、切换方法与翻译函数 `t`。 */
export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export {
  formatLocalizedDuration,
  formatLocalizedTurnStatus,
  translateMessage,
  type Locale,
  type MessageKey,
} from "./messages.ts";
export {
  LOCALE_STORAGE_KEY,
  normalizeLocale,
  resolveInitialLocale,
  writeStoredLocale,
} from "./localeStorage.ts";

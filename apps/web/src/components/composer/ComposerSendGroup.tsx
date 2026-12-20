/**
 * @file 输入框发送分体按钮组与运行态 Stop 控制。
 *
 * - 空闲态：展示主提交按钮（`Run Turn` / `Start Scratch`）+ 右侧发送快捷键切换下拉（`⌘↵` / `↵`）；
 * - 运行态（`isRunning && onStop`）：在 `Live Steer` 分体按钮左侧并排呈现暖绯红 `Stop` 取消按钮，
 *   允许用户在不丢失已输入引导文本的情况下随时中止当前回合；
 * - 提供 `useSendShortcut` Hook 将用户快捷键偏好持久化到 `localStorage`。
 */
import { useCallback, useMemo, useState } from "react";
import { useI18n } from "../../i18n/index.tsx";
import { SquareIcon } from "../icons/Icons.tsx";
import { UiSelect, type UiSelectOption } from "../primitives/UiSelect.tsx";

export type SendShortcut = "mod-enter" | "enter";

export interface ComposerSendGroupProps {
  /** 主按钮文案（如 `Start Scratch`、`Run Turn`、`Live Steer`） */
  label: string;
  disabled?: boolean;
  /** 当前会话是否存在运行中回合；为 true 且提供 `onStop` 时显示暖绯红 Stop 按钮 */
  isRunning?: boolean;
  /** 正在提交取消指令时的过渡态 */
  stopping?: boolean;
  shortcut: SendShortcut;
  onShortcutChange(shortcut: SendShortcut): void;
  onSubmit(): void;
  onStop?: () => void;
}

const STORAGE_KEY = "ollie:send-shortcut";

/** 读取持久化发送快捷键配置，受限环境（隐私模式/沙箱）下安全回退到 `mod-enter` */
function readStoredShortcut(): SendShortcut {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "enter" || raw === "mod-enter") return raw;
  } catch {
    // 忽略浏览器存储访问受限异常
  }
  return "mod-enter";
}

/** 持久化管理发送快捷键偏好（`mod-enter` 或 `enter`） */
export function useSendShortcut(): [SendShortcut, (next: SendShortcut) => void] {
  const [shortcut, setShortcutState] = useState<SendShortcut>(() => readStoredShortcut());

  const setShortcut = useCallback((next: SendShortcut) => {
    setShortcutState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 忽略浏览器存储访问受限异常
    }
  }, []);

  return [shortcut, setShortcut];
}

export function ComposerSendGroup({
  label,
  disabled = false,
  isRunning = false,
  stopping = false,
  shortcut,
  onShortcutChange,
  onSubmit,
  onStop,
}: ComposerSendGroupProps) {
  const { t } = useI18n();
  const shortcutOptions = useMemo<readonly UiSelectOption[]>(
    () => [
      {
        value: "mod-enter",
        label: t("composer.shortcutModEnter"),
        description: t("composer.shortcutModEnterDesc"),
      },
      {
        value: "enter",
        label: t("composer.shortcutEnter"),
        description: t("composer.shortcutEnterDesc"),
      },
    ],
    [t],
  );

  return (
    <div className="composer-send-wrap">
      {isRunning && onStop && (
        <button
          type="button"
          className="btn composer-stop-btn"
          disabled={stopping}
          onClick={onStop}
          aria-label={t("composer.stopTitle")}
          title={t("composer.stopTitle")}
        >
          <SquareIcon size={11} fill="currentColor" strokeWidth={1.6} />
          <span>{stopping ? t("composer.stopping") : t("composer.stop")}</span>
        </button>
      )}

      <div
        className="composer-send-group"
        data-disabled={disabled ? "true" : undefined}
      >
        <button
          type="button"
          className="btn btn-primary composer-submit"
          disabled={disabled}
          onClick={onSubmit}
        >
          <span>{label}</span>
          <span className="composer-shortcut" aria-hidden="true">
            {shortcut === "enter" ? "↵" : "⌘↵"}
          </span>
        </button>

        <UiSelect
          label={t("composer.shortcutPickerLabel")}
          ariaLabel={t("composer.shortcutPickerAria")}
          value={shortcut}
          options={shortcutOptions}
          onValueChange={(next) => {
            if (next === "enter" || next === "mod-enter") {
              onShortcutChange(next);
            }
          }}
          size="compact"
          side="top"
          align="end"
          hideValue
          className="composer-shortcut-picker"
        />
      </div>
    </div>
  );
}

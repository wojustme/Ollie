/**
 * @file 对话轮次刻度导航栏（`TurnNavigator`）。
 *
 * 交互与架构要点：
 * 1. 悬停/聚焦刻度条时经 `createPortal` 在右侧弹出轮次预览浮层（轮次序号、状态、提问摘要、回复摘要）；
 * 2. 监听滚动容器与内容高度变化（`ResizeObserver`），按阅读参考线自动高亮当前所在轮次；
 * 3. 点击刻度平滑跳转至对应轮次；当未贴底时展示底部圆形「返回最新消息」快捷按钮；
 * 4. 支持完整键盘导航（`↑` / `↓` / `Home` / `End` 浏览刻度，`Enter` 跳转，`Esc` 关闭预览）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { TurnRecord, TurnState } from "@ollie/contracts";
import { useI18n } from "../../i18n/index.tsx";
import {
  extractTurnPreviewExcerpt,
  resolveActiveTurnIndex,
} from "./turnNavigationUtils.ts";

export interface TurnNavigatorProps {
  /** 当前会话下所有未丢弃的轮次列表（按展示顺序）。 */
  turns: readonly TurnRecord[];
  /** 对话流滚动容器引用（`main-scroll`）。 */
  scrollContainerRef: RefObject<HTMLElement | null>;
  /** 将领域层 `TurnState` 格式化为展示状态文案（如 `已完成`、`运行中`）。 */
  formatStatusLabel: (state: TurnState) => string;
}

interface PreviewPosition {
  top: number;
  left: number;
}

const PREVIEW_WIDTH = 310;
const PREVIEW_ESTIMATED_HEIGHT = 176;
const VIEWPORT_PADDING = 12;
const PREVIEW_SIDE_OFFSET = 8;

const ACTIVE_TURN_STATES: ReadonlySet<TurnState> = new Set([
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_question",
  "cooldown_waiting",
]);

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** 左侧悬浮问答轮次刻度导航栏。 */
export function TurnNavigator({
  turns,
  scrollContainerRef,
  formatStatusLabel,
}: TurnNavigatorProps) {
  const { t } = useI18n();
  const [activeId, setActiveId] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewPos, setPreviewPos] = useState<PreviewPosition | null>(null);

  const listRef = useRef<HTMLOListElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
  const keyboardBrowsingRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 仅当轮次成员变化时重建 DOM 查询；流式回复高度增长交由 ResizeObserver 捕获
  const turnIdsKey = turns.map((t) => t.turnId).join(",");

  const cancelClose = useCallback(() => {
    clearTimeout(closeTimerRef.current);
  }, []);

  const showPreview = useCallback(
    (id: string) => {
      cancelClose();
      setPreviewId(id);
    },
    [cancelClose],
  );

  const delayClose = useCallback(
    (id: string) => {
      cancelClose();
      closeTimerRef.current = setTimeout(() => {
        if (document.activeElement === buttonsRef.current.get(id)) return;
        setPreviewId((current) => (current === id ? null : current));
      }, 120);
    },
    [cancelClose],
  );

  useEffect(() => () => clearTimeout(closeTimerRef.current), []);

  // 切换会话或轮次被移除时清理残留预览
  useEffect(() => {
    setPreviewId((current) =>
      current && turns.some((t) => t.turnId === current) ? current : null,
    );
  }, [turnIdsKey, turns]);

  // 监听对话滚动容器与流式高度变化，实时同步当前轮次与贴底状态
  useEffect(() => {
    const viewport = scrollContainerRef.current;
    if (!viewport || turns.length === 0) return;

    let frame = 0;
    const articles = Array.from(viewport.querySelectorAll<HTMLElement>("[data-turn-id]"));

    const update = () => {
      frame = 0;
      const height = viewport.clientHeight;
      const bottom = viewport.scrollHeight - viewport.scrollTop - height < 100;
      setAtBottom(bottom);

      if (articles.length === 0) {
        setActiveId("");
        return;
      }
      const readingLine = viewport.getBoundingClientRect().top + Math.min(120, height * 0.25);
      const tops = articles.map((el) => el.getBoundingClientRect().top);
      const idx = resolveActiveTurnIndex(tops, readingLine, bottom);
      setActiveId(idx >= 0 ? (articles[idx]?.dataset.turnId ?? "") : "");
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    viewport.addEventListener("scroll", schedule, { passive: true });
    schedule();

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      viewport.removeEventListener("scroll", schedule);
    };
  }, [scrollContainerRef, turnIdsKey, turns.length]);

  const revealButton = useCallback((button: HTMLButtonElement | undefined) => {
    const rail = listRef.current;
    if (!button || !rail) return;
    if (button.offsetTop < rail.scrollTop) {
      rail.scrollTop = button.offsetTop;
    } else if (button.offsetTop + button.offsetHeight > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = button.offsetTop + button.offsetHeight - rail.clientHeight;
    }
  }, []);

  useEffect(() => {
    const rail = listRef.current;
    if (!rail) return;
    revealButton(buttonsRef.current.get(activeId));
    let height = rail.clientHeight;
    const observer = new ResizeObserver(() => {
      if (height === rail.clientHeight) return;
      height = rail.clientHeight;
      revealButton(buttonsRef.current.get(activeId));
    });
    observer.observe(rail);
    return () => observer.disconnect();
  }, [activeId, revealButton]);

  // 定位 Portal 悬浮预览卡（锚定于对应刻度右侧，自动钳制在视口安全边界内）
  const recomputePreviewPosition = useCallback(() => {
    if (!previewId) {
      setPreviewPos(null);
      return;
    }
    const anchor = buttonsRef.current.get(previewId);
    if (!anchor) {
      setPreviewPos(null);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const popWidth = previewRef.current?.offsetWidth || PREVIEW_WIDTH;
    const popHeight = previewRef.current?.offsetHeight || PREVIEW_ESTIMATED_HEIGHT;

    const maxLeft = Math.max(VIEWPORT_PADDING, window.innerWidth - popWidth - VIEWPORT_PADDING);
    const left = Math.min(maxLeft, Math.max(VIEWPORT_PADDING, rect.right + PREVIEW_SIDE_OFFSET));

    const centeredTop = rect.top + rect.height / 2 - popHeight / 2;
    const maxTop = Math.max(VIEWPORT_PADDING, window.innerHeight - popHeight - VIEWPORT_PADDING);
    const top = Math.min(maxTop, Math.max(VIEWPORT_PADDING, centeredTop));

    setPreviewPos({ top, left });
  }, [previewId]);

  useLayoutEffect(() => {
    if (!previewId) {
      setPreviewPos(null);
      return;
    }
    recomputePreviewPosition();
    const rail = listRef.current;
    window.addEventListener("resize", recomputePreviewPosition);
    rail?.addEventListener("scroll", recomputePreviewPosition, { passive: true });
    return () => {
      window.removeEventListener("resize", recomputePreviewPosition);
      rail?.removeEventListener("scroll", recomputePreviewPosition);
    };
  }, [previewId, recomputePreviewPosition]);

  const jumpToTurn = (turnId: string) => {
    const viewport = scrollContainerRef.current;
    if (!viewport) return;
    const articles = Array.from(viewport.querySelectorAll<HTMLElement>("[data-turn-id]"));
    const article = articles.find((el) => el.dataset.turnId === turnId);
    if (!article) return;

    cancelClose();
    setPreviewId(null);
    setActiveId(turnId);
    const targetTop =
      viewport.scrollTop +
      article.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top -
      16;
    viewport.scrollTo({
      top: Math.max(0, targetTop),
      behavior: prefersReducedMotion() ? "instant" : "smooth",
    });
  };

  const jumpToLatest = () => {
    const viewport = scrollContainerRef.current;
    if (!viewport) return;
    cancelClose();
    setPreviewId(null);
    viewport.scrollTo({
      top: viewport.scrollHeight,
      behavior: prefersReducedMotion() ? "instant" : "smooth",
    });
    const lastId = turns[turns.length - 1]?.turnId;
    if (lastId) {
      buttonsRef.current.get(lastId)?.focus({ preventScroll: true });
    }
  };

  const handleMarkKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Escape") {
      if (previewId) {
        event.preventDefault();
        cancelClose();
        setPreviewId(null);
      }
      return;
    }
    let next: number;
    if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "ArrowDown") next = Math.min(turns.length - 1, index + 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = turns.length - 1;
    else return;

    event.preventDefault();
    keyboardBrowsingRef.current = true;
    const nextTurn = turns[next];
    if (!nextTurn) return;
    const button = buttonsRef.current.get(nextTurn.turnId);
    revealButton(button);
    button?.focus({ preventScroll: true });
    showPreview(nextTurn.turnId);
  };

  if (turns.length === 0) return null;

  const previewIndex = previewId ? turns.findIndex((t) => t.turnId === previewId) : -1;
  const previewTurn = previewIndex >= 0 ? turns[previewIndex] ?? null : null;
  const previewQuestion = previewTurn
    ? extractTurnPreviewExcerpt(previewTurn.promptText, 240) || t("nav.attachmentPrompt")
    : "";
  const previewAnswer = previewTurn
    ? extractTurnPreviewExcerpt(previewTurn.answerText, 400) ||
      (ACTIVE_TURN_STATES.has(previewTurn.state)
        ? t("nav.waitingAnswer")
        : previewTurn.failureReason
          ? extractTurnPreviewExcerpt(previewTurn.failureReason, 240)
          : t("nav.noAnswer"))
    : "";

  const previewStyle: CSSProperties = previewPos
    ? { position: "fixed", top: previewPos.top, left: previewPos.left }
    : { position: "fixed", top: -9999, left: -9999, visibility: "hidden" };

  return (
    <nav className="turn-navigation" aria-label={t("nav.aria")} data-at-bottom={atBottom}>
      <ol className="turn-navigation-list" ref={listRef}>
        {turns.map((turn, index) => {
          const question = extractTurnPreviewExcerpt(turn.promptText, 80) || t("nav.attachmentPrompt");
          const active = activeId === turn.turnId || (!activeId && index === turns.length - 1);
          return (
            <li key={turn.turnId}>
              <button
                type="button"
                className="turn-navigation-mark"
                ref={(node) => {
                  if (node) buttonsRef.current.set(turn.turnId, node);
                  else buttonsRef.current.delete(turn.turnId);
                }}
                aria-label={t("nav.turnAria", { index: index + 1, question })}
                aria-current={active ? "step" : undefined}
                aria-controls={`turn-${turn.turnId}`}
                aria-describedby={previewId === turn.turnId ? `turn-preview-${turn.turnId}` : undefined}
                tabIndex={active ? 0 : -1}
                onPointerEnter={() => {
                  if (!keyboardBrowsingRef.current) showPreview(turn.turnId);
                }}
                onPointerMove={() => {
                  keyboardBrowsingRef.current = false;
                  showPreview(turn.turnId);
                }}
                onPointerDown={() => {
                  keyboardBrowsingRef.current = false;
                }}
                onPointerLeave={() => delayClose(turn.turnId)}
                onFocus={() => showPreview(turn.turnId)}
                onBlur={() => delayClose(turn.turnId)}
                onKeyDown={(event) => handleMarkKeyDown(event, index)}
                onClick={() => jumpToTurn(turn.turnId)}
              >
                <span aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ol>

      <button
        type="button"
        className="turn-navigation-latest"
        aria-label={t("nav.backToLatest")}
        title={t("nav.backToLatest")}
        disabled={atBottom}
        onClick={jumpToLatest}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4v13m-5-5 5 5 5-5M5 21h14" />
        </svg>
      </button>

      {previewTurn &&
        createPortal(
          <div
            ref={previewRef}
            id={`turn-preview-${previewTurn.turnId}`}
            role="tooltip"
            className="turn-navigation-preview"
            style={previewStyle}
            onPointerEnter={cancelClose}
            onPointerLeave={() => delayClose(previewTurn.turnId)}
          >
            <div className="turn-preview-meta">
              <span>
                {t("nav.turnMeta", {
                  index: String(previewIndex + 1).padStart(2, "0"),
                  total: turns.length,
                })}
              </span>
              <span>{formatStatusLabel(previewTurn.state)}</span>
            </div>
            <strong className="turn-preview-question">{previewQuestion}</strong>
            <p className="turn-preview-answer">{previewAnswer}</p>
            <div className="turn-preview-hint">
              {t("nav.clickHint")} <span>{t("nav.keyHint")}</span>
            </div>
          </div>,
          document.body,
        )}
    </nav>
  );
}

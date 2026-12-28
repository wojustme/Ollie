import { useState } from "react";
import { ChevronDown, ChevronRight, History, RefreshCw } from "lucide-react";
import { useI18n } from "../i18n";
import { listComputerActivity } from "../ipc/commands";
import { storeActions } from "../ipc/store";
import type { ComputerActivity } from "../ipc/types";
import { resolveEffectiveToolCallStatus } from "../utils/toolSummary";

const PAGE = 30;
const labels = {
  running: "turnStatusRunning",
  completed: "turnStatusCompleted",
  failed: "turnStatusFailed",
  cancelled: "turnStatusCancelled",
  denied: "toolDenied",
} as const;

const actionNames: Record<string, string> = {
  computer_status: "查看状态", computer_windows: "列出窗口",
  computer_screenshot: "截屏", computer_cursor: "查看光标",
  computer_snapshot: "读取界面", computer_focus_window: "聚焦窗口",
  computer_click: "点击", computer_move_drag: "移动或拖动",
  computer_scroll: "滚动", computer_type: "输入文字",
  computer_key: "按键", computer_wait: "等待", computer_batch: "批量操作",
};

export function ComputerActivityHistory() {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ComputerActivity[]>([]);
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");

  async function load(append = false) {
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const page = await listComputerActivity(append ? items.at(-1)?.cursor ?? null : null, PAGE + 1);
      setMore(page.length > PAGE);
      setItems((prev) => [...(append ? prev : []), ...page.slice(0, PAGE)]);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="browser-advanced">
      <button
        type="button"
        className="browser-advanced-toggle computer-advanced-toggle"
        aria-expanded={open}
        onClick={() => {
          if (!open) void load();
          setOpen(!open);
        }}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <History size={14} />
        {zh ? "桌面操作历史" : "Desktop activity"}
      </button>
      {open && (
        <div className="browser-advanced-body computer-advanced-body">
          <div className="computer-field-head">
            <span className="field-hint">
              {zh ? "来自已保存的会话。选择一条记录可查看对应轮次。" : "From saved conversations. Select an action to view its turn."}
            </span>
            <button type="button" className="btn btn-xs" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={12} className={loading ? "spin" : ""} />
              {t("browserRefresh")}
            </button>
          </div>
          {error && <span role="alert" className="agent-error-text">{error}</span>}
          {!items.length && !loading && !error && (
            <span className="field-hint">{zh ? "暂无桌面操作记录" : "No desktop actions recorded"}</span>
          )}
          <div className="computer-activity-list" aria-busy={loading}>
            {items.map((item) => {
              const status = resolveEffectiveToolCallStatus(item.status, item.turnStatus,
                item.turnStatus === "running" || item.turnStatus === "pending");
              return (
                <button key={item.cursor.join("-")} type="button" className="computer-activity-item"
                  onClick={() => storeActions.selectThread(item.threadId, { tab: "chat", turnSeq: item.turnSeq })}>
                  <span title={item.toolName}>
                    {zh ? actionNames[item.toolName] ?? item.toolName : item.toolName.replace(/^computer_/, "").replaceAll("_", " ")}
                  </span>
                  <span title={item.title}>{item.title}</span>
                  <span className="mono">#{item.turnSeq} · {item.agentId}</span>
                  <time dateTime={item.startedAt}>{new Date(item.startedAt).toLocaleString(locale)}</time>
                  <span className={status === "failed" || status === "denied" ? "badge badge-danger" : "badge badge-neutral"}>
                    {t(labels[status])}
                  </span>
                </button>
              );
            })}
            {more && <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void load(true)}>
              {zh ? "加载更多" : "Load more"}
            </button>}
          </div>
        </div>
      )}
    </section>
  );
}

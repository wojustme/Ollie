import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { formatCost, formatTurnTimestamp, useI18n } from "../../../i18n";
import { ChatgptUsageButton } from "../../../components/ChatgptUsageButton";
import { useStoreSelector } from "../../../ipc/store";
import {
  builtinUsage, estimateUsd, rateFields, usageTotals,
  type BuiltinUsage, type ModelUsage, type Rates,
} from "../../../ipc/ollieUsage";
import "./ollie-usage.css";

const emptyRates: Rates = { input: "", cached: "", output: "" };

function readRates(key: string): Rates {
  try {
    const rates = JSON.parse(localStorage.getItem(key) ?? "null") as Rates | null;
    if (rates && rateFields.every(k => typeof rates[k] === "string")) return rates;
  } catch { /* Storage can be disabled. */ }
  return emptyRates;
}

function RateEstimate({ row, zh }: { row: ModelUsage; zh: boolean }) {
  const key = "ollie.localRates.v1.deepseek." + row.model;
  const [rates, setRates] = useState(() => readRates(key));
  const [notice, setNotice] = useState("");
  const estimate = estimateUsd(row, rates);
  const labels = {
    input: zh ? "未命中输入" : "Uncached input",
    cached: zh ? "缓存命中" : "Cached input",
    output: zh ? "输出" : "Output",
  };
  function persist(clear: boolean) {
    try {
      if (clear) {
        localStorage.removeItem(key);
        setRates(emptyRates);
      } else localStorage.setItem(key, JSON.stringify(rates));
      setNotice(zh ? (clear ? "已清除" : "已保存在本机") : (clear ? "Cleared" : "Saved locally"));
    } catch { setNotice(zh ? "无法保存到本机" : "Cannot save locally"); }
  }
  return <details className="ollie-rates">
    <summary>{zh ? "按单价估算" : "Estimate from rates"} {formatCost(estimate)}</summary>
    <p>{zh ? "填写每百万 Token 的美元单价。按所选时段内已上报的 Token 估算，单价仅保存在本机。"
      : "Enter USD per million tokens. Uses reported tokens for this period. Rates stay on this device."}</p>
    <div className="ollie-price-fields">
      {rateFields.map(k => <label key={k}>
        {labels[k]}
        <input inputMode="decimal" placeholder="USD" maxLength={18} value={rates[k]} onChange={e => {
          setRates({ ...rates, [k]: e.target.value.trim() });
          setNotice("");
        }} />
      </label>)}
    </div>
    <div className="ollie-usage-actions">
      <button className="btn btn-xs" disabled={estimate == null} onClick={() => persist(false)}>
        {zh ? "保存单价" : "Save rates"}
      </button>
      <button className="btn btn-xs btn-ghost" onClick={() => persist(true)}>{zh ? "清除" : "Clear"}</button>
      <span role="status">{notice}</span>
    </div>
  </details>;
}

const pct = (v: number) => Math.round(v * 10) / 10 + "%";

function PlanBalance({ plan, zh }: { plan: BuiltinUsage["plan"]; zh: boolean }) {
  const available = (["primary", "secondary"] as const).filter(k => {
    const w = plan?.[k];
    return w && (!w.resetAt || Date.parse(w.resetAt) > Date.now());
  });
  return <section className="agents-detail-card ollie-detail">
    <header>
      <h3>{zh ? "ChatGPT 套餐剩余额度" : "Remaining ChatGPT plan allowance"}</h3>
      <ChatgptUsageButton className="ollie-detail-manage"/>
    </header>
    {plan && available.length ? <>
      {available.map(k => {
        const w = plan[k]!;
        return <div key={k} className="ollie-detail-row">
          <span>{k === "primary" ? (zh ? "主额度" : "Primary") : (zh ? "次额度" : "Secondary")}</span>
          <strong className="mono">{pct(w.remainingPercent)}</strong>
          {w.resetAt && <span>{zh ? "重置时间 " : "Resets "}{formatTurnTimestamp(w.resetAt)}</span>}
        </div>;
      })}
      <p>{zh ? "当前连接最近上报于 " : "Last reported for this connection at "}{formatTurnTimestamp(plan.observedAt)}</p>
    </> : <p>{zh ? "当前连接在此时段没有可用的额度数据，可在 ChatGPT 查看最新用量。"
      : "No current allowance reported for this connection in this period. Check ChatGPT for live usage."}</p>}
  </section>;
}

function Summary({ rows, zh }: { rows: ModelUsage[]; zh: boolean }) {
  const data = usageTotals(rows);
  const n = (value: number) => value.toLocaleString(zh ? "zh-CN" : "en-US");
  const time = Math.round(data.durationMs / 1000);
  const duration = time < 60 ? time + (zh ? " 秒" : "s") :
    Math.floor(time / 60) + (zh ? " 分 " : "m ") + (time % 60) + (zh ? " 秒" : "s");
  const counters = [
    [zh ? "合计 Token" : "Total tokens", data.reported ? n(data.input + data.output) : "—"],
    [zh ? "模型请求" : "Requests", data.measured ? n(data.requests) : "—"],
    [zh ? "累计耗时" : "Turn time", duration],
    [zh ? "已上报费用" : "Reported cost", formatCost(data.costUsd) ?? "—"],
  ];
  return <>
    <dl className="ollie-usage-totals">
      {counters.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
    </dl>
    <p>{zh ? `共 ${data.turns} 轮，失败 ${data.failed} 轮。已统计 ${data.measured} 轮请求，含 ${data.retries} 次自动重试。`
      : `${data.turns} turns, ${data.failed} failed. Request counts cover ${data.measured} turns, including ${data.retries} automatic retries.`}</p>
    <p>{zh ? `${data.reported} 轮有 Token 记录，${data.priced} 轮上报了美元费用。耗时含审批与暂停时间。`
      : `Token counts from ${data.reported} turns and USD charges from ${data.priced}. Time includes approvals and pauses.`}</p>
    {rows.map(row => <div className="ollie-usage-model" key={JSON.stringify([row.provider, row.model])}>
      <header><h4>{row.provider === "chatgpt" ? "ChatGPT" : row.provider === "deepseek" ? "DeepSeek" : row.provider} · {row.model}</h4>
        <span className="badge badge-neutral">{row.turns}{zh ? " 轮" : " turns"}</span></header>
      <p>{row.reportedTurns ? [
        (zh ? "输入 " : "Input ") + n(row.input),
        (zh ? "输出 " : "Output ") + n(row.output),
        (zh ? "缓存命中 " : "Cache hits ") + n(row.cached) + (row.input ? " (" + pct(100 * row.cached / row.input) + ")" : ""),
        formatCost(row.costUsd),
      ].filter(Boolean).join(" · ") : (zh ? "未上报 Token" : "Token counts unavailable")}</p>
      {row.provider === "deepseek" && row.reportedTurns > 0 && <RateEstimate zh={zh} row={row} />}
    </div>)}
  </>;
}

export function OllieUsagePanel() {
  const zh = useI18n().locale === "zh-CN";
  const [days, setDays] = useState(7);
  const [revision, refresh] = useState(0);
  const connection = useStoreSelector(s => s.llmConfig.providers.find(p => p.id === "chatgpt" && p.connected)?.version);
  const account = useStoreSelector(s => s.llmConfig.chatgpt?.activeId);
  const key = JSON.stringify([days, revision, connection, account]);
  const [report, setReport] = useState<{ key: string; value: BuiltinUsage | null }>();
  useEffect(() => {
    let live = true;
    builtinUsage(days).then(
      value => { if (live) setReport({ key, value }); },
      () => { if (live) setReport({ key, value: null }); }
    );
    return () => { live = false; };
  }, [days, key]);
  const current = report?.key === key ? report.value : undefined;
  return <>
    <section className="agents-detail-card ollie-detail ollie-usage">
      <header>
        <h3>{zh ? "Ollie Agent 用量" : "Ollie Agent usage"}</h3>
        <div className="ollie-usage-actions">
          <select aria-label={zh ? "统计时段" : "Usage period"} value={days} onChange={e => setDays(Number(e.target.value))}>
            <option value={7}>{zh ? "近 7 天" : "Last 7 days"}</option>
            <option value={30}>{zh ? "近 30 天" : "Last 30 days"}</option>
            <option value={0}>{zh ? "全部时间" : "All time"}</option>
          </select>
          <button className="ollie-detail-manage" onClick={() => refresh(n => n + 1)} disabled={current === undefined}>
            <RefreshCw size={13} />{zh ? "刷新" : "Refresh"}
          </button>
        </div>
      </header>
      <p>{zh ? "只统计本机保留的已结束对话轮次。包含子任务，分支复制的记录不重复计入。"
        : "Based on finished turns retained on this device. Includes subtasks and excludes copied history."}</p>
      {current === undefined ? <p role="status">{zh ? "正在读取用量…" : "Loading usage…"}</p>
        : !current ? <p role="alert">{zh ? "无法读取用量，请刷新重试。" : "Could not load usage. Refresh to retry."}</p>
        : current.models.length ? <Summary rows={current.models} zh={zh} />
        : <p role="status">{zh ? "此时段暂无用量记录。" : "No saved usage for this period."}</p>}
    </section>
    {current && <PlanBalance plan={current.plan} zh={zh} />}
  </>;
}

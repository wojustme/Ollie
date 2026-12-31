import { ArrowRight, ArrowUpRight } from "lucide-react";
import { useI18n } from "../../../i18n";
import { providerLabel } from "../../../ipc/llm";
import { storeActions, useStoreSelector } from "../../../ipc/store";
import { Mark, ModelDefaults, useLlmUpdate } from "./ModelDefaults";
import { providersForDisplay } from "./model";
import { OllieUsagePanel } from "./OllieUsagePanel";
import { OllieContextPanel } from "./OllieContextPanel";

function Capabilities({ zh }: { zh: boolean }) {
  const rows = [
    {
      title: zh ? "本地对话" : "Local chat",
      detail: zh ? "通过 DeepSeek 或 ChatGPT 套餐直接请求模型。"
        : "Chat directly through DeepSeek or your ChatGPT plan.",
      status: zh ? "支持" : "Supported",
      supported: true,
    },
    {
      title: zh ? "文档与日志" : "Documents and logs",
      detail: zh ? "可添加 PDF、Word（.docx）、Excel（.xls 和 .xlsx）、CSV、文本与代码。Ollie 在本地提取文字，再将本轮内容发给模型。扫描件需有文字层。"
        : "Attach PDFs, Word (.docx), Excel (.xls and .xlsx), CSV, text and code. Ollie extracts text locally for the current message. Scans need a text layer.",
      status: zh ? "本地提取" : "Local extraction",
      supported: true,
    },
    {
      title: zh ? "联网搜索与网页读取" : "Web search and page reading",
      detail: zh ? "在单聊或本地项目的「工具」中选择联网搜索与读取，可通过 DuckDuckGo 搜索或读取公开网页。规划模式也可使用。可在「工具与 MCP」中设置备用搜索服务。"
        : "Choose Web search & fetch in Tools to search DuckDuckGo or read a public URL. Available in direct chats and local projects, including Plan mode. Set up optional backup search in Tools & MCP.",
      status: zh ? "逐条授权" : "Per message",
    },
    {
      title: zh ? "浏览器、桌面操控与 MCP" : "Browser, computer and MCP",
      detail: zh ? "先在「工具与 MCP」中启用服务，再为当前消息选择工具。仅规划（只读）模式下不可用。可批准单次调用或整轮操作，自动执行会自动批准。结果和截图会发给模型服务商。"
        : "Enable services in Tools & MCP, then select them per message outside Plan mode. Approve one call or the whole turn, or use Full access for automatic approval. Results and screenshots go to the model provider.",
      status: zh ? "逐条授权" : "Per message",
    },
    {
      title: zh ? "只读项目工具" : "Read-only project tools",
      detail: zh ? "使用支持工具调用的模型时，仅在当前消息获得授权后搜索和读取项目文件。"
        : "With a tool-capable model, Ollie can search and read project files when you allow it for that message.",
      status: zh ? "逐条授权" : "Per message",
    },
    {
      title: zh ? "文件写入和终端命令" : "File writes and terminal commands",
      detail: zh ? "在本地项目选择「编辑与终端」。仅规划（只读）模式只读。每次确认时可允许本次或本轮，自动编辑仅在删除文件或运行命令前询问，自动执行免审批。命令以你的本机权限运行，无沙箱隔离，输出将发送给模型服务商。"
        : "Choose Edit & run in a local project. Plan is read-only. Approve a single call or a whole turn. Accept edits asks before deletions and commands. Full access skips approval. Commands run unsandboxed with your local permissions and send output to the model provider.",
      status: zh ? "逐条授权" : "Per message",
    },
    {
      title: zh ? "查看与撤销更改" : "Review and undo changes",
      detail: zh ? "有 Git 快照时，可对比文件差异，预览并撤销最近一轮的文件更改。对话记录保留，无法撤销命令的其他影响。"
        : "With Git snapshots you can review the diff and undo the last turn’s file changes. Chat history is preserved. Other command effects cannot be undone.",
      status: zh ? "本地 Git" : "Local Git",
    },
    {
      title: zh ? "任务计划与运行控制" : "Task plans and controls",
      detail: zh ? "执行多步任务时，可在输入框上方追加指令、调整计划、暂停或继续。暂停在下一步前生效，已启动的请求和命令会继续执行。"
        : "Follow the checklist, add instructions, revise the plan or pause above the composer. Pausing takes effect before the next step. Active requests and commands can finish.",
      status: zh ? "支持" : "Supported",
      supported: true,
    },
    {
      title: zh ? "并行子任务" : "Parallel subagents",
      detail: zh ? "在「工具」中选用。每轮最多分派一组，额外调用当前模型 2–3 次。每个子任务只接收自己的任务文本，不能调用工具。Ollie 汇总结果。"
        : "Select in Tools for one group of 2–3 extra model requests per turn. Each subagent receives only its task text and cannot use tools. Ollie combines the results.",
      status: zh ? "逐条授权" : "Per message",
    },
    {
      title: zh ? "中断恢复" : "Recovery",
      detail: zh ? "尚未收到内容时，临时网络故障可自动重试一次。已有执行记录时，点击「从中断处继续」核对草稿，重新选择权限后发送。"
        : "A transient failure before any content arrives can trigger one retry. After partial work, review the continuation draft and choose permissions again before sending.",
      status: zh ? "支持" : "Supported",
      supported: true,
    },
  ];
  return (
    <section className="agents-detail-card ollie-detail">
      <header>
        <h3>{zh ? "原生能力" : "Native capabilities"}</h3>
        <button className="ollie-detail-manage" onClick={() => storeActions.openSettings("mcp")}>
          {zh ? "管理工具与 MCP" : "Manage tools & MCP"}<ArrowUpRight size={14} />
        </button>
      </header>
      {rows.map(row => (
        <div key={row.title} className="ollie-detail-row">
          <div>
            <h4>{row.title}</h4>
            <p>{row.detail}</p>
          </div>
          <span className={row.supported ? "badge badge-ok" : "badge badge-neutral"}>{row.status}</span>
        </div>
      ))}
    </section>
  );
}

const openProviders = () => storeActions.openSettings("llm");

export function OllieAgentDetails({ tab }: { tab: string }) {
  const zh = useI18n().locale === "zh-CN";
  const config = useStoreSelector(s => s.llmConfig);
  const { saving, error, save } = useLlmUpdate();
  if (tab === "capabilities") return <Capabilities zh={zh} />;
  if (tab === "context") return <OllieContextPanel zh={zh} />;
  if (tab === "usage") return <OllieUsagePanel />;
  const providers = providersForDisplay(config);
  const connected = providers.some(p => p.connected);
  return <>
    {error && <div role="alert" className="llm-error">{error}</div>}
    <ModelDefaults compact config={config} providers={providers} busy={saving} commit={operation => save(operation)}
      emptyState={
        <section className="agents-detail-card ollie-detail ollie-detail-empty">
          <h3>{connected ? zh ? "尚未启用模型" : "No models enabled"
            : zh ? "尚未连接模型" : "No model connected"}</h3>
          <p>{connected
            ? zh ? "请在服务商中启用可用模型，再选择默认模型。" : "Enable a model in provider settings, then select it as the default."
            : zh ? "连接 DeepSeek 或 ChatGPT 套餐后，即可将 Ollie Agent 设为桌面默认。"
            : "Connect DeepSeek or your ChatGPT plan to set Ollie Agent as the desktop default."}</p>
          <button className="btn btn-primary" onClick={openProviders}>
            {zh ? "前往内置智能体设置" : "Set up models and providers"}<ArrowRight size={14} />
          </button>
        </section>
      }
    />
    <section className="agents-detail-card ollie-detail">
      <header>
        <h3>{zh ? "模型服务商" : "Model providers"}</h3>
        <button className="ollie-detail-manage" disabled={saving} onClick={openProviders}>
          {zh ? "管理服务商" : "Manage providers"}<ArrowUpRight size={14} />
        </button>
      </header>
      {providers.map(p => (
        <div key={p.id} className="ollie-detail-row">
          <Mark id={p.id} />
          <strong>{providerLabel(p, zh)}</strong>
          <span>{p.id === "chatgpt" ? zh ? "套餐授权" : "Plan access" : "API Key"}</span>
          <span className="ollie-detail-status" data-connected={p.connected}>
            {p.connected ? zh ? "已连接" : "Connected" : zh ? "未连接" : "Not connected"}
          </span>
        </div>
      ))}
    </section>
  </>;
}

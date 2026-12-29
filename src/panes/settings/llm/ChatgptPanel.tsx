import { useEffect, useRef, useState } from "react";
import { LogOut, RefreshCw, Users } from "lucide-react";
import { ModalShell } from "../../../components/modals/ModalShell";
import { Select } from "../../../components/Select";
import { ChatgptUsageButton } from "../../../components/ChatgptUsageButton";
import { useI18n } from "../../../i18n";
import {
  chatgptCancelSignIn, chatgptRefreshModels, chatgptSelect, chatgptSignIn, chatgptSignOut,
  type ChatgptResult, type ChatgptStatus,
} from "../../../ipc/chatgpt";
import { getLlmConfig } from "../../../ipc/llm";
import { storeActions } from "../../../ipc/store";
import openai from "./icons/openai.svg";

type Dialog = "accounts" | "signOut" | "waiting" | "welcome";

function SignIn({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button data-oai-siwc-button="" className="llm-siwc" disabled={disabled} onClick={onClick}>
      <img src={openai} alt="" width={19} height={19} />Continue with ChatGPT
    </button>
  );
}

export function ChatgptPanel({ status, preview, busy, setBusy, primary, affected, hasModels, disconnectWarning }: {
  status?: ChatgptStatus; preview: boolean; busy: boolean; setBusy: (busy: boolean) => void;
  primary: string; affected: number; hasModels: boolean; disconnectWarning?: string;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [target, setTarget] = useState("");
  const [warning, setWarning] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const pending = useRef(false);
  const cancelled = useRef(false);
  const accounts = status?.accounts ?? [];
  const active = accounts.find(a => a.id === status?.activeId && a.signedIn);
  const selected = accounts.find(a => a.id === target);

  useEffect(() => () => {
    if (pending.current) void chatgptCancelSignIn().catch(() => {});
  }, []);

  async function run(operation: () => Promise<ChatgptResult>, signIn = false) {
    if (busy) return;
    setBusy(true);
    pending.current = signIn;
    cancelled.current = false;
    setCancelling(false);
    setWarning("");
    setDialog(signIn ? "waiting" : null);
    try {
      const result = await operation();
      storeActions.setLlmConfig(result.config);
      const lostDefault = primary && !result.config.primary;
      setWarning(result.warning || (lostDefault ? zh ? "原默认模型不可用，请重新选择。" : "Select a new default model." : ""));
      setDialog(result.welcome ? "welcome" : null);
    } catch (reason) {
      pending.current = false;
      if (!cancelled.current) setWarning(String(reason));
      setDialog(null);
      // Registration can precede a declined or cancelled grant. A failed
      // refresh can also end a session, so re-read the engine's public state.
      try {
        storeActions.setLlmConfig(await getLlmConfig());
      } catch (reloadError) {
        setWarning(message => message || String(reloadError));
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function close() {
    if (dialog !== "waiting") {
      setDialog(null);
      return;
    }
    if (cancelling) return;
    cancelled.current = true;
    setCancelling(true);
    try {
      await chatgptCancelSignIn();
    } catch (reason) {
      if (!pending.current) return;
      cancelled.current = false;
      setCancelling(false);
      setWarning(String(reason));
    }
  }

  const choose = (id: string) => { setTarget(id); setDialog("accounts"); };
  const signIn = (id: string | null) => run(() => chatgptSignIn(id), true);
  const usage = <ChatgptUsageButton className="btn btn-ghost btn-sm llm-usage" />;
  const usageHint = zh
    ? "使用 ChatGPT 模型时，符合条件的请求将计入你的 ChatGPT 套餐或积分。你可以在 ChatGPT 设置中管理用量。"
    : "Eligible requests with ChatGPT models use your ChatGPT plan or credits. Manage usage in ChatGPT settings.";
  const changeHint = zh
    ? "更换账户后，原有会话需重新选择模型，待发消息不会自动改投。"
    : "After switching accounts, choose a model again in existing chats. Queued messages stay with the original account.";

  return (
    <div className="llm-plan" onKeyDown={event => {
      if (!dialog) return;
      event.stopPropagation();
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !event.defaultPrevented) void close();
    }}>
      <div className="llm-plan-box">
        {active ? <>
          <div className="llm-plan-row">
            <strong title={active.label}>{active.label}</strong>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setTarget(active.id); setDialog("signOut"); }}>
              <LogOut size={14} />{zh ? "退出登录" : "Sign out"}
            </button>
          </div>
          {active.sharing ? <div className="llm-plan-row">
            <p>{hasModels ? zh ? "正在使用 ChatGPT 套餐" : "Using ChatGPT plan"
              : zh ? "已授权使用套餐，请刷新当前账户的可用模型。" : "Plan authorized. Refresh models for this account."}</p>{usage}
          </div> : <>
            <p>{zh ? "已登录。请授权 Ollie 使用 ChatGPT 套餐后再选择模型。"
              : "Signed in. Authorize ChatGPT plan usage to select a model."}</p>
            <SignIn disabled={busy} onClick={() => signIn(active.id)} />
          </>}
          <div className="llm-buttons">
            <button className="btn btn-sm" disabled={busy} onClick={() => choose(accounts.find(a => a !== active)?.id ?? "")}>
              <Users size={14} />{zh ? "切换或添加账户" : "Switch or add account"}
            </button>
            {active.sharing && <>
              <button className="btn btn-sm" disabled={busy} onClick={() => run(chatgptRefreshModels)}>
                <RefreshCw size={13} />{zh ? "刷新模型" : "Refresh models"}
              </button>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => choose(active.id)}>
                {zh ? "重新授权" : "Reauthorize"}
              </button>
            </>}
          </div>
        </> : <>
          <strong>{zh ? "使用你的 ChatGPT 套餐" : "Use your ChatGPT plan"}</strong>
          <p>{zh ? "符合条件的 Plus 和 Pro 账户可使用套餐额度或积分，无需 API Key。Ollie 无法读取你的 ChatGPT 对话。"
            : "Eligible Plus and Pro accounts can use plan allowances or credits without an API key. Ollie cannot access your ChatGPT chats."}</p>
          <div className="llm-buttons">
            <SignIn disabled={busy} onClick={() => accounts.length ? choose(accounts[0]!.id) : signIn(null)} />
            {accounts.length > 0 && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => choose("")}>
              {zh ? "添加账户" : "Add account"}
            </button>}
          </div>
        </>}
        {preview && <p>{zh ? "仅模拟登录，不会打开浏览器或使用真实额度。" : "Simulated sign-in. No browser launch or real usage."}</p>}
      </div>
      {warning && <div className="llm-error" role="alert">{warning}</div>}
      {dialog === "waiting" && <ModalShell title={zh ? "等待 ChatGPT 授权" : "Waiting for ChatGPT"} onClose={close}
        footer={<button className="btn" disabled={cancelling} onClick={close}>{zh ? "取消登录" : "Cancel sign-in"}</button>}>
        <p role="status">{preview ? zh ? "正在模拟登录…" : "Simulating sign-in…"
          : zh ? "请在系统浏览器中完成登录并授权使用 ChatGPT 套餐，完成后返回 Ollie。"
          : "Sign in and authorize plan usage in your system browser, then return to Ollie."}</p>
        {warning && <p role="alert">{warning}</p>}
      </ModalShell>}
      {dialog === "welcome" && <ModalShell title={zh ? "你正在使用 ChatGPT 套餐" : "You're using your ChatGPT plan"} onClose={close}
        footer={<>{usage}<button className="btn btn-primary" onClick={close}>{zh ? "知道了" : "Got it"}</button></>}>
        <p>{usageHint}</p>
      </ModalShell>}
      {dialog === "accounts" && <ModalShell title={zh ? "ChatGPT 账户" : "ChatGPT accounts"} onClose={close}
        footer={<>
          {selected?.signedIn && selected !== active && <button className="btn btn-ghost" onClick={() => setDialog("signOut")}>
            {zh ? "退出此账户" : "Sign out"}
          </button>}
          <button className="btn" onClick={close}>{zh ? "取消" : "Cancel"}</button>
          {selected?.signedIn && selected !== active ?
            <button className="btn btn-primary" onClick={() => run(() => chatgptSelect(selected.id))}>
              {zh ? "切换账户" : "Switch account"}
            </button> : <SignIn disabled={busy} onClick={() => signIn(selected?.id ?? null)} />}
        </>}>
        <div className="llm-form">
          <Select value={target} onChange={setTarget} ariaLabel={zh ? "ChatGPT 账户" : "ChatGPT account"}
            options={[...accounts.map(a => ({
              value: a.id, label: a.label, description: a === active ? zh ? "当前账户" : "Current account"
                : a.signedIn ? zh ? "已登录" : "Signed in" : zh ? "已退出" : "Signed out",
            })), { value: "", label: zh ? "添加新账户或工作区" : "Add an account or workspace" }]} />
          <p>{active && selected !== active ? changeHint : selected === active && active
            ? zh ? "在浏览器中重新授权当前账户。" : "Reauthorize this account in your browser."
            : usageHint}</p>
        </div>
      </ModalShell>}
      {dialog === "signOut" && selected && <ModalShell title={zh ? "退出 ChatGPT 账户？" : "Sign out of ChatGPT?"} onClose={close}
        footer={<>
          <button className="btn" onClick={close}>{zh ? "取消" : "Cancel"}</button>
          <button className="btn btn-danger" onClick={() => run(() => chatgptSignOut(selected.id))}>{zh ? "退出登录" : "Sign out"}</button>
        </>}>
        <p>{selected.label}</p>
        {selected === active && disconnectWarning && <p>{disconnectWarning}</p>}
        {selected === active && <p>{zh ? `保留历史记录，${affected} 个会话需要重新选择模型。`
          : `History is kept. Choose a new model for ${affected} affected chats.`}</p>}
      </ModalShell>}
    </div>
  );
}

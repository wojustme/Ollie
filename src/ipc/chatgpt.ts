import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./commands.ts";
import type { LlmConfig } from "./llm.ts";

// Opaque local account IDs only. Browser launches, OAuth callbacks and credentials
// are handled by the desktop engine, never by the WebView.
export interface ChatgptAccount {
  id: string;
  label: string;
  signedIn: boolean;
  sharing: boolean;
}

export interface ChatgptStatus {
  accounts: ChatgptAccount[];
  activeId: string | null;
}

export interface ChatgptResult {
  config: LlmConfig;
  welcome: boolean;
  warning: string | null;
}

export async function chatgptSignIn(accountId: string | null = null): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).chatgptSignIn(accountId);
  return invoke("chatgpt_sign_in", { accountId });
}

export async function chatgptCancelSignIn(): Promise<void> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).chatgptCancelSignIn();
  return invoke("chatgpt_cancel_sign_in");
}

export async function chatgptSelect(accountId: string): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).chatgptSelect(accountId);
  return invoke("chatgpt_select", { accountId });
}

export async function chatgptSignOut(accountId: string): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).chatgptSignOut(accountId);
  return invoke("chatgpt_sign_out", { accountId });
}

export async function chatgptRefreshModels(): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return (await import("./llmPreview.ts")).chatgptRefreshModels();
  return invoke("chatgpt_refresh_models");
}

export async function openChatgptUsage(): Promise<void> {
  if (isTauriRuntime()) await invoke("open_chatgpt_usage");
}

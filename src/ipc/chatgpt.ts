import { previewTransport } from "./transport.ts";
// Rust wire DTOs are generated; only UI projections/options live here.
import { invoke } from './transport.ts';
import type { ChatgptResult } from './generated.ts';
export type { ChatgptAccount,ChatgptResult,ChatgptStatus } from './generated.ts';

import { isTauriRuntime } from "./commands.ts";


export async function chatgptSignIn(accountId: string | null = null): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return previewTransport(await import("./llmPreview.ts")).chatgptSignIn(accountId);
  return invoke("chatgpt_sign_in", { accountId });
}

export async function chatgptCancelSignIn(): Promise<void> {
  if (!isTauriRuntime()) return previewTransport(await import("./llmPreview.ts")).chatgptCancelSignIn();
  return invoke("chatgpt_cancel_sign_in");
}

export async function chatgptSelect(accountId: string): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return previewTransport(await import("./llmPreview.ts")).chatgptSelect(accountId);
  return invoke("chatgpt_select", { accountId });
}

export async function chatgptSignOut(accountId: string): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return previewTransport(await import("./llmPreview.ts")).chatgptSignOut(accountId);
  return invoke("chatgpt_sign_out", { accountId });
}

export async function chatgptRefreshModels(): Promise<ChatgptResult> {
  if (!isTauriRuntime()) return previewTransport(await import("./llmPreview.ts")).chatgptRefreshModels();
  return invoke("chatgpt_refresh_models");
}

export async function openChatgptUsage(): Promise<void> {
  if (isTauriRuntime()) await invoke("open_chatgpt_usage");
}

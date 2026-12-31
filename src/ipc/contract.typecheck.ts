// Compile-only negative contract tests. This module is not imported by the app.
import { invoke } from "./transport";
import type { ThreadTrajectoryPage } from "./generated";
import type { PreviewApi } from "./generated";
import type { previewBackend } from "./preview";

// Preview helpers keep their ergonomic arguments, but cannot invent a second
// result schema. Native invocation arguments are checked separately below.
type Reply<T> = T extends (...args: infer _Args) => infer Result ? Result : never;
type Shared = keyof typeof previewBackend & keyof PreviewApi;
type Drift = {
  [K in Shared]: Reply<(typeof previewBackend)[K]> extends Reply<PreviewApi[K]> ? never : K
}[Shared];
export const previewReplyContract: Record<Drift, never> = {};

export function verifyCommandTypes() {
  // @ts-expect-error Unknown commands cannot pass the generated command-name union.
  void invoke("not_a_registered_command");
  // @ts-expect-error Tauri argument names are camelCase, not Rust field spelling.
  void invoke("cancel_turn", { thread_id: "fixture" });
  // @ts-expect-error Required identifiers cannot be omitted.
  void invoke("cancel_turn");
  // @ts-expect-error Boolean fields cannot be sent as strings.
  void invoke("update_thread", { input: { threadId: "fixture", pinned: "true" } });
  // @ts-expect-error Raw-byte commands do not accept a JSON input wrapper.
  void invoke("stage_attachment_bytes", { bytes: [] });
  const page: Promise<ThreadTrajectoryPage> = invoke("get_thread_trajectory_page", { threadId: "fixture" });
  return page;
}

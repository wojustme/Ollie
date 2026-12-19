import type {
  DaemonConnectionProfile,
  DesktopApprovalNotification,
  DesktopBridge,
  ExternalEditorId,
  TrayStatusPayload,
} from "@ollie/contracts";

/**
 * Resolves the concrete executable command to open a thread's isolated `git worktree`
 * in the user's preferred external IDE or terminal.
 */
export function resolveExternalEditorCommand(
  editor: ExternalEditorId,
  worktreePath: string,
  platform: DesktopBridge["platform"],
): { program: string; args: string[] } {
  switch (editor) {
    case "cursor":
      return { program: "cursor", args: [worktreePath] };
    case "vscode":
      return { program: "code", args: [worktreePath] };
    case "antigravity":
      return { program: "agy", args: [worktreePath] };
    case "zed":
      return { program: "zed", args: [worktreePath] };
    case "terminal":
      if (platform === "macos") {
        return { program: "open", args: ["-a", "Terminal", worktreePath] };
      }
      if (platform === "windows") {
        return { program: "wt.exe", args: ["-d", worktreePath] };
      }
      return { program: "x-terminal-emulator", args: ["--working-directory", worktreePath] };
  }
}

export interface TauriHostInvoker {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

/**
 * Tauri v2 DesktopBridge adapter that binds the shared `@ollie/web` UI
 * to the local `ollied` Sidecar, system tray, OS keychain, and external IDEs.
 */
export function createTauriDesktopBridge(options: {
  platform: DesktopBridge["platform"];
  sidecarPort: number;
  sidecarToken?: string;
  host: TauriHostInvoker;
}): DesktopBridge {
  let activeProfile: DaemonConnectionProfile = {
    profileId: "local-sidecar",
    label: "Local Ollie Sidecar",
    mode: "local_sidecar",
    httpBaseUrl: `http://127.0.0.1:${options.sidecarPort}`,
    wsRpcUrl: `ws://127.0.0.1:${options.sidecarPort}/v2/rpc`,
    ...(options.sidecarToken ? { authTokenRef: options.sidecarToken } : {}),
  };

  return {
    shellKind: "tauri-v2",
    platform: options.platform,

    async getActiveProfile() {
      return activeProfile;
    },

    async switchProfile(profile) {
      activeProfile = profile;
      await options.host.invoke("ollie_set_active_profile", { profile });
    },

    async pickLocalDirectory(initialPath) {
      return options.host.invoke<string | null>("ollie_pick_directory", {
        initialPath: initialPath ?? null,
      });
    },

    async openInExternalEditor(worktreePath, editor) {
      const spec = resolveExternalEditorCommand(editor, worktreePath, options.platform);
      await options.host.invoke("ollie_spawn_detached", spec);
    },

    async setKeychainSecret(secretRef, plaintext) {
      await options.host.invoke("ollie_keychain_set", { secretRef, plaintext });
    },

    async deleteKeychainSecret(secretRef) {
      await options.host.invoke("ollie_keychain_delete", { secretRef });
    },

    async updateTrayStatus(status: TrayStatusPayload) {
      await options.host.invoke("ollie_update_tray", { status });
    },

    async notifyApprovalRequired(
      notification: DesktopApprovalNotification,
      onAction?: (decision: "allowed" | "denied") => void,
    ) {
      const decision = await options.host.invoke<"allowed" | "denied" | null>(
        "ollie_notify_approval",
        { notification },
      );
      if (decision && onAction) {
        onAction(decision);
      }
    },
  };
}

/**
 * Queries the Tauri v2 Rust host for the managed `ollied` Sidecar profile and binds
 * `DesktopBridge` onto `globalThis.window.__OLLIE_DESKTOP__` for the shared `@ollie/web` UI.
 */
export async function bootstrapTauriDesktopBridge(
  host: TauriHostInvoker,
): Promise<DesktopBridge> {
  const info = await host.invoke<{
    platform: DesktopBridge["platform"];
    port: number;
    token?: string;
  }>("ollie_get_sidecar_profile");

  const bridge = createTauriDesktopBridge({
    platform: info.platform,
    sidecarPort: info.port,
    ...(info.token ? { sidecarToken: info.token } : {}),
    host,
  });

  if (typeof globalThis !== "undefined" && "window" in globalThis) {
    const win = (globalThis as unknown as { window?: { __OLLIE_DESKTOP__?: DesktopBridge } }).window;
    if (win) {
      win.__OLLIE_DESKTOP__ = bridge;
    }
  }

  return bridge;
}

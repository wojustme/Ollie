import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type {
  DaemonConnectionProfile,
  DesktopApprovalNotification,
  DesktopBridge,
  ExternalEditorId,
  TrayStatusPayload,
} from "@ollie/contracts";
import { App } from "./App.tsx";
import "./styles.css";

interface GlobalTauriHost {
  core?: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
}

function resolveEditorCmd(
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
      if (platform === "macos") return { program: "open", args: ["-a", "Terminal", worktreePath] };
      if (platform === "windows") return { program: "wt.exe", args: ["-d", worktreePath] };
      return { program: "x-terminal-emulator", args: ["--working-directory", worktreePath] };
  }
}

async function maybeBootstrapTauriBridge(): Promise<void> {
  if (typeof window === "undefined" || window.__OLLIE_DESKTOP__) return;
  const tauri = (window as unknown as { __TAURI__?: GlobalTauriHost }).__TAURI__;
  const invoke = tauri?.core?.invoke;
  if (!invoke) return;

  try {
    const info = await invoke<{
      platform: DesktopBridge["platform"];
      port: number;
      token?: string;
    }>("ollie_get_sidecar_profile");

    let activeProfile: DaemonConnectionProfile = {
      profileId: "local-sidecar",
      label: "Local Ollie Sidecar",
      mode: "local_sidecar",
      httpBaseUrl: `http://127.0.0.1:${info.port}`,
      wsRpcUrl: `ws://127.0.0.1:${info.port}/v2/rpc`,
      ...(info.token ? { authTokenRef: info.token } : {}),
    };

    window.__OLLIE_DESKTOP__ = {
      shellKind: "tauri-v2",
      platform: info.platform,
      async getActiveProfile() {
        return activeProfile;
      },
      async switchProfile(profile) {
        activeProfile = profile;
        await invoke("ollie_set_active_profile", { profile });
      },
      async pickLocalDirectory(initialPath) {
        return invoke<string | null>("ollie_pick_directory", {
          initialPath: initialPath ?? null,
        });
      },
      async openInExternalEditor(worktreePath, editor) {
        const spec = resolveEditorCmd(editor, worktreePath, info.platform);
        await invoke("ollie_spawn_detached", spec);
      },
      async setKeychainSecret(secretRef, plaintext) {
        await invoke("ollie_keychain_set", { secretRef, plaintext });
      },
      async deleteKeychainSecret(secretRef) {
        await invoke("ollie_keychain_delete", { secretRef });
      },
      async updateTrayStatus(status: TrayStatusPayload) {
        await invoke("ollie_update_tray", { status });
      },
      async notifyApprovalRequired(
        notification: DesktopApprovalNotification,
        onAction?: (decision: "allowed" | "denied") => void,
      ) {
        const decision = await invoke<"allowed" | "denied" | null>(
          "ollie_notify_approval",
          { notification },
        );
        if (decision && onAction) onAction(decision);
      },
    };
  } catch (err) {
    console.error("Failed to bootstrap Tauri DesktopBridge:", err);
  }
}

async function mountApp() {
  await maybeBootstrapTauriBridge();
  const rootEl = document.getElementById("root");
  if (rootEl) {
    createRoot(rootEl).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  }
}

void mountApp();

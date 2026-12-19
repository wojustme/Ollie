/**
 * `@ollie/web` 浏览器 / Tauri v2 桌面端 React 19 挂载入口。
 *
 * 启动顺序：
 * 1. 先执行 `maybeBootstrapTauriBridge()`：若检测到 Tauri v2 宿主（`window.__TAURI__.core.invoke`），
 *    立即向 Rust 壳查询当前实例分配的本地回环 Sidecar 端口与一次性 Bearer Token，
 *    组装并挂载 `window.__OLLIE_DESKTOP__` 桥接对象；
 * 2. 随后再挂载 `<App />`，确保首屏 `useOllieConnection` 首次初始化即可命中桌面 Sidecar 配置。
 */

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

/** Tauri v2 注入到 WebView 全局上下文的最小 `invoke` 接口定义。 */
interface GlobalTauriHost {
  core?: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
}

/**
 * 将平台无关的 `ExternalEditorId` 解析为各操作系统对应的外部编辑器/终端启动参数。
 * 实际进程拉起受 Rust 侧白名单校验保护（`ollie_spawn_detached`）。
 */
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

/**
 * 在 Tauri v2 WebView 中自动初始化 `window.__OLLIE_DESKTOP__` 原生桥接实现。
 * 纯浏览器访问时 `window.__TAURI__` 不存在，函数直接安静返回。
 */
async function maybeBootstrapTauriBridge(): Promise<void> {
  if (typeof window === "undefined" || window.__OLLIE_DESKTOP__) return;
  const tauri = (window as unknown as { __TAURI__?: GlobalTauriHost }).__TAURI__;
  const invoke = tauri?.core?.invoke;
  if (!invoke) return;

  try {
    // 获取 Rust 宿主为本地 Sidecar 守护进程分配的随机回环端口与每实例鉴权 Token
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

/** 引导桌面桥并挂载 React 根节点。 */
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

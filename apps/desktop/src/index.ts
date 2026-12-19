/**
 * @fileoverview Tauri v2 桌面端宿主桥接适配器（`@ollie/desktop`）。
 *
 * 架构职责：
 * - 将 `@ollie/contracts` 定义的 `DesktopBridge` 契约绑定到 Tauri v2 Rust 宿主命令（`ollie_*`）；
 * - 封装本地 Sidecar 连接档案、跨平台外部 IDE/终端启动参数解析、原生目录选择、
 *   操作系统 Keychain 密钥存取、托盘状态更新以及桌面审批通知回调；
 * - 通过 `bootstrapTauriDesktopBridge()` 将桥接实例挂载到 `window.__OLLIE_DESKTOP__`，
 *   供 `@ollie/web` 在桌面壳内无感复用同一套前端工作台代码。
 */
import type {
  DaemonConnectionProfile,
  DesktopApprovalNotification,
  DesktopBridge,
  ExternalEditorId,
  TrayStatusPayload,
} from "@ollie/contracts";

/**
 * 解析在用户偏好的外部 IDE 或系统终端中打开指定 `git worktree` 目录的具体可执行命令与参数。
 *
 * 注意：返回的可执行文件名必须与 Rust 宿主侧 `ALLOWED_EXTERNAL_PROGRAMS` 白名单一致，
 * 防止前端侧任意拼接命令绕过桌面端安全边界。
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

/**
 * Tauri v2 IPC 调用器最小抽象接口（生产环境传入 `@tauri-apps/api/core` 的 `invoke`，
 * 单元测试中可直接注入内存桩，避免强耦合 WebView 运行时）。
 */
export interface TauriHostInvoker {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

/**
 * 创建 Tauri v2 `DesktopBridge` 适配器实例。
 *
 * 默认初始化为指向本机动态环回端口的 `local-sidecar` 档案（携带单实例随机 Bearer Token），
 * 同时支持在运行时通过 `switchProfile()` 切换到远程团队 `ollied` 节点并通知 Rust 宿主持久化内存态。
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

  const inFlightApprovals = new Set<string>();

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
      if (inFlightApprovals.has(notification.approvalId)) {
        return;
      }
      inFlightApprovals.add(notification.approvalId);
      try {
        const decision = await options.host.invoke<"allowed" | "denied" | null>(
          "ollie_notify_approval",
          { notification },
        );
        if ((decision === "allowed" || decision === "denied") && onAction) {
          onAction(decision);
        }
      } finally {
        inFlightApprovals.delete(notification.approvalId);
      }
    },
  };
}

/**
 * 向 Tauri v2 Rust 宿主查询当前受管 `ollied` Sidecar 的动态端口、平台与 Bearer Token，
 * 构建 `DesktopBridge` 并注入 `globalThis.window.__OLLIE_DESKTOP__` 供 `@ollie/web` 启动时接管。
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

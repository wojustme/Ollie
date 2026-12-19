/**
 * @fileoverview Tauri v2 桌面端宿主桥接适配器（`@ollie/desktop`）。
 *
 * 架构职责：
 * - 将 `@ollie/contracts` 定义的 `DesktopBridge` 契约绑定到 Tauri v2 Rust 宿主命令（`ollie_*`）；
 * - 封装本地 Sidecar（或附着已有本地守护进程）与远程连接档案切换、外部 IDE/终端精确行号跳转、
 *   原生目录选择、OS Keychain 密钥读写、BYOS 隔离登录终端唤起、Sidecar 日志读取、
 *   防休眠手动覆写及动态系统托盘状态同步；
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

function joinEditorTarget(worktreePath: string, filePath?: string): string {
  if (!filePath || !filePath.trim()) return worktreePath;
  const trimmed = filePath.trim();
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  const base = worktreePath.replace(/[\\/]+$/, "");
  return `${base}/${trimmed.replace(/^\/+/, "")}`;
}

/**
 * 解析在用户偏好的外部 IDE 或系统终端中打开指定 `git worktree` 目录（可选精确定位 `file:line`）的命令与参数。
 *
 * 注意：返回的可执行文件名必须与 Rust 宿主侧 `ALLOWED_EXTERNAL_PROGRAMS` 白名单一致。
 */
export function resolveExternalEditorCommand(
  editor: ExternalEditorId,
  worktreePath: string,
  platform: DesktopBridge["platform"],
  options?: { filePath?: string; line?: number },
): { program: string; args: string[] } {
  const targetFile = options?.filePath ? joinEditorTarget(worktreePath, options.filePath) : null;
  const gotoArg =
    targetFile && options?.line && options.line > 0
      ? `${targetFile}:${options.line}`
      : targetFile;

  switch (editor) {
    case "cursor":
      return gotoArg
        ? { program: "cursor", args: ["-g", gotoArg] }
        : { program: "cursor", args: [worktreePath] };
    case "vscode":
      return gotoArg
        ? { program: "code", args: ["-g", gotoArg] }
        : { program: "code", args: [worktreePath] };
    case "antigravity":
      return gotoArg
        ? { program: "agy", args: ["-g", gotoArg] }
        : { program: "agy", args: [worktreePath] };
    case "zed":
      return gotoArg
        ? { program: "zed", args: [gotoArg] }
        : { program: "zed", args: [worktreePath] };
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
 */
export function createTauriDesktopBridge(options: {
  platform: DesktopBridge["platform"];
  sidecarPort: number;
  sidecarToken?: string;
  attachedExisting?: boolean;
  host: TauriHostInvoker;
}): DesktopBridge {
  const localProfile: DaemonConnectionProfile = {
    profileId: "local-sidecar",
    label: options.attachedExisting ? "Local Ollie Daemon (Attached)" : "Local Ollie Sidecar",
    mode: "local_sidecar",
    httpBaseUrl: `http://127.0.0.1:${options.sidecarPort}`,
    wsRpcUrl: `ws://127.0.0.1:${options.sidecarPort}/v2/rpc`,
    ...(options.sidecarToken ? { authTokenRef: options.sidecarToken } : {}),
  };

  let activeProfile: DaemonConnectionProfile = localProfile;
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

    async listProfiles() {
      const saved = await options.host.invoke<DaemonConnectionProfile[]>("ollie_list_profiles");
      const filtered = (saved ?? []).filter((p) => p.profileId !== localProfile.profileId);
      return [localProfile, ...filtered];
    },

    async saveProfile(profile) {
      await options.host.invoke("ollie_save_profile", { profile });
    },

    async deleteProfile(profileId) {
      await options.host.invoke("ollie_delete_profile", { profileId });
    },

    async pickLocalDirectory(initialPath) {
      return options.host.invoke<string | null>("ollie_pick_directory", {
        initialPath: initialPath ?? null,
      });
    },

    async openInExternalEditor(worktreePath, editor, editorOptions) {
      const spec = resolveExternalEditorCommand(
        editor,
        worktreePath,
        options.platform,
        editorOptions,
      );
      await options.host.invoke("ollie_spawn_detached", spec);
    },

    async setKeychainSecret(secretRef, plaintext) {
      await options.host.invoke("ollie_keychain_set", { secretRef, plaintext });
    },

    async getKeychainSecret(secretRef) {
      return options.host.invoke<string | null>("ollie_keychain_get", { secretRef });
    },

    async deleteKeychainSecret(secretRef) {
      await options.host.invoke("ollie_keychain_delete", { secretRef });
    },

    async launchAccountLogin(loginOptions) {
      await options.host.invoke("ollie_launch_account_login", {
        agentId: loginOptions.agentId,
        isolatedHomePath: loginOptions.isolatedHomePath,
      });
    },

    async getSidecarLogs() {
      return options.host.invoke<string[]>("ollie_get_sidecar_logs");
    },

    async setKeepAwakeOverride(enabled) {
      await options.host.invoke("ollie_set_keep_awake_override", { enabled });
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
 * 向 Tauri v2 Rust 宿主查询当前本地 `ollied`（附着或受管 Sidecar）的端口、平台与 Token，
 * 构建 `DesktopBridge` 并注入 `globalThis.window.__OLLIE_DESKTOP__` 供 `@ollie/web` 启动时接管。
 */
export async function bootstrapTauriDesktopBridge(
  host: TauriHostInvoker,
): Promise<DesktopBridge> {
  const info = await host.invoke<{
    platform: DesktopBridge["platform"];
    port: number;
    token?: string;
    attachedExisting?: boolean;
  }>("ollie_get_sidecar_profile");

  const bridge = createTauriDesktopBridge({
    platform: info.platform,
    sidecarPort: info.port,
    ...(info.token ? { sidecarToken: info.token } : {}),
    ...(info.attachedExisting !== undefined ? { attachedExisting: info.attachedExisting } : {}),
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

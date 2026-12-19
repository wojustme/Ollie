/**
 * @fileoverview Tauri v2 桌面端渐进增强桥接契约（`DesktopBridge`）。
 *
 * 架构定位（参见 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md`）：
 * - 仅在 Tauri v2 桌面壳运行时由宿主注入 `window.__OLLIE_DESKTOP__`。
 * - `apps/web` 通过特性检测决定是否开启原生目录选择器、系统托盘徽标、防休眠断言、
 *   OS Keychain 密钥托管、原生审批通知与外部 IDE 唤起；纯浏览器环境下自动优雅降级，
 *   实现一套 React UI 同时服务 Local Web、Team Web 与 Desktop。
 */

/** 桌面端受控白名单允许唤起的外部 IDE 或终端标识。 */
export type ExternalEditorId = "cursor" | "vscode" | "antigravity" | "zed" | "terminal";

/** 桌面端守护进程连接配置（支持在本地 Sidecar 与远程团队服务器之间自由切换 Profile）。 */
export interface DaemonConnectionProfile {
  profileId: string;
  label: string;
  mode: "local_sidecar" | "remote_server";
  httpBaseUrl: string;
  wsRpcUrl: string;
  authTokenRef?: string;
}

/** 同步给操作系统菜单栏/系统托盘的实时运行态摘要。 */
export interface TrayStatusPayload {
  runningTurns: number;
  pendingApprovals: number;
  connectedBots: number;
  totalEnabledBots: number;
  /** 当存在活跃运行轮次或在线 Bot 时，请求操作系统保持唤醒不中断后台执行。 */
  preventSleepActive: boolean;
  /** 可选：待审批项快捷摘要（用于系统托盘右键/下拉菜单快速审批）。 */
  pendingApprovalItems?: { approvalId: string; shortCode: string; label: string }[];
  /** 可选：用户手动防休眠覆写状态（`null` 表示跟随自动策略）。 */
  keepAwakeOverride?: boolean | null;
}

/** 桌面端原生权限审批弹窗通知载荷。 */
export interface DesktopApprovalNotification {
  approvalId: string;
  shortCode: string;
  threadTitle: string;
  agentName: string;
  toolName: string;
  targetSummary: string;
}

/**
 * Tauri v2 桌面宿主桥接接口契约。
 *
 * 所有方法均经由 Tauri IPC 命令路由至 Rust 宿主侧执行，绝不在前端直接触碰宿主机文件系统或密钥。
 */
export interface DesktopBridge {
  readonly shellKind: "tauri-v2";
  readonly platform: "macos" | "linux" | "windows";

  /** 获取当前激活的守护进程连接配置（默认指向本地随机端口 Tauri Sidecar `ollied`）。 */
  getActiveProfile(): Promise<DaemonConnectionProfile>;

  /** 切换当前连接配置（例如切往内网团队 `ollied` 服务器）。 */
  switchProfile(profile: DaemonConnectionProfile): Promise<void>;

  /** 列出已保存的所有守护进程连接配置。 */
  listProfiles?(): Promise<DaemonConnectionProfile[]>;

  /** 新增或更新一条守护进程连接配置。 */
  saveProfile?(profile: DaemonConnectionProfile): Promise<void>;

  /** 删除指定守护进程连接配置。 */
  deleteProfile?(profileId: string): Promise<void>;

  /** 唤起原生操作系统目录选择框，用于绑定本地 Git 项目根目录。 */
  pickLocalDirectory(initialPath?: string): Promise<string | null>;

  /** 在会话对应的 `git worktree` 或项目目录下唤起用户偏好的外部 IDE / 终端（可选定位到文件与行号）。 */
  openInExternalEditor(
    worktreePath: string,
    editor: ExternalEditorId,
    options?: { filePath?: string; line?: number },
  ): Promise<void>;

  /** 将敏感凭据（如 Bot AppSecret / 远程访问 Token）加密写入操作系统 Keychain / Secret Service。 */
  setKeychainSecret(secretRef: string, plaintext: string): Promise<void>;

  /** 从操作系统密钥链读取指定敏感凭据引用（不存在时返回 `null`）。 */
  getKeychainSecret?(secretRef: string): Promise<string | null>;

  /** 从操作系统密钥链删除指定敏感凭据引用。 */
  deleteKeychainSecret(secretRef: string): Promise<void>;

  /** 在隔离 HOME 目录中拉起外部终端执行 CLI 账号交互式登录。 */
  launchAccountLogin?(options: { agentId: string; isolatedHomePath: string }): Promise<void>;

  /** 读取本地 Sidecar `ollied` 近期诊断日志行。 */
  getSidecarLogs?(): Promise<string[]>;

  /** 手动覆写系统防休眠状态（`true` 强制保持唤醒、`false` 强制关闭、`null` 恢复自动）。 */
  setKeepAwakeOverride?(enabled: boolean | null): Promise<void>;

  /** 更新菜单栏/系统托盘角标及防休眠断言状态。 */
  updateTrayStatus(status: TrayStatusPayload): Promise<void>;

  /** 弹出带快捷操作的系统级权限审批通知横幅。 */
  notifyApprovalRequired(
    notification: DesktopApprovalNotification,
    onAction?: (decision: "allowed" | "denied") => void,
  ): Promise<void>;
}

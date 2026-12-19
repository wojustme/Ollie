/**
 * Isomorphic DesktopBridge contract injected only inside the Tauri v2 Desktop Shell.
 * `apps/web` checks for `window.__OLLIE_DESKTOP__` to progressively enhance the shared UI
 * with OS Tray, Keychain secrets, native notifications, and external IDE launching.
 */

export type ExternalEditorId = "cursor" | "vscode" | "antigravity" | "zed" | "terminal";

export interface DaemonConnectionProfile {
  profileId: string;
  label: string;
  mode: "local_sidecar" | "remote_server";
  httpBaseUrl: string;
  wsRpcUrl: string;
  authTokenRef?: string;
}

export interface TrayStatusPayload {
  runningTurns: number;
  pendingApprovals: number;
  connectedBots: number;
  totalEnabledBots: number;
  preventSleepActive: boolean;
}

export interface DesktopApprovalNotification {
  approvalId: string;
  shortCode: string;
  threadTitle: string;
  agentName: string;
  toolName: string;
  targetSummary: string;
}

export interface DesktopBridge {
  readonly shellKind: "tauri-v2";
  readonly platform: "macos" | "linux" | "windows";

  /** Returns active connection profile (defaults to local Tauri Sidecar `ollied`) */
  getActiveProfile(): Promise<DaemonConnectionProfile>;
  switchProfile(profile: DaemonConnectionProfile): Promise<void>;

  /** Opens a native OS folder picker to bind a local Git repository */
  pickLocalDirectory(initialPath?: string): Promise<string | null>;

  /** Launches the user's preferred external IDE or terminal directly in the thread's git worktree */
  openInExternalEditor(worktreePath: string, editor: ExternalEditorId): Promise<void>;

  /** Stores & retrieves sensitive Bot AppSecrets / API tokens in OS Keychain / Secret Service */
  setKeychainSecret(secretRef: string, plaintext: string): Promise<void>;
  deleteKeychainSecret(secretRef: string): Promise<void>;

  /** Updates menu-bar / system tray icon badge and prevent-sleep assertion */
  updateTrayStatus(status: TrayStatusPayload): Promise<void>;

  /** Fires an actionable OS notification banner for pending tool approvals */
  notifyApprovalRequired(
    notification: DesktopApprovalNotification,
    onAction?: (decision: "allowed" | "denied") => void,
  ): Promise<void>;
}

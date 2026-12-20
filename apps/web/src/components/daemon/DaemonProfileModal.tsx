/**
 * @file 守护进程 Profile 切换、OS Keychain 凭据管理、防休眠覆写与 Sidecar 日志弹窗。
 *
 * 能力：
 * - 在本地 Sidecar / 已有本机守护进程与远程团队 `ollied` 服务器之间一键切换 Profile；
 * - 桌面端将远程 Token 加密写入系统 Keychain，纯浏览器模式保存在当前标签页内存/会话；
 * - 桌面端支持手动调节系统防休眠策略（Auto / Force On / Force Off）并实时查看 Sidecar 环形诊断日志。
 */

import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import type { DaemonConnectionProfile, DesktopBridge } from "@ollie/contracts";
import {
  CheckIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "../icons/Icons.tsx";
import { useI18n } from "../../i18n/index.tsx";

export interface DaemonProfileModalProps {
  open: boolean;
  bridge: DesktopBridge | null;
  activeProfile: DaemonConnectionProfile | null;
  keepAwakeOverride: boolean | null;
  onClose(): void;
  onSwitchProfile(profile: DaemonConnectionProfile, token?: string | null): Promise<void>;
  onUpdateKeepAwake(enabled: boolean | null): Promise<void>;
}

export function DaemonProfileModal({
  open,
  bridge,
  activeProfile,
  keepAwakeOverride,
  onClose,
  onSwitchProfile,
  onUpdateKeepAwake,
}: DaemonProfileModalProps) {
  const { t } = useI18n();
  const headingId = useId();
  const [profiles, setProfiles] = useState<DaemonConnectionProfile[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [label, setLabel] = useState("");
  const [httpBaseUrl, setHttpBaseUrl] = useState("");
  const [remoteToken, setRemoteToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadProfilesAndLogs = async () => {
    if (bridge?.listProfiles) {
      const list = await bridge.listProfiles().catch(() => []);
      setProfiles(list);
    } else if (activeProfile) {
      setProfiles([activeProfile]);
    }
    if (bridge?.getSidecarLogs) {
      const recent = await bridge.getSidecarLogs().catch(() => []);
      setLogs(recent);
    }
  };

  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    void loadProfilesAndLogs();
  }, [open, bridge, activeProfile]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const handleSaveAndSwitch = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanHttp = httpBaseUrl.trim().replace(/\/+$/, "");
    const cleanLabel = label.trim() || cleanHttp;
    if (!cleanHttp) return;

    setBusy(true);
    setErrorMessage(null);
    try {
      const wsRpcUrl = `${cleanHttp.replace(/^http(s?):/i, "ws$1:")}/v2/rpc`;
      const profileId = `remote-${Date.now().toString(36)}`;
      const secretRef = remoteToken.trim() ? `profile:${profileId}:token` : undefined;
      if (secretRef && bridge) {
        await bridge.setKeychainSecret(secretRef, remoteToken.trim());
      }
      const nextProfile: DaemonConnectionProfile = {
        profileId,
        label: cleanLabel,
        mode: "remote_server",
        httpBaseUrl: cleanHttp,
        wsRpcUrl,
        ...(secretRef ? { authTokenRef: secretRef } : {}),
      };
      if (bridge?.saveProfile) {
        await bridge.saveProfile(nextProfile);
      }
      await onSwitchProfile(nextProfile, remoteToken.trim() || null);
      setLabel("");
      setHttpBaseUrl("");
      setRemoteToken("");
      setShowAddForm(false);
      await loadProfilesAndLogs();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (profile: DaemonConnectionProfile) => {
    setBusy(true);
    setErrorMessage(null);
    try {
      if (profile.authTokenRef && bridge) {
        await bridge.deleteKeychainSecret(profile.authTokenRef);
      }
      if (bridge?.deleteProfile) {
        await bridge.deleteProfile(profile.profileId);
      }
      await loadProfilesAndLogs();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="project-modal daemon-profile-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <header className="directory-dialog-heading">
          <div>
            <span className="directory-dialog-eyebrow">{t("daemon.eyebrow")}</span>
            <h2 id={headingId}>{t("daemon.title")}</h2>
          </div>
          <button
            type="button"
            className="directory-dialog-close"
            aria-label={t("daemon.close")}
            disabled={busy}
            onClick={onClose}
          >
            <XIcon size={17} />
          </button>
        </header>

        <div className="project-modal-body">
          {/* 桌面端防休眠策略控制 */}
          {bridge && (
            <div className="profile-awake-bar">
              <div>
                <strong>{t("daemon.keepAwake")}</strong>
                <p className="profile-sub-hint">
                  {t("daemon.keepAwakeDesc")}
                </p>
              </div>
              <div className="profile-awake-pills" role="group" aria-label={t("daemon.keepAwakeAria")}>
                {(
                  [
                    { label: t("common.auto"), val: null },
                    { label: t("daemon.keepAwakeForceOn"), val: true },
                    { label: t("common.off"), val: false },
                  ] as const
                ).map((opt) => (
                  <button
                    key={String(opt.val)}
                    type="button"
                    className={`diff-scope-pill${keepAwakeOverride === opt.val ? " active" : ""}`}
                    onClick={() => void onUpdateKeepAwake(opt.val)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Profile 列表 */}
          <div className="accounts-toolbar">
            <strong>{t("daemon.savedEndpoints", { count: profiles.length })}</strong>
            <div className="accounts-toolbar-actions">
              {bridge?.getSidecarLogs && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setShowLogs((v) => !v);
                    void loadProfilesAndLogs();
                  }}
                >
                  <TerminalIcon size={13} />
                  <span>{showLogs ? t("daemon.hideLogs") : t("daemon.sidecarLogs")}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowAddForm((v) => !v)}
              >
                <PlusIcon size={13} />
                <span>{showAddForm ? t("daemon.hideForm") : t("daemon.addRemote")}</span>
              </button>
            </div>
          </div>

          {showAddForm && (
            <form className="accounts-register-card" onSubmit={(e) => void handleSaveAndSwitch(e)}>
              <div className="project-settings-grid">
                <label className="project-config-field">
                  <span className="project-config-label">{t("daemon.profileLabel")}</span>
                  <input
                    type="text"
                    className="project-config-input"
                    placeholder={t("daemon.profileLabelPlaceholder")}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </label>
                <label className="project-config-field">
                  <span className="project-config-label">{t("daemon.httpUrl")}</span>
                  <input
                    type="text"
                    className="project-config-input project-settings-mono"
                    placeholder="http://10.0.0.12:3410"
                    value={httpBaseUrl}
                    onChange={(e) => setHttpBaseUrl(e.target.value)}
                  />
                </label>
              </div>
              <label className="project-config-field">
                <span className="project-config-label">
                  {bridge ? t("daemon.bearerTokenKeychain") : t("daemon.bearerTokenSession")}
                </span>
                <input
                  type="password"
                  className="project-config-input project-settings-mono"
                  placeholder={t("daemon.tokenPlaceholder")}
                  value={remoteToken}
                  onChange={(e) => setRemoteToken(e.target.value)}
                />
              </label>
              <div className="accounts-register-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowAddForm(false)}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busy || !httpBaseUrl.trim()}
                >
                  {busy ? t("daemon.connecting") : t("daemon.saveConnect")}
                </button>
              </div>
            </form>
          )}

          <div className="accounts-list">
            {profiles.map((prof) => {
              const isActive = activeProfile?.profileId === prof.profileId;
              const modeLabel =
                prof.mode === "local_sidecar"
                  ? t("daemon.modeLocalSidecar")
                  : t("daemon.modeRemoteServer");
              return (
                <div key={prof.profileId} className="account-card">
                  <div className="account-card-main">
                    <div className="account-card-title-row">
                      <strong>{prof.label}</strong>
                      <span className={`account-status-badge tone-${isActive ? "success" : "muted"}`}>
                        <i />
                        {isActive ? t("daemon.active") : modeLabel}
                      </span>
                    </div>
                    <div className="account-home-strip">
                      <span>RPC</span>
                      <code>{prof.wsRpcUrl}</code>
                    </div>
                  </div>
                  <div className="account-card-actions">
                    {!isActive && (
                      <button
                        type="button"
                        className="btn btn-secondary account-action-btn"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void onSwitchProfile(prof)
                            .catch((err) =>
                              setErrorMessage(err instanceof Error ? err.message : String(err)),
                            )
                            .finally(() => setBusy(false));
                        }}
                      >
                        <CheckIcon size={12} />
                        <span>{t("daemon.connect")}</span>
                      </button>
                    )}
                    {prof.mode !== "local_sidecar" && (
                      <button
                        type="button"
                        className="btn btn-icon account-delete-icon-btn"
                        disabled={busy}
                        title={t("daemon.deleteTitle", { label: prof.label })}
                        onClick={() => void handleDelete(prof)}
                      >
                        <Trash2Icon size={13} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {showLogs && (
            <div className="sidecar-logs-box">
              <div className="sidecar-logs-head">
                <span>{t("daemon.logsTitle", { count: logs.length })}</span>
                <button
                  type="button"
                  className="btn btn-secondary diff-file-btn"
                  onClick={() => void loadProfilesAndLogs()}
                >
                  <RefreshCwIcon size={11} />
                  <span>{t("common.refresh")}</span>
                </button>
              </div>
              <pre className="sidecar-logs-pre">
                {logs.length > 0 ? logs.join("\n") : t("daemon.noLogs")}
              </pre>
            </div>
          )}

          {errorMessage && (
            <div className="directory-error" role="alert">
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        <footer className="directory-dialog-footer">
          <span className="accounts-footer-hint">
            {t("daemon.footerHint")}
          </span>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t("common.done")}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}

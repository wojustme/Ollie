import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Battery,
  BatteryCharging,
  Check,
  Clock,
  Copy,
  KeyRound,
  Network,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import { useI18n } from "../../i18n";
import * as cmd from "../../ipc/commands";
import { pushToast, useStoreSelector } from "../../ipc/store";
import type {
  DeviceCapabilities,
  DeviceScope,
  PendingPairingRequest,
  RemoteControlStatus,
} from "../../ipc/types";
import { encodeQrCode, qrMatrixToSvgPath } from "../../utils/qrcode";
import "./remote-control.css";

const DEFAULT_SCOPE: DeviceScope = {
  allLocalProjects: true,
  allOnlineSshProjects: true,
  projectIds: [],
  excludedProjectIds: [],
  allowDirectChats: true,
};

const DEFAULT_CAPABILITIES: DeviceCapabilities = {
  read: true,
  send: true,
  approveOnce: true,
  elevatePermissions: true,
  answer: true,
  control: true,
  manageThreads: true,
  workspaceActions: true,
  uploadAttachments: true,
};

function remainingSeconds(expiresAtIso: string, nowMs: number): number {
  return Math.max(0, Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000));
}

function formatCountdown(diffSec: number): string {
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  return `${min}:${sec.toString().padStart(2, "0")}`;
}

interface InlineSwitchProps {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (checked: boolean) => void;
}

const InlineSwitch: React.FC<InlineSwitchProps> = ({
  checked,
  disabled = false,
  ariaLabel,
  onChange,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    disabled={disabled}
    className={`ui-switch${checked ? " checked" : ""}`}
    onClick={() => !disabled && onChange(!checked)}
  >
    <span className="ui-switch-thumb" />
  </button>
);

export const RemoteControlSection: React.FC = () => {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const projects = useStoreSelector((s) => s.projects);

  const [status, setStatus] = useState<RemoteControlStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmScope, setConfirmScope] = useState<DeviceScope>(DEFAULT_SCOPE);
  const [confirmCaps, setConfirmCaps] = useState<DeviceCapabilities>(DEFAULT_CAPABILITIES);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const pollErrorShownRef = useRef(false);

  const loadStatus = useCallback(async (manual = false) => {
    const seq = ++seqRef.current;
    if (manual) setRefreshing(true);
    try {
      const next = await cmd.getRemoteControlStatus();
      if (!mountedRef.current || seq !== seqRef.current) return;
      pollErrorShownRef.current = false;
      setStatus(next);
    } catch (err) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (manual || !pollErrorShownRef.current) {
        pollErrorShownRef.current = true;
        pushToast(String(err), "error");
      }
    } finally {
      if (manual && mountedRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (timer !== null || document.hidden) return;
      void loadStatus();
      timer = window.setInterval(() => {
        if (!document.hidden) void loadStatus();
      }, 3000);
    };
    const onVisibilityChange = () => {
      if (document.hidden) stop();
      else start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mountedRef.current = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadStatus]);

  useEffect(() => {
    if (!status?.activeInvite) return;
    let tick: number | null = null;
    const stop = () => {
      if (tick !== null) {
        window.clearInterval(tick);
        tick = null;
      }
    };
    const start = () => {
      if (tick !== null || document.hidden) return;
      setNowMs(Date.now());
      tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    };
    const onVisibilityChange = () => {
      if (document.hidden) stop();
      else start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [status?.activeInvite?.inviteId]);

  const inviteQr = useMemo(() => {
    const uri = status?.activeInvite?.qrUri;
    if (!uri) return null;
    try {
      const matrix = encodeQrCode(uri);
      return { size: matrix.size, path: qrMatrixToSvgPath(matrix) };
    } catch {
      return null;
    }
  }, [status?.activeInvite?.qrUri]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch {
      pushToast(isZh ? "复制失败" : "Copy failed", "warn");
    }
  };

  const toggleEnabled = async (enabled: boolean) => {
    const seq = ++seqRef.current;
    setBusy(true);
    try {
      const next = await cmd.setRemoteControlEnabled(enabled);
      if (mountedRef.current && seq === seqRef.current) {
        pollErrorShownRef.current = false;
        setStatus(next);
      }
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const updatePolicy = async (patch: Partial<RemoteControlStatus["settings"]>) => {
    if (!status) return;
    const seq = ++seqRef.current;
    setBusy(true);
    try {
      const next = await cmd.updateRemoteControlSettings({
        ...status.settings,
        ...patch,
      });
      if (mountedRef.current && seq === seqRef.current) {
        pollErrorShownRef.current = false;
        setStatus(next);
      }
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const createInvite = async () => {
    ++seqRef.current;
    setBusy(true);
    try {
      await cmd.createRemotePairingInvite();
      await loadStatus();
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const cancelInvite = async () => {
    ++seqRef.current;
    setBusy(true);
    try {
      await cmd.cancelRemotePairingInvite();
      await loadStatus();
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleConfirmPairing = async (req: PendingPairingRequest) => {
    ++seqRef.current;
    setBusy(true);
    try {
      await cmd.confirmRemotePairing(req.requestId, confirmScope, confirmCaps);
      if (mountedRef.current) {
        pushToast(
          isZh
            ? `已绑定手机「${req.displayName}」`
            : `Paired mobile device "${req.displayName}"`,
          "info"
        );
      }
      await loadStatus();
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRejectPairing = async (requestId: string) => {
    ++seqRef.current;
    setBusy(true);
    try {
      await cmd.rejectRemotePairing(requestId);
      await loadStatus();
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRevoke = async (deviceId: string, name: string) => {
    ++seqRef.current;
    setBusy(true);
    try {
      await cmd.revokeRemoteDevice(deviceId);
      if (mountedRef.current) {
        pushToast(
          isZh ? `已撤销「${name}」的局域网访问权限` : `Revoked "${name}"`,
          "info"
        );
      }
      await loadStatus();
    } catch (err) {
      if (mountedRef.current) pushToast(String(err), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleExcludedProject = (projectId: string) => {
    setConfirmScope((prev) => {
      const excluded = prev.excludedProjectIds.includes(projectId)
        ? prev.excludedProjectIds.filter((id) => id !== projectId)
        : [...prev.excludedProjectIds, projectId];
      return { ...prev, excludedProjectIds: excluded };
    });
  };

  const primaryEndpoint = status?.lanEndpoints[0] ?? null;
  const extraEndpointCount = Math.max(0, (status?.lanEndpoints.length ?? 0) - 1);
  const inviteSecLeft = status?.activeInvite
    ? remainingSeconds(status.activeInvite.expiresAt, nowMs)
    : 0;

  return (
    <div className="sw-section-scroll rc-section">
      <div className="sw-section-inner rc-section-inner">
        {/* Page Header */}
        <div className="sw-section-header rc-section-header">
          <div className="sw-section-titles rc-section-titles">
            <h2 className="sw-section-title">
              {isZh ? "手机局域网远程控制" : "Mobile LAN Remote Control"}
            </h2>
            <p className="sw-section-subtitle">
              {isZh
                ? "在同一 Wi-Fi 下通过 Noise IK 端到端加密直连 iOS / Android Ollie Mobile（零自签证书）。"
                : "Connect iOS / Android Ollie Mobile over LAN via Noise IK E2EE (no self-signed certs)."}
            </p>
          </div>
          <div className="rc-header-actions">
            <span className={`rc-live-pill${status?.listening ? " active" : ""}`}>
              <span className="rc-live-dot" aria-hidden="true" />
              <span>
                {status?.listening
                  ? isZh
                    ? "局域网监听中"
                    : "LAN Listening"
                  : isZh
                    ? "未开启"
                    : "Offline"}
              </span>
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void loadStatus(true)}
              disabled={busy || refreshing}
            >
              <RefreshCw size={13} className={refreshing ? "rc-spin" : undefined} />
              <span>{isZh ? "刷新" : "Refresh"}</span>
            </button>
          </div>
        </div>

        {/* Card 1: LAN Listener & Power Policy */}
        <section className="sw-card">
          <div className="sw-card-head">
            <div className="sw-card-head-left">
              <div className="sw-card-icon">
                <Wifi size={15} />
              </div>
              <div className="sw-card-titles">
                <h3 className="sw-card-title">
                  {isZh ? "局域网接入与电源保活" : "LAN Access & Keep-Awake"}
                </h3>
                <p className="sw-card-desc">
                  {isZh
                    ? "开启后关闭主窗口将驻留系统托盘，确保手机随时可查看进度与审批。"
                    : "Closing the main window minimizes to tray while mobile remote control is active."}
                </p>
              </div>
            </div>
            <div className="rc-card-head-control">
              <InlineSwitch
                checked={Boolean(status?.enabled)}
                disabled={busy || !status}
                onChange={(checked) => void toggleEnabled(checked)}
                ariaLabel={isZh ? "开启局域网手机连入" : "Enable LAN Mobile Access"}
              />
            </div>
          </div>

          <div className="sw-card-body">
            {status && (
              <div className="rc-host-strip">
                <div className="rc-host-metric">
                  <span className="rc-host-metric-label">
                    <KeyRound size={12} />
                    <span>{isZh ? "本机公钥指纹" : "Host Fingerprint"}</span>
                  </span>
                  <div className="rc-host-metric-val">
                    <span className="rc-host-metric-code" title={status.host.fingerprint}>
                      {status.host.fingerprint}
                    </span>
                    <button
                      type="button"
                      className={`rc-inline-copy${copiedKey === "pubkey" ? " copied" : ""}`}
                      title={isZh ? "复制本机公钥 (hostPubkeyB64)" : "Copy host public key"}
                      aria-label={isZh ? "复制本机公钥" : "Copy host public key"}
                      onClick={() => void copyText("pubkey", status.host.hostPubkeyB64)}
                    >
                      {copiedKey === "pubkey" ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </div>
                </div>

                <div className="rc-host-metric">
                  <span className="rc-host-metric-label">
                    <Network size={12} />
                    <span>{isZh ? "局域网监听端点" : "LAN Endpoint"}</span>
                  </span>
                  <div className="rc-host-metric-val">
                    {primaryEndpoint ? (
                      <>
                        <span
                          className="rc-host-metric-code"
                          title={status.lanEndpoints.join(", ")}
                        >
                          {primaryEndpoint}
                        </span>
                        {extraEndpointCount > 0 && (
                          <span
                            className="rc-badge"
                            title={status.lanEndpoints.join("\n")}
                          >
                            +{extraEndpointCount}
                          </span>
                        )}
                        <button
                          type="button"
                          className={`rc-inline-copy${copiedKey === "ep" ? " copied" : ""}`}
                          title={isZh ? "复制端点地址" : "Copy endpoint"}
                          aria-label={isZh ? "复制端点地址" : "Copy endpoint"}
                          onClick={() => void copyText("ep", primaryEndpoint)}
                        >
                          {copiedKey === "ep" ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </>
                    ) : (
                      <span className="rc-host-metric-placeholder">
                        {isZh ? "开启后自动绑定" : "Auto-bound when enabled"}
                      </span>
                    )}
                  </div>
                </div>

                <div className="rc-host-metric rc-host-metric-status">
                  <span className="rc-host-metric-label">
                    <Radio size={12} />
                    <span>{isZh ? "局域网发现" : "LAN Discovery"}</span>
                  </span>
                  <div className="rc-host-metric-val">
                    <span className={`rc-badge${status.mdnsActive ? " ok" : ""}`}>
                      {status.mdnsActive
                        ? isZh
                          ? "_ollie._tcp 广播中"
                          : "_ollie._tcp active"
                        : isZh
                          ? "未广播"
                          : "Idle"}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {status && (
              <>
                <div className="sw-row-divider" />

                <div className="sw-setting-row rc-toggle-row">
                  <div className="sw-setting-copy">
                    <span className="sw-setting-label">
                      {isZh
                        ? "外接电源期间阻止电脑空闲休眠"
                        : "Keep awake on AC power while remote control is enabled"}
                    </span>
                    <span className="sw-setting-desc">
                      {isZh
                        ? "连接电源适配器时保持网络唤醒，防止长时间未操作导致手机断连。"
                        : "Prevent idle sleep while plugged into AC power so mobile sessions stay reachable."}
                    </span>
                  </div>
                  <InlineSwitch
                    checked={status.settings.keepAwakeOnAc}
                    disabled={busy}
                    onChange={(checked) => void updatePolicy({ keepAwakeOnAc: checked })}
                    ariaLabel={isZh ? "外接电源防空闲休眠" : "Keep awake on AC"}
                  />
                </div>

                <div className="sw-row-divider" />

                <div className="sw-setting-row rc-toggle-row">
                  <div className="sw-setting-copy">
                    <span className="sw-setting-label">
                      {isZh
                        ? "电池供电时仅在任务或待审批期间防休眠"
                        : "On battery, keep awake only while busy or awaiting approval"}
                    </span>
                    <span className="sw-setting-desc">
                      {isZh
                        ? "避免拔电合盖后耗干电量；仅当有运行中回合或待你确认的审批/提问时保活。"
                        : "Conserve battery when idle; only inhibit sleep while turns run or gates are pending."}
                    </span>
                    <span className={`rc-power-pill${status.keepAwakeActive ? " awake" : ""}`}>
                      {status.onBattery ? (
                        <Battery size={12} />
                      ) : (
                        <BatteryCharging size={12} />
                      )}
                      <span>
                        {status.onBattery
                          ? isZh
                            ? "当前：电池供电"
                            : "Power: Battery"
                          : isZh
                            ? "当前：外接电源 (AC)"
                            : "Power: AC"}
                        {" · "}
                        {status.keepAwakeActive
                          ? isZh
                            ? "防休眠生效中"
                            : "Keep-awake active"
                          : isZh
                            ? "允许空闲休眠"
                            : "Idle sleep allowed"}
                      </span>
                    </span>
                  </div>
                  <InlineSwitch
                    checked={status.settings.keepAwakeOnBatteryWhenBusy}
                    disabled={busy}
                    onChange={(checked) =>
                      void updatePolicy({ keepAwakeOnBatteryWhenBusy: checked })
                    }
                    ariaLabel={isZh ? "电池忙碌防休眠" : "Keep awake on battery when busy"}
                  />
                </div>
              </>
            )}
          </div>
        </section>

        {/* Card 2: Pairing Invite & Incoming Requests */}
        {status?.listening && (
          <section className="sw-card">
            <div className="sw-card-head">
              <div className="sw-card-head-left">
                <div className="sw-card-icon">
                  <QrCode size={15} />
                </div>
                <div className="sw-card-titles">
                  <h3 className="sw-card-title">
                    {isZh ? "添加新手机" : "Pair a New Mobile Device"}
                  </h3>
                  <p className="sw-card-desc">
                    {isZh
                      ? "支持二维码直扫，或在手机端“局域网发现”中输入 6 位动态配对码（2 分钟有效）。"
                      : "Scan the QR code or enter the 6-digit dynamic PIN from LAN Discovery (valid for 2 minutes)."}
                  </p>
                </div>
              </div>
              <div className="rc-card-head-control">
                {status.activeInvite ? (
                  <button
                    key="cancel-invite"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void cancelInvite()}
                    disabled={busy}
                  >
                    <X size={13} />
                    <span>{isZh ? "取消邀请" : "Cancel"}</span>
                  </button>
                ) : (
                  <button
                    key="create-invite"
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void createInvite()}
                    disabled={busy}
                  >
                    <QrCode size={13} />
                    <span>{isZh ? "生成配对码" : "Generate Invite"}</span>
                  </button>
                )}
              </div>
            </div>

            {(status.activeInvite || status.pendingRequests.length > 0) && (
              <div className="sw-card-body">
                {status.activeInvite && (
                  <div className="rc-invite-stage">
                    <div className="rc-qr-frame">
                      <div className="rc-qr-box" aria-label={isZh ? "配对二维码" : "Pairing QR Code"}>
                        {inviteQr ? (
                          <svg
                            viewBox={`-4 -4 ${inviteQr.size + 8} ${inviteQr.size + 8}`}
                            role="img"
                            aria-label="Ollie Pairing QR"
                          >
                            <rect
                              x={-4}
                              y={-4}
                              width={inviteQr.size + 8}
                              height={inviteQr.size + 8}
                              fill="#ffffff"
                            />
                            <path d={inviteQr.path} fill="#000000" />
                          </svg>
                        ) : (
                          <QrCode size={64} color="#000000" />
                        )}
                      </div>
                      <span
                        className={`rc-qr-ttl${inviteSecLeft <= 30 ? " expiring" : ""}`}
                      >
                        <Clock size={11} />
                        <span>
                          {formatCountdown(inviteSecLeft)}
                          {isZh ? " 后过期" : " left"}
                        </span>
                      </span>
                    </div>

                    <div className="rc-invite-details">
                      <div className="rc-pin-label">
                        {isZh
                          ? "6 位动态配对码（手机局域网发现 / 手动 IP 填写）"
                          : "6-Digit Dynamic PIN (for LAN Discovery / Manual IP)"}
                      </div>
                      <div className="rc-pin-digits" aria-label={status.activeInvite.dynamicPin}>
                        {status.activeInvite.dynamicPin
                          .slice(0, 3)
                          .split("")
                          .map((ch, idx) => (
                            <span key={`a-${idx}`} className="rc-pin-tile">
                              {ch}
                            </span>
                          ))}
                        <span className="rc-pin-sep" aria-hidden="true">–</span>
                        {status.activeInvite.dynamicPin
                          .slice(3, 6)
                          .split("")
                          .map((ch, idx) => (
                            <span key={`b-${idx}`} className="rc-pin-tile">
                              {ch}
                            </span>
                          ))}
                      </div>

                      <div className="rc-invite-actions">
                        <button
                          type="button"
                          className={`btn btn-sm${copiedKey === "pin" ? " rc-btn-copied" : ""}`}
                          onClick={() => void copyText("pin", status.activeInvite!.dynamicPin)}
                        >
                          {copiedKey === "pin" ? <Check size={13} /> : <Copy size={13} />}
                          <span>
                            {copiedKey === "pin"
                              ? isZh
                                ? "已复制 6 位码"
                                : "PIN Copied"
                              : isZh
                                ? "复制 6 位码"
                                : "Copy PIN"}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm${copiedKey === "uri" ? " rc-btn-copied" : ""}`}
                          onClick={() => void copyText("uri", status.activeInvite!.qrUri)}
                        >
                          {copiedKey === "uri" ? <Check size={13} /> : <Copy size={13} />}
                          <span>
                            {copiedKey === "uri"
                              ? isZh
                                ? "已复制配对 URI"
                                : "URI Copied"
                              : isZh
                                ? "复制配对 URI"
                                : "Copy URI"}
                          </span>
                        </button>
                      </div>

                      <div className="rc-uri-preview" title={status.activeInvite.qrUri}>
                        <span className="rc-uri-preview-text">{status.activeInvite.qrUri}</span>
                      </div>
                    </div>
                  </div>
                )}

                {status.pendingRequests.map((req) => (
                  <div key={req.requestId} className="rc-pending-card">
                    <div className="rc-pending-head">
                      <div className="rc-pending-device">
                        <div className="rc-device-avatar online">
                          <Smartphone size={16} />
                        </div>
                        <div className="rc-device-copy">
                          <div className="rc-device-title">
                            <span>{req.displayName}</span>
                            <span className="rc-badge accent">{req.platform.toUpperCase()}</span>
                          </div>
                          <div className="rc-device-meta">
                            <span>{req.deviceFingerprint}</span>
                            <span>·</span>
                            <span>{req.peerAddr}</span>
                          </div>
                        </div>
                      </div>
                      <div className="rc-sas-box">
                        <span className="rc-sas-label">
                          {isZh ? "请确认手机核对码一致" : "Verify matching SAS code"}
                        </span>
                        <span className="rc-sas-code">
                          {req.sasCode.slice(0, 3)} {req.sasCode.slice(3)}
                        </span>
                      </div>
                    </div>

                    <div className="rc-scope-checks">
                      <label className={`rc-scope-chip${confirmScope.allLocalProjects ? " checked" : ""}`}>
                        <input
                          type="checkbox"
                          checked={confirmScope.allLocalProjects}
                          onChange={(e) =>
                            setConfirmScope((s) => ({ ...s, allLocalProjects: e.target.checked }))
                          }
                        />
                        <span>{isZh ? "全部本地项目" : "All local projects"}</span>
                      </label>
                      <label className={`rc-scope-chip${confirmScope.allOnlineSshProjects ? " checked" : ""}`}>
                        <input
                          type="checkbox"
                          checked={confirmScope.allOnlineSshProjects}
                          onChange={(e) =>
                            setConfirmScope((s) => ({
                              ...s,
                              allOnlineSshProjects: e.target.checked,
                            }))
                          }
                        />
                        <span>{isZh ? "桌面在线 SSH 项目" : "Connected SSH projects"}</span>
                      </label>
                      <label className={`rc-scope-chip${confirmScope.allowDirectChats ? " checked" : ""}`}>
                        <input
                          type="checkbox"
                          checked={confirmScope.allowDirectChats}
                          onChange={(e) =>
                            setConfirmScope((s) => ({ ...s, allowDirectChats: e.target.checked }))
                          }
                        />
                        <span>{isZh ? "无项目单聊" : "Direct chats"}</span>
                      </label>
                      <label className={`rc-scope-chip${confirmCaps.workspaceActions ? " checked" : ""}`}>
                        <input
                          type="checkbox"
                          checked={confirmCaps.workspaceActions}
                          onChange={(e) =>
                            setConfirmCaps((c) => ({ ...c, workspaceActions: e.target.checked }))
                          }
                        />
                        <span>
                          {isZh ? "允许合并 Worktree 与回滚" : "Worktree landing & recovery"}
                        </span>
                      </label>
                      <label className={`rc-scope-chip${confirmCaps.elevatePermissions ? " checked" : ""}`}>
                        <input
                          type="checkbox"
                          checked={confirmCaps.elevatePermissions}
                          onChange={(e) =>
                            setConfirmCaps((c) => ({ ...c, elevatePermissions: e.target.checked }))
                          }
                        />
                        <span>
                          {isZh ? "允许模式提权与持久授权" : "Mode elevation & persistent approvals"}
                        </span>
                      </label>
                    </div>

                    {projects.length > 0 && (
                      <div className="rc-project-pills">
                        {projects.map((p) => {
                          const included = !confirmScope.excludedProjectIds.includes(p.projectId);
                          return (
                            <button
                              key={p.projectId}
                              type="button"
                              className={`rc-project-pill${included ? " included" : ""}`}
                              onClick={() => toggleExcludedProject(p.projectId)}
                            >
                              <span>{included ? "✓" : "✕"}</span>
                              <span>{p.name}</span>
                              {p.ssh && <span className="rc-badge">SSH</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="rc-pending-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleConfirmPairing(req)}
                        disabled={busy}
                      >
                        <ShieldCheck size={14} />
                        <span>{isZh ? "核对一致，确认绑定" : "Confirm & Pair"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void handleRejectPairing(req.requestId)}
                        disabled={busy}
                      >
                        <span>{isZh ? "拒绝" : "Reject"}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Card 3: Paired Mobile Devices */}
        <section className="sw-card">
          <div className="sw-card-head">
            <div className="sw-card-head-left">
              <div className="sw-card-icon">
                <Smartphone size={15} />
              </div>
              <div className="sw-card-titles">
                <h3 className="sw-card-title">
                  {isZh ? "已配对手机设备" : "Paired Mobile Devices"}
                </h3>
                <p className="sw-card-desc">
                  {isZh
                    ? "撤销后立即断开连接并作废旧密钥，不影响桌面端正在运行的本地任务。"
                    : "Revoking immediately disconnects the device and invalidates its key without interrupting desktop tasks."}
                </p>
              </div>
            </div>
            <span className="rc-count-pill">{status?.devices.length ?? 0}</span>
          </div>

          <div className="sw-card-body">
            {status && status.devices.length === 0 ? (
              <div className="rc-empty-state">
                <div className="rc-empty-icon">
                  <Smartphone size={18} />
                </div>
                <div className="rc-empty-title">
                  {isZh ? "尚未绑定手机设备" : "No mobile devices paired yet"}
                </div>
                <div className="rc-empty-desc">
                  {status.activeInvite
                    ? isZh
                      ? "使用同一 Wi-Fi 下的 iPhone / Android Ollie Mobile 扫描上方二维码，或在“局域网发现”中输入 6 位配对码即可完成绑定。"
                      : "Scan the QR code above with Ollie Mobile on the same Wi-Fi, or enter the 6-digit PIN from LAN Discovery."
                    : status.listening
                      ? isZh
                        ? "点击上方“生成配对码”，然后在同一 Wi-Fi 下的 iPhone / Android 上打开 Ollie Mobile 扫码或输入 6 位码即可配对。"
                        : "Click Generate Invite above, then open Ollie Mobile on your phone over the same Wi-Fi to scan or enter the 6-digit PIN."
                      : isZh
                        ? "打开上方“局域网接入与电源保活”并生成配对码，然后在同一 Wi-Fi 下的 iPhone / Android 上打开 Ollie Mobile 即可配对。"
                        : "Enable LAN access above and generate a pairing invite, then open Ollie Mobile on your phone over the same Wi-Fi."}
                </div>
              </div>
            ) : (
              <div className="rc-device-list">
                {status?.devices.map((dev) => (
                  <div key={dev.deviceId} className="rc-device-row">
                    <div className="rc-device-main">
                      <div className={`rc-device-avatar${dev.online ? " online" : ""}`}>
                        <Smartphone size={16} />
                      </div>
                      <div className="rc-device-copy">
                        <div className="rc-device-title">
                          <span>{dev.displayName}</span>
                          <span className="rc-badge">{dev.platform.toUpperCase()}</span>
                          <span className={`rc-badge${dev.online ? " ok" : ""}`}>
                            {dev.online
                              ? isZh
                                ? "局域网在线"
                                : "Online"
                              : isZh
                                ? "离线"
                                : "Offline"}
                          </span>
                          {!dev.capabilities.elevatePermissions && (
                            <span className="rc-badge">
                              {isZh ? "仅单次审批/禁提权" : "No elevation"}
                            </span>
                          )}
                        </div>
                        <div className="rc-device-meta">
                          <KeyRound size={11} />
                          <span>{dev.deviceFingerprint}</span>
                          <span>·</span>
                          <span>auth v{dev.authVersion}</span>
                          {dev.peerAddr && (
                            <>
                              <span>·</span>
                              <span>{dev.peerAddr}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm rc-revoke-btn"
                      onClick={() => void handleRevoke(dev.deviceId, dev.displayName)}
                      disabled={busy}
                    >
                      <Trash2 size={13} />
                      <span>{isZh ? "撤销" : "Revoke"}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};

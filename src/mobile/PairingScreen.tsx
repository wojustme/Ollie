import React, { useEffect, useState } from "react";
import {
  Check,
  KeyRound,
  Link2,
  Loader2,
  Monitor,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Wifi,
} from "lucide-react";
import type { MobileConnectionState, MobileThemePreference } from "./model.ts";
import type { DiscoveredLanHost } from "./transport.ts";
import { OllieMark } from "./OllieMark.tsx";
import type { StoredPinnedHost } from "./utils.ts";

export interface PairingScreenProps {
  conn: MobileConnectionState;
  pinnedHost: StoredPinnedHost | null;
  discoveredHosts: DiscoveredLanHost[];
  discovering: boolean;
  busy: boolean;
  errorText: string | null;
  themePref: MobileThemePreference;
  onChangeTheme: (pref: MobileThemePreference) => void;
  onReconnectPinned: () => void;
  onForgetPinned: () => void;
  onStopReconnect: () => void;
  onStartQrScan: () => void;
  onSubmitQrUri: (uri: string) => void;
  onDiscoverLan: () => void;
  onPairPin: (endpoints: string[], hostPubkeyB64: string, pin: string) => void;
  onCancelPending: () => void;
}

export const PairingScreen: React.FC<PairingScreenProps> = ({
  conn,
  pinnedHost,
  discoveredHosts,
  discovering,
  busy,
  errorText,
  themePref,
  onChangeTheme,
  onReconnectPinned,
  onForgetPinned,
  onStopReconnect,
  onStartQrScan,
  onSubmitQrUri,
  onDiscoverLan,
  onPairPin,
  onCancelPending,
}) => {
  const [selectedHostKey, setSelectedHostKey] = useState<string>("");
  const [selectedEndpoint, setSelectedEndpoint] = useState<string>("");
  const [pin, setPin] = useState("");
  const [uriInput, setUriInput] = useState("");
  const [showUriPaste, setShowUriPaste] = useState(false);

  useEffect(() => {
    if (!selectedHostKey && discoveredHosts.length > 0) {
      setSelectedHostKey(discoveredHosts[0]!.hostPubkeyB64);
    }
  }, [discoveredHosts, selectedHostKey]);

  const selectedHost =
    discoveredHosts.find((h) => h.hostPubkeyB64 === selectedHostKey) ?? discoveredHosts[0] ?? null;

  useEffect(() => {
    const eps = selectedHost?.endpoints ?? [];
    if (eps.length === 0) {
      if (selectedEndpoint !== "") setSelectedEndpoint("");
      return;
    }
    if (!eps.includes(selectedEndpoint)) {
      setSelectedEndpoint(eps[0]!);
    }
  }, [selectedHost?.hostPubkeyB64, selectedHost?.endpoints, selectedEndpoint]);

  const isWaitingApproval = conn.phase === "pairing_pending" && Boolean(conn.sasCode);
  const isConnecting =
    conn.phase === "connecting" || conn.phase === "resyncing" || Boolean(conn.reconnecting);

  return (
    <div className="om-pairing">
      <div className="om-pairing-hero">
        <OllieMark size={44} />
        <h1 className="om-pairing-title">OllieMobile</h1>
        <p className="om-pairing-sub">
          局域网 Noise IK 端到端加密直连桌面主机，随时盯盘会话、审批权限与收口代码变更。
        </p>
      </div>

      {errorText && (
        <div className="om-turn-error" role="alert">
          {errorText}
        </div>
      )}

      {conn.phase === "revoked" && (
        <div className="om-turn-error" role="alert">
          该设备授权已在桌面端撤销，请重新扫码或输入 6 位配对码完成绑定。
        </div>
      )}

      {/* Waiting for Desktop SAS confirmation */}
      {isWaitingApproval && conn.sasCode && (
        <section className="om-card">
          <div className="om-card-head">
            <span className="om-card-title">
              <ShieldCheck size={16} />
              <span>核对桌面端 6 位安全码</span>
            </span>
            <span className="om-badge blue">
              <Loader2 size={11} className="om-spin" />
              <span>等待确认</span>
            </span>
          </div>
          <div className="om-sas-digits">
            {conn.sasCode.slice(0, 3)} {conn.sasCode.slice(3)}
          </div>
          <div className="om-approval-note">
            请确认桌面端「设置 → 远程控制」弹窗显示的 6 位核对码与上方完全一致，并在桌面点击「确认绑定」。
          </div>
          <button type="button" className="om-btn full" onClick={onCancelPending}>
            取消配对请求
          </button>
        </section>
      )}

      {/* Pinned Host Fast Reconnect */}
      {!isWaitingApproval && pinnedHost && (
        <section className="om-card">
          <div className="om-card-head">
            <span className="om-card-title">
              <Monitor size={15} />
              <span>已绑定桌面主机</span>
            </span>
            <span className="om-badge">{pinnedHost.host.fingerprint.slice(0, 14)}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <strong style={{ fontSize: 15 }}>{pinnedHost.host.displayName}</strong>
            <span className="om-mono" style={{ fontSize: 12, color: "var(--om-ink-3)" }}>
              {pinnedHost.endpoints[0] ?? "局域网自动发现"}
            </span>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {isConnecting ? (
              <button
                type="button"
                className="om-btn danger full"
                onClick={onStopReconnect}
              >
                <Loader2 size={15} className="om-spin" />
                <span>
                  {conn.reconnectAttempt && conn.reconnectAttempt > 0
                    ? `重连中（第 ${conn.reconnectAttempt} 次）· 点此停止`
                    : "正在连接桌面… 点此停止"}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="om-btn primary full"
                disabled={busy}
                onClick={onReconnectPinned}
              >
                <Wifi size={15} />
                <span>一键直连桌面</span>
              </button>
            )}
            <button
              type="button"
              className="om-icon-btn bordered"
              title="忘记该主机"
              aria-label="忘记该主机"
              disabled={busy}
              onClick={onForgetPinned}
            >
              <Trash2 size={15} />
            </button>
          </div>
        </section>
      )}

      {/* Primary Action: Scan QR or Paste Deep Link */}
      {!isWaitingApproval && (
        <section className="om-card">
          <div className="om-card-head">
            <span className="om-card-title">
              <QrCode size={15} />
              <span>扫码绑定新桌面</span>
            </span>
            <button
              type="button"
              className="om-btn ghost sm"
              onClick={() => setShowUriPaste((v) => !v)}
            >
              <Link2 size={13} />
              <span>{showUriPaste ? "收起 URI" : "粘贴 URI"}</span>
            </button>
          </div>

          <button
            type="button"
            className={`om-btn full ${pinnedHost ? "" : "primary"}`}
            disabled={busy}
            onClick={onStartQrScan}
          >
            <QrCode size={16} />
            <span>扫描桌面配对二维码</span>
          </button>

          {showUriPaste && (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (uriInput.trim()) onSubmitQrUri(uriInput.trim());
              }}
            >
              <input
                type="text"
                className="om-input om-mono"
                placeholder="ollie://pair?v=1&..."
                value={uriInput}
                onChange={(e) => setUriInput(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className="om-btn blue full"
                disabled={busy || !uriInput.trim()}
              >
                通过配对链接连接
              </button>
            </form>
          )}
        </section>
      )}

      {/* LAN mDNS Discovery + 6-digit PIN */}
      {!isWaitingApproval && (
        <section className="om-card">
          <div className="om-card-head">
            <span className="om-card-title">
              <KeyRound size={15} />
              <span>局域网发现 + 6 位码配对</span>
            </span>
            <button
              type="button"
              className="om-btn ghost sm"
              disabled={discovering}
              onClick={onDiscoverLan}
            >
              <RefreshCw size={13} className={discovering ? "om-spin" : undefined} />
              <span>{discovering ? "扫描中…" : "重新扫描"}</span>
            </button>
          </div>

          {discoveredHosts.length === 0 ? (
            <div className="om-approval-note">
              {discovering
                ? "正在扫描同一 Wi-Fi 下的 Ollie 桌面端 (_ollie._tcp)…"
                : "暂未发现局域网桌面主机。请确保桌面端已打开「设置 → 远程控制」且处于同一 Wi-Fi。"}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {discoveredHosts.map((host) => {
                const isSelected = selectedHost?.hostPubkeyB64 === host.hostPubkeyB64;
                return (
                  <button
                    key={host.hostPubkeyB64}
                    type="button"
                    className={`om-host-row${isSelected ? " selected" : ""}`}
                    onClick={() => setSelectedHostKey(host.hostPubkeyB64)}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                      <strong style={{ fontSize: 13.8 }}>{host.hostName}</strong>
                      <span className="om-mono" style={{ fontSize: 11.5, color: "var(--om-ink-3)" }}>
                        {host.endpoints[0] ?? host.sourceIp} · {host.hostTag}
                      </span>
                    </div>
                    {isSelected && <Check size={16} color="var(--om-blue)" />}
                  </button>
                );
              })}

              {selectedHost && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 2 }}>
                  {selectedHost.endpoints.length > 1 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {selectedHost.endpoints.map((ep) => {
                        const activeEp = (selectedEndpoint || selectedHost.endpoints[0]) === ep;
                        return (
                          <button
                            key={ep}
                            type="button"
                            className={`om-chip om-mono${activeEp ? " active" : ""}`}
                            onClick={() => setSelectedEndpoint(ep)}
                          >
                            {ep}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <form
                    style={{ display: "flex", gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const preferred = selectedEndpoint || selectedHost.endpoints[0];
                      const orderedEndpoints = preferred
                        ? [
                            preferred,
                            ...selectedHost.endpoints.filter((ep) => ep !== preferred),
                          ]
                        : selectedHost.endpoints;
                      if (orderedEndpoints.length > 0 && pin.trim().length === 6) {
                        onPairPin(orderedEndpoints, selectedHost.hostPubkeyB64, pin.trim());
                      }
                    }}
                  >
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      className="om-input om-mono"
                      placeholder="输入 6 位动态配对码"
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/\D+/g, "").slice(0, 6))}
                    />
                    <button
                      type="submit"
                      className="om-btn primary"
                      disabled={busy || pin.length !== 6 || selectedHost.endpoints.length === 0}
                    >
                      配对
                    </button>
                  </form>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Compact Theme Switcher */}
      <div style={{ display: "flex", justifyContent: "center", paddingTop: 4 }}>
        <div className="om-segmented" role="group" aria-label="外观主题">
          {(
            [
              ["system", "跟随系统"],
              ["dark", "深色"],
              ["light", "浅色"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={`om-seg-btn${themePref === val ? " active" : ""}`}
              onClick={() => onChangeTheme(val)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

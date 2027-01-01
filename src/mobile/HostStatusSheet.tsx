import React from "react";
import {
  Battery,
  BatteryCharging,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Wifi,
} from "lucide-react";
import type {
  MobileConnectionState,
  MobileThemePreference,
  RemoteBootstrapSnapshot,
} from "./model.ts";
import { BottomSheet } from "./BottomSheet.tsx";

export interface HostStatusSheetProps {
  open: boolean;
  onClose: () => void;
  conn: MobileConnectionState;
  snapshot: RemoteBootstrapSnapshot | null;
  themePref: MobileThemePreference;
  onChangeTheme: (pref: MobileThemePreference) => void;
  onResync: () => void;
  onDisconnect: () => void;
  resyncing: boolean;
}

export const HostStatusSheet: React.FC<HostStatusSheetProps> = ({
  open,
  onClose,
  conn,
  snapshot,
  themePref,
  onChangeTheme,
  onResync,
  onDisconnect,
  resyncing,
}) => {
  const caps = snapshot?.device.capabilities;
  const scope = snapshot?.device.scope;

  return (
    <BottomSheet open={open} title="桌面主机与连接状态" onClose={onClose}>
      <div className="om-card">
        <div className="om-card-head">
          <span className="om-card-title">
            <Wifi size={15} />
            <span>{snapshot?.host.displayName ?? conn.host?.displayName ?? "桌面主机"}</span>
          </span>
          <span className={`om-badge ${conn.phase === "ready" ? "green" : "amber"}`}>
            {conn.phase === "ready" ? "Noise IK 已加密" : conn.phase}
          </span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5, color: "var(--om-ink-2)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--om-ink-3)" }}>局域网端点</span>
            <span className="om-mono">{conn.activeEndpoint ?? "—"}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--om-ink-3)" }}>往返延迟</span>
            <span className="om-mono">{conn.latencyMs != null ? `${conn.latencyMs} ms` : "—"}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: "var(--om-ink-3)" }}>主机指纹</span>
            <span className="om-mono">{(snapshot?.host.fingerprint ?? conn.host?.fingerprint ?? "—").slice(0, 22)}</span>
          </div>
          {snapshot && (
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span style={{ color: "var(--om-ink-3)" }}>桌面电源与保活</span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                {snapshot.desktopOnBattery ? <Battery size={14} /> : <BatteryCharging size={14} />}
                <span>
                  {snapshot.desktopOnBattery ? "电池供电" : "外接电源"} ·{" "}
                  {snapshot.desktopKeepAwakeActive ? "已防休眠" : "常规休眠"}
                </span>
              </span>
            </div>
          )}
        </div>
      </div>

      {caps && scope && (
        <div className="om-card">
          <div className="om-card-head">
            <span className="om-card-title">
              <ShieldCheck size={15} />
              <span>当前设备授权边界</span>
            </span>
            <span className="om-badge">v{snapshot?.authVersion ?? 1}</span>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            <span className={`om-badge ${caps.elevatePermissions ? "green" : "amber"}`}>
              {caps.elevatePermissions ? "四档权限与持久审批已开启" : "仅单次审批 / 禁提权"}
            </span>
            <span className={`om-badge ${caps.workspaceActions ? "blue" : ""}`}>
              {caps.workspaceActions ? "允许合并与回滚" : "只读 Diff"}
            </span>
            <span className="om-badge">
              {scope.allLocalProjects ? "全部本地项目" : `指定 ${scope.projectIds.length} 项目`}
            </span>
            {scope.allOnlineSshProjects && <span className="om-badge purple">在线 SSH 项目</span>}
            {scope.allowDirectChats && <span className="om-badge">临时单聊</span>}
            <span className="om-badge">
              <KeyRound size={11} />
              <span>物理键鼠已硬禁用</span>
            </span>
          </div>
        </div>
      )}

      <div className="om-card">
        <div className="om-card-head">
          <span className="om-card-title">外观主题</span>
        </div>
        <div className="om-segmented" style={{ width: "100%", justifyContent: "space-between" }}>
          {(
            [
              ["system", "跟随系统"],
              ["dark", "Graphite 深色"],
              ["light", "Paper 浅色"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              style={{ flex: 1, justifyContent: "center" }}
              className={`om-seg-btn${themePref === val ? " active" : ""}`}
              onClick={() => onChangeTheme(val)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          className="om-btn full"
          disabled={resyncing}
          onClick={onResync}
        >
          <RefreshCw size={14} className={resyncing ? "om-spin" : undefined} />
          <span>立即全量同步</span>
        </button>
        <button
          type="button"
          className="om-btn danger full"
          onClick={() => {
            onClose();
            onDisconnect();
          }}
        >
          <LogOut size={14} />
          <span>断开当前连接</span>
        </button>
      </div>
    </BottomSheet>
  );
};

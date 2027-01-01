import { AppWindow, Check, ChevronDown, Globe2, GitFork, Monitor, PanelsTopLeft, Plug, Settings2, Wrench, X } from "lucide-react";
import { useI18n } from "../i18n";
import {
  browserAutoAvailable,
  computerAutoAvailable,
  enabledMcpServices,
  prototypeAutoAvailable,
  prototypeDisabledReason,
  toolDisabledReason,
  toolStateIssue,
  TOOL_GROUPS,
  TOOL_LABELS,
  webAutoAvailable,
} from "../ipc/ollieTools";
import { searchProviders } from "../ipc/llm";
import { storeActions, useStoreSelector } from "../ipc/store";
import type { AgentExecutionMode, AppSettings, OllieToolGrant, SshBinding, ThreadComputerScope } from "../ipc/types";
import { ComposerPopover } from "./ComposerPopover";

const icons = { web: Globe2, browser: PanelsTopLeft, computer: Monitor, mcp: Plug, parallel: GitFork };
const hints = {
  web: "ollieWebHint", browser: "ollieBrowserHint", computer: "ollieComputerHint", mcp: "ollieMcpHint", parallel: "ollieParallelHint",
} as const;

interface Options {
  selected: OllieToolGrant[];
  disabled: boolean;
  toggle: (group: OllieToolGrant) => void;
}

export interface OllieToolListProps extends Options {
  settings: AppSettings;
  mode: AgentExecutionMode;
  computerScope?: ThreadComputerScope;
  ssh?: SshBinding | null;
  agentId?: string;
  builtinToolsSupported?: boolean;
  onClose?: () => void;
}

export function PrototypeToolStatusRow({
  settings,
  builtinToolsSupported,
  agentId,
  ssh,
}: {
  settings: AppSettings;
  builtinToolsSupported: boolean;
  agentId: string;
  ssh?: SshBinding | null;
}) {
  const { t } = useI18n();
  const unavailable = prototypeDisabledReason(settings, builtinToolsSupported, agentId, ssh);
  const autoActive = !unavailable && prototypeAutoAvailable(settings, builtinToolsSupported, agentId, ssh);
  const detail = unavailable ? t(unavailable) : t("olliePrototypeAutoHint");
  return (
    <div
      className={`ollie-tools-option ollie-tools-status${autoActive ? " is-auto" : " is-unavailable"}`}
      aria-disabled={!autoActive}
    >
      <AppWindow size={16} />
      <span>
        <strong className="ollie-tools-title-row">
          {t("olliePrototype")}
          {autoActive && <em className="ollie-tools-auto-badge">{t("ollieAuto")}</em>}
        </strong>
        <small title={detail}>{detail}</small>
      </span>
      <i aria-hidden="true">{autoActive && <Check size={12} strokeWidth={3} />}</i>
    </div>
  );
}

export function OllieToolList({
  selected,
  disabled,
  toggle,
  mode,
  settings,
  computerScope,
  ssh,
  agentId = "ollie",
  builtinToolsSupported = true,
  onClose,
}: OllieToolListProps) {
  const { t, locale } = useI18n();
  const fallback = useStoreSelector(s => s.llmConfig.searchFallback?.provider);
  const chromeStatus = useStoreSelector(s => s.chromeStatus);
  return (
    <>
      <p>{t("ollieToolOnce")}</p>
      <PrototypeToolStatusRow
        settings={settings}
        builtinToolsSupported={builtinToolsSupported}
        agentId={agentId}
        ssh={ssh}
      />
      {TOOL_GROUPS.map(group => {
        const Icon = icons[group];
        if (group === "web") {
          const autoActive = webAutoAvailable();
          const detail = fallback
            ? t("ollieWebAutoFallbackHint", { provider: searchProviders[fallback].label })
            : t("ollieWebAutoHint");
          return (
            <div key={group}
              className={`ollie-tools-option ollie-tools-status${autoActive ? " is-auto" : " is-unavailable"}`}
              aria-disabled={!autoActive}>
              <Icon size={16} />
              <span>
                <strong className="ollie-tools-title-row">
                  {t(TOOL_LABELS[group])}
                  {autoActive && <em className="ollie-tools-auto-badge">{t("ollieAuto")}</em>}
                </strong>
                <small title={detail}>{detail}</small>
              </span>
              <i aria-hidden="true">{autoActive && <Check size={12} strokeWidth={3} />}</i>
            </div>
          );
        }
        if (group === "browser") {
          const unavailable = toolDisabledReason(group, settings, mode, ssh) ||
            toolStateIssue(["browser"], chromeStatus, undefined);
          const autoActive = !unavailable && browserAutoAvailable(settings, mode, chromeStatus, ssh);
          const detail = unavailable ? t(unavailable) : t("ollieBrowserAutoHint");
          return (
            <div key={group}
              className={`ollie-tools-option ollie-tools-status${autoActive ? " is-auto" : " is-unavailable"}`}
              aria-disabled={!autoActive}>
              <Icon size={16} />
              <span>
                <strong className="ollie-tools-title-row">
                  {t(TOOL_LABELS[group])}
                  {autoActive && <em className="ollie-tools-auto-badge">{t("ollieAuto")}</em>}
                </strong>
                <small title={detail}>{detail}</small>
              </span>
              <i aria-hidden="true">{autoActive && <Check size={12} strokeWidth={3} />}</i>
            </div>
          );
        }
        if (group === "computer") {
          const unavailable = toolDisabledReason(group, settings, mode, ssh) ||
            (computerScope?.mode === "paused" ? "ollieComputerAutoPaused" : null);
          const autoActive = !unavailable && computerAutoAvailable(settings, mode, computerScope, ssh);
          const detail = unavailable ? t(unavailable) : t("ollieComputerAutoHint");
          return (
            <div key={group}
              className={`ollie-tools-option ollie-tools-status${autoActive ? " is-auto" : " is-unavailable"}`}
              aria-disabled={!autoActive}>
              <Icon size={16} />
              <span>
                <strong className="ollie-tools-title-row">
                  {t(TOOL_LABELS[group])}
                  {autoActive && <em className="ollie-tools-auto-badge">{t("ollieAuto")}</em>}
                </strong>
                <small title={detail}>{detail}</small>
              </span>
              <i aria-hidden="true">{autoActive && <Check size={12} strokeWidth={3} />}</i>
            </div>
          );
        }
        const unavailable = toolDisabledReason(group, settings, mode, ssh);
        const active = selected.includes(group);
        const mcpNames = ssh
          ? (ssh.mcpServers ?? []).map(s => s.id)
          : enabledMcpServices(settings).map(s => s.name);
        const detail = unavailable ? t(unavailable) : group === "mcp"
          ? t(hints.mcp, { servers: mcpNames.join(locale === "zh-CN" ? "、" : ", ") })
          : t(hints[group]);
        return (
          <button key={group} type="button" className="ollie-tools-option"
            disabled={disabled || !!unavailable} aria-pressed={active} onClick={() => toggle(group)}>
            <Icon size={16} />
            <span><strong>{t(TOOL_LABELS[group])}</strong><small title={detail}>{detail}</small></span>
            <i aria-hidden="true">{active && <Check size={12} strokeWidth={3} />}</i>
          </button>
        );
      })}
      <button type="button" className="ollie-tools-settings"
        onClick={() => { onClose?.(); storeActions.openSettings("mcp"); }}>
        <Settings2 size={15} />{t("ollieToolSettings")}
      </button>
    </>
  );
}

export function OllieToolPicker(props: Omit<OllieToolListProps, "onClose">) {
  const { t } = useI18n();
  const { selected, disabled } = props;
  return (
    <ComposerPopover
      label={t("ollieTools")}
      buttonClass={`ollie-tools-trigger${selected.length ? " has-tools" : ""}`}
      panelClass="ollie-tools-panel"
      disabled={disabled}
      trigger={<><Wrench size={14} /><span>{t("ollieToolButton")}</span>
        {!!selected.length && <strong>{selected.length}</strong>}<ChevronDown size={12} /></>}>
      {(close) => (
        <>
          <div className="ollie-tools-header">
            <strong>{t("ollieTools")}</strong>
            <button type="button" className="icon-btn config-close" title={t("done")} aria-label={t("done")} onClick={close}>
              <X size={15} />
            </button>
          </div>
          <OllieToolList {...props} onClose={close} />
        </>
      )}
    </ComposerPopover>
  );
}

export function OllieToolSelection({ selected, toggle, disabled, provider }: Options & { provider: string }) {
  const { t } = useI18n();
  return (
    <div className="ollie-access-row ollie-tool-selection" role="group" aria-label={t("ollieTools")}>
      {selected.map(group => {
        const Icon = icons[group];
        const label = t(TOOL_LABELS[group]);
        return (
          <button type="button" key={group} disabled={disabled} aria-label={t("ollieToolRemove", { tool: label })}
            onClick={() => toggle(group)}>
            <Icon size={13} />{label}<X size={12} />
          </button>
        );
      })}
      <span>{t("ollieToolShare", { provider })}</span>
    </div>
  );
}

/**
 * @file BYOS 多账号池管理弹窗（AccountsModal）。
 *
 * 架构边界（参见 `docs/01-architecture-overview.md` 与 `docs/05-agent-runtime-and-desktop.md` 第 2 节）：
 * - 严格遵守客户端零宿主机 I/O 铁律：绝不直接读写磁盘目录或 SQLite，所有注册、启停、重置冷却与删除
 *   均通过回调派发标准 WS RPC 命令（`account.register` / `account.update` / `account.delete`）交由 `ollied` 处理；
 * - 注册时允许留空 `isolatedHomePath`，由守护进程自动创建 `~/.ollie/accounts/<agentId>/<accountId>/` 物理隔离目录；
 * - 支持实时展示健康/冷却倒计时/认证过期/禁用状态、按 Agent 筛选、原地两步确认删除。
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  AccountProbeResult,
  AgentAccountRecord,
  AgentAccountStatus,
  AgentId,
} from "@ollie/contracts";
import {
  CheckIcon,
  ClockIcon,
  KeyRoundIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "../icons/Icons.tsx";
import { useI18n } from "../../i18n/index.tsx";
import { AgentAvatar } from "../primitives/AgentAvatar.tsx";
import { UiSelect, type UiSelectOption } from "../primitives/UiSelect.tsx";

export interface AccountsModalAgentOption {
  id: string;
  displayName: string;
  installed: boolean;
}

export interface RegisterAccountPayload {
  agentId: AgentId;
  label: string;
  accountId?: string;
  isolatedHomePath?: string;
  priority?: number;
}

export interface UpdateAccountPayload {
  accountId: string;
  status?: AgentAccountStatus;
  cooldownUntil?: string | null;
  label?: string;
  priority?: number;
}

export interface AccountsModalProps {
  open: boolean;
  accounts: readonly AgentAccountRecord[];
  agents: readonly AccountsModalAgentOption[];
  registering?: boolean | undefined;
  busyAccountId?: string | null | undefined;
  onClose(): void;
  onRegister(payload: RegisterAccountPayload): Promise<void> | void;
  onUpdate(payload: UpdateAccountPayload): Promise<void> | void;
  onDelete(accountId: string): Promise<void> | void;
  onProbeAccounts?: ((accountId?: string) => Promise<AccountProbeResult[]>) | undefined;
  onLaunchAccountLogin?: ((account: AgentAccountRecord) => Promise<void> | void) | undefined;
}

function formatCooldownBadge(
  cooldownUntil: string | null,
  nowMs: number,
  t: (key: import("../../i18n/index.tsx").MessageKey, params?: Readonly<Record<string, string | number>>) => string,
): string {
  if (!cooldownUntil) return t("accounts.statusCooldown");
  const targetMs = Date.parse(cooldownUntil);
  if (Number.isNaN(targetMs)) return t("accounts.statusCooldown");
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return t("accounts.statusCooldownExpired");
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins < 60) return t("accounts.statusCooldownMins", { mins });
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? t("accounts.statusCooldownHrsMins", { hrs, mins: remMins })
    : t("accounts.statusCooldownHrs", { hrs });
}

function getStatusMeta(
  account: AgentAccountRecord,
  nowMs: number,
  t: (key: import("../../i18n/index.tsx").MessageKey, params?: Readonly<Record<string, string | number>>) => string,
): { label: string; tone: "success" | "warning" | "danger" | "muted" } {
  if (account.status === "healthy") {
    return { label: t("accounts.statusHealthy"), tone: "success" };
  }
  if (account.status === "cooldown") {
    const expired = account.cooldownUntil ? Date.parse(account.cooldownUntil) <= nowMs : false;
    return {
      label: formatCooldownBadge(account.cooldownUntil, nowMs, t),
      tone: expired ? "success" : "warning",
    };
  }
  if (account.status === "auth_expired") {
    return { label: t("accounts.statusAuthExpired"), tone: "danger" };
  }
  return { label: t("accounts.statusDisabled"), tone: "muted" };
}

/** BYOS 多账号池管理弹窗 */
export function AccountsModal({
  open,
  accounts,
  agents,
  registering = false,
  busyAccountId = null,
  onClose,
  onRegister,
  onUpdate,
  onDelete,
  onProbeAccounts,
  onLaunchAccountLogin,
}: AccountsModalProps) {
  const { t } = useI18n();
  const headingId = useId();
  const [filterAgent, setFilterAgent] = useState<string>("all");
  const [showRegisterForm, setShowRegisterForm] = useState(false);
  const [probeMap, setProbeMap] = useState<Record<string, AccountProbeResult>>({});
  const [probing, setProbing] = useState(false);
  const [loginHintId, setLoginHintId] = useState<string | null>(null);

  const [agentId, setAgentId] = useState<AgentId>(agents[0]?.id ?? "codex");
  const [label, setLabel] = useState("");
  const [accountId, setAccountId] = useState("");
  const [isolatedHomePath, setIsolatedHomePath] = useState("");
  const [priorityText, setPriorityText] = useState("100");

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const previousFocusRef = useRef<HTMLElement | null>(null);
  const busy = registering || Boolean(busyAccountId);

  // 打开时重置瞬态表单错误并定时刷新冷却剩余时间
  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setErrorMessage(null);
    setConfirmDeleteId(null);
    setNowMs(Date.now());
    if (accounts.length === 0) {
      setShowRegisterForm(true);
    }

    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      window.clearInterval(timer);
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus({ preventScroll: true }));
      }
    };
  }, [open]);

  // Escape 关闭弹窗（避让内层 z-index 120 的 UiSelect 下拉菜单）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[data-ui-select-menu="true"]')) return;
      event.preventDefault();
      if (!busy) onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose, open]);

  const agentOptions = useMemo<UiSelectOption[]>(
    () =>
      agents.map((agent) => ({
        value: agent.id,
        label: agent.displayName,
        prefix: <AgentAvatar agentId={agent.id} size="xs" />,
        badge: {
          label: agent.installed ? t("common.ready") : t("common.missing"),
          tone: agent.installed ? "success" : "muted",
        },
      })),
    [agents, t],
  );

  const sortedAccounts = useMemo(
    () =>
      [...accounts].sort(
        (a, b) => a.priority - b.priority || a.accountId.localeCompare(b.accountId),
      ),
    [accounts],
  );

  const filteredAccounts = useMemo(
    () =>
      filterAgent === "all"
        ? sortedAccounts
        : sortedAccounts.filter((acc) => acc.agentId === filterAgent),
    [filterAgent, sortedAccounts],
  );

  const summary = useMemo(() => {
    let healthy = 0;
    let cooldown = 0;
    let disabled = 0;
    for (const acc of sortedAccounts) {
      if (acc.status === "disabled") {
        disabled += 1;
      } else if (acc.status === "cooldown" && acc.cooldownUntil && Date.parse(acc.cooldownUntil) > nowMs) {
        cooldown += 1;
      } else if (acc.status !== "auth_expired") {
        healthy += 1;
      }
    }
    return { total: sortedAccounts.length, healthy, cooldown, disabled };
  }, [nowMs, sortedAccounts]);

  if (!open) return null;

  const parsedPriority = Number.parseInt(priorityText.trim(), 10);
  const canRegister =
    label.trim().length > 0 &&
    String(agentId).trim().length > 0 &&
    (priorityText.trim() === "" || Number.isFinite(parsedPriority)) &&
    !busy;

  const handleRegisterSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canRegister) return;
    setErrorMessage(null);
    try {
      await onRegister({
        agentId,
        label: label.trim(),
        ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(isolatedHomePath.trim() ? { isolatedHomePath: isolatedHomePath.trim() } : {}),
        ...(priorityText.trim() && Number.isFinite(parsedPriority)
          ? { priority: parsedPriority }
          : {}),
      });
      setLabel("");
      setAccountId("");
      setIsolatedHomePath("");
      setPriorityText("100");
      setShowRegisterForm(false);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to register account");
    }
  };

  const handleToggleEnabled = async (account: AgentAccountRecord) => {
    if (busy) return;
    setErrorMessage(null);
    const nextStatus: AgentAccountStatus = account.status === "disabled" ? "healthy" : "disabled";
    try {
      await onUpdate({
        accountId: account.accountId,
        status: nextStatus,
        cooldownUntil: null,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to update account status");
    }
  };

  const handleClearCooldown = async (account: AgentAccountRecord) => {
    if (busy) return;
    setErrorMessage(null);
    try {
      await onUpdate({
        accountId: account.accountId,
        status: "healthy",
        cooldownUntil: null,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to reset cooldown");
    }
  };

  const handleConfirmDelete = async (targetAccountId: string) => {
    if (busy) return;
    setErrorMessage(null);
    try {
      await onDelete(targetAccountId);
      setConfirmDeleteId(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to delete account");
    }
  };

  const handleProbeAll = async (targetAccountId?: string) => {
    if (!onProbeAccounts || probing) return;
    setProbing(true);
    setErrorMessage(null);
    try {
      const results = await onProbeAccounts(targetAccountId);
      setProbeMap((prev) => {
        const next = { ...prev };
        for (const r of results) {
          next[r.accountId] = r;
        }
        return next;
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to probe account credentials");
    } finally {
      setProbing(false);
    }
  };

  const handleLoginClick = async (acc: AgentAccountRecord) => {
    setErrorMessage(null);
    if (onLaunchAccountLogin) {
      try {
        await onLaunchAccountLogin(acc);
        setLoginHintId(acc.accountId);
        window.setTimeout(() => setLoginHintId((curr) => (curr === acc.accountId ? null : curr)), 2500);
        return;
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to launch login terminal");
      }
    }
    const cliCmd = `ollie accounts login ${acc.accountId}`;
    void navigator.clipboard?.writeText(cliCmd);
    setLoginHintId(acc.accountId);
    window.setTimeout(() => setLoginHintId((curr) => (curr === acc.accountId ? null : curr)), 2500);
  };

  const agentDisplayName = (id: string) =>
    agents.find((a) => a.id === id)?.displayName ?? id;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <section
        className="project-modal accounts-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <header className="directory-dialog-heading">
          <div>
            <span className="directory-dialog-eyebrow">{t("accounts.eyebrow")}</span>
            <h2 id={headingId}>{t("accounts.title")}</h2>
          </div>
          <button
            type="button"
            className="directory-dialog-close"
            aria-label={t("accounts.close")}
            disabled={busy}
            onClick={onClose}
          >
            <XIcon size={17} />
          </button>
        </header>

        <div className="project-modal-body accounts-modal-body">
          {/* 顶部池状态汇总与新增触发栏 */}
          <div className="accounts-toolbar">
            <div className="accounts-summary-pills">
              <span className="accounts-stat-pill">
                <strong>{summary.total}</strong> {t("accounts.total")}
              </span>
              <span className="accounts-stat-pill is-success">
                <strong>{summary.healthy}</strong> {t("accounts.healthy")}
              </span>
              {summary.cooldown > 0 && (
                <span className="accounts-stat-pill is-warning">
                  <ClockIcon size={11} />
                  <strong>{summary.cooldown}</strong> {t("accounts.cooldown")}
                </span>
              )}
              {summary.disabled > 0 && (
                <span className="accounts-stat-pill is-muted">
                  <strong>{summary.disabled}</strong> {t("accounts.disabled")}
                </span>
              )}
            </div>

            <div className="accounts-toolbar-actions">
              {onProbeAccounts && sortedAccounts.length > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary accounts-add-toggle"
                  disabled={busy || probing}
                  onClick={() => void handleProbeAll()}
                >
                  <RefreshCwIcon size={13} />
                  <span>{probing ? t("accounts.probing") : t("accounts.probeAuth")}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary accounts-add-toggle"
                disabled={busy}
                onClick={() => {
                  setErrorMessage(null);
                  setShowRegisterForm((v) => !v);
                }}
              >
                <PlusIcon size={13} />
                <span>
                  {showRegisterForm ? t("accounts.hideForm") : t("accounts.registerAccount")}
                </span>
              </button>
            </div>
          </div>

          {/* 注册新 BYOS 账号表单（隔离 HOME 由 ollied 在宿主机自动创建） */}
          {showRegisterForm && (
            <form className="accounts-register-card" onSubmit={(e) => void handleRegisterSubmit(e)}>
              <div className="accounts-register-title">
                <KeyRoundIcon size={14} />
                <span>{t("accounts.registerTitle")}</span>
              </div>

              <div className="project-settings-grid">
                <div className="project-config-field">
                  <span className="project-config-label">{t("accounts.cliAgent")}</span>
                  <UiSelect
                    label={t("accounts.cliAgent")}
                    value={agentId}
                    options={agentOptions}
                    onValueChange={(next) => setAgentId(next as AgentId)}
                    disabled={busy || agentOptions.length === 0}
                    size="compact"
                    side="bottom"
                  />
                </div>

                <label className="project-config-field">
                  <span className="project-config-label">{t("accounts.label")}</span>
                  <input
                    type="text"
                    className="project-config-input"
                    value={label}
                    disabled={busy}
                    placeholder={t("accounts.labelPlaceholder")}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                </label>

                <label className="project-config-field">
                  <span className="project-config-label">{t("accounts.accountId")}</span>
                  <input
                    type="text"
                    className="project-config-input project-settings-mono"
                    value={accountId}
                    disabled={busy}
                    placeholder={t("accounts.autoGenerated")}
                    onChange={(event) => setAccountId(event.target.value)}
                  />
                </label>

                <label className="project-config-field">
                  <span className="project-config-label">{t("accounts.priority")}</span>
                  <input
                    type="number"
                    className="project-config-input project-settings-mono"
                    value={priorityText}
                    disabled={busy}
                    step={1}
                    onChange={(event) => setPriorityText(event.target.value)}
                  />
                </label>
              </div>

              <label className="project-config-field">
                <span className="project-config-label">{t("accounts.isolatedHome")}</span>
                <input
                  type="text"
                  className="project-config-input project-settings-mono"
                  value={isolatedHomePath}
                  disabled={busy}
                  placeholder={t("accounts.isolatedHomePlaceholder")}
                  onChange={(event) => setIsolatedHomePath(event.target.value)}
                />
              </label>

              <div className="accounts-register-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  onClick={() => setShowRegisterForm(false)}
                >
                  {t("common.cancel")}
                </button>
                <button type="submit" className="btn btn-primary" disabled={!canRegister}>
                  {registering ? t("accounts.registering") : t("accounts.addToPool")}
                </button>
              </div>
            </form>
          )}

          {/* 按 Agent 筛选条 */}
          {sortedAccounts.length > 0 && (
            <div className="accounts-filter-bar" role="tablist" aria-label={t("accounts.filterAria")}>
              <button
                type="button"
                role="tab"
                aria-selected={filterAgent === "all"}
                className={`accounts-filter-chip ${filterAgent === "all" ? "active" : ""}`}
                onClick={() => setFilterAgent("all")}
              >
                {t("common.all")} ({sortedAccounts.length})
              </button>
              {agents.map((agent) => {
                const count = sortedAccounts.filter((a) => a.agentId === agent.id).length;
                if (count === 0) return null;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    role="tab"
                    aria-selected={filterAgent === agent.id}
                    className={`accounts-filter-chip ${filterAgent === agent.id ? "active" : ""}`}
                    onClick={() => setFilterAgent(agent.id)}
                  >
                    <AgentAvatar agentId={agent.id} size="xs" />
                    <span>{agent.displayName}</span>
                    <span className="accounts-filter-count">{count}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* 账号列表 */}
          {filteredAccounts.length === 0 ? (
            <div className="accounts-empty-state">
              <KeyRoundIcon size={22} />
              <strong>{t("accounts.emptyTitle")}</strong>
              <p>{t("accounts.emptyDesc")}</p>
            </div>
          ) : (
            <div className="accounts-list">
              {filteredAccounts.map((acc) => {
                const statusMeta = getStatusMeta(acc, nowMs, t);
                const isRowBusy = busyAccountId === acc.accountId;
                const isConfirmingDelete = confirmDeleteId === acc.accountId;
                const isDisabled = acc.status === "disabled";

                return (
                  <div
                    key={acc.accountId}
                    className={`account-card ${isDisabled ? "is-disabled" : ""}`}
                  >
                    <div className="account-card-main">
                      <div className="account-card-head">
                        <AgentAvatar
                          agentId={acc.agentId}
                          size="sm"
                          title={agentDisplayName(acc.agentId)}
                        />
                        <div className="account-card-identity">
                          <div className="account-card-title-row">
                            <strong className="account-card-label">{acc.label}</strong>
                            <span
                              className="account-priority-badge"
                              title={t("accounts.priorityTitle")}
                            >
                              P{acc.priority}
                            </span>
                            <span className={`account-status-badge tone-${statusMeta.tone}`}>
                              <i />
                              {statusMeta.label}
                            </span>
                          </div>
                          <div className="account-card-sub">
                            <span className="account-agent-tag">{agentDisplayName(acc.agentId)}</span>
                            <span aria-hidden="true">·</span>
                            <code className="account-id-code">{acc.accountId}</code>
                          </div>
                        </div>
                      </div>

                      <div className="account-home-strip" title={acc.isolatedHomePath}>
                        <span>HOME</span>
                        <code>{acc.isolatedHomePath}</code>
                      </div>

                      {acc.status === "cooldown" && acc.cooldownUntil && (
                        <div className="account-cooldown-note">
                          <ClockIcon size={11} />
                          <span>
                            {t("accounts.resetAt", {
                              time: new Date(acc.cooldownUntil).toLocaleString(),
                            })}
                          </span>
                        </div>
                      )}
                      {probeMap[acc.accountId] && (
                        <div
                          className={`account-probe-note ${probeMap[acc.accountId]!.authenticated ? "is-ok" : "is-missing"}`}
                        >
                          <span>
                            {probeMap[acc.accountId]!.authenticated
                              ? t("accounts.authReady")
                              : t("accounts.notSignedIn")}{" "}
                            {probeMap[acc.accountId]!.detail}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="account-card-actions">
                      {isConfirmingDelete ? (
                        <div className="account-delete-confirm">
                          <button
                            type="button"
                            className="btn project-danger-solid-btn account-action-btn"
                            disabled={busy}
                            onClick={() => void handleConfirmDelete(acc.accountId)}
                          >
                            {isRowBusy ? "…" : t("common.confirm")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary account-action-btn"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {t("common.cancel")}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary account-action-btn"
                            disabled={busy}
                            title={
                              onLaunchAccountLogin
                                ? `${t("accounts.login")} · ${acc.label}`
                                : `ollie accounts login ${acc.accountId}`
                            }
                            onClick={() => void handleLoginClick(acc)}
                          >
                            {loginHintId === acc.accountId ? (
                              <>
                                <CheckIcon size={12} />
                                <span>
                                  {onLaunchAccountLogin
                                    ? t("accounts.launched")
                                    : t("accounts.copiedCli")}
                                </span>
                              </>
                            ) : (
                              <>
                                <TerminalIcon size={12} />
                                <span>{t("accounts.login")}</span>
                              </>
                            )}
                          </button>
                          {(acc.status === "cooldown" || acc.status === "auth_expired") && (
                            <button
                              type="button"
                              className="btn btn-secondary account-action-btn"
                              disabled={busy}
                              title={t("accounts.resetTitle")}
                              onClick={() => void handleClearCooldown(acc)}
                            >
                              <RefreshCwIcon size={12} />
                              <span>{t("accounts.reset")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-secondary account-action-btn"
                            disabled={busy}
                            onClick={() => void handleToggleEnabled(acc)}
                          >
                            {isRowBusy
                              ? "…"
                              : isDisabled
                                ? t("accounts.enable")
                                : t("accounts.disable")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-icon account-delete-icon-btn"
                            disabled={busy}
                            title={t("accounts.remove", { label: acc.label })}
                            aria-label={t("accounts.remove", { label: acc.label })}
                            onClick={() => setConfirmDeleteId(acc.accountId)}
                          >
                            <Trash2Icon size={13} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {errorMessage && (
            <div className="directory-error" role="alert">
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        <footer className="directory-dialog-footer">
          <span className="accounts-footer-hint">{t("accounts.footerHint")}</span>
          <div className="directory-footer-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={onClose}
            >
              {t("common.done")}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}

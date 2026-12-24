import React, { useState } from "react";
import {
  KeyRound,
  Plus,
  Terminal,
  Trash2,
  Clock,
  RotateCcw,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { storeActions, useStoreSelector } from "../../ipc/store";
import { BUILTIN_AGENT_IDS } from "../../ipc/types";
import { getAgentMeta } from "../../utils/agents";
import { AgentBadge } from "../AgentBadge";
import { ModalShell } from "./ModalShell";
import { Select } from "../Select";

export const AccountsModal: React.FC = () => {
  const { t } = useI18n();
  const accounts = useStoreSelector((s) => s.accounts);
  const customAgents = useStoreSelector((s) => s.customAgents);

  const [agentId, setAgentId] = useState<string>("codex");
  const [label, setLabel] = useState("");
  const [priority, setPriority] = useState(100);
  const [apiKeySecret, setApiKeySecret] = useState("");
  const [creating, setCreating] = useState(false);

  const handleCreate = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!label.trim()) return;
    setCreating(true);
    try {
      await storeActions.createAccount({
        agentId,
        label: label.trim(),
        priority,
        apiKeySecret: apiKeySecret.trim() || null,
      });
      setLabel("");
      setApiKeySecret("");
    } finally {
      setCreating(false);
    }
  };

  return (
    <ModalShell
      wide
      title={
        <>
          <KeyRound size={16} />
          <span>{t("byosTitle")}</span>
        </>
      }
      onClose={() => storeActions.closeModal()}
    >
      <div className="field-hint" style={{ marginTop: -4 }}>
        {t("byosSubtitle")}
      </div>

      {/* Add Account Form */}
      <form
        className="card-item"
        onSubmit={(e) => void handleCreate(e)}
        style={{ background: "var(--bg-canvas)" }}
      >
        <div className="form-grid-2">
          <div className="field-group">
            <label className="field-label">{t("defaultAgent")}</label>
            <Select
              value={agentId}
              onChange={setAgentId}
              options={BUILTIN_AGENT_IDS.map((id) => {
                const meta = getAgentMeta(id, customAgents);
                return { value: id, label: meta.name, dotColor: meta.colorVar };
              })}
            />
          </div>
          <div className="field-group">
            <label className="field-label">{t("accountLabel")}</label>
            <input
              className="input"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. Work Pro #2"
              required
            />
          </div>
        </div>

        <div className="form-grid-2">
          <div className="field-group">
            <label className="field-label">{t("accountPriority")}</label>
            <input
              type="number"
              className="input"
              value={priority}
              onChange={(e) => setPriority(Number(e.target.value))}
            />
          </div>
          <div className="field-group">
            <label className="field-label">{t("apiKeyOptional")}</label>
            <input
              type="password"
              className="input mono"
              value={apiKeySecret}
              onChange={(e) => setApiKeySecret(e.target.value)}
              placeholder="sk-..."
            />
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={creating || !label.trim()}
          >
            <Plus size={13} />
            <span>{t("addAccount")}</span>
          </button>
        </div>
      </form>

      {/* Accounts Pool List */}
      {accounts.length === 0 ? (
        <div style={{ textAlign: "center", padding: 20, color: "var(--ink-muted)" }}>
          {t("noAccounts")}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {accounts.map((acc) => {
            const inCooldown =
              acc.cooldownUntil != null &&
              Date.parse(acc.cooldownUntil) > Date.now();
            return (
              <div key={acc.accountId} className="card-item">
                <div className="card-row">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <AgentBadge agentId={acc.agentId} />
                    <strong style={{ fontSize: 13 }}>{acc.label}</strong>
                    <span className="badge badge-neutral mono">
                      P{acc.priority}
                    </span>
                    <span
                      className={`badge ${acc.enabled ? "badge-ok" : "badge-neutral"}`}
                    >
                      {acc.enabled ? t("enabled") : t("disabled")}
                    </span>
                    {inCooldown && (
                      <span
                        className="badge badge-warn"
                        title={acc.lastError ?? ""}
                      >
                        <Clock size={11} />
                        <span>{t("cooldownActive")}</span>
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {inCooldown && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() =>
                          void storeActions.clearAccountCooldown(acc.accountId)
                        }
                      >
                        <RotateCcw size={11} />
                        <span>{t("clearCooldown")}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() =>
                        void storeActions.launchAccountLogin(acc.accountId)
                      }
                    >
                      <Terminal size={11} />
                      <span>{t("launchLogin")}</span>
                    </button>

                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() =>
                        void storeActions.updateAccount(
                          acc.accountId,
                          null,
                          null,
                          !acc.enabled
                        )
                      }
                    >
                      {acc.enabled ? t("disabled") : t("enabled")}
                    </button>

                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      onClick={() =>
                        void storeActions.deleteAccount(acc.accountId)
                      }
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                <div
                  className="mono"
                  style={{ fontSize: 11, color: "var(--ink-muted)" }}
                >
                  HOME: {acc.homeDir}
                </div>
                {acc.lastError && (
                  <div
                    style={{
                      fontSize: 11.5,
                      color: "var(--status-danger)",
                    }}
                  >
                    {acc.lastError}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </ModalShell>
  );
};

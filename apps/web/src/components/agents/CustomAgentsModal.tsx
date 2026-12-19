/**
 * @file 自定义本地 ACP / Stdio Agent 注册与管理弹窗（CustomAgentsModal）。
 */
import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentProtocolKind, CustomAgentConfig } from "@ollie/contracts";
import { PlusIcon, TerminalIcon, Trash2Icon, XIcon } from "../icons/Icons.tsx";

export interface CustomAgentsModalProps {
  open: boolean;
  customAgents: readonly CustomAgentConfig[];
  busy?: boolean;
  onClose(): void;
  onRegister(agent: CustomAgentConfig): Promise<void> | void;
  onRemove(agentId: string): Promise<void> | void;
}

export function CustomAgentsModal({
  open,
  customAgents,
  busy = false,
  onClose,
  onRegister,
  onRemove,
}: CustomAgentsModalProps) {
  const headingId = useId();
  const [agentId, setAgentId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [protocol, setProtocol] = useState<AgentProtocolKind>("acp");
  const [commandText, setCommandText] = useState("");
  const [envKeysText, setEnvKeysText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = agentId.trim().toLowerCase();
    const command = commandText
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!/^[a-z][a-z0-9-]*$/.test(id)) {
      setError("Agent ID must start with a lowercase letter and contain only a-z, 0-9, or '-'.");
      return;
    }
    if (command.length === 0) {
      setError("Command is required (e.g. `opencode acp`).");
      return;
    }
    const envAllowlist = envKeysText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    setError(null);
    try {
      await onRegister({
        agentId: id,
        displayName: displayName.trim() || id,
        protocol,
        command,
        ...(envAllowlist.length > 0 ? { envAllowlist } : {}),
        source: "registered",
      });
      setAgentId("");
      setDisplayName("");
      setCommandText("");
      setEnvKeysText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <section className="project-modal accounts-modal" role="dialog" aria-modal="true" aria-labelledby={headingId}>
        <header className="directory-dialog-heading">
          <div>
            <span className="directory-dialog-eyebrow">CUSTOM LOCAL AGENTS</span>
            <h2 id={headingId}>ACP &amp; Stdio CLI Agents</h2>
          </div>
          <button type="button" className="directory-dialog-close" disabled={busy} onClick={onClose}>
            <XIcon size={17} />
          </button>
        </header>

        <div className="project-modal-body accounts-modal-body">
          <form className="accounts-register-card" onSubmit={(e) => void handleSubmit(e)}>
            <div className="accounts-register-title">
              <TerminalIcon size={14} />
              <span>Register Custom Local CLI Agent</span>
            </div>
            <div className="project-settings-grid">
              <label className="project-config-field">
                <span className="project-config-label">Agent ID</span>
                <input
                  type="text"
                  className="project-config-input project-settings-mono"
                  placeholder="e.g. opencode"
                  value={agentId}
                  disabled={busy}
                  onChange={(e) => setAgentId(e.target.value)}
                />
              </label>
              <label className="project-config-field">
                <span className="project-config-label">Display Name</span>
                <input
                  type="text"
                  className="project-config-input"
                  placeholder="e.g. OpenCode"
                  value={displayName}
                  disabled={busy}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>
              <label className="project-config-field">
                <span className="project-config-label">Protocol</span>
                <select
                  className="project-config-input"
                  value={protocol}
                  disabled={busy}
                  onChange={(e) => setProtocol(e.target.value as AgentProtocolKind)}
                >
                  <option value="acp">ACP v1 (Recommended)</option>
                  <option value="generic-stdio">Generic JSON-RPC Stdio</option>
                </select>
              </label>
              <label className="project-config-field">
                <span className="project-config-label">Env Allowlist (optional)</span>
                <input
                  type="text"
                  className="project-config-input project-settings-mono"
                  placeholder="OPENAI_API_KEY, CUSTOM_KEY"
                  value={envKeysText}
                  disabled={busy}
                  onChange={(e) => setEnvKeysText(e.target.value)}
                />
              </label>
            </div>
            <label className="project-config-field">
              <span className="project-config-label">Command (argv)</span>
              <input
                type="text"
                className="project-config-input project-settings-mono"
                placeholder="e.g. opencode acp"
                value={commandText}
                disabled={busy}
                onChange={(e) => setCommandText(e.target.value)}
              />
            </label>
            {error && <div className="directory-error">{error}</div>}
            <div className="accounts-register-actions">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                <PlusIcon size={13} />
                <span>Register Agent</span>
              </button>
            </div>
          </form>

          {customAgents.length === 0 ? (
            <div className="accounts-empty-state">
              <TerminalIcon size={20} />
              <strong>No custom agents registered</strong>
              <p>Add any ACP-compatible local CLI above or under <code>[agents.&lt;id&gt;]</code> in <code>~/.ollie/config.toml</code>.</p>
            </div>
          ) : (
            <div className="accounts-list">
              {customAgents.map((cfg) => (
                <div key={cfg.agentId} className="account-card">
                  <div className="account-card-main">
                    <div className="account-card-title-row">
                      <strong>{cfg.displayName}</strong>
                      <code className="account-id-code">{cfg.agentId}</code>
                      <span className="badge muted">{cfg.protocol}</span>
                    </div>
                    <div className="account-home-strip">
                      <span>CMD</span>
                      <code>{cfg.command.join(" ")}</code>
                    </div>
                  </div>
                  <div className="account-card-actions">
                    <button
                      type="button"
                      className="btn btn-icon account-delete-icon-btn"
                      disabled={busy}
                      title={`Remove ${cfg.displayName}`}
                      onClick={() => void onRemove(cfg.agentId)}
                    >
                      <Trash2Icon size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <footer className="directory-dialog-footer">
          <span className="accounts-footer-hint">Registered custom agents appear immediately in the Agent selector.</span>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Done
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}

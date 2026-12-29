import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Server, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../i18n";
import { pushToast, storeActions } from "../ipc/store";
import type { McpServerConfig } from "../ipc/types";
import {
  hasStoredMcpEnvSecrets,
  mcpServerDraft,
  parseMcpServerDraft,
  storedMcpEnvKeys,
  type McpDraftError,
  type McpServerDraft,
} from "../utils/mcpServers";
import { ToolDisclosure, ToolRow } from "./ToolRow";
import "./external-mcp.css";

interface ExternalMcpSectionProps {
  servers: McpServerConfig[];
  adding: boolean;
  onAddingChange: (adding: boolean) => void;
  onNewDraftChange: (dirty: boolean) => void;
}

export function ExternalMcpSection({
  servers,
  adding,
  onAddingChange,
  onNewDraftChange,
}: ExternalMcpSectionProps) {
  const { t } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (adding) setExpandedId(null);
  }, [adding]);

  // Each write replaces the full server list. Wait for it before accepting another.
  const commit = async (mcpServers: McpServerConfig[], message: string) => {
    if (busy) return false;
    setBusy(true);
    try {
      if (!(await storeActions.updateSettings({ mcpServers }))) return false;
      pushToast(message, "info");
      return true;
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ServerEntry
        servers={servers}
        expanded={adding}
        onExpandedChange={onAddingChange}
        onDraftChange={onNewDraftChange}
        busy={busy}
        commit={commit}
      />
      {servers.map((server) => (
        <ServerEntry
          key={server.id}
          servers={servers}
          server={server}
          expanded={!adding && expandedId === server.id}
          onExpandedChange={(open) => {
            if (open) {
              onAddingChange(false);
              setExpandedId(server.id);
            } else {
              setExpandedId((id) => id === server.id ? null : id);
            }
          }}
          busy={busy}
          commit={commit}
        />
      ))}
      {servers.length === 0 && !adding && (
        <div className="mcp-empty-state">
          <div className="mcp-empty-head">
            <Server size={16} aria-hidden />
            <span className="mcp-empty-title">{t("mcpEmptyTitle")}</span>
          </div>
          <p className="mcp-empty-hint">{t("mcpEmptyHint")}</p>
        </div>
      )}
      {servers.length > 0 && (
        <div className="mcp-injection-footnote">
          <ShieldCheck size={14} aria-hidden />
          <span>{t("mcpInjectionFootnote")}</span>
        </div>
      )}
    </>
  );
}

interface ServerEntryProps {
  servers: McpServerConfig[];
  server?: McpServerConfig;
  expanded: boolean;
  onExpandedChange: (open: boolean) => void;
  onDraftChange?: (dirty: boolean) => void;
  busy: boolean;
  commit: (next: McpServerConfig[], message: string) => Promise<boolean>;
}

// Drafts belong to their rows. Only the expanded entry needs a mounted editor.
function ServerEntry({
  servers,
  server,
  expanded,
  onExpandedChange,
  onDraftChange,
  busy,
  commit,
}: ServerEntryProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<McpServerDraft | null>(null);
  const updateDraft = (next: McpServerDraft | null) => {
    setDraft(next);
    onDraftChange?.(next !== null);
  };
  const editor = expanded && (
    <ServerEditor
      servers={servers}
      server={server}
      busy={busy}
      commit={commit}
      draft={draft}
      onChange={updateDraft}
      onClose={() => {
        updateDraft(null);
        onExpandedChange(false);
      }}
    />
  );
  if (!server) return editor;

  return (
    <ToolRow
      icon={Server}
      name={server.name}
      serviceId={server.id}
      description={
        server.transport === "streamable-http"
          ? `HTTP · ${server.url ?? ""}`
          : [server.command, ...server.args].join(" ")
      }
      status={draft ? t("mcpDraft") : t(server.enabled ? "enabled" : "mcpDisabled")}
      tone={draft ? "warn" : server.enabled ? "ok" : "neutral"}
      enabled={server.enabled}
      toggleDisabled={busy}
      onToggle={(enabled) => void commit(
        servers.map((item) => item.id === server.id ? { ...item, enabled } : item),
        t(enabled ? "mcpServerEnabledToast" : "mcpServerDisabledToast", { name: server.name })
      )}
      expanded={expanded}
      onExpand={() => onExpandedChange(!expanded)}
    >
      {editor}
    </ToolRow>
  );
}

interface ServerEditorProps extends Pick<ServerEntryProps, "server" | "servers" | "busy" | "commit"> {
  draft: McpServerDraft | null;
  onChange: (next: McpServerDraft | null) => void;
  onClose: () => void;
}

function ServerEditor({ server, servers, busy, commit, draft, onChange, onClose }: ServerEditorProps) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const initial = mcpServerDraft(server);
  const values = draft ?? initial;
  const isHttp = values.transport === "streamable-http";
  const storedSecrets = hasStoredMcpEnvSecrets(server);
  const storedKeys = storedMcpEnvKeys(server);
  const [error, setError] = useState<McpDraftError | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [advanced, setAdvanced] = useState(
    values.args !== initial.args || values.env !== initial.env || Boolean(values.clearEnv)
  );
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!server) form.current?.scrollIntoView({ block: "nearest" });
  }, [server]);

  useEffect(() => {
    if (!error) return;
    const input = form.current?.elements.namedItem(error.field);
    if (input instanceof HTMLElement) input.focus();
  }, [error]);

  const updateValues = (next: McpServerDraft) => {
    setError(null);
    const dirty =
      next.name !== initial.name ||
      next.id !== initial.id ||
      (next.transport ?? "stdio") !== (initial.transport ?? "stdio") ||
      (next.url ?? "") !== (initial.url ?? "") ||
      next.command !== initial.command ||
      next.args !== initial.args ||
      next.env !== initial.env ||
      Boolean(next.clearEnv) !== Boolean(initial.clearEnv);
    onChange(dirty ? next : null);
  };

  const field = (key: "name" | "id" | "command" | "url" | "args" | "env") => ({
    name: key,
    value: values[key] ?? "",
    "aria-invalid": error?.field === key,
    disabled: busy || confirmDelete || (key === "env" && Boolean(values.clearEnv)),
    onChange: ({ target }: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      updateValues({
        ...values,
        [key]: target.value,
        ...(key === "env" ? { clearEnv: false } : {}),
      });
    },
  });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || confirmDelete) return;
    const next = parseMcpServerDraft(values, servers, server);
    if ("error" in next) {
      if (next.field === "env") setAdvanced(true);
      setError(next);
      return;
    }
    const updated = server
      ? servers.map((item) => item.id === server.id ? next : item)
      : [next, ...servers];
    const message = t(server ? "mcpServerUpdatedToast" : "mcpServerAddedToast", { name: next.name });
    if (await commit(updated, message)) onClose();
  };

  const remove = async () => {
    if (!server || !confirmDelete) return;
    const next = servers.filter((item) => item.id !== server.id);
    if (await commit(next, t("mcpServerDeletedToast", { name: server.name }))) onClose();
  };

  const draftEnvCount = values.env.split(/\r?\n/).filter((line) => line.trim()).length;
  const envCount = storedSecrets
    ? (values.clearEnv ? 0 : draftEnvCount > 0 ? draftEnvCount : storedKeys.length)
    : draftEnvCount;

  return (
    <form
      className={server ? "mcp-inline-editor" : "mcp-server-form mcp-inline-new"}
      ref={form}
      aria-label={t(server ? "mcpEditServer" : "mcpAddServer")}
      onSubmit={save}
      noValidate
      autoComplete="off"
    >
      {!server && <h3>{t("mcpAddServer")}</h3>}
      <div className="mcp-field-pair">
        <label className="field-group">
          <span className="field-label">{t("mcpServerNameLabel")}</span>
          <input
            className="input"
            {...field("name")}
            autoFocus={!server}
            placeholder={t("mcpServerNamePlaceholder")}
            required
          />
        </label>
        <label className="field-group">
          <span className="field-label">{t("mcpServerIdLabel")}</span>
          <input
            className="input mono"
            {...field("id")}
            title={t("mcpServerIdHint")}
            placeholder={t("mcpServerIdPlaceholder")}
            spellCheck={false}
            required
          />
        </label>
      </div>
      <div className="field-group">
        <span className="field-label">{zh ? "传输方式" : "Transport"}</span>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className={`btn btn-sm${!isHttp ? " btn-primary" : ""}`}
            disabled={busy || confirmDelete}
            onClick={() => updateValues({ ...values, transport: "stdio" })}
          >
            {zh ? "本地 Stdio" : "Local Stdio"}
          </button>
          <button
            type="button"
            className={`btn btn-sm${isHttp ? " btn-primary" : ""}`}
            disabled={busy || confirmDelete}
            onClick={() => updateValues({ ...values, transport: "streamable-http", url: values.url ?? "" })}
          >
            {zh ? "远端 Streamable HTTP" : "Remote Streamable HTTP"}
          </button>
        </div>
      </div>
      {isHttp ? (
        <label className="field-group">
          <span className="field-label">{zh ? "服务 URL (HTTPS / localhost)" : "Endpoint URL (HTTPS / localhost)"}</span>
          <input
            className="input mono"
            {...field("url")}
            placeholder="https://mcp.example.com/mcp"
            spellCheck={false}
            required
          />
        </label>
      ) : (
        <label className="field-group">
          <span className="field-label">{t("mcpServerCommandLabel")}</span>
          <input
            className="input mono"
            {...field("command")}
            placeholder={t("mcpServerCommandPlaceholder")}
            spellCheck={false}
            required
          />
        </label>
      )}
      <ToolDisclosure
        icon={SlidersHorizontal}
        label={isHttp ? (zh ? "请求头与认证" : "Headers & Authentication") : t("mcpAdvancedFields")}
        status={envCount ? t("mcpEnvCount", { count: envCount }) : undefined}
        open={advanced}
        onOpenChange={setAdvanced}
      >
        {!isHttp && (
          <label className="field-group">
            <span className="field-label">{t("mcpServerArgsLabel")}</span>
            <textarea
              className="textarea mono"
              {...field("args")}
              rows={2}
              placeholder={t("mcpServerArgsPlaceholder")}
              spellCheck={false}
            />
            <span className="field-hint">{t("mcpServerArgsHint")}</span>
          </label>
        )}
        <label className="field-group">
          <span className="field-label">
            {isHttp ? (zh ? "HTTP 请求头（可选，存入系统凭据库）" : "HTTP Headers (Optional, stored in OS keychain)") : t("mcpServerEnvLabel")}
          </span>
          {storedSecrets && (
            <div className="field-hint" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span>
                {values.clearEnv
                  ? t("mcpServerEnvClearing")
                  : t("mcpServerEnvStored", { keys: storedKeys.join(", ") })}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy || confirmDelete}
                onClick={() => updateValues({ ...values, env: "", clearEnv: !values.clearEnv })}
              >
                {values.clearEnv ? t("mcpServerEnvKeep") : t("mcpServerEnvClear")}
              </button>
            </div>
          )}
          <textarea
            className="textarea mono"
            {...field("env")}
            rows={3}
            placeholder={
              storedSecrets
                ? t("mcpServerEnvReplacePlaceholder")
                : isHttp
                  ? "Authorization=Bearer ...\nX-API-Key=..."
                  : t("mcpServerEnvPlaceholder")
            }
            spellCheck={false}
          />
          <span className="field-hint">{t("mcpServerEnvHint")}</span>
        </label>
      </ToolDisclosure>
      {error && (
        <div className="agent-error-text" role="alert">
          {t(error.error, error.vars)}
        </div>
      )}
      <div className="mcp-form-actions mcp-editor-actions">
        {server && confirmDelete ? (
          <>
            <span role="alert">{t("mcpDeleteConfirm", { name: server.name })}</span>
            <button type="button" className="btn btn-sm" autoFocus disabled={busy}
              onClick={() => setConfirmDelete(false)}>
              {t("cancel")}
            </button>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy}
              onClick={() => void remove()}>
              {t("mcpConfirmDelete")}
            </button>
          </>
        ) : (
          <>
            {server && (
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                onClick={() => setConfirmDelete(true)}>
                {t("mcpDeleteAction")}
              </button>
            )}
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onClose}>
              {t("cancel")}
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              {t("mcpSaveServer")}
            </button>
          </>
        )}
      </div>
    </form>
  );
}

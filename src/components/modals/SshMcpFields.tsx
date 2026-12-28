import { useState } from "react";
import { useI18n } from "../../i18n";
import { useStoreSelector } from "../../ipc/store";
import type { SshMcpServer } from "../../ipc/types";
import { Switch } from "../Switch";

function same(a: SshMcpServer, b: SshMcpServer) {
  return a.id === b.id && a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args);
}

export function useSshMcp(initial: SshMcpServer[] = []) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const configured = useStoreSelector((s) => s.settings.mcpServers);
  const [grants, setGrants] = useState(initial);
  const available = (configured ?? []).filter((s) => s.enabled &&
    !/^ollie_(browser|computer)$/i.test(s.id) && /^[a-z0-9_-]{1,128}$/i.test(s.id) &&
    /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(s.command) && s.args.length <= 64 &&
    s.args.every((a) => !/\p{Cc}/u.test(a) && new TextEncoder().encode(a).length <= 4096));
  // Pin the displayed arguments. Never pass an environment or adopt edited
  // commands on the strength of a previously approved server id.
  const servers = grants.filter((g) => available.some((s) => same(g, s)));
  const stale = servers.length !== grants.length;
  const fields = (disabled: boolean) => (
    <details className="ssh-inset ssh-mcp" open={stale || undefined}>
      <summary>
        {zh ? "远端 MCP 工具" : "Remote MCP tools"} · {servers.length}
      </summary>
      <div className="ssh-subtle">
        {zh ? "所选命令和参数将发到此项目的 SSH 主机执行。请确认参数中没有密钥。不会发送本机环境变量，审查轮次不注入工具。"
          : "Selected commands and arguments run on this project's SSH host. Check arguments for secrets. Local environment variables and review sessions are excluded."}
      </div>
      {stale && <span role="alert" className="field-hint">{zh
        ? "部分命令已变化或停用。保存时会移除旧授权，请重新选择需要的工具。"
        : "Some commands changed or were disabled. Saving clears stale grants. Choose the tools to enable again."}</span>}
      {!available.length && <div className="ssh-subtle">{zh
        ? "请先在设置中启用外部 MCP 服务，并使用远端 PATH 可找到的命令名。"
        : "Enable an external MCP server in Settings using a command available on the remote PATH."}</div>}
      {available.map(({ id, name, command, args }) => {
        const checked = servers.some((s) => s.id === id);
        return (
          <Switch key={id} label={name || id} checked={checked}
            disabled={disabled || (!checked && servers.length >= 32)}
            description={JSON.stringify([command, ...args])}
            onChange={(enabled) => setGrants([
              ...grants.filter((g) => g.id !== id),
              ...(enabled ? [{ id, command, args }] : []),
            ])} />
        );
      })}
    </details>
  );
  return { servers, fields };
}

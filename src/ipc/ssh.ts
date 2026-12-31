import type { ConnectSshInput, SshBinding, SshProbe, SshProxy, SshTarget } from "./types.ts";

export function sshLabel(target: SshTarget): string {
  return (target.user ? target.user + "@" : "") + target.host +
    (target.port && target.port !== 22 ? ":" + target.port : "");
}

export function sshProxyDraft(proxy?: SshProxy | null) {
  return { enabled: proxy != null, custom: proxy?.port != null, port: String(proxy?.port ?? "") };
}

export function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

// Explicit null switches forwarding off. An incomplete custom port must block
// saving instead of silently switching to the built-in network route.
export function parseSshProxy(draft: ReturnType<typeof sshProxyDraft>): SshProxy | null | undefined {
  if (!draft.enabled) return null;
  if (!draft.custom) return { port: null };
  const port = draft.port.trim();
  if (!/^\d+$/.test(port) || !validPort(Number(port))) return undefined;
  return { port: Number(port) };
}

// A selected alias inherits its SSH config. Avoid silently overriding User or
// Port when these optional manual fields are left blank.
export function parseSshTarget(host: string, user: string, port: string): SshTarget | null {
  host = host.trim();
  user = user.trim();
  port = port.trim();
  if (!host || host.startsWith("-") || /[\s/@]/.test(host)) return null;
  if (user && (user.startsWith("-") || /[\s/@]/.test(user))) return null;
  if (port && (!/^\d+$/.test(port) || !validPort(Number(port)))) return null;
  return { host, user: user || null, port: port ? Number(port) : null };
}

// Keep a challenge or transient remote metadata out of persisted projects.
export function sshBinding({ target, identity, address }: SshProbe): SshBinding {
  return { target, identity, address };
}

export function confirmSshProbe(probe: SshProbe, existing?: SshBinding | null): ConnectSshInput | null {
  const { target, state, fingerprint, identity } = probe;
  if (state === "untrusted" && fingerprint && identity && !existing) {
    return { target, fingerprint, expectedIdentity: identity };
  }
  if (state === "install_required" && identity && (!existing || identity === existing.identity)) {
    return { target, install: true, expectedIdentity: identity };
  }
  return null;
}

// Remote Linux paths must not be split or normalized by the local OS.
export function remoteChild(path: string, name: string) {
  return (path === "/" ? "" : path) + "/" + name;
}

export function remoteParent(path: string) {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

// Claude's stream-json protocol does not accept in-flight user messages.
export function supportsSshSteering(agentId: string) {
  return agentId === "codex" || agentId === "antigravity" || agentId === "dsh" || agentId === "ollie";
}

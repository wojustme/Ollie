(pid, busy, hidden, language, ttl) => {
  // This global belongs to Ollie's isolated world. Never query or remove a
  // page-owned element just because it has the same marker attribute.
  const key = "__ollieControlIndicator";
  let badge = globalThis[key];
  const allowed = /^(https?|file):$/.test(location.protocol) ||
    (location.protocol === "about:" && location.pathname === "blank") ||
    (location.protocol === "data:" && document.contentType === "text/html");
  if (window !== window.top || !allowed || !document.documentElement ||
      document.documentElement.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
      !Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(ttl) || ttl <= 0) {
    badge?.remove();
    return false;
  }

  if (badge && badge.host.parentNode !== document.documentElement) {
    badge.remove();
    badge = null;
  }
  if (!badge) {
    // Individual CSSOM property writes work on pages that disallow inline styles.
    const style = (node, properties) => {
      for (const [name, value] of Object.entries(properties)) {
        node.style.setProperty(name, value, "important");
      }
    };
    const host = document.createElement("div");
    host.setAttribute("data-ollie-control", "");
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    style(host, {
      all: "initial", position: "fixed", top: "max(6px, env(safe-area-inset-top, 0px))",
      left: "0", right: "0", margin: "0 auto", width: "max-content",
      "max-width": "calc(100% - 12px)", "z-index": "2147483647",
      "pointer-events": "none", "user-select": "none", direction: "ltr",
      "unicode-bidi": "isolate", "white-space": "nowrap",
      font: '500 12px/1 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
    });
    const shadow = host.attachShadow({ mode: "closed" });
    const pill = document.createElement("div");
    style(pill, {
      display: "flex", "align-items": "center", gap: "8px", height: "26px",
      "box-sizing": "border-box", padding: "0 11px", overflow: "hidden",
      color: "#e5ebf6", background: "#1c2533", "border-radius": "999px",
      border: "1px solid rgba(255,255,255,.20)",
      "box-shadow": "0 2px 8px rgba(13,24,40,.24), 0 1px 2px rgba(13,24,40,.12)",
    });
    shadow.append(pill);
    const item = properties => {
      const node = document.createElement("span");
      style(node, properties);
      pill.append(node);
      return node;
    };
    const dot = item({ flex: "0 0 6px", height: "6px", "border-radius": "50%" });
    const name = item({ "font-weight": "700" });
    name.textContent = "Ollie";
    const status = item({ overflow: "hidden", "text-overflow": "ellipsis" });
    const process = item({
      color: "#c3cfe1", font: "500 11px/1.15 ui-monospace, monospace",
      "border-left": "1px solid rgba(255,255,255,.22)", "padding-left": "8px",
    });

    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    const remove = () => {
      clearTimeout(badge.timer);
      events.abort();
      host.remove();
      if (globalThis[key] === badge) delete globalThis[key];
    };
    const checkExpiry = () => {
      if (Date.now() >= badge.expires) remove();
    };
    badge = globalThis[key] = { host, dot, name, status, process, remove };
    // Background tabs can suspend timers. Drop the host before a BFCache entry
    // is frozen, and recheck wall time whenever a suspended document returns.
    window.addEventListener("pagehide", remove, options);
    window.addEventListener("pageshow", checkExpiry, options);
    document.addEventListener("visibilitychange", checkExpiry, options);
    document.addEventListener("resume", checkExpiry, options);
    document.documentElement.append(host);
  }

  clearTimeout(badge.timer);
  badge.expires = Date.now() + ttl;
  badge.timer = setTimeout(badge.remove, ttl);
  if (badge.hidden !== hidden) {
    badge.host.style.setProperty("display", hidden ? "none" : "block", "important");
    badge.hidden = hidden;
  }
  if (badge.busy !== busy) {
    const rgb = busy ? "96,165,250" : "80,219,157";
    badge.dot.style.background = "rgb(" + rgb + ")";
    badge.dot.style.boxShadow = "0 0 0 3px rgba(" + rgb + ",.20)";
    badge.name.style.color = busy ? "#93c5fd" : "#fff";
    badge.status.style.color = busy ? "#93c5fd" : "inherit";
    badge.busy = busy;
  }
  const label = language === "zh" ? (busy ? "正在操作" : "已连接") : (busy ? "In control" : "Connected");
  if (badge.status.textContent !== label) badge.status.textContent = label;
  if (badge.pid !== pid) {
    badge.process.textContent = "PID " + pid;
    badge.pid = pid;
  }
  return true;
}

import React, { useCallback, useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Loader2 } from "lucide-react";
import type { PrototypeSummary } from "../ipc/types.ts";
import { prototypeStatus } from "../prototypes/model.ts";
import { resolveMobilePrototypeFrameUrl } from "./model.ts";
import { isMobileTauriRuntime, remoteApi } from "./transport.ts";
import { formatMobileError } from "./utils.ts";

export interface MobilePrototypeViewProps {
  threadId: string;
  prototypes: readonly PrototypeSummary[];
}

function mobilePrototypeFrameUrl(): string {
  return resolveMobilePrototypeFrameUrl({
    isTauri: isMobileTauriRuntime(),
    convertFileSrc,
  });
}

function constrainMobileFrameNavigation(url: string) {
  if (typeof document === "undefined") return;
  if (document.getElementById("ollie-prototype-frame-policy")) return;
  const meta = document.createElement("meta");
  meta.id = "ollie-prototype-frame-policy";
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = `frame-src ${url};`;
  document.head.append(meta);
}

interface SandboxedMobilePrototypeFrameProps {
  html: string;
  title: string;
}

const SandboxedMobilePrototypeFrame: React.FC<SandboxedMobilePrototypeFrameProps> = React.memo(
  ({ html, title }) => {
    const frameRef = useRef<HTMLIFrameElement>(null);
    const channelRef = useRef<MessagePort | null>(null);
    const didRenderRef = useRef(false);
    const [url] = useState(() => {
      const nextUrl = mobilePrototypeFrameUrl();
      constrainMobileFrameNavigation(nextUrl);
      return nextUrl;
    });
    const [session] = useState(() => crypto.randomUUID());
    const [rendered, setRendered] = useState(false);
    const [issue, setIssue] = useState<string | null>(null);

    const initialize = useCallback(() => {
      if (channelRef.current || !frameRef.current?.contentWindow) return;
      const { port1, port2 } = new MessageChannel();
      channelRef.current = port1;
      frameRef.current.contentWindow.postMessage(
        { type: "ollie-prototype-init", session, html },
        "*",
        [port2]
      );
    }, [html, session]);

    useEffect(() => {
      return () => {
        channelRef.current?.close();
        channelRef.current = null;
      };
    }, []);

    useEffect(() => {
      const receive = (event: MessageEvent) => {
        if (event.source !== frameRef.current?.contentWindow) return;
        if (event.data?.type === "ollie-prototype-ready") {
          initialize();
          return;
        }
        const status = prototypeStatus(event.data, session);
        if (!status) return;
        if (status.kind === "rendered") {
          didRenderRef.current = true;
          setRendered(true);
        } else {
          setIssue(status.message);
        }
      };
      window.addEventListener("message", receive);
      const timer = window.setTimeout(() => {
        if (!didRenderRef.current) {
          setIssue("隔离预览未能就绪，请重试或回到对话修复原型。");
        }
      }, 8000);
      return () => {
        window.removeEventListener("message", receive);
        window.clearTimeout(timer);
      };
    }, [initialize, session]);

    return (
      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
        }}
      >
        {!rendered && !issue && (
          <div className="om-empty-state" role="status" style={{ position: "absolute", inset: 0, zIndex: 1 }}>
            <Loader2 size={20} className="om-spin" />
            <div className="om-empty-sub">正在打开隔离预览…</div>
          </div>
        )}
        {issue && (
          <div style={{ padding: "10px 14px", flexShrink: 0 }} role="status">
            <div className="om-turn-error">{issue}</div>
          </div>
        )}
        <iframe
          ref={frameRef}
          className="om-proto-frame"
          src={url}
          sandbox="allow-scripts"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'; autoplay 'none'; payment 'none'"
          referrerPolicy="no-referrer"
          title={`${title} · 模拟交互预览`}
          onLoad={initialize}
        />
      </div>
    );
  }
);

export const MobilePrototypeView: React.FC<MobilePrototypeViewProps> = ({
  threadId,
  prototypes,
}) => {
  const [selectedId, setSelectedId] = useState<string>(prototypes[0]?.prototypeId ?? "");
  const [html, setHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep selectedId synchronized when switching threads or when prototypes change.
  useEffect(() => {
    if (prototypes.length === 0) {
      if (selectedId !== "") setSelectedId("");
      return;
    }
    if (!prototypes.some((p) => p.prototypeId === selectedId)) {
      setSelectedId(prototypes[0]!.prototypeId);
    }
  }, [prototypes, selectedId]);

  const selected =
    prototypes.find((p) => p.prototypeId === selectedId) ?? prototypes[0] ?? null;

  useEffect(() => {
    if (!selected) {
      setHtml(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setHtml(null);
    void remoteApi
      .getPrototype(threadId, selected.prototypeId, selected.version)
      .then((res) => {
        if (!cancelled) setHtml(res.html);
      })
      .catch((err) => {
        if (!cancelled) setError(formatMobileError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, selected?.prototypeId, selected?.version]);

  if (!selected) {
    return (
      <div className="om-empty-state">
        <div className="om-empty-title">暂无原型产物</div>
      </div>
    );
  }

  return (
    <div className="om-proto-view">
      {prototypes.length > 1 && (
        <div className="om-proto-picker">
          {prototypes.map((p) => (
            <button
              key={p.prototypeId}
              type="button"
              className={`om-chip${p.prototypeId === selected.prototypeId ? " active" : ""}`}
              onClick={() => setSelectedId(p.prototypeId)}
            >
              {p.title} · v{p.version}
            </button>
          ))}
        </div>
      )}

      {loading || html === null ? (
        error ? (
          <div style={{ padding: 14 }}>
            <div className="om-turn-error">{error}</div>
          </div>
        ) : (
          <div className="om-empty-state">
            <Loader2 size={20} className="om-spin" />
            <div className="om-empty-sub">正在加载沙盒原型…</div>
          </div>
        )
      ) : error ? (
        <div style={{ padding: 14 }}>
          <div className="om-turn-error">{error}</div>
        </div>
      ) : (
        <SandboxedMobilePrototypeFrame
          key={`${threadId}:${selected.prototypeId}:${selected.version}`}
          html={html}
          title={selected.title}
        />
      )}
    </div>
  );
};

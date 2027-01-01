import React, { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { PrototypeSummary } from "../ipc/types.ts";
import { remoteApi } from "./transport.ts";
import { formatMobileError } from "./utils.ts";

export interface MobilePrototypeViewProps {
  threadId: string;
  prototypes: readonly PrototypeSummary[];
}

export const MobilePrototypeView: React.FC<MobilePrototypeViewProps> = ({
  threadId,
  prototypes,
}) => {
  const [selectedId, setSelectedId] = useState<string>(prototypes[0]?.prototypeId ?? "");
  const [html, setHtml] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected =
    prototypes.find((p) => p.prototypeId === selectedId) ?? prototypes[0] ?? null;

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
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

      {loading ? (
        <div className="om-empty-state">
          <Loader2 size={20} className="om-spin" />
          <div className="om-empty-sub">正在加载沙盒原型…</div>
        </div>
      ) : error ? (
        <div style={{ padding: 14 }}>
          <div className="om-turn-error">{error}</div>
        </div>
      ) : (
        <iframe
          className="om-proto-frame"
          sandbox="allow-scripts"
          title={selected.title}
          srcDoc={html}
        />
      )}
    </div>
  );
};

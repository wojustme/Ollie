import React, { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { formatTrajectoryDuration, type TrajectoryRow } from "./model";

const CANVAS_THRESHOLD = 300;
const CELL_W = 18;
const CELL_GAP = 3;
const CELL_H = 6;
const ROW_GAP = 4;

interface TrajectorySwimlaneProps {
  rows: readonly TrajectoryRow[];
  matchedIds: ReadonlySet<string>;
  isFiltered: boolean;
  activeRowId: string | null;
  onSelectRow: (rowId: string) => void;
}

function resolveLaneToken(row: TrajectoryRow): string {
  if (row.isError) return "var(--traj-lane-err)";
  if (row.lane === "input") {
    if (row.badge === "system") return "var(--traj-lane-sys)";
    if (row.badge === "user") return "var(--traj-lane-usr)";
    return "var(--traj-lane-ctx)";
  }
  if (row.lane === "model") return "var(--traj-lane-ast)";
  return row.badge === "sub_tool" ? "var(--traj-lane-sub)" : "var(--traj-lane-tol)";
}

function badgeTitle(row: TrajectoryRow, zh: boolean): string {
  switch (row.badge) {
    case "system":
      return zh ? "系统" : "System";
    case "context":
      return zh ? "上下文" : "Context";
    case "user":
      return zh ? "用户" : "User";
    case "model":
      return zh ? "模型请求" : "Model Call";
    case "assistant":
      return row.assistantPhase === "reasoning"
        ? zh ? "Ollie · 思考" : "Ollie · Thinking"
        : "Ollie";
    case "tool":
      return zh ? "工具" : "Tool";
    case "sub_tool":
      return zh ? "子工具" : "Sub-tool";
  }
}

export const TrajectorySwimlane: React.FC<TrajectorySwimlaneProps> = React.memo(
  ({ rows, matchedIds, isFiltered, activeRowId, onSelectRow }) => {
    const { locale } = useI18n();
    const zh = locale === "zh-CN";
    const useCanvas = rows.length > CANVAS_THRESHOLD;
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
    const [themeTick, setThemeTick] = useState(0);

    const hoveredRow = hoveredIndex != null ? rows[hoveredIndex] ?? null : null;

    // Auto-scroll active block into view horizontally when selection moves
    useEffect(() => {
      if (!activeRowId || !scrollerRef.current) return;
      const idx = rows.findIndex((r) => r.rowId === activeRowId);
      if (idx < 0) return;
      const x = idx * (CELL_W + CELL_GAP);
      const el = scrollerRef.current;
      if (x < el.scrollLeft + 24 || x > el.scrollLeft + el.clientWidth - 48) {
        el.scrollTo({ left: Math.max(0, x - el.clientWidth / 2), behavior: "smooth" });
      }
    }, [activeRowId, rows]);

    // Observe theme switches separately from per-frame redraws
    useEffect(() => {
      if (!useCanvas) return;
      const observer = new MutationObserver(() => {
        setThemeTick((tick) => tick + 1);
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
      return () => observer.disconnect();
    }, [useCanvas]);

    // Canvas renderer for large sessions (>300 steps)
    useEffect(() => {
      if (!useCanvas || !canvasRef.current) return;
      const canvas = canvasRef.current;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const stepPitch = 10; // compact pitch for large traces
      const blockW = 8;
      const width = Math.max(rows.length * stepPitch + 8, 120);
      const height = CELL_H * 3 + ROW_GAP * 2 + 8;
      const pixelWidth = Math.ceil(width * dpr);
      const pixelHeight = Math.ceil(height * dpr);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const styles = getComputedStyle(canvas);
      const colors = {
        sys: styles.getPropertyValue("--traj-lane-sys").trim() || "#8d96a3",
        ctx: styles.getPropertyValue("--traj-lane-ctx").trim() || "#2ea06b",
        usr: styles.getPropertyValue("--traj-lane-usr").trim() || "#3b82f6",
        ast: styles.getPropertyValue("--traj-lane-ast").trim() || "#8b5cf6",
        tol: styles.getPropertyValue("--traj-lane-tol").trim() || "#e07c24",
        sub: styles.getPropertyValue("--traj-lane-sub").trim() || "#ea9a4e",
        err: styles.getPropertyValue("--traj-lane-err").trim() || "#dc2626",
        accent: styles.getPropertyValue("--accent").trim() || "#2557a7",
      };

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        const x = 4 + i * stepPitch;
        const trackIdx = r.lane === "input" ? 0 : r.lane === "model" ? 1 : 2;
        const y = 4 + trackIdx * (CELL_H + ROW_GAP);
        const matched = !isFiltered || matchedIds.has(r.rowId);
        ctx.globalAlpha = matched ? 1 : 0.18;
        ctx.fillStyle = r.isError
          ? colors.err
          : r.lane === "input"
            ? r.badge === "system"
              ? colors.sys
              : r.badge === "user"
                ? colors.usr
                : colors.ctx
            : r.lane === "model"
              ? colors.ast
              : r.badge === "sub_tool"
                ? colors.sub
                : colors.tol;
        ctx.beginPath();
        ctx.roundRect(x, y, blockW, CELL_H, 2);
        ctx.fill();

        if (r.rowId === activeRowId) {
          ctx.globalAlpha = 0.16;
          ctx.fillStyle = colors.accent;
          ctx.beginPath();
          ctx.roundRect(x - 1, 1, blockW + 2, height - 2, 3);
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.fillRect(x, height - 2.5, blockW, 2);
        }
      }
      ctx.globalAlpha = 1;
    }, [useCanvas, rows, matchedIds, isFiltered, activeRowId, themeTick]);

    const hoverSummary = useMemo(() => {
      if (!hoveredRow) return null;
      const turnLabel = zh ? `第 ${hoveredRow.turnSeq} 轮` : `Turn ${hoveredRow.turnSeq}`;
      const dur =
        hoveredRow.durationMs != null
          ? ` · ${formatTrajectoryDuration(hoveredRow.durationMs, locale)}`
          : "";
      const text = hoveredRow.secondaryText
        ? `${hoveredRow.primaryText} → ${hoveredRow.secondaryText}`
        : hoveredRow.primaryText;
      return `${turnLabel} · ${badgeTitle(hoveredRow, zh)}${dur} · ${text}`;
    }, [hoveredRow, zh, locale]);

    return (
      <div className="traj-swimlane-wrap" role="region" aria-label={zh ? "三轨执行泳道" : "Execution swimlane"}>
        <div className="traj-swimlane-labels" aria-hidden="true">
          <span>{zh ? "输入" : "Input"}</span>
          <span>{zh ? "模型" : "Model"}</span>
          <span>{zh ? "工具" : "Tool"}</span>
        </div>

        <div ref={scrollerRef} className="traj-swimlane-scroller">
          {useCanvas ? (
            <canvas
              ref={canvasRef}
              className="traj-swimlane-canvas"
              onMouseMove={(ev) => {
                const rect = ev.currentTarget.getBoundingClientRect();
                const idx = Math.floor((ev.clientX - rect.left - 4) / 10);
                setHoveredIndex(idx >= 0 && idx < rows.length ? idx : null);
              }}
              onMouseLeave={() => setHoveredIndex(null)}
              onClick={(ev) => {
                const rect = ev.currentTarget.getBoundingClientRect();
                const idx = Math.floor((ev.clientX - rect.left - 4) / 10);
                const target = rows[idx];
                if (target) onSelectRow(target.rowId);
              }}
            />
          ) : (
            <div className="traj-swimlane-grid">
              {rows.map((row, idx) => {
                const color = resolveLaneToken(row);
                const dimmed = isFiltered && !matchedIds.has(row.rowId);
                const isActive = row.rowId === activeRowId;
                return (
                  <button
                    key={row.rowId}
                    type="button"
                    className={`traj-lane-col${dimmed ? " is-dimmed" : ""}${isActive ? " is-active" : ""}${row.isRunning ? " is-running" : ""}`}
                    onMouseEnter={() => setHoveredIndex(idx)}
                    onMouseLeave={() => setHoveredIndex((cur) => (cur === idx ? null : cur))}
                    onClick={() => onSelectRow(row.rowId)}
                    aria-label={`${zh ? `第 ${row.turnSeq} 轮` : `Turn ${row.turnSeq}`} ${badgeTitle(row, zh)}`}
                  >
                    <span
                      className={`traj-lane-block${row.lane === "input" ? " is-filled" : ""}`}
                      style={row.lane === "input" ? { backgroundColor: color } : undefined}
                    />
                    <span
                      className={`traj-lane-block${row.lane === "model" ? " is-filled" : ""}`}
                      style={row.lane === "model" ? { backgroundColor: color } : undefined}
                    />
                    <span
                      className={`traj-lane-block${row.lane === "tool" ? " is-filled" : ""}`}
                      style={row.lane === "tool" ? { backgroundColor: color } : undefined}
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {hoverSummary && (
          <div className="traj-swimlane-hover-bar" title={hoverSummary}>
            <span className={hoveredRow?.isError ? "traj-text-danger" : undefined}>
              {hoverSummary}
            </span>
          </div>
        )}
      </div>
    );
  }
);

"use client";

import { useState } from "react";
import {
  PAD,
  RANGES,
  buildGeometry,
  formatTime,
  formatValue,
  nearestIndex,
  type HistoryPoint,
  type RangeId,
  type ValueKind,
} from "@/lib/charts/chart-math";

const W = 480;
const H = 160;

/** Presentational chart: area + line, y axis labels, and a tooltip for `activeIndex`. */
export function AreaChartView({
  points,
  kind,
  activeIndex,
  stroke = "var(--signal)",
  onHover,
  reference,
}: {
  points: HistoryPoint[];
  kind: ValueKind;
  activeIndex: number | null;
  stroke?: string;
  /** Optional capacity line (e.g. node allocatable); the y axis grows to include it. */
  reference?: number;
  onHover?: (index: number | null, x?: number) => void;
}) {
  const g = buildGeometry(points, W, H, kind, reference);
  if (!g) {
    return (
      <div
        className="flex items-center justify-center border border-dashed border-border text-sm text-muted"
        style={{ height: H }}
        data-testid="chart-empty"
      >
        No samples in this range.
      </div>
    );
  }
  const active = activeIndex != null && activeIndex < points.length ? activeIndex : null;
  const ticks = [0, 0.5, 1];
  const baseY = H - PAD.bottom;
  const tipLeft = active != null ? (g.xs[active] / W) * 100 : 0;
  return (
    <div className="relative w-full">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="history chart"
        onMouseMove={(e) => {
          if (!onHover) return;
          const r = e.currentTarget.getBoundingClientRect();
          const x = ((e.clientX - r.left) / r.width) * W;
          onHover(nearestIndex(g.xs, x), x);
        }}
        onMouseLeave={() => onHover?.(null)}
      >
        {ticks.map((f) => {
          const y = PAD.top + (1 - f) * (baseY - PAD.top);
          return (
            <g key={f}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y} y2={y} stroke="var(--border)" strokeWidth="0.5" />
              <text x={PAD.left - 4} y={y + 3} textAnchor="end" fontSize="9" fill="var(--muted)">
                {formatValue(kind, g.yMax * f)}
              </text>
            </g>
          );
        })}
        {g.refY != null ? (
          <g data-testid="reference-line">
            <line x1={PAD.left} x2={W - PAD.right} y1={g.refY} y2={g.refY} stroke="var(--danger)" strokeDasharray="4 3" strokeWidth="1" />
            <text x={W - PAD.right} y={g.refY - 2} textAnchor="end" fontSize="9" fill="var(--danger)">
              {formatValue(kind, reference ?? 0)}
            </text>
          </g>
        ) : null}
        <path d={g.area} fill={stroke} fillOpacity="0.15" data-testid="area-path" />
        <path d={g.line} fill="none" stroke={stroke} strokeWidth="1.5" data-testid="line-path" />
        <text x={PAD.left} y={H - 4} fontSize="9" fill="var(--muted)">
          {formatTime(points[0].t, false)}
        </text>
        <text x={W - PAD.right} y={H - 4} fontSize="9" textAnchor="end" fill="var(--muted)">
          {formatTime(points[points.length - 1].t, false)}
        </text>
        {active != null ? (
          <g>
            <line x1={g.xs[active]} x2={g.xs[active]} y1={PAD.top} y2={baseY} stroke="var(--muted)" strokeDasharray="2 2" />
            <circle cx={g.xs[active]} cy={g.ys[active]} r="3" fill={stroke} />
          </g>
        ) : null}
      </svg>
      {active != null ? (
        <div
          data-testid="chart-tooltip"
          className="pointer-events-none absolute top-1 border border-border bg-surface px-2 py-1 font-mono text-xs shadow-sm"
          style={{ left: `${Math.min(Math.max(tipLeft, 12), 88)}%`, transform: "translateX(-50%)" }}
        >
          <div className="text-muted">{formatTime(points[active].t)}</div>
          <div>{formatValue(kind, points[active].v)}</div>
        </div>
      ) : null}
    </div>
  );
}

/** Chart with hover state. */
export function AreaChart(props: {
  points: HistoryPoint[];
  kind: ValueKind;
  stroke?: string;
  reference?: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  return <AreaChartView {...props} activeIndex={active} onHover={(i) => setActive(i)} />;
}

export function RangeSelector({
  value,
  onChange,
  retentionDays = 60,
  disabled = false,
}: {
  value: RangeId;
  onChange: (id: RangeId) => void;
  retentionDays?: number;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="time range">
      {RANGES.map((r) => {
        const over = r.ms > retentionDays * 86400_000;
        return (
          <button
            key={r.id}
            type="button"
            aria-pressed={value === r.id}
            disabled={disabled || over}
            title={over ? `Retention is ${retentionDays}d` : r.label}
            onClick={() => onChange(r.id)}
            className={`border px-3 py-1 font-mono text-xs uppercase tracking-wide ${
              value === r.id
                ? "border-signal text-signal"
                : "border-border text-muted hover:border-signal hover:text-signal"
            } disabled:opacity-40`}
          >
            {r.label}
          </button>
        );
      })}
    </div>
  );
}

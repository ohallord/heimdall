"use client";

import { useState } from "react";
import { formatValue, type HistoryPoint, type ValueKind } from "@/lib/charts/chart-math";
import { stackSeries } from "@/lib/charts/chart-math";

export type MultiSeries = { key: string; label: string; points: HistoryPoint[] };

const W = 480;
const H = 180;
const PAD = { left: 40, right: 8, top: 8, bottom: 18 };

/** HSL palette — evenly spaced hues, readable on light + dark backgrounds. */
const PALETTE = [
  "hsl(207,80%,50%)",  // blue
  "hsl(27,90%,52%)",   // orange
  "hsl(141,60%,42%)",  // green
  "hsl(0,72%,52%)",    // red
  "hsl(280,60%,55%)",  // purple
  "hsl(185,70%,42%)",  // teal
  "hsl(55,85%,42%)",   // yellow
  "hsl(330,65%,52%)",  // pink
  "hsl(100,55%,40%)",  // lime
  "hsl(240,65%,58%)",  // indigo
  "hsl(20,70%,45%)",   // brown
];

function seriesColor(i: number): string {
  return PALETTE[i % PALETTE.length];
}

function niceMax(max: number): number {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  const n = max / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * pow;
}

function formatTime(t: string): string {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return t;
  return d.toISOString().slice(11, 16);
}

function formatDate(t: string): string {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return t;
  return d.toISOString().slice(0, 10);
}

/** Multi-line chart: each series drawn as an overlaid line + faint area fill. */
function MultiLineChart({
  series,
  kind,
  reference,
  activeIndex,
  onHover,
}: {
  series: MultiSeries[];
  kind: ValueKind;
  reference?: number;
  activeIndex: number | null;
  onHover: (i: number | null) => void;
}) {
  const nonEmpty = series.filter((s) => s.points.length > 0);
  if (nonEmpty.length === 0) {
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

  const allPoints = nonEmpty.flatMap((s) => s.points);
  const times = [...new Set(allPoints.map((p) => p.t))].sort((a, b) => a.localeCompare(b));
  const t0 = new Date(times[0]).getTime();
  const t1 = new Date(times[times.length - 1]).getTime();
  const ref = reference != null && Number.isFinite(reference) && reference > 0 ? reference : null;
  const rawMax = Math.max(...allPoints.map((p) => p.v), ref ?? 0);
  const yMax = kind === "percent" ? 100 : niceMax(rawMax);
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;

  const mapX = (t: string) => {
    const ms = new Date(t).getTime();
    return t1 === t0 ? PAD.left + iw / 2 : PAD.left + ((ms - t0) / (t1 - t0)) * iw;
  };
  const mapY = (v: number) => {
    const clamped = Math.min(Math.max(v, 0), yMax);
    return PAD.top + ih - (clamped / yMax) * ih;
  };

  const f = (n: number) => n.toFixed(1);
  const baseY = PAD.top + ih;
  const ticks = [0, 0.5, 1];

  // Find active time index from hovered x
  const timeXs = times.map((t) => mapX(t));

  // Active values at hovered time
  type ActiveEntry = { label: string; value: number; color: string };
  let activeEntries: ActiveEntry[] = [];
  let activeTime: string | null = null;
  if (activeIndex !== null && activeIndex < times.length) {
    activeTime = times[activeIndex];
    activeEntries = nonEmpty
      .map((s, i) => {
        const pt = s.points.find((p) => p.t === activeTime);
        return { label: s.label, value: pt?.v ?? NaN, color: seriesColor(i) };
      })
      .filter((e) => Number.isFinite(e.value))
      .sort((a, b) => b.value - a.value);
  }

  const handleMove = (e: React.MouseEvent<SVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < timeXs.length; i++) {
      const d = Math.abs(timeXs[i] - x);
      if (d < bd) { bd = d; best = i; }
    }
    onHover(best);
  };

  const refY = ref != null ? mapY(ref) : null;

  return (
    <div className="relative w-full" data-testid="multi-area-chart">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="multi-series history chart"
        onMouseMove={handleMove}
        onMouseLeave={() => onHover(null)}
      >
        {/* Grid lines + y-axis labels */}
        {ticks.map((f_) => {
          const y = PAD.top + (1 - f_) * ih;
          return (
            <g key={f_}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y} y2={y} stroke="var(--border)" strokeWidth="0.5" />
              <text x={PAD.left - 4} y={y + 3} textAnchor="end" fontSize="9" fill="var(--muted)">
                {formatValue(kind, yMax * f_)}
              </text>
            </g>
          );
        })}
        {/* Reference line (e.g. GPU VRAM total) */}
        {refY != null ? (
          <line
            x1={PAD.left} x2={W - PAD.right}
            y1={refY} y2={refY}
            stroke="var(--danger)"
            strokeDasharray="4 3"
            strokeWidth="1"
            data-testid="reference-line"
          />
        ) : null}
        {/* Area fills then lines (draws in reverse so first series is on top) */}
        {[...nonEmpty].reverse().map((s, ri) => {
          const i = nonEmpty.length - 1 - ri;
          const color = seriesColor(i);
          const xs = s.points.map((p) => mapX(p.t));
          const ys = s.points.map((p) => mapY(p.v));
          if (xs.length === 0) return null;
          const lineD = xs.map((x, j) => `${j === 0 ? "M" : "L"}${f(x)},${f(ys[j])}`).join(" ");
          const areaD = `${lineD} L${f(xs[xs.length - 1])},${f(baseY)} L${f(xs[0])},${f(baseY)} Z`;
          return (
            <g key={s.key}>
              <path d={areaD} fill={color} fillOpacity="0.1" />
              <path d={lineD} fill="none" stroke={color} strokeWidth="1.5" data-testid={`line-${s.key}`} />
            </g>
          );
        })}
        {/* Time axis labels */}
        <text x={PAD.left} y={H - 4} fontSize="9" fill="var(--muted)">
          {times[0] ? formatDate(times[0]) : ""}
        </text>
        <text x={W - PAD.right} y={H - 4} fontSize="9" textAnchor="end" fill="var(--muted)">
          {times[times.length - 1] ? formatTime(times[times.length - 1]) : ""}
        </text>
        {/* Crosshair */}
        {activeIndex !== null && activeIndex < timeXs.length ? (
          <line
            x1={timeXs[activeIndex]} x2={timeXs[activeIndex]}
            y1={PAD.top} y2={baseY}
            stroke="var(--muted)" strokeDasharray="2 2"
          />
        ) : null}
      </svg>
      {/* Tooltip */}
      {activeIndex !== null && activeTime && activeEntries.length > 0 ? (
        <div
          data-testid="multi-tooltip"
          className="pointer-events-none absolute top-1 z-10 border border-border bg-surface px-2 py-1 font-mono text-xs shadow-sm"
          style={{
            left: `${Math.min(Math.max((timeXs[activeIndex] / W) * 100, 12), 80)}%`,
            transform: "translateX(-50%)",
            maxWidth: "180px",
          }}
        >
          <div className="mb-1 text-muted">{activeTime.slice(11, 16)} UTC</div>
          {activeEntries.map((e) => (
            <div key={e.label} className="flex items-center gap-1">
              <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: e.color }} />
              <span className="text-muted">{e.label}</span>
              <span className="ml-auto pl-2">{formatValue(kind, e.value)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Stacked-area chart for containers / multi-process breakdowns. */
function StackedAreaChart({
  series,
  kind,
  activeIndex,
  onHover,
}: {
  series: MultiSeries[];
  kind: ValueKind;
  activeIndex: number | null;
  onHover: (i: number | null) => void;
}) {
  const nonEmpty = series.filter((s) => s.points.length > 0);
  if (nonEmpty.length === 0) {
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

  const { times, layers, max } = stackSeries(nonEmpty);
  const yMax = kind === "percent" ? Math.max(100, max) : niceMax(max || 1);
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;
  const baseY = PAD.top + ih;

  const t0 = times.length > 0 ? new Date(times[0]).getTime() : 0;
  const t1 = times.length > 1 ? new Date(times[times.length - 1]).getTime() : t0 + 1;
  const mapX = (t: string) => {
    const ms = new Date(t).getTime();
    return t1 === t0 ? PAD.left + iw / 2 : PAD.left + ((ms - t0) / (t1 - t0)) * iw;
  };
  const mapY = (v: number) => PAD.top + ih - (Math.min(Math.max(v, 0), yMax) / yMax) * ih;
  const f = (n: number) => n.toFixed(1);
  const ticks = [0, 0.5, 1];
  const timeXs = times.map((t) => mapX(t));

  type ActiveEntry = { label: string; value: number; color: string };
  let activeEntries: ActiveEntry[] = [];
  let activeTime: string | null = null;
  if (activeIndex !== null && activeIndex < times.length) {
    activeTime = times[activeIndex];
    activeEntries = layers
      .map((layer, i) => ({
        label: layer.label,
        value: layer.upper[activeIndex] - layer.lower[activeIndex],
        color: seriesColor(i),
      }))
      .filter((e) => e.value > 0)
      .sort((a, b) => b.value - a.value);
  }

  const handleMove = (e: React.MouseEvent<SVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < timeXs.length; i++) {
      const d = Math.abs(timeXs[i] - x);
      if (d < bd) { bd = d; best = i; }
    }
    onHover(best);
  };

  return (
    <div className="relative w-full" data-testid="stacked-area-chart">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="stacked area chart"
        onMouseMove={handleMove}
        onMouseLeave={() => onHover(null)}
      >
        {ticks.map((f_) => {
          const y = PAD.top + (1 - f_) * ih;
          return (
            <g key={f_}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y} y2={y} stroke="var(--border)" strokeWidth="0.5" />
              <text x={PAD.left - 4} y={y + 3} textAnchor="end" fontSize="9" fill="var(--muted)">
                {formatValue(kind, yMax * f_)}
              </text>
            </g>
          );
        })}
        {/* Stack layers (draw bottom to top) */}
        {layers.map((layer, i) => {
          const color = seriesColor(i);
          const upper = times.map((_, j) => `${j === 0 ? "M" : "L"}${f(timeXs[j])},${f(mapY(layer.upper[j]))}`).join(" ");
          const lower = [...times].reverse().map((_, j) => {
            const idx = times.length - 1 - j;
            return `L${f(timeXs[idx])},${f(mapY(layer.lower[idx]))}`;
          }).join(" ");
          return (
            <path
              key={layer.key}
              d={`${upper} ${lower} Z`}
              fill={color}
              fillOpacity="0.7"
              data-testid={`stack-${layer.key}`}
            />
          );
        })}
        <text x={PAD.left} y={H - 4} fontSize="9" fill="var(--muted)">
          {times[0] ? formatDate(times[0]) : ""}
        </text>
        <text x={W - PAD.right} y={H - 4} fontSize="9" textAnchor="end" fill="var(--muted)">
          {times[times.length - 1] ? formatTime(times[times.length - 1]) : ""}
        </text>
        {activeIndex !== null && activeIndex < timeXs.length ? (
          <line
            x1={timeXs[activeIndex]} x2={timeXs[activeIndex]}
            y1={PAD.top} y2={baseY}
            stroke="var(--muted)" strokeDasharray="2 2"
          />
        ) : null}
      </svg>
      {activeIndex !== null && activeTime && activeEntries.length > 0 ? (
        <div
          data-testid="multi-tooltip"
          className="pointer-events-none absolute top-1 z-10 border border-border bg-surface px-2 py-1 font-mono text-xs shadow-sm"
          style={{
            left: `${Math.min(Math.max((timeXs[activeIndex] / W) * 100, 12), 80)}%`,
            transform: "translateX(-50%)",
            maxWidth: "180px",
          }}
        >
          <div className="mb-1 text-muted">{activeTime.slice(11, 16)} UTC</div>
          {activeEntries.slice(0, 8).map((e) => (
            <div key={e.label} className="flex items-center gap-1">
              <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: e.color }} />
              <span className="truncate text-muted">{e.label}</span>
              <span className="ml-auto pl-2 shrink-0">{formatValue(kind, e.value)}</span>
            </div>
          ))}
          {activeEntries.length > 8 ? (
            <div className="text-muted">+{activeEntries.length - 8} more</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Legend strip below the chart. */
export function SeriesLegend({ series }: { series: MultiSeries[] }) {
  const visible = series.filter((s) => s.key !== "disk_read_sum" || true); // show all
  return (
    <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1" data-testid="series-legend">
      {visible.map((s, i) => (
        <span key={s.key} className="flex items-center gap-1 font-mono text-xs text-muted">
          <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: seriesColor(i) }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

/** Presentational: one overview chart card with a multi-series chart. */
export function OverviewChartCardView({
  id,
  title,
  unit,
  kind,
  series,
  reference,
  valueKind,
}: {
  id: string;
  title: string;
  unit: string;
  kind: "line" | "stacked";
  series: MultiSeries[];
  reference?: number;
  valueKind: ValueKind;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  return (
    <div className="border border-border bg-surface px-4 py-4" data-testid="overview-chart-card" data-card-id={id}>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold uppercase tracking-wide">{title}</h3>
        {unit ? <span className="font-mono text-xs text-muted">{unit}</span> : null}
      </div>
      {kind === "stacked" ? (
        <StackedAreaChart series={series} kind={valueKind} activeIndex={activeIndex} onHover={setActiveIndex} />
      ) : (
        <MultiLineChart series={series} kind={valueKind} reference={reference} activeIndex={activeIndex} onHover={setActiveIndex} />
      )}
      {series.length > 1 ? <SeriesLegend series={series} /> : null}
    </div>
  );
}

/** Map overview card unit string to ValueKind for formatting. */
export function unitToValueKind(unit: string): ValueKind {
  if (unit === "%" || unit === "percent") return "percent";
  if (unit === "bytes") return "bytes";
  if (unit === "rate") return "rate";
  if (unit === "°C") return "celsius";
  if (unit === "W" || unit === "watts") return "watts";
  if (unit === "ms") return "duration";
  return "count";
}

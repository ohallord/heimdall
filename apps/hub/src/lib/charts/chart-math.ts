// Pure helpers for the shared SVG area chart: units, ranges and geometry.

export type HistoryPoint = { t: string; v: number };
export type ValueKind = "percent" | "bytes" | "load" | "rate" | "count" | "celsius" | "duration" | "millicores" | "watts";

export const RANGES = [
  { id: "1h", label: "1h", ms: 3600_000 },
  { id: "12h", label: "12h", ms: 12 * 3600_000 },
  { id: "24h", label: "24h", ms: 86400_000 },
  { id: "7d", label: "7d", ms: 7 * 86400_000 },
] as const;
export type RangeId = (typeof RANGES)[number]["id"];

export function rangeWindow(id: RangeId, now: Date = new Date()): { from: Date; to: Date } {
  const r = RANGES.find((x) => x.id === id) ?? RANGES[2];
  return { from: new Date(now.getTime() - r.ms), to: now };
}

/** Query string for the existing GET /api/v1/agents/:id/metrics/history endpoint. */
export function historyQuery(input: {
  metric: "cpu" | "memory" | "disk";
  mount?: string;
  range: RangeId;
  now?: Date;
}): URLSearchParams {
  const { from, to } = rangeWindow(input.range, input.now);
  const q = new URLSearchParams({
    metric: input.metric,
    from: from.toISOString(),
    to: to.toISOString(),
  });
  if (input.metric === "disk") q.set("mount", input.mount || "/");
  return q;
}

/** Query string for a named series (Phase 38 tier 2). */
export function seriesQuery(series: string, range: RangeId, now?: Date): URLSearchParams {
  const { from, to } = rangeWindow(range, now);
  return new URLSearchParams({ series, from: from.toISOString(), to: to.toISOString() });
}

export function formatBytesValue(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = bytes;
  let i = 0;
  while (Math.abs(v) >= 1000 && i < units.length - 1) {
    v /= 1000;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function formatDuration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatValue(kind: ValueKind, v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (kind === "percent") return `${v.toFixed(1)}%`;
  if (kind === "bytes") return formatBytesValue(v);
  if (kind === "rate") return `${formatBytesValue(v)}/s`;
  if (kind === "count") return String(Math.round(v));
  if (kind === "celsius") return `${v.toFixed(1)} °C`;
  if (kind === "watts") return `${v.toFixed(1)} W`;
  if (kind === "duration") return formatDuration(v);
  if (kind === "millicores") return v >= 1000 ? `${(v / 1000).toFixed(2)} cores` : `${Math.round(v)}m`;
  return v.toFixed(2);
}

export function formatTime(t: string, withDate = true): string {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return t;
  const hm = d.toISOString().slice(11, 16);
  const day = d.toISOString().slice(5, 10);
  return withDate ? `${day} ${hm} UTC` : hm;
}

export type Geometry = {
  line: string;
  area: string;
  xs: number[];
  ys: number[];
  yMax: number;
  /** y of the optional reference line (e.g. allocatable capacity). */
  refY: number | null;
};

export const PAD = { left: 40, right: 8, top: 8, bottom: 18 };

function niceMax(max: number): number {
  if (max <= 1) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  const n = max / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * pow;
}

/** Null for an empty series: callers show an empty state, never a flat zero line. */
export function buildGeometry(
  points: HistoryPoint[],
  width: number,
  height: number,
  kind: ValueKind,
  reference?: number,
): Geometry | null {
  if (points.length === 0) return null;
  const times = points.map((p) => new Date(p.t).getTime());
  const t0 = Math.min(...times);
  const t1 = Math.max(...times);
  const ref = reference != null && Number.isFinite(reference) && reference > 0 ? reference : null;
  const yMax =
    kind === "percent" ? 100 : niceMax(Math.max(...points.map((p) => p.v), ref ?? 0));
  const iw = width - PAD.left - PAD.right;
  const ih = height - PAD.top - PAD.bottom;
  const xs = times.map((t) =>
    t1 === t0 ? PAD.left + iw / 2 : PAD.left + ((t - t0) / (t1 - t0)) * iw,
  );
  const ys = points.map((p) => {
    const v = Math.min(Math.max(p.v, 0), yMax);
    return PAD.top + ih - (v / yMax) * ih;
  });
  const f = (n: number) => n.toFixed(1);
  const line = xs.map((x, i) => `${i === 0 ? "M" : "L"}${f(x)},${f(ys[i])}`).join(" ");
  const base = PAD.top + ih;
  const area = `${line} L${f(xs[xs.length - 1])},${f(base)} L${f(xs[0])},${f(base)} Z`;
  const refY = ref != null ? PAD.top + ih - (Math.min(ref, yMax) / yMax) * ih : null;
  return { line, area, xs, ys, yMax, refY };
}

export function nearestIndex(xs: number[], x: number): number {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const d = Math.abs(xs[i] - x);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

export type StackLayer = { key: string; label: string; lower: number[]; upper: number[] };

/** Stack layers on the union of their timestamps. A bucket a layer lacks counts as zero. */
export function stackSeries(
  layers: Array<{ key: string; label: string; points: HistoryPoint[] }>,
): { times: string[]; layers: StackLayer[]; max: number } {
  const times = [...new Set(layers.flatMap((l) => l.points.map((p) => p.t)))].sort(
    (a, b) => new Date(a).getTime() - new Date(b).getTime(),
  );
  const running = times.map(() => 0);
  const out: StackLayer[] = [];
  for (const l of layers) {
    if (l.points.length === 0) continue;
    const byT = new Map(l.points.map((p) => [p.t, p.v]));
    const lower = [...running];
    times.forEach((t, i) => {
      running[i] += byT.get(t) ?? 0;
    });
    out.push({ key: l.key, label: l.label, lower, upper: [...running] });
  }
  return { times, layers: out, max: running.length ? Math.max(...running) : 0 };
}

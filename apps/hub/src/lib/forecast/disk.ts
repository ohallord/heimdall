import { getDb } from "@/lib/db/client";
import { mountPercentsForSamples } from "@/lib/metrics/mount-points";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Below this many days of data the forecast is flagged low confidence (and raw samples fill in). */
export const MIN_ROLLED_DAYS = 7;
export const MIN_R2 = 0.5;
export const DEFAULT_FORECAST_DAYS = 90;
const MIN_FORECAST_DAYS = 7;
const MAX_FORECAST_DAYS = 90;

export type DiskPoint = { tMs: number; v: number };

export type LinearForecast = {
  points: number;
  spanDays: number;
  currentPct: number;
  slopePerDay: number;
  r2: number;
  /** Days until the fitted line reaches the threshold; 0 if already past; null when not rising. */
  daysTo90: number | null;
  daysTo95: number | null;
  daysTo100: number | null;
  confidence: "ok" | "low";
};

/** Ordinary least squares over (days since first point, used %). No forecast when slope <= 0. */
export function linearForecast(points: DiskPoint[]): LinearForecast {
  const pts = [...points].sort((a, b) => a.tMs - b.tMs);
  const n = pts.length;
  const empty: LinearForecast = {
    points: n,
    spanDays: 0,
    currentPct: n ? pts[n - 1].v : 0,
    slopePerDay: 0,
    r2: 0,
    daysTo90: null,
    daysTo95: null,
    daysTo100: null,
    confidence: "low",
  };
  if (n < 2) return empty;
  const t0 = pts[0].tMs;
  const xs = pts.map((p) => (p.tMs - t0) / DAY_MS);
  const ys = pts.map((p) => p.v);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
    syy += (ys[i] - my) ** 2;
  }
  const spanDays = xs[n - 1];
  if (sxx === 0) return { ...empty, spanDays };
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  const current = intercept + slope * xs[n - 1];
  const daysTo = (target: number): number | null => {
    if (!(slope > 0)) return null;
    return current >= target ? 0 : (target - current) / slope;
  };
  return {
    points: n,
    spanDays,
    currentPct: pts[n - 1].v,
    slopePerDay: slope,
    r2,
    daysTo90: daysTo(90),
    daysTo95: daysTo(95),
    daysTo100: daysTo(100),
    confidence: spanDays < MIN_ROLLED_DAYS || r2 < MIN_R2 ? "low" : "ok",
  };
}

export type MountForecast = LinearForecast & {
  agentId: string;
  hostname: string;
  mount: string;
  /** Where the points came from: hourly rollups, or raw samples while fewer than 7 days are rolled up. */
  basis: "hourly" | "raw";
};

function clampDays(days: number | undefined): number {
  if (!Number.isFinite(days)) return DEFAULT_FORECAST_DAYS;
  return Math.min(MAX_FORECAST_DAYS, Math.max(MIN_FORECAST_DAYS, Math.round(days!)));
}

/** Soonest 95% first; mounts that will not fill (null) last, then by current usage. */
function bySoonest95(a: MountForecast, b: MountForecast): number {
  const x = a.daysTo95 ?? Infinity;
  const y = b.daysTo95 ?? Infinity;
  if (x !== y) return x - y;
  return b.currentPct - a.currentPct;
}

/**
 * Per-mount disk-fill forecast for an org from agent_mount_hourly (up to 90 days). A mount
 * with under 7 days of rolled-up history falls back to raw samples (one per hour).
 */
export async function forecastDisk(
  orgId: string,
  opts: { now?: number; days?: number } = {},
): Promise<MountForecast[]> {
  const now = opts.now ?? Date.now();
  const days = clampDays(opts.days);
  const since = new Date(now - days * DAY_MS).toISOString();
  const db = await getDb();

  const hourly = await db.query<{ agent_id: string; hostname: string; mount: string; hour: string; v: number }>(
    `SELECT h.agent_id, a.hostname, h.mount, h.hour, h.used_pct_avg AS v
     FROM agent_mount_hourly h JOIN agents a ON a.id = h.agent_id
     WHERE h.org_id = $1 AND h.hour >= $2 AND h.hour <= $3
     ORDER BY h.agent_id, h.mount, h.hour`,
    [orgId, since, new Date(now).toISOString()],
  );

  type Series = { agentId: string; hostname: string; mount: string; basis: "hourly" | "raw"; pts: DiskPoint[] };
  const series = new Map<string, Series>();
  const key = (agentId: string, mount: string) => `${agentId}\u0000${mount}`;
  for (const r of hourly.rows) {
    const k = key(r.agent_id, r.mount);
    const s = series.get(k) ?? { agentId: r.agent_id, hostname: r.hostname, mount: r.mount, basis: "hourly", pts: [] };
    s.pts.push({ tMs: new Date(r.hour).getTime(), v: Number(r.v) });
    series.set(k, s);
  }

  // Raw fallback for agents with a mount that has under 7 days rolled up (or none yet).
  const span = (s: Series) => (s.pts.length ? s.pts[s.pts.length - 1].tMs - s.pts[0].tMs : 0);
  const thin = new Set<string>();
  for (const s of series.values()) if (span(s) < MIN_ROLLED_DAYS * DAY_MS) thin.add(s.agentId);
  const withHourly = new Set([...series.values()].map((s) => s.agentId));
  const agents = await db.query<{ id: string; hostname: string }>(
    `SELECT id, hostname FROM agents WHERE org_id = $1`,
    [orgId],
  );
  for (const a of agents.rows) if (!withHourly.has(a.id)) thin.add(a.id);

  for (const a of agents.rows) {
    if (!thin.has(a.id)) continue;
    const raw = await db.query<{ agent_id: string; collected_at: string; disks_json: string }>(
      `SELECT DISTINCT ON (floor(extract(epoch from collected_at) / 3600)) agent_id, collected_at, disks_json
       FROM agent_metric_samples
       WHERE agent_id = $1 AND collected_at >= $2 AND collected_at <= $3
       ORDER BY floor(extract(epoch from collected_at) / 3600), collected_at`,
      [a.id, since, new Date(now).toISOString()],
    );
    const rawSeries = new Map<string, DiskPoint[]>();
    // Legacy rows: parse disks_json. Newer rows ('[]'): read agent_mount_points.
    const perRow = await mountPercentsForSamples(db, raw.rows);
    for (const [i, row] of raw.rows.entries()) {
      const tMs = new Date(row.collected_at).getTime();
      for (const [mount, v] of perRow[i]) {
        const list = rawSeries.get(mount) ?? [];
        list.push({ tMs, v });
        rawSeries.set(mount, list);
      }
    }
    for (const [mount, pts] of rawSeries) {
      const existing = series.get(key(a.id, mount));
      const rawSpan = pts[pts.length - 1].tMs - pts[0].tMs;
      if (existing && span(existing) >= rawSpan) continue;
      series.set(key(a.id, mount), { agentId: a.id, hostname: a.hostname, mount, basis: "raw", pts });
    }
  }

  const out: MountForecast[] = [];
  for (const s of series.values()) {
    out.push({
      agentId: s.agentId,
      hostname: s.hostname,
      mount: s.mount,
      basis: s.basis,
      ...linearForecast(s.pts),
    });
  }
  return out.sort(bySoonest95);
}

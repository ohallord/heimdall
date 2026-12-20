import { getDb } from "@/lib/db/client";
import { getHighWater, rollupEnabled } from "@/lib/rollups/state";
import { chooseStepSeconds, type HistoryPoint } from "./history";
import { getMetricsRetentionDays } from "./retention";
import { isKnownSeries, seriesRetentionDays } from "./series";

const MS = 1000;

export type SeriesHistoryResult = {
  series: string;
  from: string;
  to: string;
  stepSeconds: number;
  retentionDays: number;
  points: HistoryPoint[];
};

/**
 * History of one named series. A series the host never reported returns no points (not zeros).
 * Ranges over 24h read the hourly rollup for hours already rolled up and raw rows for the rest.
 */
export async function querySeriesHistory(input: {
  orgId: string;
  agentId: string;
  series: string;
  from: Date;
  to: Date;
  maxPoints?: number;
}): Promise<SeriesHistoryResult | { error: string; status: number }> {
  if (!isKnownSeries(input.series)) return { error: "unknown series", status: 400 };
  const maxPoints = Math.min(5000, Math.max(50, input.maxPoints ?? 2000));
  const retentionDays = seriesRetentionDays(
    input.series,
    await getMetricsRetentionDays(input.orgId),
  );
  let fromMs = input.from.getTime();
  let toMs = input.to.getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return { error: "invalid from/to", status: 400 };
  }
  if (fromMs >= toMs) return { error: "from must be before to", status: 400 };
  fromMs = Math.max(fromMs, Date.now() - retentionDays * 86_400_000);
  toMs = Math.min(toMs, Date.now());
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const stepSeconds = chooseStepSeconds(fromMs, toMs, maxPoints);
  const db = await getDb();

  let splitMs = fromMs;
  if (toMs - fromMs > 24 * 3600 * MS && rollupEnabled()) {
    const hw = await getHighWater(input.orgId, "agent_series");
    if (hw) splitMs = Math.min(Math.max(hw.getTime(), fromMs), toMs);
  }

  const merged = new Map<number, { sum: number; n: number }>();
  const add = (rows: Array<{ b: number; v: number; w: number }>) => {
    for (const r of rows) {
      const k = Number(r.b) * MS;
      const cur = merged.get(k) ?? { sum: 0, n: 0 };
      cur.sum += Number(r.v) * Number(r.w);
      cur.n += Number(r.w);
      merged.set(k, cur);
    }
  };

  if (splitMs > fromMs) {
    const hourFrom = new Date(Math.ceil(fromMs / 3_600_000) * 3_600_000).toISOString();
    const res = await db.query<{ b: number; v: number; w: number }>(
      `SELECT (floor(extract(epoch from hour) / $5) * $5)::bigint AS b,
              (sum(avg * n) / sum(n))::float8 AS v, sum(n)::float8 AS w
       FROM agent_series_hourly
       WHERE agent_id = $1 AND series = $2 AND hour >= $3::timestamptz AND hour < $4::timestamptz
       GROUP BY 1`,
      [input.agentId, input.series, hourFrom, new Date(splitMs).toISOString(), Math.max(stepSeconds, 3600)],
    );
    add(res.rows);
  }
  const rawFrom = splitMs > fromMs ? new Date(splitMs).toISOString() : fromIso;
  const raw = await db.query<{ b: number; v: number; w: number }>(
    `SELECT (floor(extract(epoch from collected_at) / $5) * $5)::bigint AS b,
            avg(value)::float8 AS v, count(*)::float8 AS w
     FROM agent_series_points
     WHERE agent_id = $1 AND series = $2
       AND collected_at >= $3::timestamptz AND collected_at <= $4::timestamptz
     GROUP BY 1`,
    [input.agentId, input.series, rawFrom, toIso, stepSeconds],
  );
  add(raw.rows);

  const points = [...merged.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, { sum, n }]) => ({ t: new Date(t).toISOString(), v: sum / n }));
  return { series: input.series, from: fromIso, to: toIso, stepSeconds, retentionDays, points };
}

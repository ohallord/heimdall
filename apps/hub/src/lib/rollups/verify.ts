import { getDb } from "@/lib/db/client";
import { mountPercentsForSamples } from "@/lib/metrics/mount-points";
import { HOUR_MS, type RollupKind } from "./state";

export type RollupMismatch = {
  kind: RollupKind;
  key: string;
  field: string;
  rollup: number;
  raw: number;
};

export type VerifyReport = {
  ok: boolean;
  checked: number;
  mismatches: RollupMismatch[];
};

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

type Db = Awaited<ReturnType<typeof getDb>>;

/**
 * Compare a deterministic pseudo-random sample of rollup rows (n, avg, max) against the raw
 * rows they were built from. Hours the raw table no longer fully covers (already purged or
 * partly purged) are skipped, not failed.
 */
export async function verifyRollups(
  orgId: string,
  opts: { sample?: number; now?: number } = {},
): Promise<VerifyReport> {
  const sample = Math.max(1, opts.sample ?? 25);
  const db = await getDb();
  const rep: VerifyReport = { ok: true, checked: 0, mismatches: [] };

  const cmp = (kind: RollupKind, key: string, field: string, rollup: number, raw: number) => {
    if (!close(rollup, raw)) rep.mismatches.push({ kind, key, field, rollup, raw });
  };
  /** First hour fully covered by raw data (raw may be partly purged before it). */
  const coveredFrom = async (table: string, col: string, unitMs = HOUR_MS) => {
    const r = await db.query<{ t: string | null }>(`SELECT min(${col}) AS t FROM ${table} WHERE org_id = $1`, [orgId]);
    if (!r.rows[0]?.t) return null;
    return Math.ceil(new Date(r.rows[0].t).getTime() / unitMs) * unitMs;
  };

  await verifyAgentMetric(db, orgId, sample, rep, cmp, coveredFrom);
  await verifyAgentMount(db, orgId, sample, rep, cmp, coveredFrom);
  await verifyOtelMetric(db, orgId, sample, rep, cmp, coveredFrom);
  rep.ok = rep.mismatches.length === 0;
  return rep;
}

type Cmp = (kind: RollupKind, key: string, field: string, rollup: number, raw: number) => void;
type Covered = (table: string, col: string) => Promise<number | null>;

async function verifyAgentMetric(db: Db, orgId: string, sample: number, rep: VerifyReport, cmp: Cmp, covered: Covered) {
  const from = await covered("agent_metric_samples", "collected_at");
  if (from == null) return;
  const rows = await db.query<Record<string, unknown>>(
    `SELECT agent_id, hour, n, cpu_avg, cpu_max, mem_avg, mem_max FROM agent_metric_hourly
     WHERE org_id = $1 AND hour >= $2 ORDER BY md5(agent_id || hour::text) LIMIT ${sample}`,
    [orgId, new Date(from).toISOString()],
  );
  for (const r of rows.rows) {
    const hour = new Date(r.hour as string);
    const raw = await db.query<Record<string, unknown>>(
      `SELECT count(*) AS n, avg(cpu_percent) AS cpu_avg, max(cpu_percent) AS cpu_max,
              avg(mem_percent) AS mem_avg, max(mem_percent) AS mem_max
       FROM agent_metric_samples WHERE agent_id = $1 AND collected_at >= $2 AND collected_at < $3`,
      [r.agent_id, hour.toISOString(), new Date(hour.getTime() + HOUR_MS).toISOString()],
    );
    rep.checked++;
    const key = `${r.agent_id}@${hour.toISOString()}`;
    for (const f of ["n", "cpu_avg", "cpu_max", "mem_avg", "mem_max"]) {
      cmp("agent_metric", key, f, Number(r[f]), Number(raw.rows[0][f]));
    }
  }
}

async function verifyAgentMount(db: Db, orgId: string, sample: number, rep: VerifyReport, cmp: Cmp, covered: Covered) {
  const from = await covered("agent_metric_samples", "collected_at");
  if (from == null) return;
  const rows = await db.query<Record<string, unknown>>(
    `SELECT agent_id, mount, hour, n, used_pct_avg, used_pct_max FROM agent_mount_hourly
     WHERE org_id = $1 AND hour >= $2 ORDER BY md5(agent_id || mount || hour::text) LIMIT ${sample}`,
    [orgId, new Date(from).toISOString()],
  );
  for (const r of rows.rows) {
    const hour = new Date(r.hour as string);
    const raw = await db.query<{ agent_id: string; collected_at: string; disks_json: string }>(
      `SELECT agent_id, collected_at, disks_json FROM agent_metric_samples WHERE agent_id = $1 AND collected_at >= $2 AND collected_at < $3`,
      [r.agent_id, hour.toISOString(), new Date(hour.getTime() + HOUR_MS).toISOString()],
    );
    const vals: number[] = [];
    const perRow = await mountPercentsForSamples(db, raw.rows, { mount: String(r.mount) });
    for (const m of perRow) {
      const v = m.get(String(r.mount));
      if (v != null) vals.push(v);
    }
    rep.checked++;
    const key = `${r.agent_id}:${r.mount}@${hour.toISOString()}`;
    cmp("agent_mount", key, "n", Number(r.n), vals.length);
    if (vals.length) {
      cmp("agent_mount", key, "used_pct_avg", Number(r.used_pct_avg), vals.reduce((a, b) => a + b, 0) / vals.length);
      cmp("agent_mount", key, "used_pct_max", Number(r.used_pct_max), Math.max(...vals));
    }
  }
}

async function verifyOtelMetric(db: Db, orgId: string, sample: number, rep: VerifyReport, cmp: Cmp, covered: Covered) {
  const from = await covered("otel_metric_samples_all", "collected_at");
  if (from == null) return;
  const rows = await db.query<Record<string, unknown>>(
    `SELECT resource_host, resource_service, metric_name, attrs_key, hour, n, avg, max FROM otel_metric_hourly
     WHERE org_id = $1 AND hour >= $2
     ORDER BY md5(resource_host || resource_service || metric_name || attrs_key || hour::text) LIMIT ${sample}`,
    [orgId, new Date(from).toISOString()],
  );
  for (const r of rows.rows) {
    const hour = new Date(r.hour as string);
    const raw = await db.query<Record<string, unknown>>(
      `SELECT count(*) AS n, avg(value) AS avg, max(value) AS max FROM otel_metric_samples_all
       WHERE org_id = $1 AND COALESCE(resource_host, '') = $2 AND COALESCE(resource_service, '') = $3
         AND metric_name = $4 AND md5(attributes_json) = $5
         AND collected_at >= $6 AND collected_at < $7`,
      [
        orgId,
        r.resource_host,
        r.resource_service,
        r.metric_name,
        r.attrs_key,
        hour.toISOString(),
        new Date(hour.getTime() + HOUR_MS).toISOString(),
      ],
    );
    rep.checked++;
    const key = `${r.resource_host}/${r.resource_service}/${r.metric_name}/${r.attrs_key}@${hour.toISOString()}`;
    for (const f of ["n", "avg", "max"]) cmp("otel_metric", key, f, Number(r[f]), Number(raw.rows[0][f]));
  }
}

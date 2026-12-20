import type { SqlClient } from "@/lib/db/types";
import { extractDiskPercents } from "./history";

/**
 * Host samples are numeric only (Phase 26C). A new agent_metric_samples row stores '[]' in
 * disks_json and mounts_json and its per-mount used percent in agent_mount_points
 * (agent_id, mount, collected_at). A row is LEGACY when its disks_json is not '[]'; readers use the
 * JSON for legacy rows and agent_mount_points for the others.
 */

/** HEIMDALL_HOST_SAMPLE_JSON=1 keeps writing the JSON into samples (rollback switch; default off). */
export function hostSampleJsonEnabled(): boolean {
  return process.env.HEIMDALL_HOST_SAMPLE_JSON === "1";
}

export const EMPTY_JSON = "[]";

export function isLegacyDisksJson(disksJson: string): boolean {
  return disksJson !== EMPTY_JSON;
}

export type SampleJsonColumns = {
  disksJson: string;
  mountsJson: string;
  /** Per-mount percents to insert into agent_mount_points; empty when the JSON is kept. */
  mountPercents: Map<string, number>;
};

/** What to store in a sample row for a full disks/mounts report. */
export function sampleJsonColumns(disksJson: string, mountsJson: string): SampleJsonColumns {
  if (hostSampleJsonEnabled()) return { disksJson, mountsJson, mountPercents: new Map() };
  return { disksJson: EMPTY_JSON, mountsJson: EMPTY_JSON, mountPercents: extractDiskPercents(disksJson) };
}

export async function insertMountPoints(
  db: SqlClient,
  agentId: string,
  collectedAtIso: string,
  percents: Map<string, number>,
): Promise<void> {
  if (percents.size === 0) return;
  const params: unknown[] = [];
  const rows = [...percents].map(([mount, pct], i) => {
    params.push(agentId, mount, collectedAtIso, pct);
    const b = i * 4;
    return `($${b + 1},$${b + 2},$${b + 3}::timestamptz,$${b + 4}::real)`;
  });
  await db.query(`INSERT INTO agent_mount_points (agent_id, mount, collected_at, used_pct) VALUES ${rows.join(",")}`, params);
}

export type SampleRowDisks = { agent_id: string; collected_at: string | Date; disks_json: string };

const ms = (v: string | Date) => new Date(v).getTime();

/**
 * Per-mount used percent for each sample row, in the same order. Legacy rows are parsed from
 * their JSON; the others are looked up in agent_mount_points (one query for all of them).
 * `mount` narrows the lookup to one mount (the others are then absent from the maps).
 */
export async function mountPercentsForSamples(
  db: SqlClient,
  rows: SampleRowDisks[],
  opts: { mount?: string } = {},
): Promise<Array<Map<string, number>>> {
  const out: Array<Map<string, number>> = rows.map(() => new Map());
  const need: number[] = [];
  rows.forEach((r, i) => {
    if (isLegacyDisksJson(r.disks_json)) out[i] = extractDiskPercents(r.disks_json);
    else need.push(i);
  });
  if (need.length === 0) return out;

  const agents = [...new Set(need.map((i) => rows[i].agent_id))];
  let min = Infinity;
  let max = -Infinity;
  for (const i of need) {
    const t = ms(rows[i].collected_at);
    if (t < min) min = t;
    if (t > max) max = t;
  }
  const params: unknown[] = [new Date(min).toISOString(), new Date(max).toISOString()];
  const agentPh = agents.map((a) => {
    params.push(a);
    return `$${params.length}`;
  });
  let mountSql = "";
  if (opts.mount != null) {
    params.push(opts.mount);
    mountSql = ` AND mount = $${params.length}`;
  }
  const res = await db.query<{ agent_id: string; mount: string; collected_at: string; used_pct: number }>(
    `SELECT agent_id, mount, collected_at, used_pct FROM agent_mount_points
     WHERE collected_at >= $1 AND collected_at <= $2 AND agent_id IN (${agentPh.join(",")})${mountSql}`,
    params,
  );
  const byKey = new Map<string, Map<string, number>>();
  for (const p of res.rows) {
    const key = `${p.agent_id}\u0000${ms(p.collected_at)}`;
    const m = byKey.get(key) ?? new Map<string, number>();
    if (!m.has(p.mount)) m.set(p.mount, Number(p.used_pct));
    byKey.set(key, m);
  }
  for (const i of need) {
    out[i] = byKey.get(`${rows[i].agent_id}\u0000${ms(rows[i].collected_at)}`) ?? new Map();
  }
  return out;
}

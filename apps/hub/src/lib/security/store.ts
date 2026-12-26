import { safeHttpUrl } from "./safe-url";
import { getDb } from "@/lib/db/client";
import type {
  SecurityConnectionKind,
  SecurityConnectionRow,
  VulnFindingRow,
  VulnSource,
} from "@/lib/db/types";
import { newId } from "@/lib/ids";
import { openConnection, sealJson } from "@/lib/db/secrets";
import { closeFindingAlarms, raiseFindingAlarms, resolveFindingAlarms } from "./findings-alarms";
import { SEVERITY_ORDER, type FindingsAlarmMinSeverity } from "./settings";

function severityRank(severity: string | null): number {
  return SEVERITY_ORDER.indexOf(severity as FindingsAlarmMinSeverity);
}
import { normalizeSeverity, type NormalizedFinding } from "./types";
import { toFindingUsage, type FindingUsage } from "./usage";

export async function upsertSecurityConnection(input: {
  orgId: string;
  kind: SecurityConnectionKind;
  name: string;
  config: Record<string, unknown>;
  tokenHint?: string;
  enabled?: boolean;
}): Promise<SecurityConnectionRow> {
  const db = await getDb();
  const existing = await db.query<SecurityConnectionRow>(
    `SELECT * FROM security_connections
     WHERE org_id = $1 AND kind = $2 AND name = $3 LIMIT 1`,
    [input.orgId, input.kind, input.name],
  );
  const configJson = sealJson(JSON.stringify(input.config));
  const enabled = input.enabled ?? true;
  const hint = input.tokenHint ?? null;

  if (existing.rows[0]) {
    await db.query(
      `UPDATE security_connections
       SET config_json = $1, token_hint = COALESCE($2, token_hint), enabled = $3, updated_at = NOW()
       WHERE id = $4`,
      [configJson, hint, enabled, existing.rows[0].id],
    );
    return openConnection(
      (
        await db.query<SecurityConnectionRow>(
          `SELECT * FROM security_connections WHERE id = $1`,
          [existing.rows[0].id],
        )
      ).rows[0],
    );
  }

  const id = newId("sec");
  await db.query(
    `INSERT INTO security_connections
      (id, org_id, kind, name, config_json, token_hint, enabled)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.orgId, input.kind, input.name, configJson, hint, enabled],
  );
  return openConnection(
    (
      await db.query<SecurityConnectionRow>(
        `SELECT * FROM security_connections WHERE id = $1`,
        [id],
      )
    ).rows[0],
  );
}

export async function listSecurityConnections(
  orgId: string,
): Promise<SecurityConnectionRow[]> {
  const db = await getDb();
  const result = await db.query<SecurityConnectionRow>(
    `SELECT * FROM security_connections WHERE org_id = $1 ORDER BY kind, name`,
    [orgId],
  );
  return result.rows.map(openConnection);
}

export async function findFindingByNaturalKey(
  orgId: string,
  input: {
    source: VulnSource;
    externalId: string;
    resource: string;
    agentId?: string | null;
  },
): Promise<VulnFindingRow | null> {
  const db = await getDb();
  const agentKey = input.agentId?.trim() || "";
  const result = await db.query<VulnFindingRow>(
    `SELECT * FROM vuln_findings
     WHERE org_id = $1 AND source = $2 AND external_id = $3
       AND resource = $4 AND agent_key = $5
     LIMIT 1`,
    [orgId, input.source, input.externalId, input.resource, agentKey],
  );
  return result.rows[0] ?? null;
}

export async function getFinding(
  orgId: string,
  findingId: string,
): Promise<VulnFindingRow | null> {
  const db = await getDb();
  const result = await db.query<VulnFindingRow>(
    `SELECT * FROM vuln_findings WHERE org_id = $1 AND id = $2 LIMIT 1`,
    [orgId, findingId],
  );
  return result.rows[0] ?? null;
}

export async function resolveFinding(
  orgId: string,
  findingId: string,
): Promise<VulnFindingRow | null> {
  const existing = await getFinding(orgId, findingId);
  if (!existing) return null;
  const db = await getDb();
  await db.query(
    `UPDATE vuln_findings
     SET status = 'resolved', resolved_at = NOW()
     WHERE org_id = $1 AND id = $2`,
    [orgId, findingId],
  );
  await resolveFindingAlarms(orgId);
  return getFinding(orgId, findingId);
}

export type UpsertFindingsResult = {
  written: number;
  alarmsRaised: number;
};

export async function upsertFindings(
  orgId: string,
  findings: NormalizedFinding[],
): Promise<number> {
  const result = await upsertFindingsDetailed(orgId, findings);
  return result.written;
}

export async function upsertFindingsDetailed(
  orgId: string,
  findings: NormalizedFinding[],
): Promise<UpsertFindingsResult> {
  if (findings.length === 0) return { written: 0, alarmsRaised: 0 };
  const db = await getDb();
  let written = 0;
  // Alarms wait for the whole batch: how many there are decides whether they are summarised.
  const alarmable: VulnFindingRow[] = [];
  for (const f of findings) {
    const agentId = f.agentId?.trim() || null;
    const agentKey = agentId ?? "";
    const prior = await findFindingByNaturalKey(orgId, {
      source: f.source,
      externalId: f.externalId,
      resource: f.resource,
      agentId,
    });
    const isNew = !prior;
    const priorStatus = prior?.status ?? null;
    const priorSeverity = prior?.severity ?? null;
    // Throwaway id on conflict — natural key UPSERT keeps the existing PK.
    const id = newId("vuln");

    await db.query(
      `INSERT INTO vuln_findings (
        id, org_id, source, external_id, title, severity,
        package_name, package_version, fixed_version, resource,
        cve, url, status, raw_json, agent_id, agent_key,
        first_seen_at, last_seen_at, resolved_at, usage
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open',$13,$14,$15,NOW(),NOW(),NULL,$16
      )
      ON CONFLICT (org_id, source, external_id, resource, agent_key) DO UPDATE SET
        title = EXCLUDED.title,
        severity = EXCLUDED.severity,
        package_name = EXCLUDED.package_name,
        package_version = EXCLUDED.package_version,
        fixed_version = EXCLUDED.fixed_version,
        cve = EXCLUDED.cve,
        url = EXCLUDED.url,
        status = 'open',
        raw_json = EXCLUDED.raw_json,
        agent_id = EXCLUDED.agent_id,
        resolved_at = NULL,
        last_seen_at = NOW(),
        usage = EXCLUDED.usage`,
      [
        id,
        orgId,
        f.source,
        f.externalId,
        f.title,
        f.severity,
        f.packageName ?? null,
        f.packageVersion ?? null,
        f.fixedVersion ?? null,
        f.resource,
        f.cve ?? null,
        safeHttpUrl(f.url),
        JSON.stringify(f.raw ?? {}),
        agentId,
        agentKey,
        f.usage ?? null,
      ],
    );
    written += 1;

    const isReopened = !isNew && priorStatus === "resolved";
    const isSeverityRaised =
      !isNew && priorStatus === "open" && severityRank(f.severity) > severityRank(priorSeverity);
    if (isNew || isReopened || isSeverityRaised) {
      const row = await findFindingByNaturalKey(orgId, {
        source: f.source,
        externalId: f.externalId,
        resource: f.resource,
        agentId,
      });
      if (row) alarmable.push(row);
    }
  }
  const alarmsRaised = await raiseFindingAlarms(orgId, alarmable);
  return { written, alarmsRaised };
}

export type FindingCounts = Record<
  "critical" | "high" | "medium" | "low" | "unknown",
  number
>;

type OpenFindingFilter = { source?: VulnSource; agentId?: string; usage?: FindingUsage };

function openFindingWhere(orgId: string, opts?: OpenFindingFilter) {
  const clauses = ["org_id = $1", "status = 'open'"];
  const params: unknown[] = [orgId];
  if (opts?.source) {
    params.push(opts.source);
    clauses.push(`source = $${params.length}`);
  }
  if (opts?.agentId) {
    params.push(opts.agentId);
    clauses.push(`agent_id = $${params.length}`);
  }
  if (opts?.usage) {
    params.push(opts.usage);
    clauses.push(`COALESCE(usage, 'not_checked') = $${params.length}`);
  }
  return { where: clauses.join(" AND "), params };
}

/** Totals for open findings. `listFindings` is capped, so never count its rows. */
export async function countOpenFindings(
  orgId: string,
  opts?: OpenFindingFilter,
): Promise<FindingCounts> {
  const db = await getDb();
  const { where, params } = openFindingWhere(orgId, opts);
  const result = await db.query<{ severity: string; n: number | string }>(
    `SELECT LOWER(severity) AS severity, COUNT(*) AS n FROM vuln_findings
     WHERE ${where}
     GROUP BY LOWER(severity)`,
    params,
  );
  const counts: FindingCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  for (const row of result.rows) {
    const s = row.severity;
    const key = s === "critical" || s === "high" || s === "medium" || s === "low" ? s : "unknown";
    counts[key] += Number(row.n);
  }
  return counts;
}

export type UsageCounts = Record<FindingUsage, { critical: number; high: number }>;

/** Open critical and high findings by usage label. */
export async function countOpenByUsage(
  orgId: string,
  opts?: OpenFindingFilter,
): Promise<UsageCounts> {
  const db = await getDb();
  const { where, params } = openFindingWhere(orgId, opts);
  const result = await db.query<{ usage: string | null; severity: string; n: number | string }>(
    `SELECT usage, LOWER(severity) AS severity, COUNT(*) AS n FROM vuln_findings
     WHERE ${where} AND LOWER(severity) IN ('critical', 'high')
     GROUP BY usage, LOWER(severity)`,
    params,
  );
  const counts: UsageCounts = {
    running: { critical: 0, high: 0 },
    on_demand: { critical: 0, high: 0 },
    not_in_use: { critical: 0, high: 0 },
    not_checked: { critical: 0, high: 0 },
  };
  for (const row of result.rows) {
    counts[toFindingUsage(row.usage)][row.severity === "critical" ? "critical" : "high"] += Number(
      row.n,
    );
  }
  return counts;
}

export async function listFindings(
  orgId: string,
  opts?: OpenFindingFilter & { limit?: number },
): Promise<VulnFindingRow[]> {
  const db = await getDb();
  const limit = Math.min(500, Math.max(1, opts?.limit ?? 200));
  const { where, params } = openFindingWhere(orgId, opts);
  params.push(limit);
  const result = await db.query<VulnFindingRow>(
    `SELECT * FROM vuln_findings
     WHERE ${where}
     ORDER BY
       CASE severity
         WHEN 'critical' THEN 0
         WHEN 'high' THEN 1
         WHEN 'medium' THEN 2
         WHEN 'low' THEN 3
         ELSE 4
       END,
       CASE WHEN usage = 'running' THEN 0 ELSE 1 END,
       last_seen_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

/**
 * Resolve open findings from `source` (org-wide, no agent) that a full remote
 * sync did not return: the alert was closed or fixed upstream.
 */
export async function resolveUnseenFindings(
  orgId: string,
  source: VulnSource,
  seen: NormalizedFinding[],
): Promise<number> {
  const db = await getDb();
  const keep = new Set(
    seen.filter((f) => f.source === source).map((f) => `${f.externalId}\u0000${f.resource}`),
  );
  const open = await db.query<Pick<VulnFindingRow, "id" | "external_id" | "resource">>(
    `SELECT id, external_id, resource FROM vuln_findings
     WHERE org_id = $1 AND source = $2 AND agent_key = '' AND status = 'open'`,
    [orgId, source],
  );
  const stale = open.rows
    .filter((r) => !keep.has(`${r.external_id}\u0000${r.resource}`))
    .map((r) => r.id);
  if (stale.length === 0) return 0;
  await db.query(
    `UPDATE vuln_findings SET status = 'resolved', resolved_at = NOW()
     WHERE org_id = $1 AND id = ANY($2::text[])`,
    [orgId, stale],
  );
  return stale.length;
}

function isAtOrUnder(resource: string, paths: Set<string>): boolean {
  const parts = resource.split("/");
  return parts.some((_, i) => paths.has(parts.slice(0, i + 1).join("/")));
}

/**
 * Resolve one agent's open host posture findings that its latest rootfs scan did not report,
 * and close their Alarms. `dropped` names the severities the agent trimmed to fit the upload:
 * an absent finding of one of those may still be there, so it stays open. So does one at or under
 * a path in `unreadable`.
 */
export async function resolveUnseenHostFindings(
  orgId: string,
  agentId: string,
  seen: NormalizedFinding[],
  dropped: string[],
  unreadable: string[],
): Promise<number> {
  const db = await getDb();
  const keep = new Set(seen.map((f) => `${f.externalId}\u0000${f.resource}`));
  const trimmed = new Set<string>(dropped.map(normalizeSeverity));
  const skipped = new Set(unreadable);
  const open = await db.query<
    Pick<VulnFindingRow, "id" | "external_id" | "resource" | "severity">
  >(
    `SELECT id, external_id, resource, severity FROM vuln_findings
     WHERE org_id = $1 AND source = 'host_posture' AND agent_key = $2 AND status = 'open'`,
    [orgId, agentId],
  );
  const stale = open.rows
    .filter(
      (r) =>
        !trimmed.has(r.severity) &&
        !keep.has(`${r.external_id}\u0000${r.resource}`) &&
        !isAtOrUnder(r.resource ?? "", skipped),
    )
    .map((r) => r.id);
  if (stale.length > 0) {
    await db.query(
      `UPDATE vuln_findings SET status = 'resolved', resolved_at = NOW()
       WHERE org_id = $1 AND id = ANY($2::text[])`,
      [orgId, stale],
    );
  }
  // Also with nothing stale: an earlier mute may have expired and left an Alarm open.
  await closeFindingAlarms(orgId, "host_posture", agentId);
  return stale.length;
}

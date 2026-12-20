/**
 * Phase 46 — Incident store (org-scoped DB queries).
 *
 * All queries filter by org_id = $1.  No new tables — incidents are derived
 * at read time from alert_events, vuln_findings, and log_events.
 */

import { getDb } from "@/lib/db/client";
import {
  buildAlertTimeline,
  clusterAlertsIntoIncidents,
  type AlertRow,
  type Incident,
  type TimelineEntry,
} from "./group";

const TIMELINE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes on each side
const TIMELINE_CAP = 50;

export interface ListIncidentsOpts {
  /** Hours lookback for created_at (1–720, default 168). Open alerts always included. */
  hours?: number;
  /** Filter by incident status. Default "all". */
  status?: "open" | "resolved" | "all";
  /** Max incidents to return (1–50, default 50). */
  limit?: number;
  /** Include chronological timeline in each incident. Default true. */
  includeTimeline?: boolean;
}

export interface GetIncidentOpts {
  /** Hours lookback (1–720, default 168). */
  hours?: number;
  /** Include chronological timeline. Default true. */
  includeTimeline?: boolean;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function fetchAlerts(orgId: string, since: Date): Promise<AlertRow[]> {
  const db = await getDb();
  const result = await db.query<AlertRow>(
    `SELECT id, org_id, severity, message, payload_json, fingerprint,
            created_at, resolved_at, acked_at, status
     FROM alert_events
     WHERE org_id = $1
       AND (created_at >= $2 OR status IN ('open', 'muted'))
     ORDER BY created_at ASC`,
    [orgId, since.toISOString()],
  );
  return result.rows;
}

async function fetchAgentMap(orgId: string): Promise<Map<string, string>> {
  const db = await getDb();
  const result = await db.query<{ id: string; hostname: string }>(
    `SELECT id, hostname FROM agents WHERE org_id = $1`,
    [orgId],
  );
  return new Map(result.rows.map((r) => [r.id, r.hostname]));
}

/** Build timeline entries for a host incident by fetching vuln_findings and log_events. */
async function buildHostTimeline(
  orgId: string,
  agentId: string,
  incident: Incident,
): Promise<TimelineEntry[]> {
  const db = await getDb();
  const startMs = new Date(incident.startedAt).getTime();
  const endMs = incident.endedAt
    ? new Date(incident.endedAt).getTime()
    : Date.now();

  const windowStart = new Date(startMs - TIMELINE_WINDOW_MS).toISOString();
  const windowEnd = new Date(endMs + TIMELINE_WINDOW_MS).toISOString();

  const [vulnResult, logResult] = await Promise.all([
    db.query<{
      id: string;
      title: string;
      severity: string;
      first_seen_at: string;
      resolved_at: string | null;
    }>(
      `SELECT id, title, severity, first_seen_at, resolved_at
       FROM vuln_findings
       WHERE org_id = $1
         AND agent_id = $2
         AND (first_seen_at BETWEEN $3 AND $4
              OR (resolved_at IS NOT NULL AND resolved_at BETWEEN $3 AND $4))
       ORDER BY first_seen_at ASC
       LIMIT $5`,
      [orgId, agentId, windowStart, windowEnd, TIMELINE_CAP],
    ),
    db.query<{
      id: string;
      source: string;
      line: string;
      observed_at: string;
      severity: string | null;
    }>(
      `SELECT id, source, line, observed_at, severity
       FROM log_events
       WHERE org_id = $1
         AND agent_id = $2
         AND observed_at BETWEEN $3 AND $4
         AND matched_rules_json <> '[]'
       ORDER BY observed_at ASC
       LIMIT $5`,
      [orgId, agentId, windowStart, windowEnd, TIMELINE_CAP],
    ),
  ]);

  const alertEntries = buildAlertTimeline(incident.alerts);
  const extraEntries: TimelineEntry[] = [];

  for (const v of vulnResult.rows) {
    extraEntries.push({
      at: new Date(v.first_seen_at).toISOString(),
      kind: "finding_opened",
      severity: v.severity,
      title: v.title.slice(0, 200),
      detail: v.id,
    });
    if (v.resolved_at) {
      extraEntries.push({
        at: new Date(v.resolved_at).toISOString(),
        kind: "finding_resolved",
        severity: v.severity,
        title: v.title.slice(0, 200),
        detail: v.id,
      });
    }
  }

  for (const l of logResult.rows) {
    extraEntries.push({
      at: new Date(l.observed_at).toISOString(),
      kind: "log_match",
      severity: l.severity ?? undefined,
      title: l.line.slice(0, 200),
      detail: l.source,
    });
  }

  const all = [...alertEntries, ...extraEntries];
  all.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return all;
}

async function enrichTimelines(
  orgId: string,
  incidents: Incident[],
  agentById: Map<string, string>,
): Promise<void> {
  for (const incident of incidents) {
    if (incident.entityKind === "host") {
      // entityId is agentId if it was resolved from agentId/fingerprint,
      // or a hostname if it came from payload.hostname without an agent match.
      // Only enrich when entityId looks like an agent id (exists in agentById)
      // or when we can reverse-map from hostname.
      const isAgentId = agentById.has(incident.entityId);

      if (isAgentId) {
        incident.timeline = await buildHostTimeline(
          orgId,
          incident.entityId,
          incident,
        );
      } else {
        // Try reverse lookup by label (hostname)
        let resolvedAgentId: string | null = null;
        for (const [aid, h] of agentById) {
          if (h === incident.entityLabel) {
            resolvedAgentId = aid;
            break;
          }
        }
        if (resolvedAgentId) {
          incident.timeline = await buildHostTimeline(
            orgId,
            resolvedAgentId,
            incident,
          );
        } else {
          incident.timeline = buildAlertTimeline(incident.alerts);
        }
      }
    } else {
      incident.timeline = buildAlertTimeline(incident.alerts);
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * List incidents for an org, optionally filtered by status.
 * Always filters by org_id = $1.
 */
export async function listIncidents(
  orgId: string,
  opts: ListIncidentsOpts = {},
): Promise<Incident[]> {
  const hours = Math.min(720, Math.max(1, opts.hours ?? 168));
  const limit = Math.min(50, Math.max(1, opts.limit ?? 50));
  const statusFilter = opts.status ?? "all";
  const includeTimeline = opts.includeTimeline !== false;

  const since = new Date(Date.now() - hours * 3_600_000);
  const [alerts, agentById] = await Promise.all([
    fetchAlerts(orgId, since),
    fetchAgentMap(orgId),
  ]);

  let incidents = clusterAlertsIntoIncidents(alerts, orgId, agentById);

  if (statusFilter !== "all") {
    incidents = incidents.filter((inc) => inc.status === statusFilter);
  }

  incidents = incidents.slice(0, limit);

  if (includeTimeline) {
    await enrichTimelines(orgId, incidents, agentById);
  } else {
    for (const inc of incidents) {
      inc.timeline = buildAlertTimeline(inc.alerts);
    }
  }

  return incidents;
}

/**
 * Get a single incident by its deterministic ID.
 * Returns null when not found or when the org doesn't own it.
 */
export async function getIncidentById(
  orgId: string,
  id: string,
  opts: GetIncidentOpts = {},
): Promise<Incident | null> {
  const hours = Math.min(720, Math.max(1, opts.hours ?? 168));
  const includeTimeline = opts.includeTimeline !== false;

  const since = new Date(Date.now() - hours * 3_600_000);
  const [alerts, agentById] = await Promise.all([
    fetchAlerts(orgId, since),
    fetchAgentMap(orgId),
  ]);

  const incidents = clusterAlertsIntoIncidents(alerts, orgId, agentById);
  const found = incidents.find((inc) => inc.id === id) ?? null;
  if (!found) return null;

  if (includeTimeline) {
    await enrichTimelines(orgId, [found], agentById);
  } else {
    found.timeline = buildAlertTimeline(found.alerts);
  }

  return found;
}

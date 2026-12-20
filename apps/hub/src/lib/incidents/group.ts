/**
 * Phase 46 — Incident grouping (pure functions, no DB).
 *
 * Derives incidents by clustering alert_events that share the same entity
 * into time-bounded groups.  All inputs are plain objects; no I/O.
 */

export const INCIDENT_MERGE_GAP_MS = 30 * 60 * 1000; // 30 minutes

export type EntityKind = "host" | "service" | "check" | "org";

export interface EntityAttribution {
  entityKind: EntityKind;
  entityId: string;
  entityLabel: string;
}

/** Minimal shape of an alert_events row consumed by the pure functions. */
export interface AlertRow {
  id: string;
  org_id: string;
  severity: string;
  message: string;
  payload_json: string;
  fingerprint: string | null;
  created_at: string | Date;
  resolved_at?: string | Date | null;
  acked_at?: string | Date | null;
  status: string;
}

export interface TimelineEntry {
  at: string;
  kind:
    | "alert_opened"
    | "alert_acked"
    | "alert_resolved"
    | "finding_opened"
    | "finding_resolved"
    | "log_match";
  severity?: string;
  title: string;
  detail?: string;
}

export interface Incident {
  id: string;
  entityKind: EntityKind;
  entityId: string;
  entityLabel: string;
  status: "open" | "resolved";
  severity: string;
  startedAt: string;
  endedAt: string | null;
  alertCount: number;
  alerts: AlertRow[];
  timeline: TimelineEntry[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<string, number> = {
  critical: 3,
  warning: 2,
  info: 1,
};

/** Returns the highest severity among a list of severity strings. */
export function highestSeverity(severities: string[]): string {
  if (severities.length === 0) return "info";
  return severities.reduce((best, s) => {
    return (SEVERITY_RANK[s] ?? 0) > (SEVERITY_RANK[best] ?? 0) ? s : best;
  }, "info");
}

function safeParsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function strVal(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function tsMs(v: string | Date | null | undefined): number | null {
  if (!v) return null;
  const t = typeof v === "string" ? new Date(v).getTime() : v.getTime();
  return Number.isFinite(t) ? t : null;
}

function isAlertOpen(alert: AlertRow): boolean {
  return alert.status === "open" || alert.status === "muted";
}

// ---------------------------------------------------------------------------
// Entity extraction
// ---------------------------------------------------------------------------

/**
 * Determine the entity an alert belongs to.
 *
 * @param agentById  Map of agentId → hostname (for label and reverse lookup).
 */
export function extractEntity(
  alert: AlertRow,
  orgId: string,
  agentById: Map<string, string> = new Map(),
): EntityAttribution {
  const payload = safeParsePayload(alert.payload_json);
  const fp = alert.fingerprint ?? "";

  // 1. Host via explicit agentId in payload
  const payloadAgentId = strVal(payload.agentId) ?? strVal(payload.agent_id);
  if (payloadAgentId) {
    const label = agentById.get(payloadAgentId) ?? payloadAgentId;
    return { entityKind: "host", entityId: payloadAgentId, entityLabel: label };
  }

  // 2. Host via fingerprint: anomaly:<org>:<agentId>:...
  const anomalyMatch = /^anomaly:[^:]+:([^:]+):/.exec(fp);
  if (anomalyMatch?.[1]) {
    const eid = anomalyMatch[1];
    const label = agentById.get(eid) ?? eid;
    return { entityKind: "host", entityId: eid, entityLabel: label };
  }

  // 3. Host via fingerprint: forecast:disk:<org>:<agentId>:...
  const forecastMatch = /^forecast:disk:[^:]+:([^:]+):/.exec(fp);
  if (forecastMatch?.[1]) {
    const eid = forecastMatch[1];
    const label = agentById.get(eid) ?? eid;
    return { entityKind: "host", entityId: eid, entityLabel: label };
  }

  // 4. Host via hostname in payload, resolved against agentById (reverse lookup)
  const payloadHostname = strVal(payload.hostname);
  if (payloadHostname) {
    // Try to find the agentId whose hostname matches
    for (const [aid, h] of agentById) {
      if (h === payloadHostname) {
        return { entityKind: "host", entityId: aid, entityLabel: payloadHostname };
      }
    }
    // No agent found — still treat as host by hostname
    return { entityKind: "host", entityId: payloadHostname, entityLabel: payloadHostname };
  }

  // 5. Service via payload
  const serviceName = strVal(payload.service) ?? strVal(payload.serviceName);
  if (serviceName) {
    return { entityKind: "service", entityId: serviceName, entityLabel: serviceName };
  }
  if (payload.targetKind === "service") {
    const tid = strVal(payload.targetId);
    if (tid) return { entityKind: "service", entityId: tid, entityLabel: tid };
  }

  // 6. Check (uptime) via payload
  const checkId = strVal(payload.checkId);
  if (checkId) {
    return { entityKind: "check", entityId: checkId, entityLabel: checkId };
  }
  if (payload.targetKind === "uptime") {
    const tid = strVal(payload.targetId);
    if (tid) return { entityKind: "check", entityId: tid, entityLabel: tid };
  }

  // 7. Org fallback
  return { entityKind: "org", entityId: orgId, entityLabel: orgId };
}

// ---------------------------------------------------------------------------
// Clustering
// ---------------------------------------------------------------------------

/**
 * Group a flat list of alert_event rows into incidents.
 *
 * Rules (per entity group, alerts sorted by created_at ascending):
 *   - An alert joins the current incident when the incident is still open
 *     (any member has status "open" or "muted") OR the alert's created_at
 *     is within INCIDENT_MERGE_GAP_MS of the incident's endedAt.
 *   - Otherwise start a new incident.
 *
 * Returns incidents sorted by startedAt descending (most recent first).
 */
export function clusterAlertsIntoIncidents(
  alerts: AlertRow[],
  orgId: string,
  agentById: Map<string, string> = new Map(),
): Incident[] {
  // Group by (entityKind, entityId)
  const groups = new Map<
    string,
    { entity: EntityAttribution; alerts: AlertRow[] }
  >();

  for (const alert of alerts) {
    const entity = extractEntity(alert, orgId, agentById);
    const key = `${entity.entityKind}:${entity.entityId}`;
    if (!groups.has(key)) {
      groups.set(key, { entity, alerts: [] });
    }
    groups.get(key)!.alerts.push(alert);
  }

  const incidents: Incident[] = [];

  for (const { entity, alerts: groupAlerts } of groups.values()) {
    const sorted = [...groupAlerts].sort(
      (a, b) => (tsMs(a.created_at) ?? 0) - (tsMs(b.created_at) ?? 0),
    );

    let currentBucket: AlertRow[] = [];

    const flush = () => {
      if (currentBucket.length === 0) return;
      const first = currentBucket[0]!;
      const incId = `inc:${entity.entityKind}:${entity.entityId}:${first.id}`;
      const hasOpen = currentBucket.some(isAlertOpen);
      const status: "open" | "resolved" = hasOpen ? "open" : "resolved";
      const severity = highestSeverity(currentBucket.map((a) => a.severity));

      const startedAt = new Date(first.created_at).toISOString();
      let endedAt: string | null = null;
      if (!hasOpen) {
        const resolvedMs = currentBucket
          .map((a) => tsMs(a.resolved_at))
          .filter((t): t is number => t !== null);
        if (resolvedMs.length > 0) {
          endedAt = new Date(Math.max(...resolvedMs)).toISOString();
        }
      }

      incidents.push({
        id: incId,
        entityKind: entity.entityKind,
        entityId: entity.entityId,
        entityLabel: entity.entityLabel,
        status,
        severity,
        startedAt,
        endedAt,
        alertCount: currentBucket.length,
        alerts: currentBucket,
        timeline: [],
      });
      currentBucket = [];
    };

    for (const alert of sorted) {
      if (currentBucket.length === 0) {
        currentBucket.push(alert);
        continue;
      }

      const incHasOpen = currentBucket.some(isAlertOpen);
      if (incHasOpen) {
        // Open incident absorbs regardless of gap
        currentBucket.push(alert);
        continue;
      }

      // All resolved — check quiet gap
      const resolvedMs = currentBucket
        .map((a) => tsMs(a.resolved_at))
        .filter((t): t is number => t !== null);
      const incEndedMs = resolvedMs.length > 0 ? Math.max(...resolvedMs) : null;
      const alertMs = tsMs(alert.created_at) ?? 0;

      if (incEndedMs !== null && alertMs <= incEndedMs + INCIDENT_MERGE_GAP_MS) {
        currentBucket.push(alert);
      } else {
        flush();
        currentBucket.push(alert);
      }
    }

    flush();
  }

  // Most recent first
  incidents.sort(
    (a, b) =>
      new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
  );

  return incidents;
}

// ---------------------------------------------------------------------------
// Alert timeline builder (pure, used by store after DB enrichment)
// ---------------------------------------------------------------------------

/** Build timeline entries from member alerts only (no vuln/log enrichment). */
export function buildAlertTimeline(alerts: AlertRow[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const alert of alerts) {
    entries.push({
      at: new Date(alert.created_at).toISOString(),
      kind: "alert_opened",
      severity: alert.severity,
      title: alert.message.slice(0, 200),
    });
    if (alert.acked_at) {
      entries.push({
        at: new Date(alert.acked_at).toISOString(),
        kind: "alert_acked",
        severity: alert.severity,
        title: "Alert acknowledged",
        detail: alert.message.slice(0, 200),
      });
    }
    if (alert.resolved_at) {
      entries.push({
        at: new Date(alert.resolved_at).toISOString(),
        kind: "alert_resolved",
        severity: alert.severity,
        title: "Alert resolved",
        detail: alert.message.slice(0, 200),
      });
    }
  }
  entries.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return entries;
}

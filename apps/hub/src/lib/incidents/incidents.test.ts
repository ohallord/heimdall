import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import { newId } from "@/lib/ids";
import {
  clusterAlertsIntoIncidents,
  extractEntity,
  highestSeverity,
  INCIDENT_MERGE_GAP_MS,
  type AlertRow,
} from "./group";
import { listIncidents, getIncidentById } from "./store";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setupDb() {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });
}

/** Build a minimal AlertRow for use in pure-function tests. */
function mkAlert(
  overrides: Partial<AlertRow> & { id?: string } = {},
): AlertRow {
  return {
    id: overrides.id ?? newId("evt"),
    org_id: overrides.org_id ?? "org_test",
    severity: overrides.severity ?? "warning",
    message: overrides.message ?? "test alert",
    payload_json: overrides.payload_json ?? "{}",
    fingerprint: overrides.fingerprint ?? null,
    created_at: overrides.created_at ?? new Date().toISOString(),
    resolved_at: overrides.resolved_at ?? null,
    acked_at: overrides.acked_at ?? null,
    status: overrides.status ?? "open",
  };
}

/** Insert an alert_event row directly for integration tests. */
async function insertAlert(opts: {
  orgId: string;
  id?: string;
  severity?: string;
  message?: string;
  payload?: unknown;
  fingerprint?: string;
  status?: string;
  createdAt?: string;
  resolvedAt?: string | null;
  ackedAt?: string | null;
}): Promise<string> {
  const db = await getDb();
  const id = opts.id ?? newId("evt");
  await db.query(
    `INSERT INTO alert_events
       (id, org_id, severity, message, payload_json, fingerprint, status, created_at, resolved_at, acked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      opts.orgId,
      opts.severity ?? "warning",
      opts.message ?? "test alert",
      JSON.stringify(opts.payload ?? {}),
      opts.fingerprint ?? null,
      opts.status ?? "open",
      opts.createdAt ?? new Date().toISOString(),
      opts.resolvedAt ?? null,
      opts.ackedAt ?? null,
    ],
  );
  return id;
}

async function insertFinding(opts: {
  orgId: string;
  agentId: string;
  title?: string;
  severity?: string;
  firstSeenAt?: string;
  resolvedAt?: string | null;
}): Promise<string> {
  const db = await getDb();
  const id = newId("vf");
  await db.query(
    `INSERT INTO vuln_findings
       (id, org_id, source, external_id, title, severity, agent_id, agent_key, first_seen_at, resolved_at)
     VALUES ($1, $2, 'trivy', $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      opts.orgId,
      newId("ext"),
      opts.title ?? "CVE-test",
      opts.severity ?? "high",
      opts.agentId,
      opts.agentId, // agent_key = agent_id for test simplicity
      opts.firstSeenAt ?? new Date().toISOString(),
      opts.resolvedAt ?? null,
    ],
  );
  return id;
}

async function insertLogEvent(opts: {
  orgId: string;
  agentId: string;
  line?: string;
  source?: string;
  observedAt?: string;
  matchedRulesJson?: string;
}): Promise<string> {
  const db = await getDb();
  const id = newId("log");
  await db.query(
    `INSERT INTO log_events (id, org_id, agent_id, source, line, observed_at, matched_rules_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      opts.orgId,
      opts.agentId,
      opts.source ?? "/var/log/syslog",
      opts.line ?? "test log line",
      opts.observedAt ?? new Date().toISOString(),
      opts.matchedRulesJson ?? JSON.stringify([{ ruleId: "r1", ruleName: "Test Rule" }]),
    ],
  );
  return id;
}

// ---------------------------------------------------------------------------
// 1. Pure functions — severity ranking
// ---------------------------------------------------------------------------

describe("highestSeverity", () => {
  it("returns info for empty list", () => {
    expect(highestSeverity([])).toBe("info");
  });
  it("critical > warning > info", () => {
    expect(highestSeverity(["info", "warning", "critical"])).toBe("critical");
    expect(highestSeverity(["info", "warning"])).toBe("warning");
    expect(highestSeverity(["info"])).toBe("info");
  });
  it("single critical", () => {
    expect(highestSeverity(["critical"])).toBe("critical");
  });
});

// ---------------------------------------------------------------------------
// 2. Pure functions — entity extraction
// ---------------------------------------------------------------------------

describe("extractEntity", () => {
  const orgId = "org_test";

  it("extracts agentId from payload.agentId", () => {
    const alert = mkAlert({ payload_json: JSON.stringify({ agentId: "agt_abc" }) });
    const e = extractEntity(alert, orgId);
    expect(e.entityKind).toBe("host");
    expect(e.entityId).toBe("agt_abc");
  });

  it("resolves label from agentById when payload has agentId", () => {
    const agentById = new Map([["agt_abc", "web-01"]]);
    const alert = mkAlert({ payload_json: JSON.stringify({ agentId: "agt_abc" }) });
    const e = extractEntity(alert, orgId, agentById);
    expect(e.entityKind).toBe("host");
    expect(e.entityId).toBe("agt_abc");
    expect(e.entityLabel).toBe("web-01");
  });

  it("extracts agentId from anomaly:<org>:<agentId>:cpu fingerprint", () => {
    const alert = mkAlert({ fingerprint: `anomaly:${orgId}:agt_xyz:cpu` });
    const e = extractEntity(alert, orgId);
    expect(e.entityKind).toBe("host");
    expect(e.entityId).toBe("agt_xyz");
  });

  it("extracts agentId from forecast:disk:<org>:<agentId>:/ fingerprint", () => {
    const alert = mkAlert({ fingerprint: `forecast:disk:${orgId}:agt_xyz:/` });
    const e = extractEntity(alert, orgId);
    expect(e.entityKind).toBe("host");
    expect(e.entityId).toBe("agt_xyz");
  });

  it("extracts service from payload.service", () => {
    const alert = mkAlert({ payload_json: JSON.stringify({ service: "api-server" }) });
    const e = extractEntity(alert, orgId);
    expect(e.entityKind).toBe("service");
    expect(e.entityId).toBe("api-server");
  });

  it("extracts check from payload.targetKind=uptime", () => {
    const alert = mkAlert({
      payload_json: JSON.stringify({ targetKind: "uptime", targetId: "chk_123" }),
    });
    const e = extractEntity(alert, orgId);
    expect(e.entityKind).toBe("check");
    expect(e.entityId).toBe("chk_123");
  });

  it("falls back to org when no other attribution found", () => {
    const alert = mkAlert({ payload_json: "{}" });
    const e = extractEntity(alert, orgId);
    expect(e.entityKind).toBe("org");
    expect(e.entityId).toBe(orgId);
  });
});

// ---------------------------------------------------------------------------
// 3. Pure functions — clustering
// ---------------------------------------------------------------------------

describe("clusterAlertsIntoIncidents", () => {
  const orgId = "org_test";
  const agentId = "agt_host1";

  it("multiple alerts on same host within 30 min → 1 incident", () => {
    const t0 = Date.now() - 60 * 60_000;
    const a1 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0).toISOString(),
      resolved_at: new Date(t0 + 10 * 60_000).toISOString(),
      status: "resolved",
    });
    const a2 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0 + 15 * 60_000).toISOString(),
      status: "open",
    });
    const incidents = clusterAlertsIntoIncidents([a1, a2], orgId);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.alertCount).toBe(2);
    expect(incidents[0]!.status).toBe("open");
  });

  it("alert > 30 min after resolution → 2 separate incidents", () => {
    const t0 = Date.now() - 2 * 60 * 60_000;
    const a1 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0).toISOString(),
      resolved_at: new Date(t0 + 5 * 60_000).toISOString(),
      status: "resolved",
    });
    const a2 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      // 36 minutes after resolution → exceeds 30-min gap
      created_at: new Date(t0 + 5 * 60_000 + 36 * 60_000).toISOString(),
      resolved_at: new Date(t0 + 5 * 60_000 + 40 * 60_000).toISOString(),
      status: "resolved",
    });
    const incidents = clusterAlertsIntoIncidents([a1, a2], orgId);
    expect(incidents).toHaveLength(2);
  });

  it("open incident absorbs later alert regardless of gap", () => {
    const t0 = Date.now() - 3 * 60 * 60_000;
    const a1 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0).toISOString(),
      status: "open", // still open
    });
    const a2 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      // 2 hours later — but incident is open so it merges
      created_at: new Date(t0 + 2 * 60 * 60_000).toISOString(),
      status: "open",
    });
    const incidents = clusterAlertsIntoIncidents([a1, a2], orgId);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.alertCount).toBe(2);
  });

  it("different hosts → separate incidents", () => {
    const t0 = Date.now() - 60 * 60_000;
    const a1 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId: "agt_hostA" }),
      created_at: new Date(t0).toISOString(),
      status: "open",
    });
    const a2 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId: "agt_hostB" }),
      created_at: new Date(t0 + 5 * 60_000).toISOString(),
      status: "open",
    });
    const incidents = clusterAlertsIntoIncidents([a1, a2], orgId);
    expect(incidents).toHaveLength(2);
    expect(incidents.map((i) => i.entityId).sort()).toEqual(
      ["agt_hostA", "agt_hostB"].sort(),
    );
  });

  it("highest severity wins (critical beats warning)", () => {
    const t0 = Date.now() - 60 * 60_000;
    const a1 = mkAlert({
      org_id: orgId,
      severity: "warning",
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0).toISOString(),
      status: "open",
    });
    const a2 = mkAlert({
      org_id: orgId,
      severity: "critical",
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0 + 5 * 60_000).toISOString(),
      status: "open",
    });
    const incidents = clusterAlertsIntoIncidents([a1, a2], orgId);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.severity).toBe("critical");
  });

  it("incident ID is deterministic: inc:<kind>:<entityId>:<firstAlertId>", () => {
    const id = newId("evt");
    const a = mkAlert({
      id,
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      status: "open",
    });
    const incidents = clusterAlertsIntoIncidents([a], orgId);
    expect(incidents[0]!.id).toBe(`inc:host:${agentId}:${id}`);
  });

  it("resolved incident has endedAt set to max(resolved_at)", () => {
    const t0 = Date.now() - 60 * 60_000;
    const r1 = new Date(t0 + 10 * 60_000).toISOString();
    const r2 = new Date(t0 + 20 * 60_000).toISOString();
    const a1 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0).toISOString(),
      resolved_at: r1,
      status: "resolved",
    });
    const a2 = mkAlert({
      org_id: orgId,
      payload_json: JSON.stringify({ agentId }),
      created_at: new Date(t0 + 5 * 60_000).toISOString(),
      resolved_at: r2,
      status: "resolved",
    });
    const incidents = clusterAlertsIntoIncidents([a1, a2], orgId);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.endedAt).toBe(r2);
  });

  it("INCIDENT_MERGE_GAP_MS is 30 minutes", () => {
    expect(INCIDENT_MERGE_GAP_MS).toBe(30 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// 4. Store — timeline assembly (integration, real pglite)
// ---------------------------------------------------------------------------

describe("listIncidents timeline assembly", () => {
  setupDb();

  it("produces chronologically ordered alert_opened, alert_acked, alert_resolved, finding_opened, log_match for a host incident", async () => {
    const { orgId, agentId } = await mkOrgAgent("inc-timeline");

    const t0 = Date.now() - 2 * 60 * 60_000;

    const alertId = await insertAlert({
      orgId,
      payload: { agentId },
      severity: "warning",
      createdAt: new Date(t0).toISOString(),
      ackedAt: new Date(t0 + 5 * 60_000).toISOString(),
      resolvedAt: new Date(t0 + 20 * 60_000).toISOString(),
      status: "resolved",
    });
    expect(alertId).toBeTruthy();

    // Vuln finding opened 10 min after alert (within 15-min window)
    await insertFinding({
      orgId,
      agentId,
      title: "CVE-2024-test",
      firstSeenAt: new Date(t0 + 10 * 60_000).toISOString(),
    });

    // Log event 8 min after alert
    await insertLogEvent({
      orgId,
      agentId,
      line: "suspicious process started",
      observedAt: new Date(t0 + 8 * 60_000).toISOString(),
    });

    const incidents = await listIncidents(orgId, { hours: 3, includeTimeline: true });
    expect(incidents).toHaveLength(1);

    const timeline = incidents[0]!.timeline;
    expect(timeline.length).toBeGreaterThanOrEqual(4); // alert_opened, alert_acked, log_match, finding_opened, alert_resolved

    // Should be in chronological order
    for (let i = 1; i < timeline.length; i++) {
      expect(new Date(timeline[i]!.at).getTime()).toBeGreaterThanOrEqual(
        new Date(timeline[i - 1]!.at).getTime(),
      );
    }

    const kinds = timeline.map((e) => e.kind);
    expect(kinds).toContain("alert_opened");
    expect(kinds).toContain("alert_acked");
    expect(kinds).toContain("alert_resolved");
    expect(kinds).toContain("finding_opened");
    expect(kinds).toContain("log_match");
  });
});

// ---------------------------------------------------------------------------
// 5. Store — org isolation
// ---------------------------------------------------------------------------

describe("org isolation", () => {
  setupDb();

  it("listIncidents does not return Org A incidents when called with Org B", async () => {
    const { orgId: orgA, agentId: agentA } = await mkOrgAgent("inc-iso-a");
    const { orgId: orgB } = await mkOrgAgent("inc-iso-b");

    await insertAlert({
      orgId: orgA,
      payload: { agentId: agentA },
      status: "open",
    });

    const orgBIncidents = await listIncidents(orgB);
    expect(orgBIncidents).toHaveLength(0);

    const orgAIncidents = await listIncidents(orgA);
    expect(orgAIncidents).toHaveLength(1);
  });

  it("getIncidentById returns null when org B tries to access org A's incident", async () => {
    const { orgId: orgA, agentId: agentA } = await mkOrgAgent("inc-iso-get-a");
    const { orgId: orgB } = await mkOrgAgent("inc-iso-get-b");

    const alertId = await insertAlert({
      orgId: orgA,
      payload: { agentId: agentA },
      status: "open",
    });

    const orgAIncidents = await listIncidents(orgA);
    expect(orgAIncidents).toHaveLength(1);

    const incId = `inc:host:${agentA}:${alertId}`;

    const fromOrgA = await getIncidentById(orgA, incId);
    expect(fromOrgA).not.toBeNull();
    expect(fromOrgA!.id).toBe(incId);

    const fromOrgB = await getIncidentById(orgB, incId);
    expect(fromOrgB).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 6. Store — status and hours filtering
// ---------------------------------------------------------------------------

describe("listIncidents filtering", () => {
  setupDb();

  it("status=open returns only open incidents", async () => {
    const { orgId, agentId } = await mkOrgAgent("inc-filter-status");

    const t0 = Date.now() - 60 * 60_000;
    // Open alert
    await insertAlert({
      orgId,
      payload: { agentId },
      status: "open",
      createdAt: new Date(t0).toISOString(),
    });
    // Resolved alert on a different "host" so it becomes a separate incident
    const agentId2 = newId("agt");
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version) VALUES ($1, $2, $3, 'test')`,
      [agentId2, orgId, `host-filter-resolved`],
    );
    await insertAlert({
      orgId,
      payload: { agentId: agentId2 },
      status: "resolved",
      createdAt: new Date(t0 + 5 * 60_000).toISOString(),
      resolvedAt: new Date(t0 + 10 * 60_000).toISOString(),
    });

    const open = await listIncidents(orgId, { status: "open" });
    expect(open.every((i) => i.status === "open")).toBe(true);

    const resolved = await listIncidents(orgId, { status: "resolved" });
    expect(resolved.every((i) => i.status === "resolved")).toBe(true);

    const all = await listIncidents(orgId, { status: "all" });
    expect(all.length).toBeGreaterThanOrEqual(2);
  });

  it("hours lookback excludes old resolved incidents", async () => {
    const { orgId, agentId } = await mkOrgAgent("inc-filter-hours");

    // Very old resolved alert (25 hours ago)
    const old = Date.now() - 25 * 60 * 60_000;
    await insertAlert({
      orgId,
      payload: { agentId },
      status: "resolved",
      createdAt: new Date(old).toISOString(),
      resolvedAt: new Date(old + 5 * 60_000).toISOString(),
    });

    // 1-hour lookback should not find the old one
    const recent = await listIncidents(orgId, { hours: 1 });
    expect(recent).toHaveLength(0);

    // 48-hour lookback should find it
    const wide = await listIncidents(orgId, { hours: 48 });
    expect(wide).toHaveLength(1);
  });

  it("open alert always included regardless of hours lookback", async () => {
    const { orgId, agentId } = await mkOrgAgent("inc-filter-open");

    // Old open alert (25 hours ago but still open)
    const old = Date.now() - 25 * 60 * 60_000;
    await insertAlert({
      orgId,
      payload: { agentId },
      status: "open",
      createdAt: new Date(old).toISOString(),
    });

    // Even with 1-hour lookback, the open alert is included
    const incidents = await listIncidents(orgId, { hours: 1 });
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.status).toBe("open");
  });
});

// ---------------------------------------------------------------------------
// 7. Store — getIncidentById
// ---------------------------------------------------------------------------

describe("getIncidentById", () => {
  setupDb();

  it("returns the matching incident with its timeline", async () => {
    const { orgId, agentId } = await mkOrgAgent("inc-get-byid");

    const alertId = await insertAlert({
      orgId,
      payload: { agentId },
      severity: "critical",
      status: "open",
    });

    const incId = `inc:host:${agentId}:${alertId}`;
    const incident = await getIncidentById(orgId, incId);

    expect(incident).not.toBeNull();
    expect(incident!.id).toBe(incId);
    expect(incident!.severity).toBe("critical");
    expect(incident!.entityKind).toBe("host");
    expect(incident!.entityId).toBe(agentId);
    expect(Array.isArray(incident!.timeline)).toBe(true);
  });

  it("returns null for a non-existent ID", async () => {
    const { orgId } = await mkOrgAgent("inc-get-notfound");
    const result = await getIncidentById(orgId, "inc:host:agt_fake:evt_fake");
    expect(result).toBeNull();
  });
});

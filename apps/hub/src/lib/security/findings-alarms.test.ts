import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests, getDb } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import {
  listFindings,
  resolveFinding,
  resolveUnseenFindings,
  upsertFindings,
  upsertFindingsDetailed,
} from "./store";
import { setCriticalFindingsToAlarms, setMinSeverityForAlarms } from "./settings";
import { resolveFindingAlarms } from "./findings-alarms";
import type { NormalizedFinding } from "./types";

function criticalFinding(
  overrides: Partial<NormalizedFinding> = {},
): NormalizedFinding {
  return {
    source: "host_posture",
    externalId: "CVE-2024-TEST",
    title: "Critical rootfs package",
    severity: "critical",
    packageName: "openssl",
    packageVersion: "1.0.0",
    fixedVersion: "1.0.1",
    resource: "host-rootfs",
    cve: "CVE-2024-TEST",
    url: "https://example.com/cve",
    agentId: "agt_posture",
    raw: { Severity: "CRITICAL" },
    ...overrides,
  };
}

describe("findings depth + critical→alarms", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("resolves a finding and removes it from open list", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Resolve Org",
      adminName: "Admin",
      email: "resolve@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );

    await upsertFindings(org.id, [criticalFinding()]);
    const open = await listFindings(org.id);
    expect(open).toHaveLength(1);

    const resolved = await resolveFinding(org.id, open[0]!.id);
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.resolved_at).toBeTruthy();
    expect(await listFindings(org.id)).toHaveLength(0);
  });

  it("raises an alarm for a new critical finding by default", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Alarm Org",
      adminName: "Admin",
      email: "alarm@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );

    const result = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(result.written).toBe(1);
    expect(result.alarmsRaised).toBe(1);

    const events = await db.query<{ severity: string; message: string }>(
      `SELECT severity, message FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.severity).toBe("critical");
    expect(events.rows[0]!.message).toMatch(/critical host_posture/i);

    // Idempotent upsert: no second alarm
    const again = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(again.alarmsRaised).toBe(0);
    const events2 = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events2.rows[0]!.c).toBe(1);
  });

  it("skips alarms when criticalFindingsToAlarms is false (legacy → off)", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Off Org",
      adminName: "Admin",
      email: "off@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );
    await setCriticalFindingsToAlarms(org.id, false);

    const result = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(result.written).toBe(1);
    expect(result.alarmsRaised).toBe(0);

    const events = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events.rows[0]!.c).toBe(0);
  });

  // Phase 40: default is 'high' so high findings alarm
  it("raises an alarm for a new high finding with default settings (min=high)", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "High Default Org",
      adminName: "Admin",
      email: "high-default@example.com",
      password: "CorrectHorse1",
    });
    const result = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "high", externalId: "CVE-HIGH-DEFAULT", agentId: undefined }),
    ]);
    expect(result.alarmsRaised).toBe(1);
    const db = await getDb();
    const events = await db.query<{ severity: string }>(
      `SELECT severity FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    // high finding → warning alarm
    expect(events.rows[0]!.severity).toBe("warning");
  });

  it("does not raise alarm for medium finding when min=high", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Medium NoAlarm Org",
      adminName: "Admin",
      email: "medium-noalarm@example.com",
      password: "CorrectHorse1",
    });
    const result = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "medium", externalId: "CVE-MEDIUM", agentId: undefined }),
    ]);
    expect(result.alarmsRaised).toBe(0);
  });

  it("raises alarms for medium when min=medium", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Medium Alarm Org",
      adminName: "Admin",
      email: "medium-alarm@example.com",
      password: "CorrectHorse1",
    });
    await setMinSeverityForAlarms(org.id, "medium");
    const result = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "medium", externalId: "CVE-MED-ON", agentId: undefined }),
    ]);
    expect(result.alarmsRaised).toBe(1);
  });

  it("off disables all alarms including critical", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "All Off Org",
      adminName: "Admin",
      email: "all-off@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );
    await setMinSeverityForAlarms(org.id, "off");
    const result = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(result.alarmsRaised).toBe(0);
  });

  it("does not raise for high severity with old default (would have failed before Phase 40)", async () => {
    // This test verifies the OLD behavior changed: previously high did NOT alarm.
    // With Phase 40 default=high, it now DOES alarm. This test passes post-Phase-40.
    const { org } = await createOrgAndAdmin({
      orgName: "High Now Alarms Org",
      adminName: "Admin",
      email: "high-now@example.com",
      password: "CorrectHorse1",
    });
    const result = await upsertFindingsDetailed(org.id, [
      criticalFinding({
        severity: "high",
        externalId: "CVE-HIGH",
        agentId: undefined,
      }),
    ]);
    // With Phase 40 default=high, high findings alarm (changed from pre-40 behavior)
    expect(result.alarmsRaised).toBe(1);
  });
});

describe("findings reopen and severity-raise alarms", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("raises an alarm when a resolved finding is re-opened", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Reopen Org",
      adminName: "Admin",
      email: "reopen@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );

    // First ingest: creates finding + alarm
    const r1 = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(r1.alarmsRaised).toBe(1);

    // Resolve it manually (finding closed upstream)
    const open = await listFindings(org.id);
    await resolveFinding(org.id, open[0]!.id);
    // Resolve the alert event so fingerprint is no longer active
    await db.query(`UPDATE alert_events SET status = 'resolved' WHERE org_id = $1`, [org.id]);

    // Re-ingest: reopened finding should alarm again
    const r2 = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(r2.alarmsRaised).toBe(1);
    const events = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events.rows[0]!.c).toBe(2);
  });

  it("raises an alarm when severity is raised from below threshold to at threshold", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Severity Raise Org",
      adminName: "Admin",
      email: "sev-raise@example.com",
      password: "CorrectHorse1",
    });

    // First ingest: low severity, no alarm (threshold=high)
    const r1 = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "low", externalId: "CVE-LOW-RAISED", agentId: undefined }),
    ]);
    expect(r1.alarmsRaised).toBe(0);

    // Now severity is raised to critical
    const r2 = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "critical", externalId: "CVE-LOW-RAISED", agentId: undefined }),
    ]);
    expect(r2.alarmsRaised).toBe(1);
  });

  it("does not alarm when an open finding's severity is lowered", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Severity Lower Org",
      adminName: "Admin",
      email: "sev-lower@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();

    const r1 = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "critical", externalId: "CVE-LOWERED", agentId: undefined }),
    ]);
    expect(r1.alarmsRaised).toBe(1);
    await db.query(`UPDATE alert_events SET status = 'resolved' WHERE org_id = $1`, [org.id]);

    const r2 = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "high", externalId: "CVE-LOWERED", agentId: undefined }),
    ]);
    expect(r2.alarmsRaised).toBe(0);
  });

  it("does not alarm on every resync of an unchanged open finding", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "No Resync Alarm Org",
      adminName: "Admin",
      email: "no-resync@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );

    await upsertFindingsDetailed(org.id, [criticalFinding()]);
    // Resync 3 more times
    for (let i = 0; i < 3; i++) {
      await upsertFindingsDetailed(org.id, [criticalFinding()]);
    }
    const events = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    // Only the first ingest should have alarmed
    expect(events.rows[0]!.c).toBe(1);
  });
});

describe("legacy boolean back-compat", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("criticalFindingsToAlarms=false maps to off (no alarms)", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Legacy Off",
      adminName: "Admin",
      email: "legacy-off@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version)
       VALUES ($1, $2, 'host-a', '0.1')`,
      ["agt_posture", org.id],
    );
    // Simulate legacy setting
    await setCriticalFindingsToAlarms(org.id, false);
    const result = await upsertFindingsDetailed(org.id, [criticalFinding()]);
    expect(result.alarmsRaised).toBe(0);
  });

  it("criticalFindingsToAlarms=true maps to high (high+critical alarm)", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Legacy On",
      adminName: "Admin",
      email: "legacy-on@example.com",
      password: "CorrectHorse1",
    });
    await setCriticalFindingsToAlarms(org.id, true);
    // high finding should alarm
    const result = await upsertFindingsDetailed(org.id, [
      criticalFinding({ severity: "high", externalId: "CVE-LEGACY-H", agentId: undefined }),
    ]);
    expect(result.alarmsRaised).toBe(1);
  });
});

describe("resolve finding alarms (Phase 52)", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("resolves the alert_event when resolveUnseenFindings removes the finding", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Resolve Alarm Org",
      adminName: "Admin",
      email: "resolve-alarm@example.com",
      password: "CorrectHorse1",
    });

    // Raise a finding alarm
    const f = criticalFinding({ source: "github", externalId: "codeql-1", agentId: undefined });
    const r = await upsertFindingsDetailed(org.id, [f]);
    expect(r.alarmsRaised).toBe(1);

    // resolveUnseenFindings with empty seen list → finding becomes resolved
    await resolveUnseenFindings(org.id, "github", []);

    // resolveFindingAlarms should close the open alert_event
    await resolveFindingAlarms(org.id);

    const db = await getDb();
    const events = await db.query<{ status: string; resolved_at: string | null }>(
      `SELECT status, resolved_at FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.status).toBe("resolved");
    expect(events.rows[0]!.resolved_at).not.toBeNull();
  });

  it("resolves the alert_event when resolveFinding is called", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Manual Resolve Org",
      adminName: "Admin",
      email: "manual-resolve@example.com",
      password: "CorrectHorse1",
    });

    const f = criticalFinding({ source: "github", externalId: "codeql-2", agentId: undefined });
    await upsertFindingsDetailed(org.id, [f]);

    const open = await listFindings(org.id);
    expect(open).toHaveLength(1);

    // resolveFinding should also trigger alarm resolution
    await resolveFinding(org.id, open[0]!.id);

    const db = await getDb();
    const events = await db.query<{ status: string; resolved_at: string | null }>(
      `SELECT status, resolved_at FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.status).toBe("resolved");
    expect(events.rows[0]!.resolved_at).not.toBeNull();
  });

  it("leaves the alert_event open when the finding is still open", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Still Open Org",
      adminName: "Admin",
      email: "still-open@example.com",
      password: "CorrectHorse1",
    });

    const f = criticalFinding({ source: "github", externalId: "codeql-3", agentId: undefined });
    await upsertFindingsDetailed(org.id, [f]);

    // Call resolveFindingAlarms without resolving the finding
    await resolveFindingAlarms(org.id);

    const db = await getDb();
    const events = await db.query<{ status: string }>(
      `SELECT status FROM alert_events WHERE org_id = $1`,
      [org.id],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.status).toBe("open");
  });

  async function orgWithAlarm() {
    const { org } = await createOrgAndAdmin({
      orgName: "Rules Org",
      adminName: "Admin",
      email: "rules@example.com",
      password: "CorrectHorse1",
    });
    await upsertFindingsDetailed(
      org.id,
      ["repo-a"].map((resource) =>
        criticalFinding({ source: "github", externalId: "codeql-4", agentId: undefined, resource }),
      ),
    );
    const db = await getDb();
    const status = async () =>
      (await db.query<{ status: string }>(`SELECT status FROM alert_events WHERE org_id = $1`, [org.id]))
        .rows.map((r) => r.status);
    return { orgId: org.id, db, status };
  }

  it("leaves a muted alarm muted", async () => {
    const { orgId, db, status } = await orgWithAlarm(["repo-a"]);
    await db.query(
      `UPDATE alert_events SET status = 'muted', muted_until = NOW() + INTERVAL '1 day' WHERE org_id = $1`,
      [orgId],
    );
    await resolveUnseenFindings(orgId, "github", []);
    await resolveFindingAlarms(orgId);
    expect(await status()).toEqual(["muted"]);
  });
});

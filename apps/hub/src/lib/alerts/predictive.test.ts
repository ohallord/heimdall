import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import { newId } from "@/lib/ids";
import {
  detectHourAnomaly,
  evaluateBaselineAnomalies,
  evaluateDiskForecastAlarms,
  evaluateHttpsCertExpiryAlarms,
} from "./predictive";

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

/** Insert hourly mount data to produce a forecast with approximately the given daysTo95. */
async function insertHourlyMount(
  orgId: string,
  agentId: string,
  mount: string,
  targetDaysTo95: number,
  daysOfData = 20,
) {
  const db = await getDb();
  const now = Date.now();
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;

  // Work backward: start at a percent that will reach 95 in `targetDaysTo95` days from now.
  // slope = (95 - currentPct) / targetDaysTo95; we set currentPct = 95 - targetDaysTo95 * slope
  // Simplest: currentPct = 95 - targetDaysTo95, slope = 1/day  (clamped to 0–94 range).
  const currentPct = Math.max(1, Math.min(94, 95 - targetDaysTo95));
  const startPct = Math.max(0, currentPct - daysOfData); // linear from startPct to currentPct
  const perDay = daysOfData > 0 ? (currentPct - startPct) / daysOfData : 0;

  for (let i = 0; i < daysOfData * 24; i++) {
    const hour = new Date(now - daysOfData * DAY_MS + i * HOUR_MS);
    const v = startPct + (perDay * i) / 24;
    await db.query(
      `INSERT INTO agent_mount_hourly
         (org_id, agent_id, mount, hour, n, used_pct_min, used_pct_avg, used_pct_max)
       VALUES ($1,$2,$3,$4,1,$5,$5,$5)`,
      [orgId, agentId, mount, hour.toISOString(), v],
    );
  }
}

/** Insert into agent_metric_latest to simulate current metrics. */
async function upsertLatestMetrics(
  orgId: string,
  agentId: string,
  cpu: number,
  mem: number,
  now: Date = new Date(),
) {
  const db = await getDb();
  await db.query(
    `INSERT INTO agent_metric_latest
       (agent_id, org_id, collected_at, cpu_percent, mem_percent, mem_used_bytes, mem_total_bytes)
     VALUES ($1,$2,NOW(),$3,$4,0,0)
     ON CONFLICT (agent_id) DO UPDATE
       SET cpu_percent = $3, mem_percent = $4, collected_at = NOW()`,
    [agentId, orgId, cpu, mem],
  );
  await db.query(`DELETE FROM agent_metric_samples WHERE agent_id = $1`, [agentId]);
  await insertSamples(orgId, agentId, now, Array.from({ length: 30 }, () => cpu), mem);
}

/** One sample per minute ending at `now`, oldest first. */
async function insertSamples(
  orgId: string,
  agentId: string,
  now: Date,
  cpuPerMinute: number[],
  mem: number,
) {
  const db = await getDb();
  const n = cpuPerMinute.length;
  for (let i = 0; i < n; i++) {
    const at = new Date(now.getTime() - (n - 1 - i) * 60_000).toISOString();
    await db.query(
      `INSERT INTO agent_metric_samples (id, agent_id, org_id, collected_at, cpu_percent, mem_percent)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [`ms_${agentId}_${i}_${Math.random().toString(36).slice(2)}`, agentId, orgId, at, cpuPerMinute[i], mem],
    );
  }
}

/** Insert hourly metric history rows for a specific UTC hour-of-day, over N days back. */
async function insertHourlyMetrics(
  orgId: string,
  agentId: string,
  utcHour: number,
  cpu: number,
  mem: number,
  days: number,
  referenceNow: Date,
) {
  const db = await getDb();
  for (let d = 1; d <= days; d++) {
    const t = new Date(referenceNow);
    t.setUTCDate(t.getUTCDate() - d);
    t.setUTCHours(utcHour, 0, 0, 0);
    await db.query(
      `INSERT INTO agent_metric_hourly
         (org_id, agent_id, hour, n,
          cpu_min, cpu_avg, cpu_max, cpu_p95,
          mem_min, mem_avg, mem_max, mem_p95,
          load1_min, load1_avg, load1_max, load1_p95)
       VALUES ($1,$2,$3,1,$4,$4,$4,$4,$5,$5,$5,$5,0,0,0,0)`,
      [orgId, agentId, t.toISOString(), cpu, mem],
    );
  }
}

/** Count open/muted alert_events for an org. */
async function openEventCount(orgId: string): Promise<number> {
  const db = await getDb();
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM alert_events WHERE org_id = $1 AND status IN ('open','muted')`,
    [orgId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** Count alert_events with given severity for an org. */
async function eventsBySeverity(orgId: string, severity: string): Promise<number> {
  const db = await getDb();
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM alert_events WHERE org_id = $1 AND severity = $2`,
    [orgId, severity],
  );
  return Number(r.rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// 1. detectHourAnomaly (pure, no DB)
// ---------------------------------------------------------------------------

describe("detectHourAnomaly", () => {
  it("returns false when fewer than 5 samples", () => {
    const r = detectHourAnomaly(100, [10, 10, 10, 10]);
    expect(r.anomalous).toBe(false);
  });

  it("returns false when z >= 3 but delta < 15 (flat host small jump)", () => {
    // history all 1%, current 4% → effectiveStddev=1 (stddev=0), z=3, delta=3 < 15
    const r = detectHourAnomaly(4, [1, 1, 1, 1, 1]);
    expect(r.zScore).toBeGreaterThanOrEqual(3);
    expect(r.anomalous).toBe(false);
  });

  it("returns true when z >= 3 and delta >= 15", () => {
    // history all 10%, current 85% → z=75, delta=75
    const r = detectHourAnomaly(85, [10, 10, 10, 10, 10, 10, 10]);
    expect(r.anomalous).toBe(true);
    expect(r.zScore).toBeGreaterThanOrEqual(3);
    expect(85 - r.mean).toBeGreaterThanOrEqual(15);
  });

  it("returns false when within normal variance", () => {
    const r = detectHourAnomaly(54, [50, 55, 48, 52, 51, 49, 53]);
    expect(r.anomalous).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. evaluateDiskForecastAlarms
// ---------------------------------------------------------------------------

describe("evaluateDiskForecastAlarms", () => {
  setupDb();

  it("mount with daysTo95=10 (high confidence) raises 1 warning alarm", async () => {
    const { orgId, agentId } = await mkOrgAgent("pd-warn");
    await insertHourlyMount(orgId, agentId, "/data", 10);
    await evaluateDiskForecastAlarms(orgId);
    expect(await eventsBySeverity(orgId, "warning")).toBe(1);
  });

  it("second run does NOT duplicate the alarm", async () => {
    const { orgId, agentId } = await mkOrgAgent("pd-dedup");
    await insertHourlyMount(orgId, agentId, "/data", 10);
    await evaluateDiskForecastAlarms(orgId);
    await evaluateDiskForecastAlarms(orgId);
    // Still exactly 1 event total (not duplicated).
    const db = await getDb();
    const r = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM alert_events WHERE org_id = $1`,
      [orgId],
    );
    expect(Number(r.rows[0]?.n ?? 0)).toBe(1);
  });

  it("mount with daysTo95=2 raises critical alarm", async () => {
    const { orgId, agentId } = await mkOrgAgent("pd-crit");
    await insertHourlyMount(orgId, agentId, "/data", 2);
    await evaluateDiskForecastAlarms(orgId);
    expect(await eventsBySeverity(orgId, "critical")).toBe(1);
  });

  it("when daysTo95 rises to 60, open alarm auto-resolves", async () => {
    const { orgId, agentId } = await mkOrgAgent("pd-resolve");
    // 1) Initial alarm with daysTo95 ~10 days.
    await insertHourlyMount(orgId, agentId, "/data", 10);
    await evaluateDiskForecastAlarms(orgId);
    expect(await openEventCount(orgId)).toBe(1);

    // 2) Clear data and re-seed so daysTo95 is now ~60 days (past warn threshold of 14).
    const db = await getDb();
    await db.query(`DELETE FROM agent_mount_hourly WHERE agent_id = $1`, [agentId]);
    await insertHourlyMount(orgId, agentId, "/data", 60);
    await evaluateDiskForecastAlarms(orgId);

    expect(await openEventCount(orgId)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. evaluateHttpsCertExpiryAlarms
// ---------------------------------------------------------------------------

describe("evaluateHttpsCertExpiryAlarms", () => {
  setupDb();

  async function createHttpsCheck(
    orgId: string,
    target: string,
    kind: "http" | "keyword" | "tls" = "http",
    tlsWarnDays = 14,
  ) {
    const db = await getDb();
    const checkId = newId("upt");
    await db.query(
      `INSERT INTO uptime_checks
         (id, org_id, name, kind, target, interval_seconds, timeout_ms, tls_warn_days, enabled)
       VALUES ($1,$2,$3,$4,$5,60,5000,$6,TRUE)`,
      [checkId, orgId, `check-${checkId}`, kind, target, tlsWarnDays],
    );
    return checkId;
  }

  it("injected certExpiryFn returning 10 days (tls_warn_days=14) raises warning", async () => {
    const { orgId } = await mkOrgAgent("cert-warn");
    await createHttpsCheck(orgId, "https://example.com", "http", 14);
    await evaluateHttpsCertExpiryAlarms(orgId, { certExpiryFn: async () => 10 });
    expect(await eventsBySeverity(orgId, "warning")).toBe(1);
  });

  it("injected certExpiryFn returning 2 days raises critical", async () => {
    const { orgId } = await mkOrgAgent("cert-crit");
    await createHttpsCheck(orgId, "https://example.com", "http", 14);
    await evaluateHttpsCertExpiryAlarms(orgId, { certExpiryFn: async () => 2 });
    expect(await eventsBySeverity(orgId, "critical")).toBe(1);
  });

  it("injected certExpiryFn returning 60 days auto-resolves existing alarm", async () => {
    const { orgId } = await mkOrgAgent("cert-resolve");
    await createHttpsCheck(orgId, "https://example.com", "http", 14);

    // Open an alarm first (2 days left).
    await evaluateHttpsCertExpiryAlarms(orgId, { certExpiryFn: async () => 2 });
    expect(await openEventCount(orgId)).toBe(1);

    // Now cert is healthy (60 days) → auto-resolve.
    await evaluateHttpsCertExpiryAlarms(orgId, { certExpiryFn: async () => 60 });
    expect(await openEventCount(orgId)).toBe(0);
  });

  it("non-HTTPS http check is skipped", async () => {
    const { orgId } = await mkOrgAgent("cert-skip-http");
    await createHttpsCheck(orgId, "http://example.com", "http");
    await evaluateHttpsCertExpiryAlarms(orgId, { certExpiryFn: async () => 2 });
    expect(await openEventCount(orgId)).toBe(0);
  });

  it("kind=tls check is skipped (probe.ts already handles it)", async () => {
    const { orgId } = await mkOrgAgent("cert-skip-tls");
    // kind=tls checks target host:port, not https:// URL — but even if the
    // target starts with https:// the kind check skips it.
    await createHttpsCheck(orgId, "https://example.com", "tls");
    await evaluateHttpsCertExpiryAlarms(orgId, { certExpiryFn: async () => 2 });
    expect(await openEventCount(orgId)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. evaluateBaselineAnomalies
// ---------------------------------------------------------------------------

describe("evaluateBaselineAnomalies", () => {
  setupDb();

  it("7 days of 10% CPU at hour H, latest=85% → raises 1 warning alarm", async () => {
    const { orgId, agentId } = await mkOrgAgent("ba-raise");
    const H = 10; // UTC hour
    const now = new Date("2026-04-15T10:30:00Z"); // current moment is at H=10
    await insertHourlyMetrics(orgId, agentId, H, 10, 50, 7, now);
    await upsertLatestMetrics(orgId, agentId, 85, 50, now);
    await evaluateBaselineAnomalies(orgId, now);
    // Should have a warning alarm for cpu (z=75 >> 3, delta=75 >> 15)
    expect(await eventsBySeverity(orgId, "warning")).toBeGreaterThanOrEqual(1);
    // The cpu anomaly fingerprint should be open.
    const db = await getDb();
    const r = await db.query<{ fingerprint: string }>(
      `SELECT fingerprint FROM alert_events WHERE org_id = $1 AND status IN ('open','muted')`,
      [orgId],
    );
    expect(r.rows.some((e) => e.fingerprint?.includes(":cpu"))).toBe(true);
  });

  it("latest CPU close to baseline → auto-resolves open anomaly alarm", async () => {
    const { orgId, agentId } = await mkOrgAgent("ba-resolve");
    const H = 14;
    const now = new Date("2026-04-15T14:30:00Z");

    // Seed history
    await insertHourlyMetrics(orgId, agentId, H, 10, 50, 7, now);

    // Run 1: anomalous CPU → alarm
    await upsertLatestMetrics(orgId, agentId, 85, 50, now);
    await evaluateBaselineAnomalies(orgId, now);
    expect(await openEventCount(orgId)).toBeGreaterThanOrEqual(1);

    // Run 2: CPU back to normal (z < 2.0) → auto-resolve
    await upsertLatestMetrics(orgId, agentId, 10.5, 50, now); // z=(10.5-10)/1=0.5 < 2
    await evaluateBaselineAnomalies(orgId, now);
    // cpu anomaly alarm should be resolved now
    const db = await getDb();
    const r = await db.query<{ status: string; fingerprint: string }>(
      `SELECT status, fingerprint FROM alert_events WHERE org_id = $1`,
      [orgId],
    );
    const cpuAlarms = r.rows.filter((e) => e.fingerprint?.includes(":cpu"));
    expect(cpuAlarms.every((e) => e.status === "resolved")).toBe(true);
  });

  it("a short spike inside a normal 30-minute window does not alarm", async () => {
    const { orgId, agentId } = await mkOrgAgent("ba-spike");
    const H = 18;
    const now = new Date("2026-04-15T18:30:00Z");
    await insertHourlyMetrics(orgId, agentId, H, 4, 50, 7, now);
    // 23 minutes at baseline, then a 7-minute deploy burst at 27% (latest sample is hot).
    await upsertLatestMetrics(orgId, agentId, 27, 50, now);
    const db = await getDb();
    await db.query(`DELETE FROM agent_metric_samples WHERE agent_id = $1`, [agentId]);
    await insertSamples(orgId, agentId, now, [...Array(23).fill(4), ...Array(7).fill(27)], 50);
    await evaluateBaselineAnomalies(orgId, now);
    expect(await openEventCount(orgId)).toBe(0);
  });
});

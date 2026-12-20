import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import { newId } from "@/lib/ids";
import {
  BURN_CRITICAL,
  BURN_WARNING,
  computeAvailability,
  computeBudgetRemaining,
  computeBurnRate,
  decideBurnSeverity,
  MIN_SAMPLES,
} from "./math";
import {
  createSlo,
  deleteSlo,
  getSlo,
  listSlos,
  listUptimeAvailability,
  updateSlo,
} from "./store";
import { evaluateSloAlarms } from "./evaluator";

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

async function mkUptimeCheck(orgId: string, name = "test-check") {
  const db = await getDb();
  const id = newId("chk");
  await db.query(
    `INSERT INTO uptime_checks (id, org_id, name, kind, target, interval_seconds, timeout_ms, tls_warn_days, last_status)
     VALUES ($1, $2, $3, 'http', 'https://example.com', 60, 5000, 14, 'up')`,
    [id, orgId, name],
  );
  return id;
}

async function insertHourlyTally(
  orgId: string,
  checkId: string,
  hoursAgo: number,
  probes: number,
  failures: number,
  now = new Date(),
) {
  const db = await getDb();
  const hour = new Date(now.getTime() - hoursAgo * 3_600_000);
  // Truncate to the hour boundary to match what the upsert produces.
  hour.setMinutes(0, 0, 0);
  await db.query(
    `INSERT INTO uptime_check_hourly (org_id, check_id, hour, probes, failures)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (check_id, hour) DO UPDATE
       SET probes   = uptime_check_hourly.probes   + EXCLUDED.probes,
           failures = uptime_check_hourly.failures + EXCLUDED.failures`,
    [orgId, checkId, hour.toISOString(), probes, failures],
  );
}

async function getAlertEvents(orgId: string) {
  const db = await getDb();
  return (
    await db.query<{ id: string; fingerprint: string; severity: string; status: string }>(
      `SELECT id, fingerprint, severity, status FROM alert_events WHERE org_id = $1 ORDER BY created_at ASC`,
      [orgId],
    )
  ).rows;
}

// ---------------------------------------------------------------------------
// 1. Pure math — budget and burn
// ---------------------------------------------------------------------------

describe("SLO math — pure functions", () => {
  describe("computeAvailability", () => {
    it("returns null for no data (0 probes)", () => {
      expect(computeAvailability(0, 0)).toBeNull();
    });
    it("returns 1.0 for zero failures", () => {
      expect(computeAvailability(0, 100)).toBe(1);
    });
    it("computes correctly", () => {
      expect(computeAvailability(1, 1000)).toBeCloseTo(0.999);
    });
  });

  describe("computeBurnRate", () => {
    it("returns null when total < MIN_SAMPLES", () => {
      expect(computeBurnRate(1, MIN_SAMPLES - 1, 0.999)).toBeNull();
    });
    it("returns null for 0 total (regardless of minSamples override)", () => {
      expect(computeBurnRate(0, 0, 0.999)).toBeNull();
    });
    it("returns 1.0 for error_rate == 1 - objective (normal consumption)", () => {
      // error_rate = 0.001 for objective 0.999 → burn = 1
      expect(computeBurnRate(1, 1000, 0.999)).toBeCloseTo(1);
    });
    it("returns 14.4 for burn-critical threshold", () => {
      // burn = 14.4 → error_rate = 14.4 * (1 − 0.999) = 0.0144
      // Use 10 000 samples so failures is an integer: 10000 * 0.0144 = 144.
      expect(computeBurnRate(144, 10_000, 0.999)).toBeCloseTo(14.4);
    });
  });

  describe("computeBudgetRemaining", () => {
    it("returns 1 for no data", () => {
      expect(computeBudgetRemaining(0, 0, 0.999)).toBe(1);
    });
    it("returns 1 for zero failures", () => {
      expect(computeBudgetRemaining(0, 1000, 0.999)).toBe(1);
    });
    it("returns 0 at exactly the error budget", () => {
      // consumed = 1 at failures = 1, total = 1000, objective = 0.999
      // consumed = (1/1000) / (1 - 0.999) = 1 → budgetRemaining = 0
      expect(computeBudgetRemaining(1, 1000, 0.999)).toBeCloseTo(0);
    });
    it("clamps at 1 when no failures", () => {
      expect(computeBudgetRemaining(0, 100, 0.99)).toBe(1);
    });
    it("can go negative when budget is exhausted", () => {
      // 10 failures out of 1000, objective 0.999 → budget = -9
      expect(computeBudgetRemaining(10, 1000, 0.999)).toBeLessThan(0);
    });
  });

  describe("decideBurnSeverity", () => {
    it("returns critical when burn1h >= 14.4 and burn5min >= 14.4", () => {
      expect(
        decideBurnSeverity({
          burn1h: BURN_CRITICAL,
          burn6h: BURN_CRITICAL,
          burn5min: BURN_CRITICAL,
          burn30min: BURN_CRITICAL,
          currentlyDown: false,
        }),
      ).toBe("critical");
    });
    it("returns warning when burn6h >= 6 and burn30min >= 6, but burn1h < 14.4", () => {
      expect(
        decideBurnSeverity({
          burn1h: 5,
          burn6h: BURN_WARNING,
          burn5min: BURN_WARNING,
          burn30min: BURN_WARNING,
          currentlyDown: false,
        }),
      ).toBe("warning");
    });
    it("returns null when both burns below threshold", () => {
      expect(
        decideBurnSeverity({
          burn1h: 1,
          burn6h: 1,
          burn5min: 1,
          burn30min: 1,
          currentlyDown: false,
        }),
      ).toBeNull();
    });
    it("returns critical via currentlyDown guard (uptime path)", () => {
      expect(
        decideBurnSeverity({
          burn1h: BURN_CRITICAL,
          burn6h: BURN_CRITICAL,
          burn5min: null,
          burn30min: null,
          currentlyDown: true,
        }),
      ).toBe("critical");
    });
    it("returns warning via currentlyDown guard (uptime path)", () => {
      expect(
        decideBurnSeverity({
          burn1h: 5,
          burn6h: BURN_WARNING,
          burn5min: null,
          burn30min: null,
          currentlyDown: true,
        }),
      ).toBe("warning");
    });
    it("skips when burn windows are null (< MIN_SAMPLES)", () => {
      expect(
        decideBurnSeverity({
          burn1h: null,
          burn6h: null,
          burn5min: null,
          burn30min: null,
          currentlyDown: true,
        }),
      ).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Store CRUD
// ---------------------------------------------------------------------------

describe("SLO store CRUD", () => {
  setupDb();

  it("creates, reads, updates and deletes an SLO", async () => {
    const { orgId } = await mkOrgAgent("slo-crud");
    const checkId = await mkUptimeCheck(orgId);

    const slo = await createSlo(orgId, {
      targetKind: "uptime",
      targetId: checkId,
      objective: 0.999,
      windowDays: 30,
    });
    expect(slo.id).toMatch(/^slo_/);
    expect(Number(slo.objective)).toBeCloseTo(0.999);

    expect(await listSlos(orgId)).toHaveLength(1);
    expect(await getSlo(orgId, slo.id)).toMatchObject({ id: slo.id });

    const updated = await updateSlo(orgId, slo.id, { objective: 0.995, windowDays: 7 });
    expect(Number(updated!.objective)).toBeCloseTo(0.995);
    expect(updated!.window_days).toBe(7);

    expect(await deleteSlo(orgId, slo.id)).toBe(true);
    expect(await getSlo(orgId, slo.id)).toBeNull();
  });

  it("enforces unique (org, target_kind, target_id)", async () => {
    const { orgId } = await mkOrgAgent("slo-uniq");
    const checkId = await mkUptimeCheck(orgId);
    await createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.99 });
    await expect(
      createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.995 }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 3. Availability reads
// ---------------------------------------------------------------------------

describe("listUptimeAvailability", () => {
  setupDb();

  it("returns empty map when no tally rows exist", async () => {
    const { orgId } = await mkOrgAgent("avail-empty");
    const map = await listUptimeAvailability(orgId);
    expect(map.size).toBe(0);
  });

  it("aggregates probes and failures over the window", async () => {
    const { orgId } = await mkOrgAgent("avail-agg");
    const checkId = await mkUptimeCheck(orgId);
    const now = new Date();
    await insertHourlyTally(orgId, checkId, 1, 100, 1, now);
    await insertHourlyTally(orgId, checkId, 2, 100, 0, now);

    const map = await listUptimeAvailability(orgId);
    const agg = map.get(checkId);
    expect(agg).toBeDefined();
    expect(agg!.total).toBe(200);
    expect(agg!.failures).toBe(1);
  });

  it("excludes rows outside the window", async () => {
    const { orgId } = await mkOrgAgent("avail-window");
    const checkId = await mkUptimeCheck(orgId);
    const now = new Date();
    // Within 30d window.
    await insertHourlyTally(orgId, checkId, 10, 100, 2, now);
    // Outside 30d window (31 days ago = 744 hours ago).
    await insertHourlyTally(orgId, checkId, 744, 100, 10, now);

    const map = await listUptimeAvailability(orgId, 30);
    expect(map.get(checkId)!.failures).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 4. Burn-rate evaluator
// ---------------------------------------------------------------------------

describe("SLO burn-rate evaluator", () => {
  setupDb();

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Mock alert channel fetch so enqueueAlert does not make real HTTP calls.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });

  it("raises no alarms when no SLOs exist", async () => {
    const { orgId } = await mkOrgAgent("slo-no-slos");
    await evaluateSloAlarms(orgId);
    expect(await getAlertEvents(orgId)).toHaveLength(0);
  });

  it("raises critical at 14.4x burn rate (uptime)", async () => {
    const { orgId } = await mkOrgAgent("slo-critical");
    const checkId = await mkUptimeCheck(orgId);

    // Set check to currently down.
    const db = await getDb();
    await db.query(`UPDATE uptime_checks SET last_status = 'down' WHERE id = $1`, [checkId]);

    const slo = await createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.999 });

    const now = new Date();
    // burn1h >= 14.4 → error_rate >= 14.4 * 0.001 = 0.0144 → ~15 failures out of 1000
    await insertHourlyTally(orgId, checkId, 0, 1000, 20, now);

    await evaluateSloAlarms(orgId, now);

    const events = await getAlertEvents(orgId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      severity: "critical",
      status: "open",
      fingerprint: `slo:burn:${orgId}:${slo.id}`,
    });
  });

  it("ignores an SLO that points at another org's uptime check", async () => {
    const { orgId: otherOrg } = await mkOrgAgent("slo-other-org");
    const otherCheck = await mkUptimeCheck(otherOrg);
    const db = await getDb();
    await db.query(`UPDATE uptime_checks SET last_status = 'down' WHERE id = $1`, [otherCheck]);
    const now = new Date();
    await insertHourlyTally(otherOrg, otherCheck, 0, 1000, 500, now);

    const { orgId } = await mkOrgAgent("slo-cross-tenant");
    await createSlo(orgId, { targetKind: "uptime", targetId: otherCheck, objective: 0.999 });
    await evaluateSloAlarms(orgId, now);
    expect(await getAlertEvents(orgId)).toHaveLength(0);
  });

  it("raises warning at 6x burn rate (uptime)", async () => {
    const { orgId } = await mkOrgAgent("slo-warning");
    const checkId = await mkUptimeCheck(orgId);

    const db = await getDb();
    await db.query(`UPDATE uptime_checks SET last_status = 'down' WHERE id = $1`, [checkId]);

    const slo = await createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.999 });

    const now = new Date();
    // burn6h >= 6 but burn1h < 14.4 → 1h has < 10 probes (null), 6h has enough
    // 6h: 6 * 0.001 = 0.006 error rate → 7 failures out of 1000
    for (let h = 0; h < 6; h++) {
      // 1h bucket: only 5 probes (< MIN_SAMPLES → burn1h null)
      if (h === 0) {
        await insertHourlyTally(orgId, checkId, h, 5, 0, now);
      } else {
        await insertHourlyTally(orgId, checkId, h, 200, 2, now);
      }
    }
    // Total 6h: 5 + 5*200 = 1005 probes, 0 + 5*2 = 10 failures → error_rate ≈ 0.00995 → burn ≈ 9.95 ≥ 6
    // 1h (h=0): only 5 probes → burn1h = null (skipped)

    await evaluateSloAlarms(orgId, now);

    const events = await getAlertEvents(orgId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ severity: "warning", fingerprint: `slo:burn:${orgId}:${slo.id}` });
  });

  it("skips when fewer than 10 samples in all windows", async () => {
    const { orgId } = await mkOrgAgent("slo-skip");
    const checkId = await mkUptimeCheck(orgId);

    const db = await getDb();
    await db.query(`UPDATE uptime_checks SET last_status = 'down' WHERE id = $1`, [checkId]);

    await createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.999 });

    const now = new Date();
    // Only 5 probes total → both burn windows return null → no alarm
    await insertHourlyTally(orgId, checkId, 0, 5, 5, now);

    await evaluateSloAlarms(orgId, now);
    expect(await getAlertEvents(orgId)).toHaveLength(0);
  });

  it("auto-resolves when burn drops below threshold", async () => {
    const { orgId } = await mkOrgAgent("slo-resolve");
    const checkId = await mkUptimeCheck(orgId);

    const db = await getDb();
    await db.query(`UPDATE uptime_checks SET last_status = 'down' WHERE id = $1`, [checkId]);

    const slo = await createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.999 });

    const now = new Date();
    // Insert high-burn tally to open an alarm.
    await insertHourlyTally(orgId, checkId, 0, 1000, 20, now);
    await evaluateSloAlarms(orgId, now);
    expect((await getAlertEvents(orgId))[0].status).toBe("open");

    // Now check is healthy and no failures.
    await db.query(`UPDATE uptime_checks SET last_status = 'up' WHERE id = $1`, [checkId]);
    await db.query(`DELETE FROM uptime_check_hourly WHERE check_id = $1`, [checkId]);
    await insertHourlyTally(orgId, checkId, 0, 1000, 0, now);
    await evaluateSloAlarms(orgId, now);

    const events = await getAlertEvents(orgId);
    // The existing alarm should be resolved.
    expect(events.some((e) => e.fingerprint === `slo:burn:${orgId}:${slo.id}` && e.status === "resolved")).toBe(true);
  });

  it("escalates from warning to critical (resolve-then-raise)", async () => {
    const { orgId } = await mkOrgAgent("slo-escalate");
    const checkId = await mkUptimeCheck(orgId);

    const db = await getDb();
    await db.query(`UPDATE uptime_checks SET last_status = 'down' WHERE id = $1`, [checkId]);

    const { id: sloId } = await createSlo(orgId, { targetKind: "uptime", targetId: checkId, objective: 0.999 });
    const fp = `slo:burn:${orgId}:${sloId}`;

    const now = new Date();
    // Warning-level 6h burn first (1h window too small).
    for (let h = 1; h < 7; h++) {
      await insertHourlyTally(orgId, checkId, h, 200, 2, now);
    }
    await evaluateSloAlarms(orgId, now);
    const after1 = await getAlertEvents(orgId);
    expect(after1.some((e) => e.fingerprint === fp && e.severity === "warning")).toBe(true);

    // Now add high-burn 1h window → should escalate to critical.
    await insertHourlyTally(orgId, checkId, 0, 1000, 20, now);
    await evaluateSloAlarms(orgId, now);

    const after2 = await getAlertEvents(orgId);
    expect(after2.some((e) => e.fingerprint === fp && e.status === "resolved")).toBe(true);
    expect(after2.some((e) => e.fingerprint === fp && e.severity === "critical" && e.status === "open")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Availability display — "—" not 100% for checks with no data
// ---------------------------------------------------------------------------

describe("availability display for checks with no data", () => {
  // computeAvailability is pure; no DB setup needed.
  it("computeAvailability returns null (not 1) when total is 0", () => {
    // null is the signal the UI uses to show "—" rather than 100%.
    expect(computeAvailability(0, 0)).toBeNull();
  });

  describe("listUptimeAvailability with no rows", () => {
    setupDb();

    it("returns empty map when no tally rows exist for the org", async () => {
      const { orgId } = await mkOrgAgent("avail-norows");
      const map = await listUptimeAvailability(orgId);
      // No entry means no data, so the UI renders "—".
      expect(map.has("any-check-id")).toBe(false);
    });
  });
});

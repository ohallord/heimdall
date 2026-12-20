import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { newId } from "@/lib/ids";
import { addAgentSample, mkOrgAgent } from "@/lib/rollups/test-helpers";
import { forecastDisk, linearForecast } from "./disk";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-04-01T00:00:00Z");

function series(days: number, startPct: number, perDay: number, noise = 0) {
  const pts: Array<{ tMs: number; v: number }> = [];
  for (let h = 0; h < days * 24; h++) {
    const jitter = noise ? ((h * 7919) % 11) / 10 * noise - noise / 2 : 0;
    pts.push({ tMs: NOW - days * DAY + h * HOUR, v: startPct + (perDay * h) / 24 + jitter });
  }
  return pts;
}

describe("linearForecast", () => {
  it("projects days to 90/95/100 for a steady rise and flags it confident", () => {
    const f = linearForecast(series(20, 50, 1));
    expect(f.slopePerDay).toBeCloseTo(1, 2);
    expect(f.r2).toBeGreaterThan(0.99);
    expect(f.confidence).toBe("ok");
    // last point ~ 69.96%
    expect(f.daysTo90!).toBeCloseTo(20, 0);
    expect(f.daysTo95!).toBeCloseTo(25, 0);
    expect(f.daysTo100!).toBeCloseTo(30, 0);
  });

  it("does not forecast a flat or falling mount", () => {
    for (const perDay of [0, -0.5]) {
      const f = linearForecast(series(20, 60, perDay));
      expect(f.daysTo90).toBeNull();
      expect(f.daysTo95).toBeNull();
      expect(f.daysTo100).toBeNull();
    }
  });

  it("is low confidence with under 7 days of data or a poor fit", () => {
    expect(linearForecast(series(3, 50, 1)).confidence).toBe("low");
    const noisy = series(20, 50, 0.05, 40);
    expect(linearForecast(noisy).confidence).toBe("low");
  });

  it("reports 0 days for thresholds already crossed", () => {
    const f = linearForecast(series(10, 92, 0.2));
    expect(f.daysTo90).toBe(0);
    expect(f.daysTo95!).toBeGreaterThan(0);
  });
});

describe("forecastDisk", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  async function insertHourly(orgId: string, agentId: string, mount: string, days: number, perDay: number) {
    const db = await getDb();
    for (const p of series(days, 50, perDay)) {
      await db.query(
        `INSERT INTO agent_mount_hourly (org_id, agent_id, mount, hour, n, used_pct_min, used_pct_avg, used_pct_max)
         VALUES ($1,$2,$3,$4,1,$5,$5,$5)`,
        [orgId, agentId, mount, new Date(p.tMs).toISOString(), p.v],
      );
    }
  }

  it("uses hourly rollups and sorts mounts by soonest 95%", async () => {
    const { orgId, agentId } = await mkOrgAgent("f1");
    await insertHourly(orgId, agentId, "/slow", 20, 0.5);
    await insertHourly(orgId, agentId, "/fast", 20, 2);
    await insertHourly(orgId, agentId, "/flat", 20, 0);
    const res = await forecastDisk(orgId, { now: NOW });
    expect(res.map((m) => m.mount)).toEqual(["/fast", "/slow", "/flat"]);
    expect(res[0].basis).toBe("hourly");
    expect(res[0].hostname).toBe("host-f1");
    expect(res[2].daysTo95).toBeNull();
  });

  it("falls back to raw samples when fewer than 7 days are rolled up", async () => {
    const { orgId, agentId } = await mkOrgAgent("f2");
    await insertHourly(orgId, agentId, "/", 2, 1); // only 2 days rolled up
    for (let d = 0; d < 10; d++) {
      for (const h of [1, 13]) {
        await addAgentSample(orgId, agentId, new Date(NOW - (10 - d) * DAY + h * HOUR), {
          cpu: 1,
          disks: [{ mountPoint: "/", usedPercent: 60 + d }],
        });
      }
    }
    const res = await forecastDisk(orgId, { now: NOW });
    expect(res).toHaveLength(1);
    expect(res[0].basis).toBe("raw");
    expect(res[0].slopePerDay).toBeCloseTo(1, 1);
    expect(res[0].confidence).toBe("ok");
  });

  it("is org-scoped", async () => {
    const a = await mkOrgAgent("f3");
    const b = await mkOrgAgent("f4");
    await insertHourly(a.orgId, a.agentId, "/", 20, 1);
    expect(await forecastDisk(b.orgId, { now: NOW })).toEqual([]);
    void newId;
  });
});

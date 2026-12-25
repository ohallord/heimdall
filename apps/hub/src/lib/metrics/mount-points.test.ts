import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { registerAgentPersistent, createOrgAndAdmin } from "@/lib/db/store";
import { ingestAgentMetrics } from "./ingest";
import { queryMetricHistory } from "./history";
import { maybePurgeOrgMetrics, resetPurgeCooldowns } from "./retention";
import { forecastDisk } from "@/lib/forecast/disk";
import { getHighWater, runOrgRollups, verifyRollups } from "@/lib/rollups";
import { addAgentSample, mkOrgAgent } from "@/lib/rollups/test-helpers";
import { ingestOtlpMetrics } from "@/lib/otel/ingest";
import { hostSampleJsonEnabled } from "./mount-points";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Yesterday 06:30 UTC: inside the retention window (queryMetricHistory uses the real clock) and a stable hour boundary.
const NOW = Math.floor(Date.now() / DAY) * DAY - DAY + 6.5 * HOUR;

const disk = (mountPoint: string, usedPercent: number) => ({
  mountPoint,
  device: "/dev/x",
  fsType: "ext4",
  totalBytes: 100,
  usedBytes: usedPercent,
  freeBytes: 100 - usedPercent,
  usedPercent,
});

async function rows<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const db = await getDb();
  return (await db.query<T>(sql, params)).rows;
}

function env() {
  process.env.HEIMDALL_DB_DRIVER = "pglite";
  process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
  delete process.env.DATABASE_URL;
  delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
  delete process.env.HEIMDALL_HOST_SAMPLE_JSON;
  resetDbForTests();
  resetPurgeCooldowns();
}

describe("host samples are numeric only; per-mount percents go to agent_mount_points", () => {
  beforeEach(env);

  async function agent() {
    const { org } = await createOrgAndAdmin({
      orgName: "M Org",
      adminName: "Admin",
      email: "m@example.com",
      password: "CorrectHorse1",
    });
    const reg = await registerAgentPersistent({ token: "test-token", hostname: "m-host", version: "0.5.0" });
    if (!reg.ok) throw new Error("register failed");
    return { orgId: org.id, agentId: reg.agent.id };
  }

  it("hostSampleJsonEnabled is off by default and on only for 1", () => {
    expect(hostSampleJsonEnabled()).toBe(false);
    process.env.HEIMDALL_HOST_SAMPLE_JSON = "1";
    expect(hostSampleJsonEnabled()).toBe(true);
    process.env.HEIMDALL_HOST_SAMPLE_JSON = "0";
    expect(hostSampleJsonEnabled()).toBe(false);
  });

  it("agent ingest writes '[]' to the sample, keeps full JSON in agent_metric_latest, inserts mount points", async () => {
    const { agentId } = await agent();
    const at = new Date(NOW).toISOString();
    await ingestAgentMetrics({
      agentId,
      collectedAt: at,
      cpuPercent: 10,
      memPercent: 20,
      disks: [disk("/", 71.5), disk("/data", 40), disk("/", 99)], // first entry wins, like extractDiskPercents
      mounts: [{ path: "/", present: true, usedPercent: 71.5 }],
    });
    const s = await rows<{ disks_json: string; mounts_json: string }>(`SELECT disks_json, mounts_json FROM agent_metric_samples`);
    expect(s).toEqual([{ disks_json: "[]", mounts_json: "[]" }]);
    const latest = await rows<{ disks_json: string; mounts_json: string }>(`SELECT disks_json, mounts_json FROM agent_metric_latest`);
    expect(JSON.parse(latest[0].disks_json)).toHaveLength(3);
    expect(JSON.parse(latest[0].mounts_json)).toHaveLength(1);
    const pts = await rows<{ mount: string; used_pct: number; collected_at: string }>(
      `SELECT mount, used_pct, collected_at FROM agent_mount_points WHERE agent_id = $1 ORDER BY mount`,
      [agentId],
    );
    expect(pts.map((p) => [p.mount, Number(p.used_pct)])).toEqual([["/", 71.5], ["/data", 40]]);
    expect(new Date(pts[0].collected_at).toISOString()).toBe(at);
  });

  it("HEIMDALL_HOST_SAMPLE_JSON=1 keeps writing the JSON and no mount points", async () => {
    process.env.HEIMDALL_HOST_SAMPLE_JSON = "1";
    const { agentId } = await agent();
    await ingestAgentMetrics({ agentId, collectedAt: new Date(NOW).toISOString(), cpuPercent: 1, memPercent: 2, disks: [disk("/", 50)] });
    const s = await rows<{ disks_json: string }>(`SELECT disks_json FROM agent_metric_samples`);
    expect(JSON.parse(s[0].disks_json)).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM agent_mount_points`)).toHaveLength(0);
    // Readers still see it (legacy rule: disks_json != '[]').
    const h = await queryMetricHistory({ orgId: (await rows<{ org_id: string }>(`SELECT org_id FROM agents`))[0].org_id, agentId, metric: "disk", mount: "/", from: new Date(NOW - HOUR), to: new Date(NOW + HOUR) });
    expect(h).not.toHaveProperty("error");
  });

  it("OTel host mirror also writes numeric-only samples and mount points from the last full report", async () => {
    const { orgId, agentId } = await agent();
    await ingestAgentMetrics({ agentId, collectedAt: new Date(NOW - 60_000).toISOString(), cpuPercent: 1, memPercent: 2, disks: [disk("/", 61)] });
    // Mirroring only applies once the native agent has gone quiet.
    await (await getDb()).query(`UPDATE agents SET metrics_reported_at = NOW() - INTERVAL '10 minutes'`);
    const t = String(BigInt(NOW) * 1_000_000n);
    await ingestOtlpMetrics({
      orgId,
      body: {
        resourceMetrics: [
          {
            resource: { attributes: [{ key: "heimdall.agent_id", value: { stringValue: agentId } }] },
            scopeMetrics: [{ metrics: [{ name: "system.cpu.utilization", gauge: { dataPoints: [{ asDouble: 0.5, timeUnixNano: t }] } }] }],
          },
        ],
      },
    });
    const s = await rows<{ disks_json: string; mounts_json: string }>(`SELECT disks_json, mounts_json FROM agent_metric_samples ORDER BY collected_at`);
    expect(s.map((r) => [r.disks_json, r.mounts_json])).toEqual([["[]", "[]"], ["[]", "[]"]]);
    const pts = await rows<{ used_pct: number }>(`SELECT used_pct FROM agent_mount_points ORDER BY collected_at`);
    expect(pts.map((p) => Number(p.used_pct))).toEqual([61, 61]);
    const latest = await rows<{ disks_json: string }>(`SELECT disks_json FROM agent_metric_latest`);
    expect(JSON.parse(latest[0].disks_json)).toHaveLength(1);
  });
});

describe("readers give identical results for legacy rows, new rows and a mix", () => {
  beforeEach(env);

  type Shape = "legacy" | "narrow" | "mixed";
  /** 5 days of hourly samples, two mounts, a steady rise on "/". */
  async function seed(shape: Shape, tag: string) {
    const { orgId, agentId } = await mkOrgAgent(tag);
    const start = NOW - 5 * DAY;
    for (let h = 0; h < 5 * 24; h++) {
      const at = new Date(start + h * HOUR);
      const narrow = shape === "narrow" || (shape === "mixed" && h >= 5 * 12);
      await addAgentSample(orgId, agentId, at, {
        cpu: 10,
        narrow,
        disks: [
          { mountPoint: "/", usedPercent: 50 + h * 0.1 },
          { mountPoint: "/data", usedPercent: 20 + (h % 5) },
        ],
      });
    }
    return { orgId, agentId };
  }

  const dump = async (shape: Shape, tag: string) => {
    const { orgId, agentId } = await seed(shape, tag);
    const history = await queryMetricHistory({
      orgId,
      agentId,
      metric: "disk",
      mount: "/data",
      from: new Date(NOW - 5 * DAY + HOUR),
      to: new Date(NOW),
      maxPoints: 5000,
    });
    // Forecast raw fallback (no rollups yet).
    const raw = (await forecastDisk(orgId, { now: NOW })).map((f) => ({ hostname: f.hostname, mount: f.mount, basis: f.basis, slopePerDay: f.slopePerDay, r2: f.r2, daysTo95: f.daysTo95 }));
    await runOrgRollups(orgId, { now: NOW, maxHours: 24 * 10 });
    const hourly = await rows<Record<string, unknown>>(
      `SELECT mount, hour, n, used_pct_min, used_pct_avg, used_pct_max FROM agent_mount_hourly WHERE agent_id = $1 ORDER BY mount, hour`,
      [agentId],
    );
    const rolled = (await forecastDisk(orgId, { now: NOW })).map((f) => ({ hostname: f.hostname, mount: f.mount, basis: f.basis, slopePerDay: f.slopePerDay, r2: f.r2, daysTo95: f.daysTo95 }));
    const verify = await verifyRollups(orgId, { sample: 200 });
    return { history, raw, hourly: hourly.map((r) => ({ ...r, hour: new Date(r.hour as string).toISOString() })), rolled, verify };
  };

  it("history, forecast (raw and hourly), per-mount rollups and verify match across shapes", async () => {
    const legacy = await dump("legacy", "r1");
    resetDbForTests();
    const narrow = await dump("narrow", "r2");
    resetDbForTests();
    const mixed = await dump("mixed", "r3");

    const norm = <T extends { raw: Array<{ hostname: string }>; rolled: Array<{ hostname: string }> }>(d: T) => ({
      ...d,
      raw: d.raw.map((r) => ({ ...r, hostname: "x" })),
      rolled: d.rolled.map((r) => ({ ...r, hostname: "x" })),
    });
    expect(legacy.history).not.toHaveProperty("error");
    expect((legacy.history as { points: unknown[] }).points.length).toBeGreaterThan(50);
    expect(legacy.hourly.length).toBe(2 * 5 * 24); // every sample sits in a complete hour (the last is 05:30)
    expect(legacy.verify.ok).toBe(true);
    expect(legacy.verify.checked).toBeGreaterThan(10);
    expect(legacy.raw.length).toBe(2);
    expect(norm(narrow)).toEqual(norm(legacy));
    expect(norm(mixed)).toEqual(norm(legacy));
  });

  it("the host page root-disk sparkline reads mount points for new rows", async () => {
    const { listMetricHistory } = await import("./ingest");
    const { agentId } = await seed("mixed", "r4");
    const h = await listMetricHistory(agentId, 200);
    const root = h.map((r) => (JSON.parse(r.disks_json) as Array<{ mountPoint: string; usedPercent: number }>).find((d) => d.mountPoint === "/")?.usedPercent);
    expect(root.every((v) => typeof v === "number")).toBe(true);
    expect(root.length).toBe(120);
  });
});

describe("agent_mount_points purge follows the same retention and rollup guard", () => {
  beforeEach(env);

  it("keeps points for samples that are not rolled up yet, purges them once rolled up", async () => {
    const { orgId, agentId } = await mkOrgAgent("p1");
    const old = new Date(NOW - 70 * DAY);
    await addAgentSample(orgId, agentId, old, { cpu: 1, narrow: true, disks: [{ mountPoint: "/", usedPercent: 40 }] });
    await addAgentSample(orgId, agentId, new Date(NOW - DAY), { cpu: 1, narrow: true, disks: [{ mountPoint: "/", usedPercent: 41 }] });
    await maybePurgeOrgMetrics(orgId, NOW);
    expect(await rows(`SELECT 1 FROM agent_mount_points`)).toHaveLength(2);

    await runOrgRollups(orgId, { now: NOW, maxHours: 24 * 90 });
    expect(await getHighWater(orgId, "agent_mount")).not.toBeNull();
    resetPurgeCooldowns();
    await maybePurgeOrgMetrics(orgId, NOW);
    const left = await rows<{ used_pct: number }>(`SELECT used_pct FROM agent_mount_points`);
    expect(left.map((r) => Number(r.used_pct))).toEqual([41]);
    expect(await rows(`SELECT 1 FROM agent_mount_hourly`)).toHaveLength(2); // the old hour survives as a rollup
  });

  it("purges points of the org only", async () => {
    const a = await mkOrgAgent("p2a");
    const b = await mkOrgAgent("p2b");
    const old = new Date(NOW - 70 * DAY);
    for (const x of [a, b]) {
      await addAgentSample(x.orgId, x.agentId, old, { cpu: 1, narrow: true, disks: [{ mountPoint: "/", usedPercent: 40 }] });
    }
    await runOrgRollups(a.orgId, { now: NOW, maxHours: 24 * 90 });
    await maybePurgeOrgMetrics(a.orgId, NOW);
    const left = await rows<{ agent_id: string }>(`SELECT agent_id FROM agent_mount_points`);
    expect(left.map((r) => r.agent_id)).toEqual([b.agentId]);
  });
});

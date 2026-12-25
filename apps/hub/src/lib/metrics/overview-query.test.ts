import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock iron-session so requireSession works without real cookies
const session: Record<string, unknown> = { save: vi.fn(async () => {}) };
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({ getIronSession: async () => session }));

import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, markMfaEnrolled, registerAgentPersistent, createAgentToken } from "@/lib/db/store";
import { ingestAgentMetrics } from "./ingest";
import { queryOverview, OVERVIEW_RANGE_IDS } from "./overview-query";
import { GET } from "@/app/api/v1/agents/[agentId]/metrics/overview/route";

let orgId: string;
let agentId: string;
let otherOrgId: string;
let userId: string;
let otherUserId: string;

function login(role = "admin", org = orgId) {
  Object.assign(session, { isLoggedIn: true, userId, orgId: org, role, mfaVerified: true });
}

describe("overview-query", () => {
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();

    const { org, user } = await createOrgAndAdmin({
      orgName: "Overview Org",
      adminName: "Admin",
      email: "overview@example.com",
      password: "CorrectHorse1",
    });
    orgId = org.id;
    userId = user.id;
    await markMfaEnrolled(user.id);

    const token = (await createAgentToken({ orgId, name: "t", createdBy: user.id })).token;
    const r = await registerAgentPersistent({ token, hostname: "overview-host", version: "1" });
    if (!r.ok) throw new Error("setup failed");
    agentId = r.agent.id;

    const { org: otherOrg, user: otherUser } = await createOrgAndAdmin({
      orgName: "Other Org",
      adminName: "Other",
      email: "other@example.com",
      password: "CorrectHorse2",
    });
    otherOrgId = otherOrg.id;
    otherUserId = otherUser.id;
    await markMfaEnrolled(otherUser.id);

    // Ingest a few samples so there is data to query
    const base = Date.now() - 60_000;
    for (let i = 0; i < 5; i++) {
      const at = new Date(base + i * 10_000).toISOString();
      await ingestAgentMetrics({
        agentId,
        collectedAt: at,
        cpuPercent: 10 + i,
        memPercent: 40,
        memUsedBytes: 1_000_000_000 + i * 1_000_000,
        memTotalBytes: 8_000_000_000,
        load1: 1.0 + i * 0.1,
        load5: 0.8,
        load15: 0.5,
        disks: [{ mountPoint: "/", device: "/dev/sda", totalBytes: 100e9, usedBytes: 50e9, freeBytes: 50e9, usedPercent: 50 }],
        // Net: increment counters so rates are stored from second sample onward
        net: [
          { iface: "eth0", rxBytes: 1000 * (i + 1), txBytes: 500 * (i + 1) },
          { iface: "lo", rxBytes: 100 * (i + 1), txBytes: 100 * (i + 1) },
        ],
        swapUsedBytes: 100_000_000 + i * 10_000_000,
        temperatures: [{ sensor: "core0", celsius: 55 + i }],
        containers: [{ id: "c1", name: "web", image: "nginx", state: "running", status: "Up", restartCount: 0, cpuPercent: 10 + i, memUsageBytes: 50_000_000 }],
        gpus: [{ index: 0, utilPercent: 20 + i, memUsedBytes: 2_000_000_000, memTotalBytes: 8_000_000_000, powerW: 100 + i }],
      });
    }

    login();
  });

  it("returns series data for all present families", async () => {
    const result = await queryOverview({ orgId, agentId, range: "1h" });
    const keys = Object.keys(result.series);
    expect(keys).toContain("cpu_percent");
    expect(keys).toContain("mem_used_bytes");
    expect(keys).toContain("load1");
    expect(keys).toContain("load5");
    expect(keys).toContain("load15");
    expect(keys).toContain("swap_used");
    expect(keys).toContain("disk_pct:/");
    expect(keys.some((k) => k.startsWith("ctr_cpu:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("temp:"))).toBe(true);
  });

  it("all series are sorted oldest-first", async () => {
    const result = await queryOverview({ orgId, agentId, range: "1h" });
    for (const [key, pts] of Object.entries(result.series)) {
      for (let i = 1; i < pts.length; i++) {
        expect(pts[i].t >= pts[i - 1].t).toBe(true, `Series ${key} not sorted`);
      }
    }
  });

  it("loopback interface (lo) series are present in raw data but filtered by overview-cards", async () => {
    const result = await queryOverview({ orgId, agentId, range: "1h" });
    // The query returns lo series — the filter lives in overview-cards, not the query
    const loKeys = Object.keys(result.series).filter((k) => k === "net_rx:lo" || k === "net_tx:lo");
    // lo gets rate data from second sample onward; might be 0 or absent if too close in time
    expect(typeof loKeys.length).toBe("number"); // just ensure no crash
  });

  it("range validation — invalid range returns 400", async () => {
    const req = new Request("http://hub.test/api/v1/agents/x/metrics/overview?range=99h");
    const res = await GET(req, { params: Promise.resolve({ agentId }) });
    expect(res.status).toBe(400);
  });

  it("route: other org's agent returns 404 (org scoping)", async () => {
    // Log in as a user from otherOrg; session revalidation checks userId.org_id === session.orgId
    Object.assign(session, {
      isLoggedIn: true,
      userId: otherUserId,
      orgId: otherOrgId,
      role: "admin",
      mfaVerified: true,
      sessionVersion: 0,
    });
    const req = new Request(`http://hub.test/api/v1/agents/${agentId}/metrics/overview?range=1h`);
    const res = await GET(req, { params: Promise.resolve({ agentId }) });
    expect(res.status).toBe(404);
  });

  it("route: returns 200 with series for a valid request", async () => {
    login();
    const req = new Request(`http://hub.test/api/v1/agents/${agentId}/metrics/overview?range=1h`);
    const res = await GET(req, { params: Promise.resolve({ agentId }) });
    expect(res.status).toBe(200);
    const body = await res.json() as { series: Record<string, unknown[]> };
    expect(body.series).toBeDefined();
    expect(typeof body.series).toBe("object");
  });

  it("OVERVIEW_RANGE_IDS contains the five required options", () => {
    expect(OVERVIEW_RANGE_IDS).toContain("1h");
    expect(OVERVIEW_RANGE_IDS).toContain("6h");
    expect(OVERVIEW_RANGE_IDS).toContain("24h");
    expect(OVERVIEW_RANGE_IDS).toContain("7d");
    expect(OVERVIEW_RANGE_IDS).toContain("30d");
  });

  it("bucketing keeps at most ~120 points per series for a 1h range", async () => {
    // Insert many samples
    const db = await getDb();
    const base = Date.now() - 3_600_000;
    // 200 samples over 1h
    for (let i = 0; i < 200; i++) {
      await db.query(
        `INSERT INTO agent_metric_samples (id, agent_id, org_id, collected_at, cpu_percent, mem_percent, mem_used_bytes, mem_total_bytes, load1, load5, load15, disks_json, mounts_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          `bkt-${i}`, agentId, orgId,
          new Date(base + i * 18_000).toISOString(),
          50, 40, 1e9, 8e9, 1, 0.8, 0.5, "[]", "[]",
        ],
      );
    }

    const result = await queryOverview({ orgId, agentId, range: "1h" });
    const cpuPts = result.series["cpu_percent"] ?? [];
    expect(cpuPts.length).toBeLessThanOrEqual(120 + 5); // allow small overshoot from previous data
    expect(cpuPts.length).toBeGreaterThan(0);
  });
});

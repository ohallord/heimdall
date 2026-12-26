import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTests, getDb } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { enqueueAlert } from "@/lib/alerts/queue";
import { setMinSeverityForAlarms } from "./settings";
import { upsertFindingsDetailed } from "./store";
import type { NormalizedFinding } from "./types";

vi.mock("@/lib/alerts/queue", () => ({ enqueueAlert: vi.fn() }));

function findings(
  n: number,
  overrides: Partial<NormalizedFinding> = {},
  prefix = "CVE-SUM",
): NormalizedFinding[] {
  return Array.from({ length: n }, (_, i) => ({
    source: "host_posture" as const,
    externalId: `${prefix}-${i}`,
    title: `Package ${i}`,
    severity: "high" as const,
    resource: "host-rootfs",
    agentId: "agt_sum",
    ...overrides,
  }));
}

async function setupOrg(): Promise<string> {
  const { org } = await createOrgAndAdmin({
    orgName: "Summary Org",
    adminName: "Admin",
    email: "summary@example.com",
    password: "CorrectHorse1",
  });
  const db = await getDb();
  await db.query(
    `INSERT INTO agents (id, org_id, hostname, version)
     VALUES ('agt_sum', $1, 'host-a', '0.1')`,
    [org.id],
  );
  return org.id;
}

async function events(orgId: string) {
  const db = await getDb();
  const res = await db.query<{
    severity: string;
    message: string;
    fingerprint: string;
    payload_json: string;
  }>(
    `SELECT severity, message, fingerprint, payload_json FROM alert_events
     WHERE org_id = $1 ORDER BY created_at`,
    [orgId],
  );
  return res.rows;
}

describe("one summary alert for a large batch of findings", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    vi.mocked(enqueueAlert).mockClear();
  });

  it("keeps per-finding alarms for 10", async () => {
    const orgId = await setupOrg();
    const result = await upsertFindingsDetailed(orgId, findings(10));
    expect(result.alarmsRaised).toBe(10);
    expect(await events(orgId)).toHaveLength(10);
    expect(enqueueAlert).toHaveBeenCalledTimes(10);
  });

  it("raises one summary and one notification for more than 10", async () => {
    const orgId = await setupOrg();
    const result = await upsertFindingsDetailed(orgId, [
      ...findings(8),
      ...findings(3, { severity: "critical" }, "CVE-CRIT"),
      ...findings(5, { severity: "low" }, "CVE-LOW"),
    ]);
    expect(result).toEqual({ written: 16, alarmsRaised: 1 });
    const rows = await events(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.severity).toBe("critical");
    expect(rows[0]!.message).toBe(
      "11 new or raised host_posture findings on host-a: 3 critical, 8 high",
    );
    expect(rows[0]!.fingerprint).toMatch(/^finding-summary:/);
    expect(JSON.parse(rows[0]!.payload_json)).toMatchObject({
      source: "finding",
      summary: true,
      findingSource: "host_posture",
      agentId: "agt_sum",
      hostname: "host-a",
    });
    expect(enqueueAlert).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(enqueueAlert).mock.calls[0]![0].payload;
    expect(sent.deepLink).toContain("/dashboard/alerts?id=");
    expect(sent.fields).toEqual([
      { label: "Source", value: "host_posture" },
      { label: "Critical", value: "3" },
      { label: "High", value: "8" },
      { label: "Host", value: "host-a" },
    ]);
  });

  it("raises a new summary for new findings while an earlier one is still open", async () => {
    const orgId = await setupOrg();
    await upsertFindingsDetailed(orgId, findings(11));
    const next = await upsertFindingsDetailed(
      orgId,
      findings(11, { severity: "critical" }, "CVE-NEXT"),
    );
    expect(next.alarmsRaised).toBe(1);
    expect(await events(orgId)).toHaveLength(2);
    expect(enqueueAlert).toHaveBeenCalledTimes(2);
  });

  it("stays quiet once the summary is muted", async () => {
    const orgId = await setupOrg();
    await upsertFindingsDetailed(orgId, findings(11));
    const db = await getDb();
    await db.query(`UPDATE alert_events SET status = 'muted', muted_until = NOW() + INTERVAL '1 day' WHERE org_id = $1`, [orgId]);
    const next = await upsertFindingsDetailed(orgId, findings(11, {}, "CVE-NEXT"));
    expect(next.alarmsRaised).toBe(0);
    expect(enqueueAlert).toHaveBeenCalledTimes(1);
  });

  it("counts only findings that would alarm towards the threshold", async () => {
    const orgId = await setupOrg();
    await upsertFindingsDetailed(orgId, findings(10));
    // 10 unchanged, 2 new, and the same CVE twice more on other targets.
    const result = await upsertFindingsDetailed(orgId, [
      ...findings(10),
      ...findings(2, {}, "CVE-NEW"),
      ...findings(2, { resource: "other-target" }, "CVE-NEW"),
    ]);
    expect(result.alarmsRaised).toBe(2);
    expect(await events(orgId)).toHaveLength(12);
  });

  it("raises nothing for a large batch when alarms are off", async () => {
    const orgId = await setupOrg();
    await setMinSeverityForAlarms(orgId, "off");
    const result = await upsertFindingsDetailed(orgId, findings(20));
    expect(result.alarmsRaised).toBe(0);
    expect(await events(orgId)).toHaveLength(0);
  });

  it("raises one summary per source and agent", async () => {
    const orgId = await setupOrg();
    const result = await upsertFindingsDetailed(orgId, [
      ...findings(7, { source: "github", agentId: undefined, resource: "repo" }, "GH"),
      ...findings(7, { source: "gitlab", agentId: undefined, resource: "project" }, "GL"),
    ]);
    expect(result.alarmsRaised).toBe(2);
    const rows = await events(orgId);
    expect(rows.map((r) => r.message).sort()).toEqual([
      "7 new or raised github findings: 7 high",
      "7 new or raised gitlab findings: 7 high",
    ]);
    expect(new Set(rows.map((r) => r.fingerprint)).size).toBe(2);
    expect(rows.every((r) => r.severity === "warning")).toBe(true);
    expect(enqueueAlert).toHaveBeenCalledTimes(2);
  });
});

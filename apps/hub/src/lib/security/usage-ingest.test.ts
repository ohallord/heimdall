import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { heimdallFindings } from "@/lib/mcp/tools";
import { countOpenByUsage, countOpenFindings, listFindings } from "./store";
import { ingestSecurityScan } from "./sync";

vi.mock("@/lib/alerts/queue", () => ({ enqueueAlert: vi.fn() }));

const OS = "host (ubuntu 26.04)";

function vuln(id: string, pkg: string, severity = "HIGH") {
  return { VulnerabilityID: id, PkgName: pkg, InstalledVersion: "1", Severity: severity, Title: id };
}

const report = {
  Results: [
    {
      Target: OS,
      Type: "ubuntu",
      Vulnerabilities: [
        vuln("CVE-OLD", "linux-modules-7.0.0-48-generic"),
        vuln("CVE-BOTH", "linux-modules-7.0.0-56-generic"),
        vuln("CVE-BOTH", "linux-modules-7.0.0-48-generic"),
        vuln("CVE-LIB", "openssl"),
      ],
    },
    { Target: "usr/local/bin/k3s", Type: "gobinary", Vulnerabilities: [vuln("CVE-K3S", "stdlib")] },
    { Target: "usr/local/bin/sops", Type: "gobinary", Vulnerabilities: [vuln("CVE-SOPS", "stdlib")] },
  ],
};

const hostRuntime = { kernelRelease: "7.0.0-56-generic", processes: ["k3s-server"] };

async function setupOrg(): Promise<string> {
  const { org } = await createOrgAndAdmin({
    orgName: "Usage Org",
    adminName: "Admin",
    email: "usage@example.com",
    password: "CorrectHorse1",
  });
  const db = await getDb();
  await db.query(
    "INSERT INTO agents (id, org_id, hostname, version) VALUES ('agt_a', $1, 'host-a', '0.1')",
    [org.id],
  );
  return org.id;
}

function scan(orgId: string, runtime?: unknown) {
  return ingestSecurityScan({
    orgId,
    trivyReport: report,
    scanKind: "host_posture",
    agentId: "agt_a",
    hostRuntime: runtime,
  });
}

async function labels(orgId: string): Promise<Record<string, string | null>> {
  const rows = await listFindings(orgId);
  return Object.fromEntries(rows.map((r) => [r.external_id, r.usage]));
}

describe("finding usage on ingest", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("saves labels, and a later scan updates them", async () => {
    const orgId = await setupOrg();
    await scan(orgId, hostRuntime);
    expect(await labels(orgId)).toEqual({
      "CVE-OLD": "not_in_use",
      "CVE-BOTH": "running",
      "CVE-LIB": "not_checked",
      "CVE-K3S": "running",
      "CVE-SOPS": "on_demand",
    });

    await scan(orgId, { kernelRelease: "7.0.0-48-generic", processes: ["sops"] });
    expect(await labels(orgId)).toMatchObject({
      "CVE-OLD": "running",
      "CVE-K3S": "on_demand",
      "CVE-SOPS": "running",
    });

    await scan(orgId);
    expect(new Set(Object.values(await labels(orgId)))).toEqual(new Set(["not_checked"]));
  }, 60_000);

  it("lists Running first, filters and counts by label", async () => {
    const orgId = await setupOrg();
    await scan(orgId, hostRuntime);

    const rows = await listFindings(orgId);
    expect(rows.slice(0, 2).map((r) => r.usage)).toEqual(["running", "running"]);
    const idle = await listFindings(orgId, { usage: "on_demand" });
    expect(idle.map((r) => r.external_id)).toEqual(["CVE-SOPS"]);
    expect((await countOpenFindings(orgId, { usage: "running" })).high).toBe(2);

    const byUsage = {
      running: { critical: 0, high: 2 },
      on_demand: { critical: 0, high: 1 },
      not_in_use: { critical: 0, high: 1 },
      not_checked: { critical: 0, high: 1 },
    };
    expect(await countOpenByUsage(orgId)).toEqual(byUsage);

    const result = await heimdallFindings();
    const block = result.content[0];
    const body = JSON.parse(block?.type === "text" ? block.text : "{}");
    expect(body.byUsage).toEqual(byUsage);
    expect(body.findings[0].usage).toBe("running");
  }, 60_000);
});

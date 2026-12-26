import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTests, getDb } from "@/lib/db/client";
import { createOrgAndAdmin, muteAlertEvent } from "@/lib/db/store";
import { enqueueAlert } from "@/lib/alerts/queue";
import { ingestSecurityScan } from "./sync";
import { listFindings } from "./store";

vi.mock("@/lib/alerts/queue", () => ({ enqueueAlert: vi.fn() }));

type Vuln = [id: string, severity: string];

function report(vulns: Vuln[], target = "os") {
  return {
    Results: [
      {
        Target: target,
        Vulnerabilities: vulns.map(([id, severity]) => ({
          VulnerabilityID: id,
          PkgName: "pkg",
          Severity: severity,
          Title: id,
        })),
      },
    ],
  };
}

const ALL: Vuln[] = [
  ["CVE-C", "CRITICAL"],
  ["CVE-H", "HIGH"],
  ["CVE-M", "MEDIUM"],
  ["CVE-L", "LOW"],
  ["CVE-U", "UNKNOWN"],
];

async function setupOrg(): Promise<string> {
  const { org } = await createOrgAndAdmin({
    orgName: "Resolve Org",
    adminName: "Admin",
    email: "resolve@example.com",
    password: "CorrectHorse1",
  });
  const db = await getDb();
  await db.query(
    `INSERT INTO agents (id, org_id, hostname, version)
     VALUES ('agt_a', $1, 'host-a', '0.1'), ('agt_b', $1, 'host-b', '0.1')`,
    [org.id],
  );
  return org.id;
}

function scan(
  orgId: string,
  trivyReport: unknown,
  droppedSeverities: unknown = [],
  agentId = "agt_a",
) {
  return ingestSecurityScan({
    orgId,
    trivyReport,
    droppedSeverities,
    unreadablePaths: [],
    scanKind: "host_posture",
    agentId,
  });
}

async function open(orgId: string, agentId = "agt_a"): Promise<string[]> {
  const rows = await listFindings(orgId, { source: "host_posture", agentId });
  return rows.map((r) => r.external_id).sort();
}

async function alerts(orgId: string) {
  const db = await getDb();
  const res = await db.query<{ id: string; status: string; message: string }>(
    `SELECT id, status, message FROM alert_events WHERE org_id = $1 ORDER BY message`,
    [orgId],
  );
  return res.rows;
}

const openAlerts = async (orgId: string) =>
  (await alerts(orgId)).filter((a) => a.status === "open");

describe("host posture findings a newer scan no longer reports", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    vi.mocked(enqueueAlert).mockClear();
  });

  it("resolves them, for the scanning agent only", async () => {
    const orgId = await setupOrg();
    await scan(orgId, report(ALL));
    await scan(orgId, report(ALL), [], "agt_b");

    const result = await scan(orgId, report([["CVE-C", "CRITICAL"]]));

    expect(result.resolved).toBe(4);
    expect(await open(orgId)).toEqual(["CVE-C"]);
    expect(await open(orgId, "agt_b")).toHaveLength(5);
  });

  it("leaves the severities the agent dropped to fit the upload", async () => {
    const orgId = await setupOrg();
    await scan(orgId, report(ALL));

    await scan(orgId, report([["CVE-C", "CRITICAL"]]), ["LOW", "UNKNOWN"]);

    expect(await open(orgId)).toEqual(["CVE-C", "CVE-L", "CVE-U"]);
  });

  it.each([
    ["from an agent that does not say what it dropped", report([["CVE-C", "CRITICAL"]]), undefined],
    ["with a null drop list", report([["CVE-C", "CRITICAL"]]), null],
    ["with a malformed drop list", report([["CVE-C", "CRITICAL"]]), [1]],
    ["without a result list", {}, []],
    ["without findings", { Results: [] }, []],
  ])("resolves nothing for a report %s", async (_name, next, dropped) => {
    const orgId = await setupOrg();
    await scan(orgId, report(ALL));

    // Not through scan(): an explicit undefined would take its default.
    const result = await ingestSecurityScan({
      orgId,
      trivyReport: next,
      droppedSeverities: dropped,
      unreadablePaths: [],
      scanKind: "host_posture",
      agentId: "agt_a",
    });

    expect(result.resolved).toBe(0);
    expect(await open(orgId)).toHaveLength(5);
  });

  it("leaves findings under paths the scan could not read", async () => {
    const orgId = await setupOrg();
    const at = (target: string, id: string) => report([[id, "HIGH"]], target).Results[0];
    await scan(orgId, {
      Results: [
        at("opt/app/bin", "CVE-FILE"),
        at("srv/private/deep/go.mod", "CVE-UNDER"),
        at("srv/private-not/go.mod", "CVE-SIBLING"),
        at("os", "CVE-OS"),
      ],
    });

    await ingestSecurityScan({
      orgId,
      trivyReport: report([["CVE-NEW", "HIGH"]]),
      droppedSeverities: [],
      unreadablePaths: ["opt/app/bin", "srv/private"],
      scanKind: "host_posture",
      agentId: "agt_a",
    });

    expect(await open(orgId)).toEqual(["CVE-FILE", "CVE-NEW", "CVE-UNDER"]);
  });

  it.each([undefined, null, [1]])(
    "resolves nothing when the unreadable paths are %s",
    async (unreadablePaths) => {
      const orgId = await setupOrg();
      await scan(orgId, report(ALL));

      const result = await ingestSecurityScan({
        orgId,
        trivyReport: report([["CVE-C", "CRITICAL"]]),
        droppedSeverities: [],
        unreadablePaths,
        scanKind: "host_posture",
        agentId: "agt_a",
      });

      expect(result.resolved).toBe(0);
    },
  );

  it("closes the open alert of a resolved finding without notifying", async () => {
    const orgId = await setupOrg();
    await scan(orgId, report(ALL));
    expect(await openAlerts(orgId)).toHaveLength(2);
    vi.mocked(enqueueAlert).mockClear();

    await scan(orgId, report([["CVE-C", "CRITICAL"]]));

    expect((await openAlerts(orgId)).map((a) => a.message)).toEqual(["critical host_posture: CVE-C"]);
    expect(enqueueAlert).not.toHaveBeenCalled();
  });

  it("keeps the alert while the same CVE is open on another target", async () => {
    const orgId = await setupOrg();
    const both = {
      Results: [
        ...report([["CVE-H", "HIGH"]], "one").Results,
        ...report([["CVE-H", "HIGH"]], "two").Results,
      ],
    };
    await scan(orgId, both);

    await scan(orgId, report([["CVE-H", "HIGH"]], "two"));

    expect(await openAlerts(orgId)).toHaveLength(1);
  });

  it("leaves a mute in place", async () => {
    const orgId = await setupOrg();
    await scan(orgId, report([["CVE-H", "HIGH"]]));
    const [alert] = await openAlerts(orgId);
    await muteAlertEvent({ orgId, eventId: alert!.id, minutes: 60 });

    await scan(orgId, report([["CVE-L", "LOW"]]));

    expect((await alerts(orgId)).map((a) => a.status)).toEqual(["muted"]);
  });

  it("closes a summary alert once nothing alarmable is open", async () => {
    const orgId = await setupOrg();
    const many: Vuln[] = Array.from({ length: 11 }, (_, i) => [`CVE-${i}`, "HIGH"]);
    await scan(orgId, report(many));
    expect(await openAlerts(orgId)).toHaveLength(1);

    await scan(orgId, report([many[0]!]));
    expect(await openAlerts(orgId)).toHaveLength(1);

    await scan(orgId, report([["CVE-L", "LOW"]]));
    expect(await openAlerts(orgId)).toHaveLength(0);
  });
});

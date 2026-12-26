import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { heimdallFindings } from "@/lib/mcp/tools";
import { countOpenFindings, upsertFindings } from "./store";
import type { NormalizedFinding } from "./types";

function highs(n: number): NormalizedFinding[] {
  return Array.from({ length: n }, (_, i) => ({
    source: "host_posture" as const,
    externalId: `CVE-COUNT-${i}`,
    title: `Package ${i}`,
    severity: "high" as const,
    resource: "host-rootfs",
    agentId: "agt_count",
  }));
}

describe("open finding counts", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("counts every open finding, past the list limits", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "Count Org",
      adminName: "Admin",
      email: "count@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    await db.query(
      "INSERT INTO agents (id, org_id, hostname, version) VALUES ('agt_count', $1, 'host-a', '0.1')",
      [org.id],
    );
    await upsertFindings(org.id, highs(520));
    await db.query(
      "UPDATE vuln_findings SET status = 'resolved' WHERE external_id = $1",
      ["CVE-COUNT-0"],
    );

    expect(await countOpenFindings(org.id)).toEqual({
      critical: 0,
      high: 519,
      medium: 0,
      low: 0,
      unknown: 0,
    });
    expect((await countOpenFindings(org.id, { source: "github" })).high).toBe(0);
    expect((await countOpenFindings(org.id, { agentId: "agt_count" })).high).toBe(519);

    const result = await heimdallFindings();
    const block = result.content[0];
    const body = JSON.parse(block?.type === "text" ? block.text : "{}");
    expect(body.counts.high).toBe(519);
  }, 60_000);
});

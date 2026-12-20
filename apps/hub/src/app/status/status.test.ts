import { beforeEach, describe, expect, it } from "vitest";

describe("public status page data", () => {
  let orgId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_ALLOW_PRIVATE_HOSTS;
    const { resetDbForTests } = await import("@/lib/db/client");
    const { createOrgAndAdmin } = await import("@/lib/db/store");
    resetDbForTests();
    (await import("@/lib/uptime/status")).invalidateStatusCache();
    orgId = (await createOrgAndAdmin({ orgName: "S", adminName: "A", email: "s@example.com", password: "CorrectHorse1" })).org.id;
  });

  it("includes only opted-in checks and exposes no targets, errors or ids", async () => {
    const { createUptimeCheck } = await import("@/lib/uptime/store");
    const { getPublicStatus, renderStatusHtml } = await import("@/lib/uptime/status");
    const pub = await createUptimeCheck(orgId, { name: "Website", kind: "http", target: "https://internal-app.corp.example/health", statusPublic: true });
    await createUptimeCheck(orgId, { name: "Secret db", kind: "tcp", target: "db.internal.lan:5432" });
    const { getDb } = await import("@/lib/db/client");
    await (await getDb()).query(`UPDATE uptime_checks SET last_status='down', last_error='ECONNREFUSED 10.1.2.3:443' WHERE id=$1`, [pub.id]);

    const status = await getPublicStatus();
    expect(status.checks.map((c) => c.name)).toEqual(["Website"]);
    expect(status.checks[0]).toEqual({ name: "Website", status: "down" });
    const blob = JSON.stringify(status) + renderStatusHtml(status);
    for (const secret of ["internal-app", "corp.example", "db.internal.lan", "Secret db", "10.1.2.3", "ECONNREFUSED", pub.id, orgId, "https://"]) {
      expect(blob).not.toContain(secret);
    }
  });

  it("shows nothing when no check is opted in, and escapes names", async () => {
    const { createUptimeCheck } = await import("@/lib/uptime/store");
    const { getPublicStatus, renderStatusHtml, invalidateStatusCache } = await import("@/lib/uptime/status");
    expect((await getPublicStatus()).checks).toHaveLength(0);
    await createUptimeCheck(orgId, { name: "<script>x</script>", kind: "tcp", target: "example.com:22", statusPublic: true });
    invalidateStatusCache();
    const html = renderStatusHtml(await getPublicStatus());
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&lt;script&gt;");
  });
});

import { beforeEach, describe, expect, it } from "vitest";

describe("uptime store: new kinds", () => {
  let orgId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    const { resetDbForTests } = await import("@/lib/db/client");
    const { createOrgAndAdmin } = await import("@/lib/db/store");
    resetDbForTests();
    orgId = (await createOrgAndAdmin({ orgName: "S", adminName: "A", email: "st@example.com", password: "CorrectHorse1" })).org.id;
  });

  it("validates keyword, dns, ping and heartbeat inputs", async () => {
    const { validateUptimeInput } = await import("./store");
    expect(validateUptimeInput({ name: "k", kind: "keyword", target: "https://example.com" })).toMatch(/keyword/);
    expect(validateUptimeInput({ name: "k", kind: "keyword", target: "https://example.com", keyword: "ok" })).toBeNull();
    expect(validateUptimeInput({ name: "d", kind: "dns", target: "example.com", dnsRecordType: "BOGUS" })).toMatch(/record type/);
    expect(validateUptimeInput({ name: "d", kind: "dns", target: "example.com", dnsRecordType: "MX" })).toBeNull();
    expect(validateUptimeInput({ name: "p", kind: "ping", target: "-c 5 example.com" })).toMatch(/host/);
    expect(validateUptimeInput({ name: "p", kind: "ping", target: "example.com" })).toBeNull();
    expect(validateUptimeInput({ name: "h", kind: "heartbeat", target: "" })).toBeNull();
  });

  it("stores only a hash of the heartbeat token and records pings by token", async () => {
    const { createUptimeCheck, recordHeartbeat, getUptimeCheck } = await import("./store");
    const { check, heartbeatToken } = await createUptimeCheck(orgId, { name: "cron", kind: "heartbeat", target: "", intervalSeconds: 300 }).then(
      (c) => ({ check: c, heartbeatToken: c.heartbeat_token_plain }),
    );
    expect(heartbeatToken).toMatch(/^hdb_[A-Za-z0-9]{40}$/);
    const { getDb } = await import("@/lib/db/client");
    const raw = (await (await getDb()).query<Record<string, unknown>>(`SELECT * FROM uptime_checks WHERE id=$1`, [check.id])).rows[0];
    expect(JSON.stringify(raw)).not.toContain(heartbeatToken!);
    expect(await recordHeartbeat("hdb_wrong")).toBeNull();
    expect(await recordHeartbeat(heartbeatToken!)).toMatchObject({ id: check.id });
    expect((await getUptimeCheck(orgId, check.id))!.heartbeat_last_ping_at).not.toBeNull();
  });
});

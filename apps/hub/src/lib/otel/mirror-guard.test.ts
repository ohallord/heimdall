import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, registerAgentPersistent } from "@/lib/db/store";
import { ingestAgentMetrics } from "@/lib/metrics/ingest";
import { ingestOtlpMetrics } from "./ingest";

const otlp = (agentId: string) => ({
  resourceMetrics: [
    {
      resource: { attributes: [{ key: "heimdall.agent_id", value: { stringValue: agentId } }] },
      scopeMetrics: [
        {
          metrics: [
            {
              name: "system.cpu.utilization",
              gauge: { dataPoints: [{ asDouble: 0.99, timeUnixNano: `${Date.now()}000000` }] },
            },
          ],
        },
      ],
    },
  ],
});

describe("OTel mirroring does not override a reporting native agent", () => {
  let orgId = "";
  let agentId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    const { org } = await createOrgAndAdmin({
      orgName: "o", adminName: "a", email: "a@example.com", password: "CorrectHorse1",
    });
    orgId = org.id;
    const reg = await registerAgentPersistent({ token: "test-token", hostname: "h", version: "1" });
    if (!reg.ok) throw new Error("register");
    agentId = reg.agent.id;
  });

  const cpu = async () =>
    (await (await getDb()).query<{ cpu_percent: number }>(
      `SELECT cpu_percent FROM agent_metric_latest WHERE agent_id = $1`,
      [agentId],
    )).rows[0]?.cpu_percent;
  const report = () => ingestAgentMetrics({ agentId, cpuPercent: 5, memPercent: 5 });

  it("skips a host whose agent reported recently, even with a skewed agent clock", async () => {
    await ingestAgentMetrics({
      agentId, cpuPercent: 5, memPercent: 5,
      collectedAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const res = await ingestOtlpMetrics({ orgId, body: otlp(agentId) });
    expect(res.mirroredHosts).toBe(0);
    expect(await cpu()).toBeCloseTo(5);
  });

  it("mirrors once the agent has gone quiet", async () => {
    await report();
    await (await getDb()).query(
      `UPDATE agents SET metrics_reported_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`,
      [agentId],
    );
    expect((await ingestOtlpMetrics({ orgId, body: otlp(agentId) })).mirroredHosts).toBe(1);
    expect(await cpu()).toBeCloseTo(99);
  });

  it("mirrors a host with no agent metrics, repeatedly", async () => {
    expect((await ingestOtlpMetrics({ orgId, body: otlp(agentId) })).mirroredHosts).toBe(1);
    expect((await ingestOtlpMetrics({ orgId, body: otlp(agentId) })).mirroredHosts).toBe(1);
  });
});

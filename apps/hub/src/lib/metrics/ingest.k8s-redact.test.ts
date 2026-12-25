import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, registerAgentPersistent } from "@/lib/db/store";
import { ingestAgentMetrics } from "./ingest";

describe("Kubernetes pod text is redacted before it is stored", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("redacts pod logTail and event messages", async () => {
    await createOrgAndAdmin({ orgName: "Org", adminName: "A", email: "a@example.com", password: "CorrectHorse1" });
    const reg = await registerAgentPersistent({ token: "test-token", hostname: "k", version: "1" });
    if (!reg.ok) throw new Error("register failed");
    const result = await ingestAgentMetrics({
      agentId: reg.agent.id,
      cpuPercent: 1,
      memPercent: 1,
      kubernetes: {
        clusterId: "default",
        apiServerReachable: true,
        nodesTotal: 1,
        nodesReady: 1,
        podsPending: 0,
        podsCrashLoop: 0,
        deploymentsTotal: 0,
        deploymentsUnhealthy: 0,
        pods: [
          {
            namespace: "n",
            name: "p",
            phase: "Running",
            ready: "1/1",
            restarts: 0,
            healthy: true,
            logTail: "boot TOKEN=hdt_0123456789abcdef0123\nok",
            events: [{ reason: "Failed", message: "bad hda_0123456789abcdef0123" }],
          },
        ],
      },
    });
    expect(result.ok).toBe(true);
    const db = await getDb();
    const row = await db.query<{ summary_json: string }>(`SELECT summary_json FROM agent_k8s_latest`);
    const pod = (JSON.parse(row.rows[0].summary_json) as { pods: { logTail: string; events: { message: string }[] }[] }).pods[0];
    expect(pod.logTail).toBe("boot TOKEN=hdt_[REDACTED]\nok");
    expect(pod.events[0].message).toBe("bad hda_[REDACTED]");
  });
});

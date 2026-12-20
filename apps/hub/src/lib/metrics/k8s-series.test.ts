import { beforeEach, describe, expect, it } from "vitest";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { mkOrgAgent } from "@/lib/rollups/test-helpers";
import type { K8sClusterMetric } from "@/lib/db/types";
import { ingestAgentMetrics, getLatestK8s } from "./ingest";
import { resetPurgeCooldowns, maybePurgeOrgMetrics } from "./retention";
import { isKnownSeries, seriesFromInput, seriesRetentionDays } from "./series";
import { querySeriesHistory } from "./series-history";

const DAY = 86_400_000;
const base = { cpuPercent: 10, memPercent: 20 };

const k8sBase: K8sClusterMetric = {
  clusterId: "c1",
  apiServerReachable: true,
  nodesTotal: 1,
  nodesReady: 1,
  podsPending: 0,
  podsCrashLoop: 0,
  deploymentsTotal: 0,
  deploymentsUnhealthy: 0,
};
const node = {
  name: "n1",
  cpuMillicores: 500,
  memBytes: 1000,
  cpuAllocatableMillicores: 4000,
  memAllocatableBytes: 8000,
  podCount: 12,
  podCapacity: 110,
  conditions: { ready: true, memoryPressure: false, diskPressure: false, pidPressure: false },
};

describe("k8s series from payload", () => {
  it("old kubernetes payload (no nodes/podUsage) yields no k8s series", () => {
    const r = seriesFromInput({ ...base, kubernetes: k8sBase });
    expect(r.gauges).toEqual([]);
  });

  it("writes per-node, per-namespace (summed) and per-pod series", () => {
    const r = seriesFromInput({
      ...base,
      kubernetes: {
        ...k8sBase,
        nodes: [node],
        podUsage: [
          { namespace: "a", name: "p1", node: "n1", cpuMillicores: 100, memBytes: 10, restarts: 0 },
          { namespace: "a", name: "p2", node: "n1", cpuMillicores: 50, memBytes: 20, restarts: 3 },
          { namespace: "b", name: "p3", cpuMillicores: 5, memBytes: 1, restarts: 0 },
        ],
      },
    });
    const g = Object.fromEntries(r.gauges.map((x) => [x.series, x.value]));
    expect(g).toMatchObject({
      "k8s_node_cpu:n1": 500,
      "k8s_node_mem:n1": 1000,
      "k8s_node_pods:n1": 12,
      "k8s_ns_cpu:a": 150,
      "k8s_ns_mem:a": 30,
      "k8s_ns_cpu:b": 5,
      "k8s_pod_cpu:a/p1": 100,
      "k8s_pod_mem:a/p2": 20,
    });
  });

  it("absent usage fields write no points, not zeros", () => {
    const r = seriesFromInput({
      ...base,
      kubernetes: {
        ...k8sBase,
        nodes: [{ ...node, cpuMillicores: undefined, memBytes: undefined }],
        podUsage: [{ namespace: "a", name: "p1", restarts: 2 }],
      },
    });
    expect(r.gauges.map((x) => x.series)).toEqual(["k8s_node_pods:n1"]);
  });

  it("namespace sum ignores pods without that field; zero is a real value", () => {
    const r = seriesFromInput({
      ...base,
      kubernetes: {
        ...k8sBase,
        podUsage: [
          { namespace: "a", name: "p1", cpuMillicores: 0, restarts: 0 },
          { namespace: "a", name: "p2", restarts: 0 },
        ],
      },
    });
    const g = Object.fromEntries(r.gauges.map((x) => [x.series, x.value]));
    expect(g["k8s_ns_cpu:a"]).toBe(0);
    expect(g["k8s_ns_mem:a"]).toBeUndefined();
  });

  it("recognises the keys and applies retention windows", () => {
    for (const k of ["k8s_node_cpu:n1", "k8s_ns_mem:a", "k8s_pod_cpu:a/p1", "k8s_node_pods:n1"]) {
      expect(isKnownSeries(k)).toBe(true);
    }
    expect(seriesRetentionDays("k8s_node_cpu:n1", 60)).toBe(60);
    expect(seriesRetentionDays("k8s_ns_cpu:a", 60)).toBe(60);
    expect(seriesRetentionDays("k8s_pod_cpu:a/p1", 60)).toBe(14);
    expect(seriesRetentionDays("k8s_pod_mem:a/p1", 60)).toBe(14);
  });
});

describe("k8s series storage", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    resetDbForTests();
    resetPurgeCooldowns();
  });

  it("ingest accepts an old kubernetes payload and a new one", async () => {
    const { agentId } = await mkOrgAgent("k8s1");
    const old = await ingestAgentMetrics({ agentId, ...base, kubernetes: k8sBase });
    expect(old.ok).toBe(true);
    const db = await getDb();
    expect((await db.query(`SELECT 1 FROM agent_series_points WHERE agent_id = $1`, [agentId])).rows).toHaveLength(0);
    const r = await ingestAgentMetrics({
      agentId, ...base,
      kubernetes: { ...k8sBase, nodes: [node], podUsage: [{ namespace: "a", name: "p1", cpuMillicores: 7, memBytes: 9, restarts: 4 }] },
    });
    expect(r.ok).toBe(true);
    const rows = await db.query<{ series: string }>(`SELECT series FROM agent_series_points WHERE agent_id = $1 ORDER BY series`, [agentId]);
    expect(rows.rows.map((x) => x.series)).toEqual([
      "k8s_node_cpu:n1", "k8s_node_mem:n1", "k8s_node_pods:n1",
      "k8s_ns_cpu:a", "k8s_ns_mem:a", "k8s_pod_cpu:a/p1", "k8s_pod_mem:a/p1",
    ]);
  });

  it("keeps node conditions and pod restarts in the latest state", async () => {
    const { agentId } = await mkOrgAgent("k8s2");
    await ingestAgentMetrics({
      agentId, ...base,
      kubernetes: {
        ...k8sBase,
        nodes: [{ ...node, conditions: { ready: true, memoryPressure: true, diskPressure: false, pidPressure: false } }],
        podUsage: [{ namespace: "a", name: "p1", restarts: 4 }],
      },
    });
    const row = await getLatestK8s(agentId);
    const k = JSON.parse(row!.summary_json) as K8sClusterMetric;
    expect(k.nodes![0].conditions.memoryPressure).toBe(true);
    expect(k.podUsage![0].restarts).toBe(4);
  });

  it("read API returns empty points for a k8s series with no data and points for one with data", async () => {
    const { orgId, agentId } = await mkOrgAgent("k8s3");
    await ingestAgentMetrics({
      agentId, ...base, collectedAt: new Date(Date.now() - 60_000).toISOString(),
      kubernetes: { ...k8sBase, nodes: [node] },
    });
    const from = new Date(Date.now() - 3600_000);
    const to = new Date();
    const present = await querySeriesHistory({ orgId, agentId, series: "k8s_node_cpu:n1", from, to });
    const absent = await querySeriesHistory({ orgId, agentId, series: "k8s_ns_cpu:nope", from, to });
    if ("error" in present || "error" in absent) throw new Error("unexpected error");
    expect(present.points.map((p) => p.v)).toEqual([500]);
    expect(absent.points).toEqual([]);
  });

  it("retention: pod series purged at 15d, node and namespace series kept", async () => {
    const { orgId, agentId } = await mkOrgAgent("k8s4");
    const db = await getDb();
    const ts = new Date(Date.now() - 15 * DAY).toISOString();
    for (const s of ["k8s_pod_cpu:a/p1", "k8s_pod_mem:a/p1", "k8s_node_cpu:n1", "k8s_ns_mem:a"]) {
      await db.query(
        `INSERT INTO agent_series_points (org_id, agent_id, series, collected_at, value) VALUES ($1,$2,$3,$4,1)`,
        [orgId, agentId, s, ts],
      );
    }
    process.env.HEIMDALL_DISABLE_ROLLUP_JOB = "1";
    try {
      await maybePurgeOrgMetrics(orgId);
    } finally {
      delete process.env.HEIMDALL_DISABLE_ROLLUP_JOB;
    }
    const left = await db.query<{ series: string }>(`SELECT series FROM agent_series_points WHERE agent_id = $1 ORDER BY series`, [agentId]);
    expect(left.rows.map((r) => r.series)).toEqual(["k8s_node_cpu:n1", "k8s_ns_mem:a"]);
  });
});

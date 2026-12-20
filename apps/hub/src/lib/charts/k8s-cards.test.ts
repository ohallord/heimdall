import { describe, expect, it } from "vitest";
import type { K8sClusterMetric } from "@/lib/db/types";
import { buildK8sView, nodeConditionBadges } from "./k8s-cards";
import { formatValue, stackSeries } from "./chart-math";

const summary = {
  clusterId: "c",
  apiServerReachable: true,
  nodesTotal: 1,
  nodesReady: 1,
  podsPending: 0,
  podsCrashLoop: 0,
  deploymentsTotal: 0,
  deploymentsUnhealthy: 0,
  nodes: [
    {
      name: "n1", cpuAllocatableMillicores: 4000, memAllocatableBytes: 8000, podCount: 3, podCapacity: 110,
      conditions: { ready: true, memoryPressure: true, diskPressure: false, pidPressure: false },
    },
  ],
} as K8sClusterMetric;

describe("buildK8sView", () => {
  it("shows nothing when no k8s series exist", () => {
    const v = buildK8sView([], null);
    expect(v.nodes).toEqual([]);
    expect(v.namespaces.cpu).toEqual([]);
    expect(v.pods).toEqual([]);
  });
  it("builds a node card with allocatable only for series that exist", () => {
    const v = buildK8sView(["k8s_node_cpu:n1", "k8s_node_pods:n1"], summary);
    expect(v.nodes).toHaveLength(1);
    expect(v.nodes[0].cpu).toEqual({ key: "k8s_node_cpu:n1", allocatable: 4000 });
    expect(v.nodes[0].mem).toBeNull();
    expect(v.nodes[0].pods).toEqual({ key: "k8s_node_pods:n1", capacity: 110 });
  });
  it("lists namespace layers and pods", () => {
    const v = buildK8sView(["k8s_ns_cpu:b", "k8s_ns_cpu:a", "k8s_ns_mem:a", "k8s_pod_cpu:a/p1", "k8s_pod_mem:a/p1", "k8s_pod_cpu:b/p2"], null);
    expect(v.namespaces.cpu.map((s) => s.label)).toEqual(["a", "b"]);
    expect(v.namespaces.mem.map((s) => s.label)).toEqual(["a"]);
    expect(v.pods.map((p) => [p.namespace, p.name, p.cpuKey, p.memKey])).toEqual([
      ["a", "p1", "k8s_pod_cpu:a/p1", "k8s_pod_mem:a/p1"],
      ["b", "p2", "k8s_pod_cpu:b/p2", null],
    ]);
  });
});

describe("nodeConditionBadges", () => {
  it("flags pressure conditions and not-ready", () => {
    const b = nodeConditionBadges(summary.nodes![0].conditions);
    expect(b).toEqual([
      { label: "Ready", tone: "ok" },
      { label: "MemoryPressure", tone: "danger" },
      { label: "DiskPressure", tone: "ok" },
      { label: "PIDPressure", tone: "ok" },
    ]);
  });
});

describe("stackSeries", () => {
  it("stacks layers on a shared time axis, missing buckets count as zero", () => {
    const t1 = "2026-12-19T10:00:00Z";
    const t2 = "2026-12-19T11:00:00Z";
    const s = stackSeries([
      { key: "a", label: "a", points: [{ t: t1, v: 1 }, { t: t2, v: 2 }] },
      { key: "b", label: "b", points: [{ t: t2, v: 5 }] },
    ]);
    expect(s.times).toEqual([t1, t2]);
    expect(s.layers[0].lower).toEqual([0, 0]);
    expect(s.layers[0].upper).toEqual([1, 2]);
    expect(s.layers[1].lower).toEqual([1, 2]);
    expect(s.layers[1].upper).toEqual([1, 7]);
    expect(s.max).toBe(7);
  });
  it("returns no layers for no data", () => {
    expect(stackSeries([]).layers).toEqual([]);
  });
});

describe("millicores kind", () => {
  it("formats CPU millicores", () => {
    expect(formatValue("millicores", 250.4)).toBe("250m");
    expect(formatValue("millicores", 2500)).toBe("2.50 cores");
  });
});

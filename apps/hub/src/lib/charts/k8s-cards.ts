import type { K8sClusterMetric, K8sNodeUsageMetric } from "@/lib/db/types";

export type NodeCard = {
  name: string;
  cpu: { key: string; allocatable: number | null } | null;
  mem: { key: string; allocatable: number | null } | null;
  pods: { key: string; capacity: number | null } | null;
  conditions: K8sNodeUsageMetric["conditions"] | null;
};

export type PodEntry = { namespace: string; name: string; cpuKey: string | null; memKey: string | null };

export type K8sView = {
  nodes: NodeCard[];
  namespaces: {
    cpu: Array<{ key: string; label: string }>;
    mem: Array<{ key: string; label: string }>;
  };
  pods: PodEntry[];
};

const after = (key: string, prefix: string) =>
  key.startsWith(`${prefix}:`) && key.length > prefix.length + 1 ? key.slice(prefix.length + 1) : null;

/**
 * Cards for the k8s series a host reported. Allocatable and capacity come from the latest payload.
 * A node, namespace or pod with no series gets no card.
 */
export function buildK8sView(names: string[], summary: K8sClusterMetric | null): K8sView {
  const sorted = [...names].sort();
  const nodeMap = new Map<string, NodeCard>();
  const latest = new Map((summary?.nodes ?? []).map((n) => [n.name, n]));
  const node = (n: string): NodeCard => {
    let c = nodeMap.get(n);
    if (!c) {
      c = { name: n, cpu: null, mem: null, pods: null, conditions: latest.get(n)?.conditions ?? null };
      nodeMap.set(n, c);
    }
    return c;
  };
  const nsCpu: K8sView["namespaces"]["cpu"] = [];
  const nsMem: K8sView["namespaces"]["mem"] = [];
  const podMap = new Map<string, PodEntry>();
  for (const key of sorted) {
    let n: string | null;
    if ((n = after(key, "k8s_node_cpu"))) node(n).cpu = { key, allocatable: latest.get(n)?.cpuAllocatableMillicores ?? null };
    else if ((n = after(key, "k8s_node_mem"))) node(n).mem = { key, allocatable: latest.get(n)?.memAllocatableBytes ?? null };
    else if ((n = after(key, "k8s_node_pods"))) node(n).pods = { key, capacity: latest.get(n)?.podCapacity ?? null };
    else if ((n = after(key, "k8s_ns_cpu"))) nsCpu.push({ key, label: n });
    else if ((n = after(key, "k8s_ns_mem"))) nsMem.push({ key, label: n });
    else {
      const kind = after(key, "k8s_pod_cpu") != null ? "cpu" : after(key, "k8s_pod_mem") != null ? "mem" : null;
      const id = kind ? after(key, `k8s_pod_${kind}`) : null;
      const slash = id ? id.indexOf("/") : -1;
      if (!kind || !id || slash <= 0 || slash === id.length - 1) continue;
      const e = podMap.get(id) ?? { namespace: id.slice(0, slash), name: id.slice(slash + 1), cpuKey: null, memKey: null };
      if (kind === "cpu") e.cpuKey = key;
      else e.memKey = key;
      podMap.set(id, e);
    }
  }
  return {
    nodes: [...nodeMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    namespaces: { cpu: nsCpu, mem: nsMem },
    pods: [...podMap.values()].sort(
      (a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name),
    ),
  };
}

export type ConditionBadge = { label: string; tone: "ok" | "danger" };

/** Ready is good when true; the pressure conditions are good when false. */
export function nodeConditionBadges(c: K8sNodeUsageMetric["conditions"]): ConditionBadge[] {
  return [
    { label: "Ready", tone: c.ready ? "ok" : "danger" },
    { label: "MemoryPressure", tone: c.memoryPressure ? "danger" : "ok" },
    { label: "DiskPressure", tone: c.diskPressure ? "danger" : "ok" },
    { label: "PIDPressure", tone: c.pidPressure ? "danger" : "ok" },
  ];
}

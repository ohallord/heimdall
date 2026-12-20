import type { K8sClusterMetric } from "@/lib/db/types";

/**
 * Phase 38 tier 3: Kubernetes usage as series keys (stored in agent_series_points).
 *   k8s_node_cpu:<node> (millicores)  k8s_node_mem:<node> (bytes)  k8s_node_pods:<node> (count)
 *   k8s_ns_cpu:<ns> k8s_ns_mem:<ns>   (summed from podUsage)
 *   k8s_pod_cpu:<ns>/<pod> k8s_pod_mem:<ns>/<pod>   (14-day window)
 * Absent usage fields write nothing. Pods that are not in podUsage get no series.
 */

export const MAX_K8S_KEY = 128;
const MAX_ROWS = 500;

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const name = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" && v.length <= MAX_K8S_KEY ? v : null;

export function podSeriesKey(kind: "cpu" | "mem", namespace: string, pod: string): string {
  return `k8s_pod_${kind}:${namespace}/${pod}`;
}

export function k8sSeriesFromSummary(k8s: K8sClusterMetric | null | undefined): Array<{ series: string; value: number }> {
  const out: Array<{ series: string; value: number }> = [];
  if (!k8s || typeof k8s !== "object") return out;
  const push = (series: string, v: unknown) => {
    const n = num(v);
    if (n != null && series.length <= MAX_K8S_KEY + 16) out.push({ series, value: n });
  };
  for (const n of (Array.isArray(k8s.nodes) ? k8s.nodes : []).slice(0, MAX_ROWS)) {
    const node = name(n?.name);
    if (!node) continue;
    push(`k8s_node_cpu:${node}`, n.cpuMillicores);
    push(`k8s_node_mem:${node}`, n.memBytes);
    push(`k8s_node_pods:${node}`, n.podCount);
  }
  const ns = new Map<string, { cpu: number | null; mem: number | null }>();
  for (const p of (Array.isArray(k8s.podUsage) ? k8s.podUsage : []).slice(0, MAX_ROWS)) {
    const namespace = name(p?.namespace);
    const pod = name(p?.name);
    if (!namespace || !pod) continue;
    const cpu = num(p.cpuMillicores);
    const mem = num(p.memBytes);
    const agg = ns.get(namespace) ?? { cpu: null, mem: null };
    if (cpu != null) agg.cpu = (agg.cpu ?? 0) + cpu;
    if (mem != null) agg.mem = (agg.mem ?? 0) + mem;
    ns.set(namespace, agg);
    push(podSeriesKey("cpu", namespace, pod), cpu);
    push(podSeriesKey("mem", namespace, pod), mem);
  }
  for (const [namespace, a] of ns) {
    push(`k8s_ns_cpu:${namespace}`, a.cpu);
    push(`k8s_ns_mem:${namespace}`, a.mem);
  }
  return out;
}

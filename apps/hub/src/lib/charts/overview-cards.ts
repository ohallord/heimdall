import type { HistoryPoint } from "./chart-math";
import { isPhysicalInterface } from "./net-filter";

export type OverviewSeries = {
  key: string;
  label: string;
  points: HistoryPoint[];
};

export type OverviewCard = {
  id: string;
  title: string;
  unit: string;
  /** "line" = multi-line; "stacked" = stacked area (containers). */
  kind: "line" | "stacked";
  series: OverviewSeries[];
  /** Optional ceiling reference value (e.g. GPU VRAM total). */
  reference?: number;
};

/**
 * Series keys accepted in the input map:
 *   cpu_percent                           – agent_metric_samples
 *   mem_used_bytes, mem_total_bytes       – agent_metric_samples
 *   load1, load5, load15                  – agent_metric_samples
 *   disk_pct:{mount}                      – agent_mount_points (overview-query pseudo-key)
 *   net_rx:{iface}, net_tx:{iface}        – agent_series_points (rates)
 *   disk_read:{dev}, disk_write:{dev}     – agent_series_points (rates)
 *   swap_used                             – agent_series_points
 *   temp:{sensor}                         – agent_series_points
 *   ctr_cpu:{name}, ctr_mem:{name}        – agent_series_points
 *   gpu_util:{id}, gpu_mem_used:{id}      – agent_series_points
 *   gpu_mem_total:{id}, gpu_power:{id}    – agent_series_points
 */
export type OverviewInput = Record<string, HistoryPoint[]>;

const TOP_N = 10;

/** Average of all points, 0 for empty series. */
function avg(pts: HistoryPoint[]): number {
  if (pts.length === 0) return 0;
  return pts.reduce((s, p) => s + p.v, 0) / pts.length;
}

/** Sum matching series bucket-by-bucket (times must be aligned from the same SQL step). */
function sumByTime(seriesList: HistoryPoint[][]): HistoryPoint[] {
  if (seriesList.length === 0) return [];
  const byT = new Map<string, number>();
  for (const pts of seriesList) {
    for (const p of pts) {
      byT.set(p.t, (byT.get(p.t) ?? 0) + p.v);
    }
  }
  return [...byT.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([t, v]) => ({ t, v }));
}

/** Select keys with a given prefix; optionally filter with a predicate on the suffix. */
function keysWithPrefix(
  input: OverviewInput,
  prefix: string,
  keep: (suffix: string) => boolean = () => true,
): string[] {
  const p = `${prefix}:`;
  return Object.keys(input).filter((k) => k.startsWith(p) && keep(k.slice(p.length)));
}

/**
 * Rank series by descending average, return top N as individual series plus an aggregated
 * "other" series for the remainder. Each item has `key`, `label`, `points`.
 */
function topNPlusOther(
  input: OverviewInput,
  keys: string[],
  prefix: string,
): OverviewSeries[] {
  if (keys.length === 0) return [];

  const ranked = keys
    .map((key) => ({ key, label: key.slice(prefix.length + 1), pts: input[key] ?? [] }))
    .sort((a, b) => avg(b.pts) - avg(a.pts));

  const top = ranked.slice(0, TOP_N);
  const rest = ranked.slice(TOP_N);

  const result: OverviewSeries[] = top.map(({ key, label, pts }) => ({
    key,
    label,
    points: pts,
  }));

  if (rest.length > 0) {
    result.push({
      key: `${prefix}:__other__`,
      label: "other",
      points: sumByTime(rest.map((r) => r.pts)),
    });
  }

  return result;
}

/**
 * Build the compact Overview card list from a flat series map.
 * Cards are omitted when their required series are absent.
 */
export function buildOverviewCards(input: OverviewInput): OverviewCard[] {
  const cards: OverviewCard[] = [];

  // 1. CPU usage
  const cpuPts = input["cpu_percent"];
  if (cpuPts && cpuPts.length > 0) {
    cards.push({
      id: "cpu",
      title: "CPU",
      unit: "%",
      kind: "line",
      series: [{ key: "cpu_percent", label: "cpu", points: cpuPts }],
    });
  }

  // 2. Container CPU (stacked, top 10 + other)
  const ctrCpuKeys = keysWithPrefix(input, "ctr_cpu");
  if (ctrCpuKeys.length > 0) {
    cards.push({
      id: "container-cpu",
      title: "Container CPU",
      unit: "%",
      kind: "stacked",
      series: topNPlusOther(input, ctrCpuKeys, "ctr_cpu"),
    });
  }

  // 3. Memory (mem_used_bytes + swap, both in bytes)
  const memPts = input["mem_used_bytes"];
  const swapPts = input["swap_used"];
  if (memPts && memPts.length > 0) {
    const series: OverviewSeries[] = [{ key: "mem_used_bytes", label: "used", points: memPts }];
    if (swapPts && swapPts.length > 0) {
      series.push({ key: "swap_used", label: "swap", points: swapPts });
    }
    cards.push({ id: "memory", title: "Memory", unit: "bytes", kind: "line", series });
  }

  // 4. Container memory (stacked, top 10 + other)
  const ctrMemKeys = keysWithPrefix(input, "ctr_mem");
  if (ctrMemKeys.length > 0) {
    cards.push({
      id: "container-mem",
      title: "Container Memory",
      unit: "bytes",
      kind: "stacked",
      series: topNPlusOther(input, ctrMemKeys, "ctr_mem"),
    });
  }

  // 5. Disk usage (per mount, in percent)
  const diskPctKeys = keysWithPrefix(input, "disk_pct");
  if (diskPctKeys.length > 0) {
    const sorted = [...diskPctKeys].sort((a, b) => {
      // root mount first
      const am = a.slice("disk_pct:".length);
      const bm = b.slice("disk_pct:".length);
      if (am === "/") return -1;
      if (bm === "/") return 1;
      return am.localeCompare(bm);
    });
    cards.push({
      id: "disk-usage",
      title: "Disk Usage",
      unit: "%",
      kind: "line",
      series: sorted.map((k) => ({
        key: k,
        label: k.slice("disk_pct:".length),
        points: input[k] ?? [],
      })),
    });
  }

  // 6. Disk I/O (read + write, summed across all devices)
  const diskReadKeys = keysWithPrefix(input, "disk_read");
  const diskWriteKeys = keysWithPrefix(input, "disk_write");
  if (diskReadKeys.length > 0 || diskWriteKeys.length > 0) {
    const series: OverviewSeries[] = [];
    const readPts = sumByTime(diskReadKeys.map((k) => input[k] ?? []));
    const writePts = sumByTime(diskWriteKeys.map((k) => input[k] ?? []));
    if (readPts.length > 0) series.push({ key: "disk_read_sum", label: "read", points: readPts });
    if (writePts.length > 0) series.push({ key: "disk_write_sum", label: "write", points: writePts });
    if (series.length > 0) {
      cards.push({ id: "disk-io", title: "Disk I/O", unit: "rate", kind: "line", series });
    }
  }

  // 7. Bandwidth (physical interfaces only, rx+tx summed)
  const physicalNetRxKeys = keysWithPrefix(input, "net_rx", isPhysicalInterface);
  const physicalNetTxKeys = keysWithPrefix(input, "net_tx", isPhysicalInterface);
  if (physicalNetRxKeys.length > 0 || physicalNetTxKeys.length > 0) {
    const series: OverviewSeries[] = [];
    const rxPts = sumByTime(physicalNetRxKeys.map((k) => input[k] ?? []));
    const txPts = sumByTime(physicalNetTxKeys.map((k) => input[k] ?? []));
    if (rxPts.length > 0) series.push({ key: "net_rx_sum", label: "rx", points: rxPts });
    if (txPts.length > 0) series.push({ key: "net_tx_sum", label: "tx", points: txPts });
    if (series.length > 0) {
      cards.push({ id: "bandwidth", title: "Bandwidth", unit: "rate", kind: "line", series });
    }
  }

  // 8. Container network — omitted until ctr_net_rx/tx series are collected by the agent.

  // 9. Load average (load1 / load5 / load15 on one chart)
  const load1Pts = input["load1"];
  const load5Pts = input["load5"];
  const load15Pts = input["load15"];
  if (load1Pts && load1Pts.length > 0) {
    const series: OverviewSeries[] = [{ key: "load1", label: "1m", points: load1Pts }];
    if (load5Pts && load5Pts.length > 0) series.push({ key: "load5", label: "5m", points: load5Pts });
    if (load15Pts && load15Pts.length > 0) series.push({ key: "load15", label: "15m", points: load15Pts });
    cards.push({ id: "load", title: "Load Average", unit: "", kind: "line", series });
  }

  // 10. Temperature (all sensors on one chart)
  const tempKeys = keysWithPrefix(input, "temp");
  if (tempKeys.length > 0) {
    const sorted = [...tempKeys].sort();
    cards.push({
      id: "temperature",
      title: "Temperature",
      unit: "°C",
      kind: "line",
      series: sorted.map((k) => ({
        key: k,
        label: k.slice("temp:".length),
        points: input[k] ?? [],
      })),
    });
  }

  // 11–13. GPU cards (per-GPU for util/VRAM, all GPUs on one for power)
  const gpuUtilKeys = keysWithPrefix(input, "gpu_util");
  const gpuMemUsedKeys = keysWithPrefix(input, "gpu_mem_used");
  const gpuMemTotalKeys = keysWithPrefix(input, "gpu_mem_total");
  const gpuPowerKeys = keysWithPrefix(input, "gpu_power");

  // GPU IDs present across any of the GPU series
  const gpuIds = [
    ...new Set([
      ...gpuUtilKeys.map((k) => k.slice("gpu_util:".length)),
      ...gpuMemUsedKeys.map((k) => k.slice("gpu_mem_used:".length)),
    ]),
  ].sort();

  // GPU util: one card per GPU when ≤2, else one multi-line card
  if (gpuUtilKeys.length > 0) {
    if (gpuIds.length <= 2) {
      for (const id of gpuIds) {
        const pts = input[`gpu_util:${id}`];
        if (pts && pts.length > 0) {
          cards.push({
            id: `gpu-util-${id}`,
            title: `GPU Usage${gpuIds.length > 1 ? ` (${id})` : ""}`,
            unit: "%",
            kind: "line",
            series: [{ key: `gpu_util:${id}`, label: id, points: pts }],
          });
        }
      }
    } else {
      cards.push({
        id: "gpu-util",
        title: "GPU Usage",
        unit: "%",
        kind: "line",
        series: gpuUtilKeys
          .sort()
          .map((k) => ({ key: k, label: k.slice("gpu_util:".length), points: input[k] ?? [] })),
      });
    }
  }

  // GPU VRAM: one card per GPU
  if (gpuMemUsedKeys.length > 0) {
    for (const id of gpuIds) {
      const usedPts = input[`gpu_mem_used:${id}`];
      if (!usedPts || usedPts.length === 0) continue;
      const totalPts = input[`gpu_mem_total:${id}`] ?? [];
      const reference =
        totalPts.length > 0 ? Math.max(...totalPts.map((p) => p.v)) : undefined;
      cards.push({
        id: `gpu-vram-${id}`,
        title: `GPU VRAM${gpuIds.length > 1 ? ` (${id})` : ""}`,
        unit: "bytes",
        kind: "line",
        series: [{ key: `gpu_mem_used:${id}`, label: "used", points: usedPts }],
        reference,
      });
    }
  }

  // GPU power: all GPUs on one chart
  if (gpuPowerKeys.length > 0) {
    cards.push({
      id: "gpu-power",
      title: "GPU Power",
      unit: "W",
      kind: "line",
      series: gpuPowerKeys
        .sort()
        .map((k) => ({ key: k, label: k.slice("gpu_power:".length), points: input[k] ?? [] })),
    });
  }

  // Merge in gpu_mem_total keys to satisfy overview-query completeness — no card for them alone.
  void gpuMemTotalKeys;

  return cards;
}

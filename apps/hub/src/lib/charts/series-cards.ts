import type { ValueKind } from "./chart-math";

export type SeriesCardSpec = {
  id: string;
  title: string;
  kind: ValueKind;
  series: Array<{ key: string; label: string }>;
};

type Def = {
  id: string;
  title: string;
  kind: ValueKind;
  /** Matches exact keys (no colon) or `prefix:name` keys. */
  match: (key: string) => string | null;
};

const prefixed =
  (prefix: string, suffix = "") =>
  (key: string) => {
    if (!key.startsWith(`${prefix}:`) || key.length === prefix.length + 1) return null;
    return `${key.slice(prefix.length + 1)}${suffix}`;
  };
const exact = (name: string, label: string) => (key: string) => (key === name ? label : null);
const any =
  (...fns: Array<(k: string) => string | null>) =>
  (key: string) => {
    for (const f of fns) {
      const r = f(key);
      if (r) return r;
    }
    return null;
  };

/** Card order on the host page. A card exists only when at least one of its series is present. */
const DEFS: Def[] = [
  { id: "network", title: "Network", kind: "rate", match: any(prefixed("net_rx", " rx"), prefixed("net_tx", " tx")) },
  { id: "disk-io", title: "Disk I/O", kind: "rate", match: any(prefixed("disk_read", " read"), prefixed("disk_write", " write")) },
  { id: "swap", title: "Swap used", kind: "bytes", match: exact("swap_used", "swap") },
  { id: "uptime", title: "Uptime", kind: "duration", match: exact("uptime", "uptime") },
  { id: "processes", title: "Processes", kind: "count", match: exact("proc_count", "processes") },
  {
    id: "tcp",
    title: "TCP connections",
    kind: "count",
    match: any(exact("tcp_established", "established"), exact("tcp_listen", "listen"), exact("tcp_time_wait", "time wait")),
  },
  { id: "temperature", title: "Temperature", kind: "celsius", match: prefixed("temp") },
  { id: "container-cpu", title: "Container CPU", kind: "percent", match: prefixed("ctr_cpu") },
  { id: "container-memory", title: "Container memory", kind: "bytes", match: prefixed("ctr_mem") },
  { id: "gpu-util", title: "GPU utilisation", kind: "percent", match: prefixed("gpu_util") },
  {
    id: "gpu-memory",
    title: "GPU memory",
    kind: "bytes",
    match: any(prefixed("gpu_mem_used", " used"), prefixed("gpu_mem_total", " total")),
  },
  { id: "gpu-temperature", title: "GPU temperature", kind: "celsius", match: prefixed("gpu_temp") },
  { id: "gpu-power", title: "GPU power", kind: "watts", match: prefixed("gpu_power") },
];

/** Cards for the series names a host has reported. Unknown keys are ignored; absent signals get no card. */
export function buildSeriesCards(names: string[]): SeriesCardSpec[] {
  const sorted = [...names].sort();
  const cards: SeriesCardSpec[] = [];
  for (const def of DEFS) {
    const series = sorted
      .flatMap((key) => {
        const label = def.match(key);
        return label ? [{ key, label }] : [];
      })
      // Group by interface/device/sensor, then rx before tx (labels sort that way).
      .sort((a, b) => a.label.localeCompare(b.label));
    if (series.length > 0) cards.push({ id: def.id, title: def.title, kind: def.kind, series });
  }
  return cards;
}

const DETAIL_CARD_IDS = new Set(["processes", "tcp", "uptime"]);

/** Cards for the host Details tab — only signals not already shown on Overview. */
export function buildDetailSeriesCards(names: string[]): SeriesCardSpec[] {
  return buildSeriesCards(names).filter((c) => DETAIL_CARD_IDS.has(c.id));
}

import type { OrgSettingsJson } from "@/lib/metrics/retention";
import type { OtelPoint } from "./ingest";
import { matchesDenyLists } from "@/lib/charts/net-filter";

export type OtelMetricFilterConfig = {
  enabled: boolean;
  denyInterfacePrefixes: string[];
  denyInterfaces: string[];
  denyFsTypes: string[];
  denyMountPrefixes: string[];
};

export type OtelDropReason = "metric_virtual_iface" | "metric_pseudo_fs";

export const MAX_FILTER_ENTRIES = 50;
export const MAX_FILTER_ENTRY_LENGTH = 100;

export const DEFAULT_OTEL_METRIC_FILTER: OtelMetricFilterConfig = {
  enabled: true,
  denyInterfacePrefixes: ["veth", "lxc", "cali"],
  denyInterfaces: ["lo"],
  denyFsTypes: [
    "squashfs",
    "overlay",
    "tmpfs",
    "devtmpfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "nsfs",
  ],
  denyMountPrefixes: [
    "/snap/",
    "/var/snap/",
    "/var/lib/kubelet/",
    "/var/lib/containerd/",
    "/run/",
    "/sys/",
    "/proc/",
    "/dev/",
  ],
};

/** Returns the reason a point is dropped, or null to keep it. */
export function shouldDropPoint(
  point: OtelPoint,
  cfg: OtelMetricFilterConfig,
): OtelDropReason | null {
  if (!cfg.enabled) return null;
  const name = point.metricName;
  if (name.startsWith("system.network.")) {
    const device = point.attributes.device;
    if (!device) return null;
    if (matchesDenyLists(device, cfg.denyInterfaces, cfg.denyInterfacePrefixes)) {
      return "metric_virtual_iface";
    }
    return null;
  }
  if (name.startsWith("system.filesystem.")) {
    const type = point.attributes.type;
    const mount = point.attributes.mountpoint;
    if (type && cfg.denyFsTypes.includes(type)) return "metric_pseudo_fs";
    if (mount && cfg.denyMountPrefixes.some((p) => mount.startsWith(p))) {
      return "metric_pseudo_fs";
    }
  }
  return null;
}

function validList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > MAX_FILTER_ENTRIES) return null;
  for (const s of v) {
    if (typeof s !== "string" || s.length === 0 || s.length > MAX_FILTER_ENTRY_LENGTH) {
      return null;
    }
  }
  return v as string[];
}

export function resolveFilterConfig(settings: OrgSettingsJson): OtelMetricFilterConfig {
  const o = settings.otelMetricFilter;
  const d = DEFAULT_OTEL_METRIC_FILTER;
  if (!o || typeof o !== "object") return { ...d };
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : d.enabled,
    denyInterfacePrefixes: validList(o.denyInterfacePrefixes) ?? d.denyInterfacePrefixes,
    denyInterfaces: validList(o.denyInterfaces) ?? d.denyInterfaces,
    denyFsTypes: validList(o.denyFsTypes) ?? d.denyFsTypes,
    denyMountPrefixes: validList(o.denyMountPrefixes) ?? d.denyMountPrefixes,
  };
}

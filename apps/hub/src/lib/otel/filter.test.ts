import { describe, expect, it } from "vitest";
import {
  DEFAULT_OTEL_METRIC_FILTER,
  resolveFilterConfig,
  shouldDropPoint,
} from "./filter";
import type { OtelPoint } from "./ingest";

function pt(metricName: string, attributes: Record<string, string> = {}): OtelPoint {
  return {
    metricName,
    unit: null,
    value: 1,
    collectedAt: new Date(),
    attributes,
    resourceService: null,
    resourceHost: null,
    agentId: null,
  };
}

const cfg = DEFAULT_OTEL_METRIC_FILTER;

describe("shouldDropPoint", () => {
  it("drops virtual interfaces", () => {
    for (const device of ["veth1a2b", "lxc123", "calia9", "lo"]) {
      expect(shouldDropPoint(pt("system.network.io", { device }), cfg)).toBe(
        "metric_virtual_iface",
      );
    }
  });

  it("keeps bridges and real NICs", () => {
    for (const device of ["docker0", "cni0", "br-abc", "flannel.1", "eth0", "ens3", "wlan0"]) {
      expect(shouldDropPoint(pt("system.network.io", { device }), cfg)).toBeNull();
    }
  });

  it("drops pseudo filesystems by type or mount prefix", () => {
    expect(
      shouldDropPoint(pt("system.filesystem.usage", { type: "squashfs", mountpoint: "/x" }), cfg),
    ).toBe("metric_pseudo_fs");
    expect(
      shouldDropPoint(pt("system.filesystem.usage", { type: "ext4", mountpoint: "/snap/core/1" }), cfg),
    ).toBe("metric_pseudo_fs");
    expect(
      shouldDropPoint(pt("system.filesystem.utilization", { type: "ext4", mountpoint: "/" }), cfg),
    ).toBeNull();
    expect(
      shouldDropPoint(pt("system.filesystem.usage", { type: "xfs", mountpoint: "/data" }), cfg),
    ).toBeNull();
  });

  it("never drops other metrics or points without attributes", () => {
    expect(shouldDropPoint(pt("system.cpu.utilization", { device: "lo" }), cfg)).toBeNull();
    expect(shouldDropPoint(pt("system.network.io"), cfg)).toBeNull();
    expect(shouldDropPoint(pt("system.filesystem.usage"), cfg)).toBeNull();
  });

  it("keeps everything when disabled", () => {
    expect(
      shouldDropPoint(pt("system.network.io", { device: "lo" }), { ...cfg, enabled: false }),
    ).toBeNull();
  });
});

describe("resolveFilterConfig", () => {
  it("defaults to enabled", () => {
    expect(resolveFilterConfig({})).toEqual(cfg);
    expect(cfg.enabled).toBe(true);
  });

  it("merges overrides and ignores invalid ones", () => {
    const r = resolveFilterConfig({
      otelMetricFilter: {
        enabled: false,
        denyInterfaces: ["lo", "dummy0"],
        denyFsTypes: "nope" as unknown as string[],
        denyMountPrefixes: ["x".repeat(101)],
      },
    });
    expect(r.enabled).toBe(false);
    expect(r.denyInterfaces).toEqual(["lo", "dummy0"]);
    expect(r.denyFsTypes).toEqual(cfg.denyFsTypes);
    expect(r.denyMountPrefixes).toEqual(cfg.denyMountPrefixes);
  });

  it("rejects arrays over 50 entries", () => {
    const many = Array.from({ length: 51 }, (_, i) => `v${i}`);
    expect(
      resolveFilterConfig({ otelMetricFilter: { denyInterfacePrefixes: many } })
        .denyInterfacePrefixes,
    ).toEqual(cfg.denyInterfacePrefixes);
  });
});

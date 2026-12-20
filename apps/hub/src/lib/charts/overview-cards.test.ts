import { describe, expect, it } from "vitest";
import { buildOverviewCards } from "./overview-cards";
import type { HistoryPoint } from "./chart-math";

/** Minimal non-empty point list to satisfy "has data" checks. */
const pts = (n = 2): HistoryPoint[] =>
  Array.from({ length: n }, (_, i) => ({
    t: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
    v: i + 1,
  }));

/** Build the fixture host series map (20 interfaces incl. virtual, 7 disk devices, 20 containers,
 *  3 sensors, 1 GPU).  This is the "red" fixture the spec calls out explicitly. */
function fixtureInput() {
  const input: Record<string, HistoryPoint[]> = {};

  // Core metrics
  input["cpu_percent"] = pts();
  input["mem_used_bytes"] = pts();
  input["mem_total_bytes"] = pts();
  input["load1"] = pts();
  input["load5"] = pts();
  input["load15"] = pts();

  // Swap
  input["swap_used"] = pts();

  // Disk usage — 7 mount points
  for (const m of ["/", "/boot", "/home", "/var", "/tmp", "/mnt/data", "/mnt/backup"]) {
    input[`disk_pct:${m}`] = pts();
  }

  // Disk I/O — 7 devices
  for (const d of ["sda", "sdb", "sdc", "sdd", "nvme0n1", "nvme1n1", "dm-0"]) {
    input[`disk_read:${d}`] = pts();
    input[`disk_write:${d}`] = pts();
  }

  // Network — 20 interfaces: 2 physical + 18 virtual
  const physical = ["eth0", "eth1"];
  const virtual = [
    "lo",
    "veth1a2b3c",
    "veth4d5e6f",
    "docker0",
    "docker1",
    "cni0",
    "cni1",
    "cali-abc",
    "br-abc123",
    "flannel.1",
    "lxcbr0",
    "lxc-net0",
    "virbr0",
    "tun0",
    "tun1",
    "veth7a8b9c",
    "cni2",
    "br-def456",
  ];
  for (const iface of [...physical, ...virtual]) {
    input[`net_rx:${iface}`] = pts();
    input[`net_tx:${iface}`] = pts();
  }

  // Containers — 20 containers
  for (let i = 0; i < 20; i++) {
    input[`ctr_cpu:container-${i}`] = pts();
    input[`ctr_mem:container-${i}`] = pts();
  }

  // Temperatures — 3 sensors
  for (const s of ["core0", "core1", "ambient"]) {
    input[`temp:${s}`] = pts();
  }

  // GPU — 1 GPU
  input["gpu_util:0"] = pts();
  input["gpu_mem_used:0"] = pts();
  input["gpu_mem_total:0"] = [{ t: pts()[0].t, v: 8_000_000_000 }];
  input["gpu_power:0"] = pts();

  return input;
}

describe("buildOverviewCards — fixture host (red-first)", () => {
  it("returns at most 14 cards", () => {
    const cards = buildOverviewCards(fixtureInput());
    expect(cards.length).toBeLessThanOrEqual(14);
    expect(cards.length).toBeGreaterThan(0);
  });

  it("each card has exactly one chart (is a single OverviewCard, not a list)", () => {
    const cards = buildOverviewCards(fixtureInput());
    for (const card of cards) {
      // A card is one chart unit — it has id, title, series (not nested cards)
      expect(typeof card.id).toBe("string");
      expect(Array.isArray(card.series)).toBe(true);
    }
    // Confirm we have exactly the expected card IDs (no per-interface explosion)
    const ids = cards.map((c) => c.id);
    expect(ids).toContain("cpu");
    expect(ids).toContain("memory");
    expect(ids).toContain("bandwidth");
    expect(ids).toContain("disk-io");
    expect(ids).toContain("container-cpu");
    expect(ids).toContain("container-mem");
    expect(ids).toContain("temperature");
    expect(ids).toContain("load");
    // GPU cards are present (1 GPU → 3 cards)
    expect(ids).toContain("gpu-util-0");
    expect(ids).toContain("gpu-vram-0");
    expect(ids).toContain("gpu-power");
  });

  it("bandwidth card uses only the 2 physical interfaces (excludes 18 virtual)", () => {
    const cards = buildOverviewCards(fixtureInput());
    const bw = cards.find((c) => c.id === "bandwidth");
    expect(bw).toBeDefined();
    // rx_sum and tx_sum — the series are aggregated (not per-interface)
    expect(bw!.series.map((s) => s.key).sort()).toEqual(["net_rx_sum", "net_tx_sum"]);
    // Points should be 2× the per-interface points (eth0+eth1 summed per bucket)
    const rxPts = bw!.series.find((s) => s.key === "net_rx_sum")!.points;
    expect(rxPts.length).toBeGreaterThan(0);
    // Each summed bucket = eth0.v + eth1.v (both are pts() = [1, 2])
    expect(rxPts[0].v).toBe(2); // 1+1
    expect(rxPts[1].v).toBe(4); // 2+2
  });

  it("virtual interfaces are excluded from bandwidth (lo, veth, docker, cni, br-, cali, flannel, lxc, virbr, tun)", () => {
    // Build input with only virtual interfaces — should produce no bandwidth card
    const input: Record<string, HistoryPoint[]> = {
      "net_rx:lo": pts(),
      "net_tx:lo": pts(),
      "net_rx:veth1a2b3c": pts(),
      "net_tx:veth1a2b3c": pts(),
      "net_rx:docker0": pts(),
      "net_tx:docker0": pts(),
      "net_rx:cni0": pts(),
      "net_tx:cni0": pts(),
      "net_rx:br-abc123": pts(),
      "net_tx:br-abc123": pts(),
      "net_rx:cali-abc": pts(),
      "net_tx:cali-abc": pts(),
      "net_rx:flannel.1": pts(),
      "net_tx:flannel.1": pts(),
      "net_rx:lxcbr0": pts(),
      "net_tx:lxcbr0": pts(),
      "net_rx:virbr0": pts(),
      "net_tx:virbr0": pts(),
      "net_rx:tun0": pts(),
      "net_tx:tun0": pts(),
    };
    const cards = buildOverviewCards(input);
    expect(cards.find((c) => c.id === "bandwidth")).toBeUndefined();
  });

  it("container cards keep top 10 containers and add an 'other' series", () => {
    const cards = buildOverviewCards(fixtureInput());
    const ctrCpu = cards.find((c) => c.id === "container-cpu");
    expect(ctrCpu).toBeDefined();
    // Top 10 + "other" = 11 series total
    expect(ctrCpu!.series.length).toBe(11);
    const labels = ctrCpu!.series.map((s) => s.label);
    expect(labels).toContain("other");
    // Not more than 10 non-"other" series
    expect(labels.filter((l) => l !== "other").length).toBe(10);
  });

  it("swap is folded into the memory card as a second series", () => {
    const cards = buildOverviewCards(fixtureInput());
    const mem = cards.find((c) => c.id === "memory");
    expect(mem).toBeDefined();
    const keys = mem!.series.map((s) => s.key);
    expect(keys).toContain("mem_used_bytes");
    expect(keys).toContain("swap_used");
    expect(mem!.series.length).toBe(2);
  });

  it("load 1 / 5 / 15 share one card", () => {
    const cards = buildOverviewCards(fixtureInput());
    const load = cards.find((c) => c.id === "load");
    expect(load).toBeDefined();
    expect(load!.series.map((s) => s.key)).toEqual(["load1", "load5", "load15"]);
  });

  it("memory card is absent when mem_used_bytes is missing", () => {
    const input = fixtureInput();
    delete input["mem_used_bytes"];
    delete input["swap_used"];
    const cards = buildOverviewCards(input);
    expect(cards.find((c) => c.id === "memory")).toBeUndefined();
  });

  it("swap is omitted from memory card when swap_used is missing", () => {
    const input = fixtureInput();
    delete input["swap_used"];
    const cards = buildOverviewCards(input);
    const mem = cards.find((c) => c.id === "memory");
    expect(mem).toBeDefined();
    expect(mem!.series.length).toBe(1);
    expect(mem!.series[0].key).toBe("mem_used_bytes");
  });

  it("empty input produces no cards", () => {
    expect(buildOverviewCards({})).toEqual([]);
  });
});

describe("buildOverviewCards — GPU cards", () => {
  it("1 GPU produces 3 GPU cards (util, vram, power)", () => {
    const input: Record<string, HistoryPoint[]> = {
      "gpu_util:0": pts(),
      "gpu_mem_used:0": pts(),
      "gpu_mem_total:0": [{ t: pts()[0].t, v: 8e9 }],
      "gpu_power:0": pts(),
    };
    const cards = buildOverviewCards(input);
    const ids = cards.map((c) => c.id);
    expect(ids).toContain("gpu-util-0");
    expect(ids).toContain("gpu-vram-0");
    expect(ids).toContain("gpu-power");
    expect(ids.filter((id) => id.startsWith("gpu-")).length).toBe(3);
  });

  it("GPU VRAM card sets reference to the max of gpu_mem_total", () => {
    const input: Record<string, HistoryPoint[]> = {
      "gpu_util:0": pts(),
      "gpu_mem_used:0": pts(),
      "gpu_mem_total:0": [
        { t: "2026-12-20T00:00:00Z", v: 8_000_000_000 },
        { t: "2026-12-20T00:01:00Z", v: 8_000_000_000 },
      ],
    };
    const cards = buildOverviewCards(input);
    const vram = cards.find((c) => c.id === "gpu-vram-0");
    expect(vram).toBeDefined();
    expect(vram!.reference).toBe(8_000_000_000);
  });

  it("3 GPUs produce one multi-line GPU util card, 3 VRAM cards, one power card", () => {
    const input: Record<string, HistoryPoint[]> = {};
    for (const id of ["0", "1", "2"]) {
      input[`gpu_util:${id}`] = pts();
      input[`gpu_mem_used:${id}`] = pts();
      input[`gpu_mem_total:${id}`] = [{ t: pts()[0].t, v: 8e9 }];
      input[`gpu_power:${id}`] = pts();
    }
    const cards = buildOverviewCards(input);
    const ids = cards.map((c) => c.id);
    // >2 GPUs → one multi-line util card
    expect(ids.filter((id) => id === "gpu-util").length).toBe(1);
    expect(ids.filter((id) => id === "gpu-util-0").length).toBe(0);
    // 3 individual VRAM cards
    expect(ids.filter((id) => id.startsWith("gpu-vram-")).length).toBe(3);
    // 1 combined power card
    expect(ids.filter((id) => id === "gpu-power").length).toBe(1);
  });
});

describe("buildOverviewCards — disk I/O summing", () => {
  it("disk I/O sums all devices into one read + one write series", () => {
    const input: Record<string, HistoryPoint[]> = {
      "disk_read:sda": [{ t: "2026-12-20T00:00:00Z", v: 100 }],
      "disk_read:sdb": [{ t: "2026-12-20T00:00:00Z", v: 200 }],
      "disk_write:sda": [{ t: "2026-12-20T00:00:00Z", v: 50 }],
    };
    const cards = buildOverviewCards(input);
    const diskIO = cards.find((c) => c.id === "disk-io");
    expect(diskIO).toBeDefined();
    const readSeries = diskIO!.series.find((s) => s.key === "disk_read_sum");
    expect(readSeries).toBeDefined();
    expect(readSeries!.points[0].v).toBe(300); // 100 + 200
  });
});

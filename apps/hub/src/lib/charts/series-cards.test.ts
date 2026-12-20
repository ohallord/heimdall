import { describe, expect, it } from "vitest";
import { buildDetailSeriesCards, buildSeriesCards } from "./series-cards";
import { formatValue } from "./chart-math";

describe("buildSeriesCards", () => {
  it("hides every card when no series exist", () => {
    expect(buildSeriesCards([])).toEqual([]);
  });
  it("groups per-interface network and per-device disk series into one card each", () => {
    const cards = buildSeriesCards([
      "net_rx:eth0", "net_tx:eth0", "net_rx:wlan0", "disk_read:sda", "disk_write:sda",
    ]);
    expect(cards.map((c) => c.id)).toEqual(["network", "disk-io"]);
    expect(cards[0].series.map((s) => s.key)).toEqual(["net_rx:eth0", "net_tx:eth0", "net_rx:wlan0"]);
    expect(cards[0].series[0].label).toBe("eth0 rx");
    expect(cards[0].kind).toBe("rate");
  });
  it("creates cards only for present signals", () => {
    const cards = buildSeriesCards(["swap_used", "temp:cpu", "temp:gpu", "ctr_cpu:web", "ctr_mem:web", "tcp_listen"]);
    expect(cards.map((c) => c.id)).toEqual(["swap", "tcp", "temperature", "container-cpu", "container-memory"]);
    expect(cards.find((c) => c.id === "temperature")!.series.map((s) => s.label)).toEqual(["cpu", "gpu"]);
  });
  it("ignores unknown keys", () => {
    expect(buildSeriesCards(["weird", "net_rx:"])).toEqual([]);
  });
  it("creates gpu cards when gpu series exist", () => {
    const id = "GPU-abc";
    const cards = buildSeriesCards([
      `gpu_util:${id}`,
      `gpu_mem_used:${id}`,
      `gpu_mem_total:${id}`,
      `gpu_temp:${id}`,
      `gpu_power:${id}`,
    ]);
    expect(cards.map((c) => c.id)).toEqual([
      "gpu-util",
      "gpu-memory",
      "gpu-temperature",
      "gpu-power",
    ]);
    const mem = cards.find((c) => c.id === "gpu-memory")!;
    expect(mem.series.map((s) => s.key).sort()).toEqual([
      `gpu_mem_total:${id}`,
      `gpu_mem_used:${id}`,
    ]);
    expect(cards.find((c) => c.id === "gpu-power")!.kind).toBe("watts");
  });
});

describe("buildDetailSeriesCards", () => {
  it("keeps only Processes, TCP connections, and Uptime (omits network/disk/containers/gpu)", () => {
    const cards = buildDetailSeriesCards([
      "net_rx:br-120d93b2e548",
      "net_tx:br-120d93b2e548",
      "disk_read:dm-0",
      "disk_write:dm-0",
      "ctr_cpu:web",
      "ctr_mem:web",
      "gpu_util:GPU-0",
      "temp:cpu",
      "swap_used",
      "proc_count",
      "tcp_established",
      "tcp_listen",
      "uptime",
    ]);
    expect(cards.map((c) => c.id)).toEqual(["uptime", "processes", "tcp"]);
  });
});

describe("new value kinds", () => {
  it("formats rate, count, celsius and duration", () => {
    expect(formatValue("rate", 1500)).toBe("1.5 KB/s");
    expect(formatValue("count", 12)).toBe("12");
    expect(formatValue("celsius", 51.26)).toBe("51.3 °C");
    expect(formatValue("duration", 90061)).toBe("1d 1h");
    expect(formatValue("watts", 85.5)).toBe("85.5 W");
  });
});

import { describe, expect, it } from "vitest";
import { buildSeriesCards } from "./series-cards";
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
});

describe("new value kinds", () => {
  it("formats rate, count, celsius and duration", () => {
    expect(formatValue("rate", 1500)).toBe("1.5 KB/s");
    expect(formatValue("count", 12)).toBe("12");
    expect(formatValue("celsius", 51.26)).toBe("51.3 °C");
    expect(formatValue("duration", 90061)).toBe("1d 1h");
  });
});

import { describe, expect, it } from "vitest";
import {
  RANGES,
  buildGeometry,
  formatValue,
  historyQuery,
  nearestIndex,
  rangeWindow,
} from "./chart-math";

describe("formatValue", () => {
  it("formats percent, bytes and load with units", () => {
    expect(formatValue("percent", 42.345)).toBe("42.3%");
    expect(formatValue("bytes", 1_500_000_000)).toBe("1.5 GB");
    expect(formatValue("load", 0.456)).toBe("0.46");
  });
  it("renders non-finite values as a dash", () => {
    expect(formatValue("percent", Number.NaN)).toBe("—");
  });
});

describe("ranges", () => {
  it("offers exactly 1h, 12h, 24h and 7d", () => {
    expect(RANGES.map((r) => r.id)).toEqual(["1h", "12h", "24h", "7d"]);
  });
  it("computes the query window from the selected range", () => {
    const now = new Date("2026-12-19T12:00:00Z");
    const w = rangeWindow("12h", now);
    expect(w.to.toISOString()).toBe("2026-12-19T12:00:00.000Z");
    expect(w.from.toISOString()).toBe("2026-12-19T00:00:00.000Z");
  });
  it("builds the history query for the existing API", () => {
    const now = new Date("2026-12-19T12:00:00Z");
    const q = historyQuery({ metric: "disk", mount: "/data", range: "1h", now });
    expect(q.get("metric")).toBe("disk");
    expect(q.get("mount")).toBe("/data");
    expect(q.get("from")).toBe("2026-12-19T11:00:00.000Z");
    expect(q.get("to")).toBe("2026-12-19T12:00:00.000Z");
  });
});

describe("geometry", () => {
  const pts = [
    { t: "2026-12-19T10:00:00Z", v: 10 },
    { t: "2026-12-19T11:00:00Z", v: 50 },
    { t: "2026-12-19T12:00:00Z", v: 30 },
  ];
  it("returns null for an empty series (no flat zero line)", () => {
    expect(buildGeometry([], 300, 100, "percent")).toBeNull();
  });
  it("builds a line and a closed area path", () => {
    const g = buildGeometry(pts, 300, 100, "percent")!;
    expect(g.line.startsWith("M")).toBe(true);
    expect(g.area.endsWith("Z")).toBe(true);
    expect(g.xs).toHaveLength(3);
    expect(g.yMax).toBe(100); // percent axes are fixed 0-100
  });
  it("finds the point nearest to a cursor x", () => {
    const g = buildGeometry(pts, 300, 100, "percent")!;
    expect(nearestIndex(g.xs, g.xs[1] + 2)).toBe(1);
    expect(nearestIndex(g.xs, -50)).toBe(0);
  });
});

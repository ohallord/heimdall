import { describe, expect, it } from "vitest";
import { counterRate } from "./rates";

const t0 = Date.parse("2026-12-19T10:00:00Z");

describe("counterRate", () => {
  it("returns bytes per second between two samples", () => {
    expect(counterRate({ t: t0, v: 1000 }, { t: t0 + 10_000, v: 6000 })).toBe(500);
  });
  it("returns null with no previous sample", () => {
    expect(counterRate(null, { t: t0, v: 5 })).toBeNull();
  });
  it("discards the interval on a counter reset, never negative", () => {
    expect(counterRate({ t: t0, v: 9000 }, { t: t0 + 10_000, v: 100 })).toBeNull();
  });
  it("accepts an unchanged counter as zero rate", () => {
    expect(counterRate({ t: t0, v: 10 }, { t: t0 + 5000, v: 10 })).toBe(0);
  });
  it("discards non-advancing or out-of-order timestamps", () => {
    expect(counterRate({ t: t0, v: 1 }, { t: t0, v: 9 })).toBeNull();
    expect(counterRate({ t: t0 + 1000, v: 1 }, { t: t0, v: 9 })).toBeNull();
  });
  it("discards non-finite values", () => {
    expect(counterRate({ t: t0, v: 1 }, { t: t0 + 1000, v: Number.NaN })).toBeNull();
  });
});

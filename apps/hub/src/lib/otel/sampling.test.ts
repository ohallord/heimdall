import { describe, expect, it } from "vitest";
import {
  DEFAULT_OTEL_SPAN_SAMPLING,
  decide,
  resolveSamplingConfig,
  traceHash,
  type SamplingSpan,
} from "./sampling";

const cfg = DEFAULT_OTEL_SPAN_SAMPLING;

function span(over: Partial<SamplingSpan> = {}): SamplingSpan {
  return {
    traceId: "ffffffff" + "0".repeat(24),
    serviceName: "checkout",
    name: "GET /x",
    statusCode: "unset",
    durationMs: 5,
    ...over,
  };
}

describe("span sampling decide", () => {
  it("defaults", () => {
    expect(cfg).toEqual({
      enabled: true,
      okRate: 0.1,
      slowMs: 1000,
      dropSelfSql: true,
      selfServices: ["heimdall"],
    });
  });

  it("keeps errors with weight 1, even self SQL", () => {
    const s = span({ serviceName: "heimdall", name: "SELECT agents", statusCode: "error" });
    expect(decide(s, cfg)).toEqual({ keep: true, weight: 1 });
  });

  it("keeps slow spans with weight 1, even self SQL", () => {
    expect(decide(span({ durationMs: 1000 }), cfg)).toEqual({ keep: true, weight: 1 });
    const s = span({ serviceName: "heimdall", name: "UPDATE alert_rules", durationMs: 2500 });
    expect(decide(s, cfg)).toEqual({ keep: true, weight: 1 });
  });

  it("drops self SQL spans", () => {
    for (const name of ["SELECT agents", "insert log_events", "BEGIN", "commit", "DELETE x"]) {
      expect(decide(span({ serviceName: "heimdall", name }), cfg)).toEqual({
        keep: false,
        reason: "span_self_sql",
      });
    }
  });

  it("does not drop self SQL for other services or non-SQL names", () => {
    const traceId = "00000000" + "0".repeat(24); // hash 0 -> sampled in
    expect(decide(span({ serviceName: "other", name: "SELECT x", traceId }), cfg).keep).toBe(true);
    expect(decide(span({ serviceName: "heimdall", name: "GET /api", traceId }), cfg).keep).toBe(true);
    expect(decide(span({ serviceName: "heimdall", name: "SELECTED", traceId }), cfg).keep).toBe(true);
  });

  it("dropSelfSql=false falls through to sampling", () => {
    const traceId = "00000000" + "0".repeat(24);
    const r = decide(span({ serviceName: "heimdall", name: "SELECT a", traceId }), {
      ...cfg,
      dropSelfSql: false,
    });
    expect(r).toEqual({ keep: true, weight: 10 });
  });

  it("samples by trace hash with weight 1/okRate", () => {
    expect(decide(span({ traceId: "00000000" + "a".repeat(24) }), cfg)).toEqual({
      keep: true,
      weight: 10,
    });
    expect(decide(span({ traceId: "ffffffff" + "a".repeat(24) }), cfg)).toEqual({
      keep: false,
      reason: "span_sampled",
    });
    // boundary: 0.1 * 2^32 = 429496729.6 -> 0x19999999 kept, 0x1999999a dropped
    expect(decide(span({ traceId: "19999999" + "0".repeat(24) }), cfg).keep).toBe(true);
    expect(decide(span({ traceId: "1999999a" + "0".repeat(24) }), cfg).keep).toBe(false);
  });

  it("is deterministic per trace across spans and services", () => {
    for (let i = 0; i < 50; i++) {
      const traceId = (i * 0x05f5e10b).toString(16).padStart(8, "0") + "1".repeat(24);
      const a = decide(span({ traceId, serviceName: "a" }), cfg);
      const b = decide(span({ traceId, serviceName: "b", name: "other" }), cfg);
      expect(a).toEqual(b);
      expect(traceHash(traceId)).toBe(traceHash(traceId.toUpperCase()));
    }
  });

  it("disabled keeps everything at weight 1", () => {
    const off = { ...cfg, enabled: false };
    expect(decide(span({ serviceName: "heimdall", name: "SELECT a" }), off)).toEqual({
      keep: true,
      weight: 1,
    });
    expect(decide(span(), off)).toEqual({ keep: true, weight: 1 });
  });

  it("okRate 1 keeps all non-self spans at weight 1", () => {
    expect(decide(span(), { ...cfg, okRate: 1 })).toEqual({ keep: true, weight: 1 });
  });

  it("weights sum back to the population (unbiased)", () => {
    let kept = 0;
    let weight = 0;
    const n = 20000;
    for (let i = 0; i < n; i++) {
      const traceId = Math.floor((i / n) * 0xffffffff).toString(16).padStart(8, "0") + "0".repeat(24);
      const r = decide(span({ traceId }), cfg);
      if (r.keep) {
        kept++;
        weight += r.weight;
      }
    }
    expect(kept).toBeLessThan(n * 0.11);
    expect(Math.abs(weight - n) / n).toBeLessThan(0.01);
  });
});

describe("resolveSamplingConfig", () => {
  it("returns defaults for missing settings and clamps ranges", () => {
    expect(resolveSamplingConfig({})).toEqual(cfg);
    const c = resolveSamplingConfig({
      otelSpanSampling: { okRate: 0.0001, slowMs: 5, enabled: false },
    });
    expect(c.okRate).toBe(0.01);
    expect(c.slowMs).toBe(100);
    expect(c.enabled).toBe(false);
    expect(resolveSamplingConfig({ otelSpanSampling: { okRate: 5, slowMs: 1e9 } })).toMatchObject({
      okRate: 1,
      slowMs: 60000,
    });
  });

  it("ignores invalid values", () => {
    const c = resolveSamplingConfig({
      otelSpanSampling: { okRate: "x", selfServices: [""], dropSelfSql: 1 } as never,
    });
    expect(c).toEqual(cfg);
  });
});

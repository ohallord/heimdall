import { describe, expect, it } from "vitest";
import {
  CUSTOM_METRICS,
  MAX_LOG_PATTERN_LENGTH,
  customRuleSchema,
  matchLogPattern,
} from "./custom-rules";

const base = {
  name: "CPU busy",
  kind: "metric" as const,
  metric: "cpu_percent",
  operator: "gte" as const,
  threshold: 50,
  sustainSeconds: 60,
  severity: "warning" as const,
  channelIds: null,
};

describe("customRuleSchema", () => {
  it("accepts a metric rule on a stored metric", () => {
    expect(customRuleSchema.safeParse(base).success).toBe(true);
  });
  it("rejects an unknown metric, bad operator, bad severity and out-of-range sustain", () => {
    expect(customRuleSchema.safeParse({ ...base, metric: "select * from x" }).success).toBe(false);
    expect(customRuleSchema.safeParse({ ...base, operator: "like" }).success).toBe(false);
    expect(customRuleSchema.safeParse({ ...base, severity: "info" }).success).toBe(false);
    expect(customRuleSchema.safeParse({ ...base, sustainSeconds: 4000 }).success).toBe(false);
    expect(customRuleSchema.safeParse({ ...base, threshold: Number.NaN }).success).toBe(false);
  });
  it("only allows the stored metric set", () => {
    expect(CUSTOM_METRICS).toContain("cpu_percent");
    expect(CUSTOM_METRICS).not.toContain("agent_offline_minutes");
  });
  it("accepts a log rule with a bounded literal and rejects an empty or oversized one", () => {
    const log = { name: "OOM", kind: "log" as const, logPattern: "out of memory", severity: "critical" as const, channelIds: null };
    expect(customRuleSchema.safeParse(log).success).toBe(true);
    expect(customRuleSchema.safeParse({ ...log, logPattern: "" }).success).toBe(false);
    expect(customRuleSchema.safeParse({ ...log, logPattern: "x".repeat(MAX_LOG_PATTERN_LENGTH + 1) }).success).toBe(false);
  });
});

describe("matchLogPattern", () => {
  it("matches a case-insensitive substring", () => {
    expect(matchLogPattern("Out Of Memory", "kernel: out of memory: killed process 12")).toBe(true);
    expect(matchLogPattern("segfault", "all fine")).toBe(false);
  });
  it("treats regex metacharacters literally", () => {
    expect(matchLogPattern("a.b", "axb")).toBe(false);
    expect(matchLogPattern("a.b", "a.b")).toBe(true);
    expect(matchLogPattern("(a+)+$", "aaaa")).toBe(false);
  });
  it("is linear on pathological input (no ReDoS)", () => {
    const start = Date.now();
    matchLogPattern("(a+)+$", "a".repeat(8000) + "!");
    expect(Date.now() - start).toBeLessThan(200);
  });
});

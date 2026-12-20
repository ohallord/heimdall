import { beforeEach, describe, expect, it, vi } from "vitest";

const requireSession = vi.fn();
const setOtelMetricFilter = vi.fn();
const setOtelSpanSampling = vi.fn();

vi.mock("@/lib/alerts/escalation", () => ({
  MAX_ESCALATION_DELAY_MINUTES: 1440,
  getEscalationSetting: async () => ({ channelId: null, delayMinutes: 15 }),
  setEscalationSetting: async (_o: string, v: unknown) => v,
}));
vi.mock("@/lib/auth/session", () => ({
  requireSession: (...a: unknown[]) => requireSession(...a),
}));
vi.mock("@/lib/alerts/sustain-settings", () => ({
  MAX_ALERT_SUSTAIN_SECONDS: 3600,
  getAlertSustainSeconds: async () => 120,
  setAlertSustainSeconds: async () => 120,
}));
vi.mock("@/lib/metrics/retention", () => ({
  getMetricsRetentionDays: async () => 60,
  getLogsRetentionDays: async () => 60,
  getTracesRetentionDays: async () => 7,
  setMetricsRetentionDays: async () => 60,
  setLogsRetentionDays: async () => 60,
  setTracesRetentionDays: async () => 7,
  getOtelMetricFilter: async () => ({ enabled: true }),
  setOtelMetricFilter: (...a: unknown[]) => setOtelMetricFilter(...a),
  getOtelSpanSampling: async () => ({ enabled: true, okRate: 0.1 }),
  setOtelSpanSampling: (...a: unknown[]) => setOtelSpanSampling(...a),
}));
vi.mock("@/lib/otel/ingest", () => ({
  getDropTotals30d: async () => [{ reason: "metric_virtual_iface", dropped: 5 }],
}));
vi.mock("@/lib/security/settings", () => ({
  SEVERITY_ORDER: ["off", "low", "medium", "high", "critical"],
  getCriticalFindingsToAlarms: async () => true,
  setCriticalFindingsToAlarms: async () => true,
  getMinSeverityForAlarms: async () => "high",
  setMinSeverityForAlarms: async (_o: string, v: string) => v,
}));

function patch(body: unknown) {
  return new Request("http://127.0.0.1:43123/api/v1/org/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/v1/org/settings otelMetricFilter", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
    requireSession.mockResolvedValue({ orgId: "org_1", role: "operator" });
    setOtelMetricFilter.mockImplementation(async (_o: string, p: object) => ({
      enabled: true,
      ...p,
    }));
    setOtelSpanSampling.mockImplementation(async (_o: string, p: object) => ({
      enabled: true,
      okRate: 0.1,
      ...p,
    }));
  });

  it("saves the toggle", async () => {
    const { PATCH } = await import("./route");
    const res = await PATCH(patch({ otelMetricFilter: { enabled: false } }));
    expect(res.status).toBe(200);
    expect(setOtelMetricFilter).toHaveBeenCalledWith("org_1", { enabled: false });
    expect((await res.json()).otelMetricFilter.enabled).toBe(false);
  });

  it("rejects bad shapes", async () => {
    const { PATCH } = await import("./route");
    for (const bad of [
      { enabled: "no" },
      { denyInterfaces: "lo" },
      { denyInterfaces: ["x".repeat(101)] },
      { denyInterfaces: Array.from({ length: 51 }, () => "a") },
      { unknown: true },
    ]) {
      const res = await PATCH(patch({ otelMetricFilter: bad }));
      expect(res.status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
  });

  it("GET reports filter and drop counters", async () => {
    requireSession.mockResolvedValue({ orgId: "org_1", role: "viewer" });
    const { GET } = await import("./route");
    const j = await (await GET()).json();
    expect(j.otelMetricFilter.enabled).toBe(true);
    expect(j.otelDrops30d[0].dropped).toBe(5);
  });

  it("saves span sampling and rejects bad shapes", async () => {
    const { PATCH } = await import("./route");
    const res = await PATCH(patch({ otelSpanSampling: { okRate: 0.25, dropSelfSql: false } }));
    expect(res.status).toBe(200);
    expect(setOtelSpanSampling).toHaveBeenCalledWith("org_1", { okRate: 0.25, dropSelfSql: false });
    expect((await res.json()).otelSpanSampling.okRate).toBe(0.25);
    for (const bad of [
      { okRate: 0 },
      { okRate: 2 },
      { slowMs: 10 },
      { slowMs: 1e6 },
      { enabled: "no" },
      { selfServices: [""] },
      { unknown: 1 },
    ]) {
      const r = await PATCH(patch({ otelSpanSampling: bad }));
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("GET reports span sampling", async () => {
    const { GET } = await import("./route");
    const j = await (await GET()).json();
    expect(j.otelSpanSampling).toEqual({ enabled: true, okRate: 0.1 });
  });
});

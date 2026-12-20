import { beforeEach, describe, expect, it, vi } from "vitest";

const requireSession = vi.fn();
const createCustomAlertRule = vi.fn();
const recordAudit = vi.fn();

vi.mock("@/lib/auth/session", () => ({
  requireSession: (...a: unknown[]) => requireSession(...a),
}));
vi.mock("@/lib/audit/log", () => ({ recordAudit: (...a: unknown[]) => recordAudit(...a) }));
vi.mock("@/lib/alerts/custom-rules-store", () => ({
  createCustomAlertRule: (...a: unknown[]) => createCustomAlertRule(...a),
  updateCustomAlertRule: vi.fn(),
  deleteCustomAlertRule: vi.fn(),
}));
vi.mock("@/lib/db/store", () => ({ listAlertRules: vi.fn(async () => []) }));
vi.mock("@/lib/metrics/ingest", () => ({ ensureHostMetricRules: vi.fn() }));

const ORIGIN = "http://127.0.0.1:43123";
const session = { orgId: "org_1", userId: "u1", email: "o@x.io", role: "operator" };
const row = {
  id: "rul_1", org_id: "org_1", name: "CPU over 50", metric: "cpu_percent", operator: "gte", threshold: 50,
  warn_threshold: null, alarm_threshold: 50, enabled: true, sustain_seconds: 60, kind: "custom_metric",
  severity: "warning", channel_ids: null, log_pattern: null,
};
const body = { kind: "metric", name: "CPU over 50", metric: "cpu_percent", operator: "gte", threshold: 50, sustainSeconds: 60, severity: "warning", channelIds: null };

function post(payload: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/v1/alerts/rules`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(payload),
  });
}

describe("POST /api/v1/alerts/rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    requireSession.mockResolvedValue(session);
    createCustomAlertRule.mockResolvedValue(row);
    recordAudit.mockResolvedValue(undefined);
  });

  it("creates an org-scoped custom rule, requires alerts:write and writes an audit entry", async () => {
    const { POST } = await import("./route");
    const res = await POST(post(body));
    expect(res.status).toBe(201);
    expect(requireSession).toHaveBeenCalledWith({ permission: "alerts:write" });
    expect(createCustomAlertRule).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org_1", metric: "cpu_percent" }));
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "alert.rule.create", target: "rul_1" }));
    expect((await res.json()).rule.kind).toBe("metric");
  });

  it("rejects a cross-origin request (CSRF)", async () => {
    const { POST } = await import("./route");
    const res = await POST(post(body, "https://evil.example"));
    expect(res.status).toBe(403);
    expect(createCustomAlertRule).not.toHaveBeenCalled();
  });

  it.each([
    { ...body, metric: "pg_sleep(10)" },
    { ...body, operator: "~" },
    { ...body, severity: "info" },
    { ...body, sustainSeconds: 99999 },
    { kind: "log", name: "x", logPattern: "x".repeat(500), severity: "warning" },
  ])("rejects invalid input %#", async (bad) => {
    const { POST } = await import("./route");
    const res = await POST(post(bad));
    expect(res.status).toBe(400);
    expect(createCustomAlertRule).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("forbids a role without alerts:write", async () => {
    requireSession.mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
    const { POST } = await import("./route");
    const res = await POST(post(body));
    expect(res.status).toBe(403);
    expect(createCustomAlertRule).not.toHaveBeenCalled();
  });
});

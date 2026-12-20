import { beforeEach, describe, expect, it, vi } from "vitest";

const requireSession = vi.fn();
const updateCustomAlertRule = vi.fn();
const deleteCustomAlertRule = vi.fn();
const getAlertRule = vi.fn();
const recordAudit = vi.fn();

vi.mock("@/lib/auth/session", () => ({ requireSession: (...a: unknown[]) => requireSession(...a) }));
vi.mock("@/lib/audit/log", () => ({ recordAudit: (...a: unknown[]) => recordAudit(...a) }));
vi.mock("@/lib/alerts/custom-rules-store", () => ({
  updateCustomAlertRule: (...a: unknown[]) => updateCustomAlertRule(...a),
  deleteCustomAlertRule: (...a: unknown[]) => deleteCustomAlertRule(...a),
}));
vi.mock("@/lib/db/store", () => ({
  updateAlertRuleThresholds: vi.fn(),
  getAlertRule: (...a: unknown[]) => getAlertRule(...a),
}));

const ORIGIN = "http://127.0.0.1:43123";
const session = { orgId: "org_1", userId: "u1", email: "o@x.io", role: "operator" };
const row = {
  id: "rul_1", org_id: "org_1", name: "Renamed", metric: "cpu_percent", operator: "gt", threshold: 70,
  warn_threshold: null, alarm_threshold: 70, enabled: true, sustain_seconds: 30, kind: "custom_metric",
  severity: "critical", channel_ids: null, log_pattern: null,
};
const ctx = { params: Promise.resolve({ ruleId: "rul_1" }) };
const req = (method: string, body?: unknown) =>
  new Request(`${ORIGIN}/api/v1/alerts/rules/rul_1`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe("custom rule PATCH and DELETE", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    requireSession.mockResolvedValue(session);
    recordAudit.mockResolvedValue(undefined);
    getAlertRule.mockResolvedValue(row);
    updateCustomAlertRule.mockResolvedValue(row);
    deleteCustomAlertRule.mockResolvedValue(true);
  });

  it("PATCH of custom fields on a custom rule goes through the custom store, org scoped, and audits", async () => {
    const { PATCH } = await import("./route");
    const res = await PATCH(req("PATCH", { name: "Renamed", operator: "gt", threshold: 70, severity: "critical" }), ctx);
    expect(res.status).toBe(200);
    expect(updateCustomAlertRule).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org_1", ruleId: "rul_1", name: "Renamed" }));
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "alert.rule.update", target: "rul_1" }));
  });

  it("rejects an invalid operator on PATCH", async () => {
    const { PATCH } = await import("./route");
    const res = await PATCH(req("PATCH", { operator: "regex" }), ctx);
    expect(res.status).toBe(400);
    expect(updateCustomAlertRule).not.toHaveBeenCalled();
  });

  it("DELETE removes the rule, audits, and 404s for another org's or built-in rule", async () => {
    const { DELETE } = await import("./route");
    const ok = await DELETE(req("DELETE"), ctx);
    expect(ok.status).toBe(200);
    expect(deleteCustomAlertRule).toHaveBeenCalledWith({ orgId: "org_1", ruleId: "rul_1" });
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "alert.rule.delete", target: "rul_1" }));
    deleteCustomAlertRule.mockResolvedValue(false);
    const missing = await DELETE(req("DELETE"), ctx);
    expect(missing.status).toBe(404);
  });

  it("DELETE rejects cross-origin", async () => {
    const { DELETE } = await import("./route");
    const r = new Request(`${ORIGIN}/api/v1/alerts/rules/rul_1`, { method: "DELETE", headers: { origin: "https://evil.example" } });
    expect((await DELETE(r, ctx)).status).toBe(403);
    expect(deleteCustomAlertRule).not.toHaveBeenCalled();
  });
});

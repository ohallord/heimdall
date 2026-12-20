import { beforeEach, describe, expect, it, vi } from "vitest";

const requireSession = vi.fn();
const createMaintenanceWindow = vi.fn();
const recordAudit = vi.fn();
vi.mock("@/lib/auth/session", () => ({ requireSession: (...a: unknown[]) => requireSession(...a) }));
vi.mock("@/lib/audit/log", () => ({ recordAudit: (...a: unknown[]) => recordAudit(...a) }));
vi.mock("@/lib/alerts/maintenance", async (orig) => ({
  ...(await orig<typeof import("@/lib/alerts/maintenance")>()),
  createMaintenanceWindow: (...a: unknown[]) => createMaintenanceWindow(...a),
  listMaintenanceWindows: vi.fn(async () => []),
}));

const ORIGIN = "http://127.0.0.1:43123";
const win = { name: "patching", startsAt: "2026-03-01T12:00:00Z", endsAt: "2026-03-01T14:00:00Z", scopeHost: "web1" };
function post(payload: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/v1/alerts/maintenance`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(payload),
  });
}

describe("POST /api/v1/alerts/maintenance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    requireSession.mockResolvedValue({ orgId: "org_1", userId: "u1", email: "o@x.io", role: "operator" });
    createMaintenanceWindow.mockResolvedValue({ id: "mw_1", org_id: "org_1", name: "patching", starts_at: win.startsAt, ends_at: win.endsAt, scope_host: "web1", created_by: "u1", created_at: win.startsAt });
  });

  it("creates an org-scoped window, requires alerts:write and audits", async () => {
    const { POST } = await import("./route");
    const res = await POST(post(win));
    expect(res.status).toBe(201);
    expect(requireSession).toHaveBeenCalledWith({ permission: "alerts:write" });
    expect(createMaintenanceWindow).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org_1", scopeHost: "web1", createdBy: "u1" }));
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "alert.maintenance.create", target: "mw_1" }));
  });

  it("rejects end before start, a missing name and a cross-origin request", async () => {
    const { POST } = await import("./route");
    expect((await POST(post({ ...win, endsAt: "2026-03-01T11:00:00Z" }))).status).toBe(400);
    expect((await POST(post({ ...win, name: "" }))).status).toBe(400);
    expect((await POST(post(win, "https://evil.example"))).status).toBe(403);
    expect(createMaintenanceWindow).not.toHaveBeenCalled();
  });

  it("propagates an RBAC rejection", async () => {
    requireSession.mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
    const { POST } = await import("./route");
    expect((await POST(post(win))).status).toBe(403);
  });
});

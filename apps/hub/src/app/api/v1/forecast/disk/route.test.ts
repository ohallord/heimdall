import { beforeEach, describe, expect, it, vi } from "vitest";

const requireSession = vi.fn();
const forecastDisk = vi.fn();
vi.mock("@/lib/auth/session", () => ({
  requireSession: (...a: unknown[]) => requireSession(...a),
}));
vi.mock("@/lib/forecast/disk", () => ({
  forecastDisk: (...a: unknown[]) => forecastDisk(...a),
}));

import { GET } from "./route";

describe("GET /api/v1/forecast/disk", () => {
  beforeEach(() => {
    requireSession.mockReset();
    forecastDisk.mockReset();
  });

  it("requires agents:read and scopes to the session org", async () => {
    requireSession.mockResolvedValue({ orgId: "org_1" });
    forecastDisk.mockResolvedValue([{ mount: "/", daysTo95: 12 }]);
    const res = await GET(new Request("http://x/api/v1/forecast/disk?days=45"));
    expect(res.status).toBe(200);
    expect(requireSession).toHaveBeenCalledWith({ permission: "agents:read" });
    expect(forecastDisk).toHaveBeenCalledWith("org_1", { days: 45 });
    const body = await res.json();
    expect(body.mounts).toEqual([{ mount: "/", daysTo95: 12 }]);
  });

  it("propagates auth errors", async () => {
    requireSession.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const res = await GET(new Request("http://x/api/v1/forecast/disk"));
    expect(res.status).toBe(401);
    expect(forecastDisk).not.toHaveBeenCalled();
  });
});

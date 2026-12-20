import { beforeEach, describe, expect, it, vi } from "vitest";

// Stub fetch before importing the module under test
vi.stubGlobal("fetch", vi.fn());

import { loadOverview } from "./host-overview";

const mockFetch = vi.mocked(fetch);

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ series: { cpu_percent: [{ t: "2026-12-20T00:00:00Z", v: 50 }] } }),
  } as Response);
});

describe("loadOverview — single-fetch contract", () => {
  it("makes exactly one fetch call per invocation", async () => {
    await loadOverview("agent-1", "1h");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("includes the agent ID and range in the URL", async () => {
    await loadOverview("agent-abc", "6h");
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("agent-abc");
    expect(url).toContain("range=6h");
  });

  it("two consecutive range changes make exactly two fetch calls total", async () => {
    await loadOverview("agent-1", "1h");
    await loadOverview("agent-1", "24h");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const urls = mockFetch.mock.calls.map((c) => c[0] as string);
    expect(urls[0]).toContain("range=1h");
    expect(urls[1]).toContain("range=24h");
  });

  it("returns the series map from the response body", async () => {
    const series = await loadOverview("agent-1", "1h");
    expect(series).toHaveProperty("cpu_percent");
    expect(Array.isArray(series["cpu_percent"])).toBe(true);
  });

  it("throws when the response is not ok", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: "Not Found",
      json: async () => ({ error: "agent not found" }),
    } as Response);
    await expect(loadOverview("bad-agent", "1h")).rejects.toThrow("agent not found");
  });
});

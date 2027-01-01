import { beforeEach, describe, expect, it, vi } from "vitest";

const bodies = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("@/lib/http-guard/safe-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/http-guard/safe-fetch")>()),
  guardedFetch: async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(null, { status: 202 });
  },
}));

import { describeChannel, parseChannelConfig } from "./channel-config";
import { WebhookChannel } from "./channels";

const url = "https://hooks.example.com/hook";
const payload = { subject: "Disk full", message: "m" };

describe("webhook reviewer order", () => {
  beforeEach(() => {
    bodies.length = 0;
  });

  it("accepts the listed orders and rejects anything else", () => {
    for (const reviewers of ["default", "claude", "grok", "claude,grok", "grok,claude"]) {
      expect(parseChannelConfig("webhook", { url, reviewers })).toEqual({ ok: true, config: { url, reviewers } });
    }
    expect(parseChannelConfig("webhook", { url, reviewers: "gpt" }).ok).toBe(false);
    expect(parseChannelConfig("webhook", { url })).toEqual({ ok: true, config: { url } });
  });

  it("sends the order as a list, and nothing when it is left to the receiver", async () => {
    await new WebhookChannel({ url, reviewers: "grok,claude" }).send(payload);
    await new WebhookChannel({ url, reviewers: "default" }).send(payload);
    await new WebhookChannel({ url }).send(payload);
    expect(bodies[0].reviewers).toEqual(["grok", "claude"]);
    expect(bodies[1]).not.toHaveProperty("reviewers");
    expect(bodies[2]).not.toHaveProperty("reviewers");
  });

  it("shows the order in the channel list", () => {
    expect(describeChannel("webhook", { url, reviewers: "grok,claude" })).toBe("hooks.example.com · Grok, then Claude");
    expect(describeChannel("webhook", { url, reviewers: "claude" })).toBe("hooks.example.com · Claude only");
    expect(describeChannel("webhook", { url, reviewers: "default" })).toBe("hooks.example.com");
    expect(describeChannel("webhook", { url })).toBe("hooks.example.com");
  });
});

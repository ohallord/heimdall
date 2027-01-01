import { describe, expect, it } from "vitest";
import { buildConfig, CHANNEL_FIELDS } from "./channels-panel";
import { CHANNEL_KINDS, parseChannelConfig } from "@/lib/alerts/channel-config";
import { REVIEWER_ORDERS } from "@/lib/alerts/channels";

describe("channels panel", () => {
  it("offers a form for every channel kind the API accepts", () => {
    expect(Object.keys(CHANNEL_FIELDS).sort()).toEqual([...CHANNEL_KINDS].sort());
  });

  it("offers exactly the review orders the API accepts, and leaves the stored one alone when blank", () => {
    const options = CHANNEL_FIELDS.webhook.find((f) => f.key === "reviewers")?.options ?? [];
    expect(options.map((o) => o.value).sort()).toEqual([...REVIEWER_ORDERS].sort());
    const url = "https://hooks.example.com/h";
    expect(parseChannelConfig("webhook", buildConfig("webhook", { url, reviewers: "grok,claude" })).ok).toBe(true);
    expect(buildConfig("webhook", { reviewers: "" })).toEqual({});
  });

  it("omits blank fields so stored secrets survive an edit", () => {
    expect(buildConfig("ntfy", { topic: "alerts", serverUrl: "", token: "" })).toEqual({ topic: "alerts" });
  });

  it("converts numbers and keeps explicit booleans", () => {
    expect(buildConfig("smtp", { host: "mail", port: "587", secure: false, from: "a@b", to: "c@d" })).toEqual({
      host: "mail",
      port: 587,
      secure: false,
      from: "a@b",
      to: "c@d",
    });
  });
});

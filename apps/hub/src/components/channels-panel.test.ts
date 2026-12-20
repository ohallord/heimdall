import { describe, expect, it } from "vitest";
import { buildConfig, CHANNEL_FIELDS } from "./channels-panel";
import { CHANNEL_KINDS } from "@/lib/alerts/channel-config";

describe("channels panel", () => {
  it("offers a form for every channel kind the API accepts", () => {
    expect(Object.keys(CHANNEL_FIELDS).sort()).toEqual([...CHANNEL_KINDS].sort());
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

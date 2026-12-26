import { describe, expect, it } from "vitest";
import { scopesFromOAuthScopeParam } from "@/lib/mcp/scopes";

describe("standard identity scopes", () => {
  it("do not restrict tools on their own", () => {
    expect(scopesFromOAuthScopeParam("openid offline_access")).toBeNull();
  });
  it("keep the tool scopes they accompany", () => {
    expect(scopesFromOAuthScopeParam("openid mcp:logs")).toEqual(["logs"]);
  });
  it("leave an unrecognised tool scope granting nothing", () => {
    expect(scopesFromOAuthScopeParam("openid mcp:typo")).toEqual([]);
  });
});

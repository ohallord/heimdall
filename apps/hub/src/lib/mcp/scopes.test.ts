import { describe, expect, it } from "vitest";
import { createHmac, createHash } from "node:crypto";
import { accessTokenScopes } from "./oauth";
import { parseScopes, scopesFromOAuthScopeParam, toolAllowed } from "./scopes";

describe("unknown-only scope lists grant nothing", () => {
  it("static and DB token scopes", () => {
    expect(parseScopes("log")).toEqual([]);
    expect(toolAllowed("heimdall_logs", parseScopes("log"))).toBe(false);
    expect(parseScopes(",")).toEqual([]);
  });

  it("OAuth scope parameter", () => {
    expect(scopesFromOAuthScopeParam("mcp:log")).toEqual([]);
    expect(toolAllowed("heimdall_logs", scopesFromOAuthScopeParam("mcp:log"))).toBe(false);
  });

  it("access token carrying an empty or unknown scp claim", () => {
    process.env.HEIMDALL_SESSION_SECRET = "test-session-secret";
    const key = createHash("sha256").update("test-session-secret").digest();
    const token = (scp: string[]) => {
      const body = Buffer.from(
        JSON.stringify({ k: "access", exp: Date.now() / 1000 + 60, scp }),
      ).toString("base64url");
      return `hmo.${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
    };
    expect(accessTokenScopes(token([]))).toEqual([]);
    expect(accessTokenScopes(token(["nope"]))).toEqual([]);
  });

  it("empty or unset still means everything", () => {
    expect(parseScopes(undefined)).toBeNull();
    expect(parseScopes("  ")).toBeNull();
    expect(scopesFromOAuthScopeParam("")).toBeNull();
    expect(scopesFromOAuthScopeParam("mcp")).toBeNull();
    expect(parseScopes("logs,typo")).toEqual(["logs"]);
  });
});

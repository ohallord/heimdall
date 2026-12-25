import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin } from "@/lib/db/store";
import { POST } from "@/app/mcp/route";
import { authorizeMcpRequest } from "./auth";
import { SCOPE_GROUPS } from "./scopes";

function mcpRequest(url: string, headers: Record<string, string>, body?: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const INIT_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  },
};

async function mintToken(
  orgId: string,
  name: string,
  scopes: string,
): Promise<{ token: string; id: string }> {
  const { createMcpToken } = await import("@/lib/db/store");
  const { row, token } = await createMcpToken({ orgId, name, scopes });
  return { token, id: row.id };
}

describe("authorizeMcpRequest — named MCP tokens (Phase 48)", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-bootstrap";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_MCP_TOKEN;
    delete process.env.HEIMDALL_MCP_TOKEN_SCOPES;
    delete process.env.HEIMDALL_MCP_ALLOWED_HOSTS;
    delete process.env.HEIMDALL_ORG_ID;
    resetDbForTests();
  });

  it("named token authorizes /mcp and returns its own scopes", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "TokenOrg",
      adminName: "Admin",
      email: "admin@example.com",
      password: "CorrectHorse1",
    });
    const { token } = await mintToken(org.id, "cursor-client", "fleet,alerts");

    const result = await authorizeMcpRequest(
      new Request("http://hub.lan/mcp", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.scopes).toEqual(["fleet", "alerts"]);
    }
  });

  it("revoked named token gets 401", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "RevokeOrg",
      adminName: "Admin",
      email: "rev@example.com",
      password: "CorrectHorse1",
    });
    const { token, id } = await mintToken(org.id, "revokable", "fleet");

    const { revokeMcpToken } = await import("@/lib/db/store");
    await revokeMcpToken(id, org.id);

    const result = await authorizeMcpRequest(
      new Request("http://hub.lan/mcp", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
    }
  });

  it("named token works from non-local host even when HEIMDALL_MCP_TOKEN is unset", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "RemoteOrg",
      adminName: "Admin",
      email: "remote@example.com",
      password: "CorrectHorse1",
    });
    const { token } = await mintToken(org.id, "ha-yellow", "uptime");

    // No static token set
    delete process.env.HEIMDALL_MCP_TOKEN;

    const result = await authorizeMcpRequest(
      new Request("http://home-assistant.local/mcp", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(result.ok).toBe(true);
  });

  it("allowed-hosts check still applies to named tokens", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "AllowOrg",
      adminName: "Admin",
      email: "allow@example.com",
      password: "CorrectHorse1",
    });
    const { token } = await mintToken(org.id, "restricted", "fleet");

    process.env.HEIMDALL_MCP_ALLOWED_HOSTS = "trusted.example";

    const denied = await authorizeMcpRequest(
      new Request("http://evil.example/mcp", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(denied.ok).toBe(false);

    const allowed = await authorizeMcpRequest(
      new Request("http://trusted.example/mcp", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(allowed.ok).toBe(true);
  });

  it("tools/list for a fleet,alerts,uptime token returns only those tools", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "ScopeOrg",
      adminName: "Admin",
      email: "scope@example.com",
      password: "CorrectHorse1",
    });
    const { token } = await mintToken(org.id, "ha-token", "fleet,alerts,uptime");

    const res = await POST(
      mcpRequest(
        "http://127.0.0.1/mcp",
        { authorization: `Bearer ${token}` },
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { tools?: Array<{ name: string }> } };
    const names = (body.result?.tools ?? []).map((t) => t.name).sort();
    const expected = [
      ...SCOPE_GROUPS.fleet,
      ...SCOPE_GROUPS.alerts,
      ...SCOPE_GROUPS.uptime,
    ].sort();
    expect(names).toEqual(expected);
  });

  it("non-existent hmcp_ bearer returns 401", async () => {
    const result = await authorizeMcpRequest(
      new Request("http://hub.lan/mcp", {
        headers: { authorization: "Bearer hmcp_nonexistenttoken1234567890abcdef" },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
    }
  });

  it("static-token flow works; no anonymous access, even from localhost", async () => {
    // Static token from env
    process.env.HEIMDALL_MCP_TOKEN = "static-secret";
    const staticResult = await authorizeMcpRequest(
      new Request("http://127.0.0.1/mcp", {
        headers: { authorization: "Bearer static-secret" },
      }),
    );
    expect(staticResult.ok).toBe(true);

    // Localhost no token
    delete process.env.HEIMDALL_MCP_TOKEN;
    const localResult = await authorizeMcpRequest(
      new Request("http://hub.lan/mcp", { headers: { host: "localhost" } }),
    );
    expect(localResult.ok).toBe(false);
    if (!localResult.ok) {
      expect(localResult.response.status).toBe(401);
      expect(localResult.response.headers.get("WWW-Authenticate")).toContain("Bearer ");
    }

    // Non-local no token
    const remoteResult = await authorizeMcpRequest(
      new Request("http://remote.example/mcp"),
    );
    expect(remoteResult.ok).toBe(false);
  });
});

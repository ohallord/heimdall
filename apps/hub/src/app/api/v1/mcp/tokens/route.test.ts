import { beforeEach, describe, expect, it, vi } from "vitest";

// Fake session cookie jar — set before each test to control the acting user.
const cookie: Record<string, unknown> = {};
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({
  getIronSession: async () => ({ ...cookie, save: async () => {}, destroy: async () => {} }),
}));

import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, markMfaEnrolled, createUser } from "@/lib/db/store";

const ORIGIN = "http://127.0.0.1:43123";

function send(method: string, path: string, body?: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      host: "127.0.0.1:43123",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function signInAs(role: "admin" | "operator" | "viewer", ids: Record<string, string>) {
  Object.assign(cookie, {
    isLoggedIn: true,
    userId: ids[role],
    orgId: ids.org,
    role,
    mfaVerified: true,
    sessionVersion: 0,
  });
}

describe("POST /api/v1/mcp/tokens and DELETE /api/v1/mcp/tokens/:tokenId", () => {
  const ids: Record<string, string> = {};

  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    process.env.HEIMDALL_PUBLIC_URL = ORIGIN;
    resetDbForTests();
    const { org, user } = await createOrgAndAdmin({
      orgName: "Org",
      adminName: "Ada",
      email: "ada@example.com",
      password: "CorrectHorse1",
    });
    ids.org = org.id;
    ids.admin = user.id;
    await markMfaEnrolled(user.id);
    ids.operator = (
      await createUser({
        orgId: org.id,
        email: "op@example.com",
        name: "Op",
        password: "CorrectHorse1",
        role: "operator",
      })
    ).id;
    ids.viewer = (
      await createUser({
        orgId: org.id,
        email: "vi@example.com",
        name: "Vi",
        password: "CorrectHorse1",
        role: "viewer",
      })
    ).id;
  });

  it("POST returns plaintext token once and GET returns only the hint", async () => {
    await signInAs("admin", ids);
    const { GET, POST } = await import("./route");

    const res = await POST(
      send("POST", "/api/v1/mcp/tokens", { name: "ha-yellow", scopes: ["fleet", "alerts", "uptime"] }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.token).toBe("string");
    expect(String(body.token)).toMatch(/^hmcp_/);
    expect(body.hint).toBeDefined();
    // The plaintext should not appear in GET
    const listRes = await GET();
    const list = (await listRes.json()) as { tokens: Array<{ hint: string; id: string }> };
    expect(list.tokens).toHaveLength(1);
    expect(list.tokens[0]).not.toHaveProperty("token");
    expect(list.tokens[0]?.hint).toHaveLength(4);
  });

  it("POST with empty scopes is rejected with 400", async () => {
    await signInAs("admin", ids);
    const { POST } = await import("./route");
    const res = await POST(
      send("POST", "/api/v1/mcp/tokens", { name: "empty-scopes", scopes: [] }),
    );
    expect(res.status).toBe(400);
  });

  it("POST with unknown scope is rejected with 400", async () => {
    await signInAs("admin", ids);
    const { POST } = await import("./route");
    const res = await POST(
      send("POST", "/api/v1/mcp/tokens", { name: "bad-scope", scopes: ["nonexistent"] }),
    );
    expect(res.status).toBe(400);
  });

  it("DELETE revokes the token; subsequent MCP call returns 401", async () => {
    await signInAs("admin", ids);
    const { POST } = await import("./route");
    const { DELETE } = await import("./[tokenId]/route");
    const { POST: mcpPost } = await import("@/app/mcp/route");

    const createRes = await POST(
      send("POST", "/api/v1/mcp/tokens", { name: "revoke-me", scopes: ["fleet"] }),
    );
    expect(createRes.status).toBe(201);
    const { id, token } = (await createRes.json()) as { id: string; token: string };

    // Token works before revocation
    const authRes = await mcpPost(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(authRes.status).toBe(200);

    // Revoke
    const ctx = { params: Promise.resolve({ tokenId: id }) };
    const delRes = await DELETE(
      send("DELETE", `/api/v1/mcp/tokens/${id}`),
      ctx,
    );
    expect(delRes.status).toBe(200);

    // Token no longer works
    const afterRevoke = await mcpPost(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(afterRevoke.status).toBe(401);
  });

  it("operator and viewer cannot list, create, or revoke MCP tokens", async () => {
    const { GET, POST } = await import("./route");
    const { DELETE } = await import("./[tokenId]/route");
    const ctx = { params: Promise.resolve({ tokenId: "tok_000000000000000" }) };

    for (const role of ["operator", "viewer"] as const) {
      await signInAs(role, ids);
      const listRes = await GET();
      expect(listRes.status, `${role} GET`).toBe(403);
      const createRes = await POST(
        send("POST", "/api/v1/mcp/tokens", { name: "x", scopes: ["fleet"] }),
      );
      expect(createRes.status, `${role} POST`).toBe(403);
      const delRes = await DELETE(
        send("DELETE", "/api/v1/mcp/tokens/tok_000000000000000"),
        ctx,
      );
      expect(delRes.status, `${role} DELETE`).toBe(403);
    }
  });

  it("DELETE returns 404 for a token that does not exist", async () => {
    await signInAs("admin", ids);
    const { DELETE } = await import("./[tokenId]/route");
    const ctx = { params: Promise.resolve({ tokenId: "mcp_notexistingtoken" }) };
    const res = await DELETE(
      send("DELETE", "/api/v1/mcp/tokens/mcp_notexistingtoken"),
      ctx,
    );
    expect(res.status).toBe(404);
  });
});

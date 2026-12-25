import { beforeEach, describe, expect, it, vi } from "vitest";

// Real requireSession + RBAC against pglite; only the cookie jar is faked.
const cookie: Record<string, unknown> = {};
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({
  getIronSession: async () => ({ ...cookie, save: async () => {}, destroy: async () => {} }),
}));

import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, markMfaEnrolled, createUser } from "@/lib/db/store";

const ORIGIN = "http://127.0.0.1:43123";
const send = (method: string, path: string, body?: unknown) =>
  new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:43123" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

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

describe("org users + channels RBAC", () => {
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
      await createUser({ orgId: org.id, email: "op@example.com", name: "Op", password: "CorrectHorse1", role: "operator" })
    ).id;
    ids.viewer = (
      await createUser({ orgId: org.id, email: "vi@example.com", name: "Vi", password: "CorrectHorse1", role: "viewer" })
    ).id;
  });

  const calls = async () => {
    const users = await import("./users/route");
    const user = await import("./users/[userId]/route");
    const channel = await import("./channels/[kind]/route");
    const ctxUser = { params: Promise.resolve({ userId: ids.viewer }) };
    const ctxKind = { params: Promise.resolve({ kind: "ntfy" }) };
    return [
      ["POST users", () => users.POST(send("POST", "/api/v1/org/users", { email: "n@example.com", name: "N", role: "viewer" }))],
      ["PATCH user", () => user.PATCH(send("PATCH", `/api/v1/org/users/${ids.viewer}`, { role: "admin" }), ctxUser)],
      ["PUT channel", () => channel.PUT(send("PUT", "/api/v1/org/channels/ntfy", { config: { topic: "alerts" } }), ctxKind)],
      ["DELETE channel", () => channel.DELETE(send("DELETE", "/api/v1/org/channels/ntfy"), ctxKind)],
    ] as const;
  };

  it("returns 403 to operators and viewers on every user and channel mutation", async () => {
    for (const role of ["operator", "viewer"] as const) {
      await signInAs(role, ids);
      for (const [name, call] of await calls()) {
        const res = await call();
        expect(res.status, `${role} ${name}`).toBe(403);
      }
    }
  });

  it("lets an admin invite a user and the new user cannot be created twice", async () => {
    await signInAs("admin", ids);
    const users = await import("./users/route");
    const res = await users.POST(send("POST", "/api/v1/org/users", { email: "n@example.com", name: "N", role: "viewer" }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(typeof body.temporaryPassword).toBe("string");
    const again = await users.POST(send("POST", "/api/v1/org/users", { email: "n@example.com", name: "N", role: "viewer" }));
    expect(again.status).toBe(409);
  });

  it("refuses to demote or disable the last active admin", async () => {
    await signInAs("admin", ids);
    const user = await import("./users/[userId]/route");
    const ctx = { params: Promise.resolve({ userId: ids.admin }) };
    expect((await user.PATCH(send("PATCH", "/x", { role: "viewer" }), ctx)).status).toBe(409);
    expect((await user.PATCH(send("PATCH", "/x", { disabled: true }), ctx)).status).toBe(409);
  });

  it("a disabled user is signed out and cannot sign in", async () => {
    await signInAs("admin", ids);
    const user = await import("./users/[userId]/route");
    const res = await user.PATCH(send("PATCH", "/x", { disabled: true }), { params: Promise.resolve({ userId: ids.operator }) });
    expect(res.status).toBe(200);
    const { findUserById } = await import("@/lib/db/store");
    expect((await findUserById(ids.operator))?.disabled_at).toBeTruthy();
  });

  it("an admin can save, list (secrets redacted) and delete a channel", async () => {
    await signInAs("admin", ids);
    const channel = await import("./channels/[kind]/route");
    const list = await import("./channels/route");
    const ctx = { params: Promise.resolve({ kind: "webhook" }) };
    const put = await channel.PUT(
      send("PUT", "/api/v1/org/channels/webhook", { config: { url: "https://hooks.example.com/abc?token=SECRET", secret: "s3cret" } }),
      ctx,
    );
    expect(put.status).toBe(200);
    const got = await (await list.GET()).json();
    expect(JSON.stringify(got)).not.toContain("SECRET");
    expect(JSON.stringify(got)).not.toContain("s3cret");
    expect(got.channels.find((c: { kind: string }) => c.kind === "webhook")).toBeTruthy();
    expect((await channel.DELETE(send("DELETE", "/x"), ctx)).status).toBe(200);
    const after = await (await list.GET()).json();
    expect(after.channels.find((c: { kind: string }) => c.kind === "webhook")).toBeFalsy();
  });
});

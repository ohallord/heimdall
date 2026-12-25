import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests } from "@/lib/db/client";
import { resetRateLimits } from "@/lib/http-guard/rate-limit";
import { POST as registerPost } from "@/app/oauth/register/route";
import { POST as tokenPost } from "@/app/oauth/token/route";
import { POST as authorizePost } from "@/app/oauth/authorize/route";

const big = "x".repeat(64 * 1024);
const register = (body: string) =>
  registerPost(
    new Request("https://hub.test/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
const formPost = (handler: (r: Request) => Promise<Response>, path: string, body: Record<string, string>) =>
  handler(
    new Request(`https://hub.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    }),
  );

describe("oauth abuse limits", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_SESSION_SECRET = "test-session-secret";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_RATE_REGISTER;
    delete process.env.HEIMDALL_RATE_WEBHOOK;
    resetDbForTests();
    resetRateLimits();
  });

  it("refuses oversized bodies on register, token and authorize", async () => {
    const reg = await register(JSON.stringify({ redirect_uris: ["https://claude.ai/cb"], pad: big }));
    expect(reg.status).toBe(413);
    expect((await formPost(tokenPost, "/oauth/token", { pad: big })).status).toBe(413);
    expect((await formPost(authorizePost, "/oauth/authorize", { pad: big })).status).toBe(413);
  });

  it("rate limits register", async () => {
    process.env.HEIMDALL_RATE_REGISTER = "2/60";
    const body = JSON.stringify({ redirect_uris: ["https://claude.ai/cb"] });
    expect((await register(body)).status).toBe(201);
    expect((await register(body)).status).toBe(201);
    expect((await register(body)).status).toBe(429);
  });

  it("rate limits token", async () => {
    process.env.HEIMDALL_RATE_WEBHOOK = "2/60";
    const call = () => formPost(tokenPost, "/oauth/token", { grant_type: "nope" });
    expect((await call()).status).toBe(400);
    expect((await call()).status).toBe(400);
    expect((await call()).status).toBe(429);
  });
});

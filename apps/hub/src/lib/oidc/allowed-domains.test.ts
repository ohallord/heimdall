import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, findUserByEmail } from "@/lib/db/store";
import { findOrCreateOidcUser, upsertOidcProvider } from "./store";

describe("HEIMDALL_OIDC_ALLOWED_DOMAINS", () => {
  let orgId = "";
  let providerId = "";
  beforeEach(async () => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_OIDC_ALLOWED_DOMAINS;
    resetDbForTests();
    const { org } = await createOrgAndAdmin({
      orgName: "o", adminName: "a", email: "admin@example.com", password: "CorrectHorse1",
    });
    orgId = org.id;
    providerId = (await upsertOidcProvider({
      orgId, name: "idp", issuer: "https://idp.test", clientId: "c", clientSecret: "s",
    })).id;
  });
  afterEach(() => {
    delete process.env.HEIMDALL_OIDC_ALLOWED_DOMAINS;
  });

  const signIn = (email: string, emailVerified = true, sub = email) =>
    findOrCreateOidcUser({ orgId, providerId, sub, email, emailVerified, name: "n" });
  const refused = { code: "domain_not_allowed" };

  it("unset keeps auto-creation open", async () => {
    expect((await signIn("x@anywhere.test", false)).role).toBe("viewer");
  });

  it("creates only verified addresses in a listed domain", async () => {
    process.env.HEIMDALL_OIDC_ALLOWED_DOMAINS = " Example.com, corp.test ";
    await expect(signIn("x@evil.test")).rejects.toMatchObject(refused);
    await expect(signIn("x@example.com.evil.test")).rejects.toMatchObject(refused);
    await expect(signIn("y@example.com", false)).rejects.toMatchObject(refused);
    expect(await findUserByEmail("x@evil.test")).toBeNull();
    expect((await signIn("ok@CORP.test")).role).toBe("viewer");
  });

  it("applies to sign-in of an already linked account", async () => {
    await signIn("x@evil.test", true, "sub-1");
    process.env.HEIMDALL_OIDC_ALLOWED_DOMAINS = "example.com";
    await expect(signIn("x@evil.test", true, "sub-1")).rejects.toMatchObject(refused);
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests, getDb } from "@/lib/db/client";
import { createOrgAndAdmin, listNotificationPrefs, upsertNotificationPrefs } from "@/lib/db/store";

describe("org-wide delivery preferences", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    resetDbForTests();
  });

  it("do not include a disabled user's", async () => {
    const { org, user } = await createOrgAndAdmin({
      orgName: "o", adminName: "a", email: "a@example.com", password: "GoodPass12",
    });
    await upsertNotificationPrefs({ userId: user.id, orgId: org.id, quietHoursEnabled: true });
    expect((await listNotificationPrefs(org.id)).map((p) => p.user_id)).toEqual([user.id]);
    await (await getDb()).query(`UPDATE users SET disabled_at = NOW() WHERE id = $1`, [user.id]);
    expect(await listNotificationPrefs(org.id)).toEqual([]);
  });
});

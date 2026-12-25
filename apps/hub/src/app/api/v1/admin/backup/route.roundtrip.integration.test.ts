import { beforeEach, describe, expect, it, vi } from "vitest";

const session: Record<string, unknown> = { save: vi.fn(async () => {}) };
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("iron-session", () => ({ getIronSession: async () => session }));

import { createCustomAlertRule } from "@/lib/alerts/custom-rules-store";
import { customRuleView, parseChannelIds } from "@/lib/alerts/custom-rules";
import { getDb, resetDbForTests } from "@/lib/db/client";
import {
  createMcpToken,
  createOrgAndAdmin,
  ensureDefaultThresholdRule,
  findMcpTokenByHash,
  listAlertChannels,
  listAlertRules,
  listMcpTokens,
  markMfaEnrolled,
  revokeMcpToken,
  upsertAlertChannel,
} from "@/lib/db/store";
import { GET, POST } from "./route";

async function newOrg(name: string) {
  const { org, user } = await createOrgAndAdmin({
    orgName: name, adminName: "A", email: `${name}@example.com`, password: "Correct-Horse-Battery-9",
  });
  await markMfaEnrolled(user.id);
  return { orgId: org.id, userId: user.id };
}

const signIn = (o: { orgId: string; userId: string }) =>
  Object.assign(session, { isLoggedIn: true, userId: o.userId, orgId: o.orgId, role: "admin", mfaVerified: true });

/** Everything about a rule that should survive a backup; ids differ per org. */
async function rulesOf(orgId: string) {
  const channels = await listAlertChannels(orgId);
  return (await listAlertRules(orgId))
    .map((row) => {
      const { id: _id, channelIds: _ids, ...rest } = customRuleView(row);
      const channelKinds =
        parseChannelIds(row.channel_ids)?.map((id) => channels.find((c) => c.id === id)?.kind) ?? null;
      return { ...rest, channelKinds };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe("backup export -> restore round trip", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_ALLOW_PRIVATE_HOSTS;
    resetDbForTests();
  });

  it("restores exported alert rules, including custom rules, into an empty org", async () => {
    const source = await newOrg("source");
    const slack = await upsertAlertChannel({
      orgId: source.orgId, kind: "slack", config: { url: "https://8.8.8.8/hook" },
    });
    await ensureDefaultThresholdRule(source.orgId);
    const metric = { kind: "metric" as const, metric: "cpu_percent" as const, severity: "critical" as const };
    await createCustomAlertRule({
      ...metric, orgId: source.orgId, name: "CPU hot", operator: "gte", threshold: 80,
      sustainSeconds: 120, channelIds: [slack.id],
    });
    // A second rule on the same metric must not be treated as a duplicate.
    await createCustomAlertRule({ ...metric, orgId: source.orgId, name: "CPU idle", operator: "lt", threshold: 1 });
    await createCustomAlertRule({
      orgId: source.orgId, kind: "log", name: "OOM in logs", logPattern: "out of memory", severity: "warning",
    });

    signIn(source);
    const { backup } = await (await GET(new Request("http://hub.test/api/v1/admin/backup?includeSecrets=1"))).json();

    const target = await newOrg("target");
    signIn(target);
    const restore = () =>
      POST(new Request("http://hub.test/api/v1/admin/backup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backup }),
      }));

    const res = await restore();
    expect(await res.json()).toMatchObject({ restored: { rules: 4 } });
    const expected = await rulesOf(source.orgId);
    expect(await rulesOf(target.orgId)).toEqual(expected);

    // Restoring the same file again adds nothing.
    expect((await restore()).status).toBe(200);
    expect(await rulesOf(target.orgId)).toEqual(expected);
  });

  const post = (backup: unknown) =>
    POST(new Request("http://hub.test/api/v1/admin/backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backup }),
    }));

  /** Exports two tokens (one revoked), then removes them, as on a freshly rebuilt hub. */
  async function exportedTokens() {
    const source = await newOrg("source");
    const live = await createMcpToken({ orgId: source.orgId, name: "ci", scopes: "fleet,logs" });
    const dead = await createMcpToken({ orgId: source.orgId, name: "old", scopes: "fleet" });
    await revokeMcpToken(dead.row.id, source.orgId);
    signIn(source);
    const { backup } = await (await GET(new Request("http://hub.test/api/v1/admin/backup"))).json();
    await (await getDb()).query(`DELETE FROM mcp_tokens`);
    const target = await newOrg("target");
    signIn(target);
    return { backup, target, live: live.token, dead: dead.token };
  }

  it("restores MCP tokens: live ones work again, revoked ones stay revoked", async () => {
    const { backup, target, live, dead } = await exportedTokens();

    expect(await (await post(backup)).json()).toMatchObject({ restored: { mcpTokens: 2 } });
    expect(await findMcpTokenByHash(live)).toMatchObject({ org_id: target.orgId, name: "ci", scopes: "fleet,logs" });
    expect(await findMcpTokenByHash(dead)).toBeNull();

    // Restoring the same file again adds nothing.
    expect(await (await post(backup)).json()).toMatchObject({ restored: { mcpTokens: 0 } });
    expect(await listMcpTokens(target.orgId)).toHaveLength(2);
  });

  it.each([
    ["an unknown scope", { scopes: "fleet,root" }],
    ["a hash that is not SHA-256 hex", { tokenHash: "plaintext" }],
    ["no revocation state", { revokedAt: undefined }],
  ])("rejects a token with %s", async (_label, patch) => {
    const { backup, target } = await exportedTokens();
    backup.mcpTokens = [{ ...backup.mcpTokens[0], ...patch }];

    expect((await post(backup)).status).toBe(400);
    expect(await listMcpTokens(target.orgId)).toHaveLength(0);
  });
});

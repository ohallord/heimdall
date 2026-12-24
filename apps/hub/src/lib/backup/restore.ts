import { listAlertChannels, listAlertRules, upsertAlertChannel } from "@/lib/db/store";
import { ensureClusterRecord, setActiveCluster } from "@/lib/clusters/store";
import { upsertOidcProvider } from "@/lib/oidc/store";
import { upsertSecurityConnection } from "@/lib/security/store";
import { getDb } from "@/lib/db/client";
import { newId } from "@/lib/ids";
import type { BackupPayload } from "./export";
import type { AlertChannelKind } from "@/lib/db/types";

export type RestoreResult = {
  clusters: number;
  channels: number;
  rules: number;
  remotes: number;
  oidcProviders: number;
  mcpTokens: number;
};

export async function restoreOrgBackup(input: {
  orgId: string;
  backup: BackupPayload;
}): Promise<RestoreResult> {
  if (input.backup.version !== 1) {
    throw Object.assign(new Error("unsupported backup version"), { status: 400 });
  }

  let clusters = 0;
  for (const c of input.backup.clusters ?? []) {
    await ensureClusterRecord({
      orgId: input.orgId,
      clusterId: c.clusterId,
      name: c.name,
    });
    clusters += 1;
  }
  if (input.backup.settings?.activeClusterId) {
    await setActiveCluster(input.orgId, input.backup.settings.activeClusterId);
  }

  let channels = 0;
  for (const ch of input.backup.alertChannels ?? []) {
    const config = { ...ch.config };
    // Skip channels whose secrets were redacted unless they still look usable.
    if (JSON.stringify(config).includes("[redacted]")) {
      // still restore structure with placeholder disabled
      await upsertAlertChannel({
        orgId: input.orgId,
        kind: ch.kind as AlertChannelKind,
        enabled: false,
        config,
      });
    } else {
      await upsertAlertChannel({
        orgId: input.orgId,
        kind: ch.kind as AlertChannelKind,
        enabled: ch.enabled,
        config,
      });
    }
    channels += 1;
  }

  const db = await getDb();
  // Snapshots taken before inserting, so identical rules within one backup are all restored.
  const existingRules = await listAlertRules(input.orgId);
  const orgChannels = await listAlertChannels(input.orgId);
  let rules = 0;
  for (const rule of input.backup.alertRules ?? []) {
    const kind = rule.kind ?? "builtin";
    const alarm = rule.alarmThreshold ?? rule.threshold;
    const logPattern = rule.logPattern ?? null;
    // An org has one built-in rule per metric; custom rules may share a metric.
    const exists = existingRules.some((e) =>
      kind === "builtin"
        ? (e.kind ?? "builtin") === "builtin" && e.metric === rule.metric
        : e.kind === kind &&
          e.name === rule.name &&
          e.metric === rule.metric &&
          e.operator === rule.operator &&
          e.threshold === alarm &&
          (e.log_pattern ?? null) === logPattern,
    );
    if (!exists) {
      // An empty selection stays empty: widening it to every channel would send alerts somewhere new.
      const channelIds = rule.channelKinds
        ? JSON.stringify(orgChannels.filter((c) => rule.channelKinds!.includes(c.kind)).map((c) => c.id))
        : null;
      await db.query(
        `INSERT INTO alert_rules (
           id, org_id, name, metric, operator, threshold, warn_threshold, alarm_threshold, enabled,
           kind, severity, sustain_seconds, log_pattern, channel_ids
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          newId("rul"),
          input.orgId,
          rule.name,
          rule.metric,
          rule.operator,
          alarm,
          rule.warnThreshold ?? null,
          alarm,
          rule.enabled,
          kind,
          rule.severity ?? null,
          rule.sustainSeconds ?? null,
          logPattern,
          channelIds,
        ],
      );
    }
    rules += 1;
  }

  let remotes = 0;
  for (const remote of input.backup.remotes ?? []) {
    const config = { ...remote.config };
    if (config.token === "[redacted]") {
      // Keep name registry without enabling until a fresh token is supplied.
      await upsertSecurityConnection({
        orgId: input.orgId,
        kind: remote.kind as "github" | "gitlab",
        name: remote.name,
        enabled: false,
        tokenHint: remote.tokenHint ?? undefined,
        config: { ...config, token: "" },
      });
    } else {
      await upsertSecurityConnection({
        orgId: input.orgId,
        kind: remote.kind as "github" | "gitlab",
        name: remote.name,
        enabled: remote.enabled,
        tokenHint: remote.tokenHint ?? undefined,
        config,
      });
    }
    remotes += 1;
  }

  let oidcProviders = 0;
  for (const p of input.backup.oidcProviders ?? []) {
    if (!p.clientSecret || p.clientSecret === "[redacted]") continue;
    // Restored disabled: an identity provider decides who can sign in as whom, so an admin
    // re-enables it in Settings after checking the issuer.
    await upsertOidcProvider({
      orgId: input.orgId,
      name: p.name,
      issuer: p.issuer,
      clientId: p.clientId,
      clientSecret: p.clientSecret,
      scopes: p.scopes,
      enabled: false,
    });
    oidcProviders += 1;
  }

  // Phase 48: restore MCP token metadata (hash only, never plaintext).
  // Tokens restored this way cannot be used by clients (the plaintext is unknown),
  // but the rows preserve the name/scopes/status history.
  let mcpTokens = 0;
  for (const t of input.backup.mcpTokens ?? []) {
    if (!t.tokenHash || !t.name || !t.scopes) continue;
    await db.query(
      `INSERT INTO mcp_tokens (id, org_id, name, token_hash, token_hint, scopes,
         created_at, last_used_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (org_id, name) DO NOTHING`,
      [
        newId("mcp"),
        input.orgId,
        t.name,
        t.tokenHash,
        t.tokenHint,
        t.scopes,
        t.createdAt,
        t.lastUsedAt ?? null,
        t.revokedAt ?? null,
      ],
    );
    mcpTokens += 1;
  }

  return { clusters, channels, rules, remotes, oidcProviders, mcpTokens };
}

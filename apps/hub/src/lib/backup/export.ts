import { listAgentsPersistent, listAlertChannels, listAlertRules, listUsersByOrg, listMcpTokens } from "@/lib/db/store";
import { listClusters, getOrgSettings } from "@/lib/clusters/store";
import { listOidcProviders } from "@/lib/oidc/store";
import { parseChannelIds } from "@/lib/alerts/custom-rules";
import { listSecurityConnections } from "@/lib/security/store";

export type BackupPayload = {
  version: 1;
  exportedAt: string;
  orgId: string;
  includeSecrets: boolean;
  clusters: Array<{
    clusterId: string;
    name: string;
    isActive: boolean;
  }>;
  settings: { activeClusterId: string };
  users: Array<{
    email: string;
    name: string;
    role: string;
    mfaEnrolled: boolean;
    oidcSub: string | null;
  }>;
  alertChannels: Array<{
    kind: string;
    enabled: boolean;
    config: Record<string, unknown>;
  }>;
  alertRules: Array<{
    name: string;
    metric: string;
    operator: string;
    threshold: number;
    warnThreshold?: number | null;
    alarmThreshold?: number | null;
    enabled: boolean;
    kind?: "builtin" | "custom_metric" | "custom_log";
    severity?: "warning" | "critical" | null;
    sustainSeconds?: number | null;
    logPattern?: string | null;
    /** Channel selection by kind (ids differ between orgs); null = every channel. */
    channelKinds?: string[] | null;
  }>;
  remotes: Array<{
    kind: string;
    name: string;
    enabled: boolean;
    tokenHint: string | null;
    config: Record<string, unknown>;
  }>;
  oidcProviders: Array<{
    name: string;
    issuer: string;
    clientId: string;
    scopes: string;
    enabled: boolean;
    clientSecret?: string;
  }>;
  agents: Array<{
    hostname: string;
    version: string;
    clusterId: string;
  }>;
  /** Phase 48: MCP token metadata. token_hash is SHA-256; plaintext is never included. */
  mcpTokens?: Array<{
    name: string;
    tokenHash: string;
    tokenHint: string;
    scopes: string;
    createdAt: string;
    lastUsedAt: string | null;
    revokedAt: string | null;
  }>;
};

/** Keys whose values are credentials. Webhook URLs (Slack/Discord) embed their secret too. */
const SECRET_KEY = /(token|pass(word)?|secret|api[-_]?key|routing[-_]?key|user[-_]?key|auth|credential|private|^url$|webhook)/i;

/** Deep redaction: any nested key that looks like a credential becomes "[redacted]". */
export function redactConfig(
  config: Record<string, unknown>,
  includeSecrets: boolean,
): Record<string, unknown> {
  if (includeSecrets) return config;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, x]) => [
          k,
          SECRET_KEY.test(k) && x !== null && x !== "" && typeof x !== "object" && typeof x !== "boolean"
            ? "[redacted]"
            : walk(x),
        ]),
      );
    }
    return v;
  };
  return walk(config) as Record<string, unknown>;
}

export async function buildOrgBackup(input: {
  orgId: string;
  includeSecrets?: boolean;
}): Promise<BackupPayload> {
  const includeSecrets = Boolean(input.includeSecrets);
  const [clusters, settings, users, channels, rules, remotes, oidc, agents, mcpTokens] =
    await Promise.all([
      listClusters(input.orgId),
      getOrgSettings(input.orgId),
      listUsersByOrg(input.orgId),
      listAlertChannels(input.orgId),
      listAlertRules(input.orgId),
      listSecurityConnections(input.orgId),
      listOidcProviders(input.orgId),
      listAgentsPersistent(input.orgId),
      listMcpTokens(input.orgId),
    ]);

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    orgId: input.orgId,
    includeSecrets,
    clusters: clusters.map((c) => ({
      clusterId: c.cluster_id,
      name: c.name,
      isActive: Boolean(c.is_active),
    })),
    settings: { activeClusterId: settings.active_cluster_id },
    users: users.map((u) => ({
      email: u.email,
      name: u.name,
      role: u.role,
      mfaEnrolled: u.mfa_enrolled,
      oidcSub: u.oidc_sub,
    })),
    alertChannels: channels.map((c) => ({
      kind: c.kind,
      enabled: c.enabled,
      config: redactConfig(
        JSON.parse(c.config_json) as Record<string, unknown>,
        includeSecrets,
      ),
    })),
    alertRules: rules.map((r) => ({
      name: r.name,
      metric: r.metric,
      operator: r.operator,
      threshold: r.threshold,
      warnThreshold: r.warn_threshold,
      alarmThreshold: r.alarm_threshold ?? r.threshold,
      enabled: r.enabled,
      kind: r.kind ?? "builtin",
      severity: r.severity ?? null,
      sustainSeconds: r.sustain_seconds ?? null,
      logPattern: r.log_pattern ?? null,
      channelKinds:
        parseChannelIds(r.channel_ids)?.flatMap((id) => channels.find((c) => c.id === id)?.kind ?? []) ?? null,
    })),
    remotes: remotes.map((r) => ({
      kind: r.kind,
      name: r.name,
      enabled: r.enabled,
      tokenHint: r.token_hint,
      config: redactConfig(
        JSON.parse(r.config_json) as Record<string, unknown>,
        includeSecrets,
      ),
    })),
    oidcProviders: oidc.map((p) => ({
      name: p.name,
      issuer: p.issuer,
      clientId: p.client_id,
      scopes: p.scopes,
      enabled: p.enabled,
      ...(includeSecrets ? { clientSecret: p.client_secret } : {}),
    })),
    agents: agents.map((a) => ({
      hostname: a.hostname,
      version: a.version,
      clusterId: a.cluster_id,
    })),
    // Hashes only — plaintext is never included.
    mcpTokens: mcpTokens.map((t) => ({
      name: t.name,
      tokenHash: t.token_hash,
      tokenHint: t.token_hint,
      scopes: t.scopes,
      createdAt: t.created_at,
      lastUsedAt: t.last_used_at ?? null,
      revokedAt: t.revoked_at ?? null,
    })),
  };
}

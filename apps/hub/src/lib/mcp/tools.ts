import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { listAgents } from "@/lib/agents";
import { getDb } from "@/lib/db/client";
import {
  countOpenAlertsByRule,
  getOrgWithAdmins,
  getPrimaryOrg,
  getSetupState,
  listAlertEvents,
  listAlertRules,
} from "@/lib/db/store";
import type {
  AlertEventRow,
  ContainersLatestRow,
  K8sLatestRow,
  MetricLatestRow,
  Organization,
  SmartDevice,
  SmartLatestRow,
  VulnFindingRow,
} from "@/lib/db/types";
import {
  getAgentById,
  getLatestContainers,
  getLatestK8s,
  getLatestMetrics,
  getLatestSmart,
  isAgentOnline,
} from "@/lib/metrics/ingest";
import { redactSecrets } from "@/lib/logs/redact";
import { listFindings } from "@/lib/security/store";
import { searchLogEvents } from "@/lib/logs/ingest";
import { parseLogRange } from "@/lib/logs/range";
import { queryMetricHistory } from "@/lib/metrics/history";
import { querySeriesHistory } from "@/lib/metrics/series-history";
import { listUptimeChecks, toView } from "@/lib/uptime/store";
import { forecastDisk } from "@/lib/forecast/disk";
import { getTrace, listRecentTraces } from "@/lib/otel/traces";
import { listIncidents } from "@/lib/incidents/store";

/** Fleet and MCP lists stay short. Rule counts are not capped by the event page. */
export const MCP_LIST_CAP = 20;
const RULE_SUMMARY_CAP = 50;
const FINDING_COUNT_CAP = 500;

const SENSITIVE_KEY =
  /token|secret|authorization|password|credential|webhook|cookie|passwd/i;
const LOG_BODY_KEY = /^(logTail|log_body|body|line|raw_json|payload_json|config_json)$/;

const LIST_KEYS = new Set([
  "pods",
  "podProblems",
  "deployments",
  "exposedServices",
  "containers",
  "disks",
  "mounts",
  "nodesNotReady",
  "events",
  "withoutPolicy",
]);

export function redactPublic(value: unknown, depth = 0): unknown {
  if (depth > 12 || value == null) return value ?? null;
  if (Array.isArray(value)) {
    return value.slice(0, MCP_LIST_CAP).map((item) => redactPublic(item, depth + 1));
  }
  if (typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key) || LOG_BODY_KEY.test(key)) continue;
    const next = redactPublic(child, depth + 1);
    out[key] = Array.isArray(next) && LIST_KEYS.has(key) ? next.slice(0, MCP_LIST_CAP) : next;
  }
  return out;
}

function toolOk(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function toolError(error: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }],
  };
}

/**
 * Org the read-only tools report. Same choice as bootstrap registration
 * (HEIMDALL_ORG_ID, else the org that has an admin, else the oldest),
 * without creating an org. An older empty Bootstrap org must not hide the
 * fleet the wizard actually uses.
 */
async function primaryOrg(): Promise<Organization | null> {
  const pinned = process.env.HEIMDALL_ORG_ID?.trim();
  if (pinned) {
    const db = await getDb();
    const byId = await db.query<Organization>(
      `SELECT * FROM organizations WHERE id = $1 LIMIT 1`,
      [pinned],
    );
    if (byId.rows[0]) return byId.rows[0];
  }
  return (await getOrgWithAdmins()) ?? getPrimaryOrg();
}

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hostnameFromPayload(raw: string): string | null {
  return stringField(raw, "hostname");
}

export async function heimdallStatus(): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const [setup, agents, byRule] = await Promise.all([
    getSetupState(),
    listAgents(org.id),
    countOpenAlertsByRule(org.id),
  ]);
  return toolOk({
    ok: true,
    setupComplete: Boolean(setup.completed),
    agents: {
      total: agents.length,
      online: agents.filter((agent) => isAgentOnline(agent.lastSeenAt)).length,
      revoked: agents.filter((agent) => Boolean(agent.revokedAt)).length,
    },
    openAlerts: byRule.reduce((sum, row) => sum + row.count, 0),
  });
}

export async function heimdallAgents(): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const agents = await listAgents(org.id);
  return toolOk({
    ok: true,
    total: agents.length,
    agents: agents.slice(0, MCP_LIST_CAP).map((agent) => ({
      id: agent.id,
      hostname: agent.hostname,
      version: agent.version,
      lastSeenAt: agent.lastSeenAt,
      online: isAgentOnline(agent.lastSeenAt),
      revokedAt: agent.revokedAt ?? null,
    })),
  });
}

export async function heimdallAgent(args: {
  id?: string;
  hostname?: string;
}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const id = args.id?.trim() ?? "";
  const hostname = args.hostname?.trim() ?? "";
  if (!id && !hostname) return toolError("id or hostname is required");

  const agents = await listAgents(org.id);
  let match = id ? agents.find((agent) => agent.id === id) : undefined;
  if (!id && hostname) match = agents.find((agent) => agent.hostname === hostname);
  if (id && hostname && match && match.hostname !== hostname) match = undefined;
  if (!match) return toolError("agent not found");

  const row = await getAgentById(match.id);
  if (!row || row.org_id !== org.id) return toolError("agent not found");

  const [metrics, containers, k8s, smart] = await Promise.all([
    getLatestMetrics(row.id),
    getLatestContainers(row.id),
    getLatestK8s(row.id),
    getLatestSmart(row.id),
  ]);

  return toolOk(
    redactPublic({
      ok: true,
      agent: {
        id: match.id,
        hostname: match.hostname,
        version: match.version,
        lastSeenAt: match.lastSeenAt,
        online: isAgentOnline(match.lastSeenAt),
        revokedAt: match.revokedAt ?? null,
      },
      metrics: shapeMetrics(metrics),
      containers: shapeContainers(containers),
      kubernetes: shapeK8s(k8s),
      smart: shapeSmart(smart),
    }),
  );
}

function shapeMetrics(row: MetricLatestRow | null): unknown {
  if (!row) return null;
  return {
    collectedAt: new Date(row.collected_at).toISOString(),
    cpuPercent: row.cpu_percent,
    memPercent: row.mem_percent,
    memUsedBytes: row.mem_used_bytes,
    memTotalBytes: row.mem_total_bytes,
    disks: parseJson(row.disks_json) ?? [],
    mounts: parseJson(row.mounts_json) ?? [],
  };
}

function shapeContainers(row: ContainersLatestRow | null): unknown {
  if (!row) return null;
  return {
    runtime: row.runtime,
    collectedAt: new Date(row.collected_at).toISOString(),
    containers: parseJson(row.containers_json) ?? [],
  };
}

function shapeK8s(row: K8sLatestRow | null): unknown {
  if (!row) return null;
  return {
    clusterId: row.cluster_id,
    collectedAt: new Date(row.collected_at).toISOString(),
    summary: parseJson(row.summary_json),
  };
}

function shapeSmart(row: SmartLatestRow | null): unknown {
  if (!row) return null;
  const devices = parseJson(row.data_json) as SmartDevice[] | null;
  if (!Array.isArray(devices)) return null;
  return {
    collectedAt: new Date(row.collected_at).toISOString(),
    devices: devices.slice(0, MCP_LIST_CAP).map((d) => ({
      device: d.device,
      model: d.model ?? null,
      passed: d.passed ?? null,
      tempC: d.tempC ?? null,
      powerOnHours: d.powerOnHours ?? null,
      wearPct: d.wearPct ?? null,
    })),
  };
}

export async function heimdallAlerts(args: {
  rule?: string;
  host?: string;
  offset?: number;
} = {}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const rule = args.rule?.trim() || undefined;
  const host = args.host?.trim() || undefined;
  const offset = Number.isFinite(args.offset)
    ? Math.max(0, Math.floor(args.offset ?? 0))
    : 0;
  const [events, rules, byRule] = await Promise.all([
    listAlertEvents(org.id, {
      status: "open",
      limit: MCP_LIST_CAP,
      offset,
      rule,
      host,
    }),
    listAlertRules(org.id),
    countOpenAlertsByRule(org.id),
  ]);
  const names = new Map(rules.map((row) => [row.id, row.name]));
  const summary = byRule.slice(0, RULE_SUMMARY_CAP);
  return toolOk({
    ok: true,
    open: byRule.reduce((sum, row) => sum + row.count, 0),
    byRule: summary,
    ...(byRule.length > summary.length ? { byRuleTruncated: true } : {}),
    alerts: events.map((event) => shapeAlert(event, names)),
  });
}

function shapeAlert(event: AlertEventRow, names: Map<string, string>) {
  const rule =
    (event.rule_id && names.get(event.rule_id)) || event.rule_id || "unknown";
  return {
    rule,
    host: hostnameFromPayload(event.payload_json),
    source: stringField(event.payload_json, "source"),
    state: event.status,
    severity: event.severity,
    time: new Date(event.created_at).toISOString(),
    message: redactSecrets(event.message).slice(0, 300),
  };
}

function stringField(raw: string, key: string): string | null {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object") return null;
  const value = (parsed as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : null;
}

export async function heimdallFindings(): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const [findings, agents] = await Promise.all([
    listFindings(org.id, { limit: FINDING_COUNT_CAP }),
    listAgents(org.id),
  ]);
  const hosts = new Map(agents.map((agent) => [agent.id, agent.hostname]));
  const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  for (const finding of findings) {
    const severity = finding.severity.toLowerCase();
    if (severity === "critical" || severity === "high" || severity === "medium" || severity === "low") {
      counts[severity] += 1;
    } else {
      counts.unknown += 1;
    }
  }
  return toolOk({
    ok: true,
    counts,
    findings: findings.slice(0, MCP_LIST_CAP).map((finding) => shapeFinding(finding, hosts)),
  });
}

function shapeFinding(finding: VulnFindingRow, hosts: Map<string, string>) {
  return {
    id: finding.id,
    title: finding.title,
    severity: finding.severity,
    host: finding.agent_id ? (hosts.get(finding.agent_id) ?? null) : null,
  };
}

/** Tool handlers never throw a stack into the client. */
export async function guardTool(
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await fn();
  } catch {
    return toolError("heimdall data unavailable");
  }
}

// ---------------------------------------------------------------------------
// Phase 42 tools
// ---------------------------------------------------------------------------

const LOG_RANGE_SHORT: Record<string, number> = {
  "1h": 3_600_000,
  "6h": 6 * 3_600_000,
  "24h": 24 * 3_600_000,
};

function logRangeSince(range?: string): Date | null {
  if (range && LOG_RANGE_SHORT[range] !== undefined) {
    return new Date(Date.now() - LOG_RANGE_SHORT[range]);
  }
  return parseLogRange(range).since;
}

export async function heimdallLogs(args: {
  q?: string;
  hostname?: string;
  agentId?: string;
  ruleId?: string;
  matchesOnly?: boolean;
  range?: string;
  limit?: number;
} = {}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");

  let agentId = args.agentId?.trim() || undefined;

  // Resolve hostname → agentId when only hostname is given
  if (!agentId && args.hostname?.trim()) {
    const hostname = args.hostname.trim();
    const agents = await listAgents(org.id);
    const match = agents.find((a) => a.hostname === hostname);
    if (!match) return toolError("agent not found");
    agentId = match.id;
  }

  const limit = Math.min(50, Math.max(1, Math.floor(args.limit ?? 20)));
  const since = logRangeSince(args.range);

  // Build an agentId→hostname map for the output
  const agents = await listAgents(org.id);
  const hostMap = new Map(agents.map((a) => [a.id, a.hostname]));

  const events = await searchLogEvents({
    orgId: org.id,
    q: args.q,
    ruleId: args.ruleId,
    agentId,
    matchesOnly: args.matchesOnly,
    limit,
    since,
  });

  return toolOk({
    ok: true,
    events: events.slice(0, MCP_LIST_CAP).map((e) => ({
      time: new Date(e.observed_at).toISOString(),
      host: e.agent_id ? (hostMap.get(e.agent_id) ?? null) : null,
      source: e.source,
      severity: e.severity ?? null,
      matches: e.matches.map((m) => m.ruleName || m.ruleId),
      // Always redact before truncating — ingest already redacts, but be defensive
      line: redactSecrets(e.line).slice(0, 300),
    })),
  });
}

const METRIC_RANGE_MS: Record<string, number> = {
  "1h": 3_600_000,
  "6h": 6 * 3_600_000,
  "24h": 24 * 3_600_000,
  "7d": 7 * 24 * 3_600_000,
  "30d": 30 * 24 * 3_600_000,
};

function metricRangeDates(range?: string): { from: Date; to: Date } {
  const ms = METRIC_RANGE_MS[range ?? "24h"] ?? METRIC_RANGE_MS["24h"];
  const to = new Date();
  const from = new Date(to.getTime() - ms);
  return { from, to };
}

function strideDownsample<T>(pts: T[], maxPts: number): T[] {
  if (pts.length <= maxPts) return pts;
  const stride = Math.ceil(pts.length / maxPts);
  return pts.filter((_, i) => i % stride === 0);
}

export async function heimdallMetricHistory(args: {
  id?: string;
  hostname?: string;
  metric?: string;
  series?: string;
  mount?: string;
  range?: string;
} = {}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");

  const id = args.id?.trim() ?? "";
  const hostname = args.hostname?.trim() ?? "";
  if (!id && !hostname) return toolError("id or hostname is required");

  const agents = await listAgents(org.id);
  let matchAgent = id ? agents.find((a) => a.id === id) : undefined;
  if (!id && hostname) matchAgent = agents.find((a) => a.hostname === hostname);
  if (!matchAgent) return toolError("agent not found");

  const { from, to } = metricRangeDates(args.range);

  if (args.series?.trim()) {
    const result = await querySeriesHistory({
      orgId: org.id,
      agentId: matchAgent.id,
      series: args.series.trim(),
      from,
      to,
    });
    if ("error" in result) return toolError(result.error);
    const pts = strideDownsample(result.points, 200).map((p) => ({
      t: p.t,
      v: Math.round(p.v * 1000) / 1000,
    }));
    return toolOk({
      ok: true,
      agent: { id: matchAgent.id, hostname: matchAgent.hostname },
      series: result.series,
      points: pts,
    });
  }

  const metricArg = args.metric?.trim();
  const metric =
    metricArg === "cpu" || metricArg === "memory" || metricArg === "disk"
      ? metricArg
      : "cpu";

  const result = await queryMetricHistory({
    orgId: org.id,
    agentId: matchAgent.id,
    metric,
    from,
    to,
    mount: args.mount?.trim() || undefined,
  });
  if ("error" in result) return toolError(result.error);

  const pts = strideDownsample(result.points, 200).map((p) => ({
    t: p.t,
    v: Math.round(p.v * 1000) / 1000,
  }));
  return toolOk({
    ok: true,
    agent: { id: matchAgent.id, hostname: matchAgent.hostname },
    metric: result.metric,
    ...(result.mount ? { mount: result.mount } : {}),
    points: pts,
  });
}

export async function heimdallUptime(): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const rows = await listUptimeChecks(org.id);
  const views = rows.map(toView);

  const summary = {
    total: views.length,
    up: views.filter((v) => v.lastStatus === "up").length,
    down: views.filter((v) => v.lastStatus === "down").length,
    disabled: views.filter((v) => !v.enabled).length,
  };

  const checks = views.slice(0, MCP_LIST_CAP).map((v) => ({
    name: v.name,
    kind: v.kind,
    // Heartbeat checks have an empty target (no path/token to leak).
    // Other kinds: truncate to 120 chars.
    target: v.target.slice(0, 120),
    enabled: v.enabled,
    lastStatus: v.lastStatus,
    lastLatencyMs: v.lastLatencyMs,
    lastError: v.lastError ? v.lastError.slice(0, 200) : null,
    lastRunAt: v.lastRunAt,
    consecutiveFailures: v.consecutiveFailures,
  }));

  return toolOk({ ok: true, summary, checks });
}

export async function heimdallForecast(args: { days?: number } = {}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");
  const days = args.days != null ? Math.min(90, Math.max(7, Math.round(args.days))) : undefined;
  const mounts = await forecastDisk(org.id, { days });
  return toolOk({
    ok: true,
    mounts: redactPublic(mounts.slice(0, MCP_LIST_CAP)),
  });
}

export async function heimdallIncidents(args: {
  status?: string;
  hours?: number;
  limit?: number;
  includeTimeline?: boolean;
} = {}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");

  const rawStatus = args.status?.trim() ?? "all";
  const status =
    rawStatus === "open" || rawStatus === "resolved" ? rawStatus : "all";
  const hours = args.hours != null
    ? Math.min(720, Math.max(1, Math.round(args.hours)))
    : 168;
  const limit = args.limit != null
    ? Math.min(50, Math.max(1, Math.round(args.limit)))
    : 20;
  const includeTimeline = args.includeTimeline !== false;

  const incidents = await listIncidents(org.id, { status, hours, limit, includeTimeline });

  return toolOk({
    ok: true,
    total: incidents.length,
    incidents: incidents.map((inc) => ({
      id: inc.id,
      status: inc.status,
      severity: inc.severity,
      entityKind: inc.entityKind,
      entityId: inc.entityId,
      entityLabel: inc.entityLabel,
      alertCount: inc.alertCount,
      startedAt: inc.startedAt,
      endedAt: inc.endedAt,
      ...(includeTimeline ? { timeline: inc.timeline.slice(0, 50) } : {}),
    })),
  });
}

export async function heimdallTraces(args: {
  service?: string;
  traceId?: string;
  limit?: number;
} = {}): Promise<CallToolResult> {
  const org = await primaryOrg();
  if (!org) return toolError("no primary org");

  const limit = Math.min(20, Math.max(1, Math.floor(args.limit ?? 20)));

  if (args.traceId?.trim()) {
    const spans = await getTrace(org.id, args.traceId.trim());
    if (spans.length === 0) return toolError("trace not found");

    const capped = spans.slice(0, 50);
    const services = [...new Set(capped.map((s) => s.service_name))];
    const startMs = Math.min(...capped.map((s) => new Date(s.start_at).getTime()));
    const roots = capped.filter((s) => !s.parent_span_id);
    const rootOp = roots[0]?.name ?? capped[0]?.name ?? "";
    const totalDurationMs = Math.max(
      ...capped.map((s) => new Date(s.start_at).getTime() + s.duration_ms),
    ) - startMs;

    return toolOk({
      ok: true,
      trace: {
        traceId: args.traceId.trim(),
        spanCount: spans.length,
        services,
        rootOperation: rootOp,
        totalDurationMs: Math.round(totalDurationMs * 1000) / 1000,
        spans: capped.map((s) => ({
          service: s.service_name,
          operation: s.name,
          startOffsetMs: Math.round((new Date(s.start_at).getTime() - startMs) * 1000) / 1000,
          durationMs: Math.round(s.duration_ms * 1000) / 1000,
          status: s.status_code,
          // Run attributes through redactPublic to strip any sensitive keys
          ...(Object.keys(redactPublic(s.attributes) as Record<string, unknown>).length
            ? { attrs: redactPublic(s.attributes) }
            : {}),
        })),
      },
    });
  }

  // List recent traces
  const traces = await listRecentTraces(org.id, {
    service: args.service?.trim() || undefined,
    limit,
  });

  return toolOk({
    ok: true,
    traces: traces.map((t) => ({
      traceId: t.trace_id,
      service: t.root_service,
      operation: t.root_name,
      durationMs: Math.round(t.duration_ms * 1000) / 1000,
      spanCount: t.span_count,
      time: t.started_at,
    })),
  });
}

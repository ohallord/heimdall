import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  guardTool,
  heimdallAgent,
  heimdallAgents,
  heimdallAlerts,
  heimdallFindings,
  heimdallForecast,
  heimdallIncidents,
  heimdallLogs,
  heimdallMetricHistory,
  heimdallStatus,
  heimdallTraces,
  heimdallUptime,
} from "./tools";
import { type McpScope, toolAllowed } from "./scopes";

export const HEIMDALL_MCP_TOOLS = [
  "heimdall_status",
  "heimdall_agents",
  "heimdall_agent",
  "heimdall_alerts",
  "heimdall_findings",
  "heimdall_incidents",
  "heimdall_logs",
  "heimdall_metric_history",
  "heimdall_uptime",
  "heimdall_forecast",
  "heimdall_traces",
] as const;

const INSTRUCTIONS =
  "These tools only report Heimdall state. There is no write tool. Do not mute, dismiss, enroll, revoke, or change anything.";

const SCOPED_INSTRUCTIONS = (scopes: McpScope[]) =>
  `${INSTRUCTIONS} This token is restricted to: ${scopes.join(", ")}.`;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Fresh server per request. Stateless: no session store. */
export function createHeimdallMcpServer(scopes?: McpScope[] | null): McpServer {
  const instructions =
    scopes && scopes.length > 0 ? SCOPED_INSTRUCTIONS(scopes) : INSTRUCTIONS;

  const server = new McpServer(
    { name: "heimdall", version: "0.1.1" },
    { instructions },
  );

  const allow = (name: string) => toolAllowed(name, scopes);

  if (allow("heimdall_status")) {
    server.registerTool(
      "heimdall_status",
      {
        description:
          "Read-only hub status: health-style ok, whether setup is done, agent counts (total, online, revoked), and the open-alert count. Online means last seen within 45 seconds. Does not change state.",
        annotations: READ_ONLY,
      },
      async () => guardTool(() => heimdallStatus()),
    );
  }

  if (allow("heimdall_agents")) {
    server.registerTool(
      "heimdall_agents",
      {
        description:
          "Read-only list of agents for the primary org (capped). Fields: id, hostname, version, lastSeenAt, online, revokedAt. Online means last seen within 45 seconds. Does not change state.",
        annotations: READ_ONLY,
      },
      async () => guardTool(() => heimdallAgents()),
    );
  }

  if (allow("heimdall_agent")) {
    server.registerTool(
      "heimdall_agent",
      {
        description:
          "Read-only detail for one agent by id or hostname: latest CPU, memory, and disks, containers, and the Kubernetes snapshot. Does not change state.",
        inputSchema: {
          id: z.string().optional().describe("Agent id"),
          hostname: z.string().optional().describe("Agent hostname"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallAgent(args)),
    );
  }

  if (allow("heimdall_alerts")) {
    server.registerTool(
      "heimdall_alerts",
      {
        description:
          "Read-only open alert events for the org with an admin (or HEIMDALL_ORG_ID, else the oldest org). Returns open counts by rule plus a page of events: rule, host, source, state, severity, time, and a short message. Optional rule and host are case-insensitive substrings; offset skips matches. There is no mute or dismiss.",
        inputSchema: {
          rule: z
            .string()
            .optional()
            .describe('Case-insensitive substring of the rule name, for example "Failed SSH password"'),
          host: z.string().optional().describe("Case-insensitive substring of the host name"),
          offset: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe("How many matching alerts to skip"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallAlerts(args)),
    );
  }

  if (allow("heimdall_findings")) {
    server.registerTool(
      "heimdall_findings",
      {
        description:
          "Read-only open finding counts by severity, critical and high counts by usage (running, on_demand, not_in_use, not_checked), plus a short list (id, title, severity, usage, host). Does not change state.",
        annotations: READ_ONLY,
      },
      async () => guardTool(() => heimdallFindings()),
    );
  }

  if (allow("heimdall_incidents")) {
    server.registerTool(
      "heimdall_incidents",
      {
        description:
          "Read-only grouped incident list derived from alert_events. Incidents cluster alerts for the same entity (host, service, check, or org) separated by less than 30 minutes of quiet time. Returns status, severity, entity, alert count, start/end times, and an optional chronological timeline including alert events, vuln findings, and log matches. Does not change state.",
        inputSchema: {
          status: z
            .enum(["open", "resolved", "all"])
            .optional()
            .describe('Filter by incident status: "open", "resolved", or "all" (default "all")'),
          hours: z
            .number()
            .int()
            .min(1)
            .max(720)
            .optional()
            .describe("Lookback window in hours (1–720, default 168)"),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe("Max incidents to return (1–50, default 20)"),
          includeTimeline: z
            .boolean()
            .optional()
            .describe("Include chronological timeline per incident (default true)"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallIncidents(args)),
    );
  }

  if (allow("heimdall_logs")) {
    server.registerTool(
      "heimdall_logs",
      {
        description:
          "Read-only log event search (capped 20 events). Filter by free-text query, hostname, agentId, ruleId, matchesOnly (rule-matched events only), and range (1h|6h|24h|7d). Lines are secret-redacted and truncated to 300 chars. Does not change state.",
        inputSchema: {
          q: z.string().optional().describe("Free-text substring search"),
          hostname: z.string().optional().describe("Filter by agent hostname"),
          agentId: z.string().optional().describe("Filter by agent id"),
          ruleId: z.string().optional().describe("Filter by matched rule id"),
          matchesOnly: z.boolean().optional().describe("Only events that matched a rule"),
          range: z.string().optional().describe("Time range: 1h, 6h, 24h, 7d (default 7d)"),
          limit: z.number().int().min(1).max(50).optional().describe("Max events (cap 50, default 20)"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallLogs(args)),
    );
  }

  if (allow("heimdall_metric_history")) {
    server.registerTool(
      "heimdall_metric_history",
      {
        description:
          "Read-only metric or series history for one agent (capped 200 points). Specify agent by id or hostname. metric: cpu (default), memory, disk. Or series: a named series like net_rx:enp3s0 or gpu_util:<uuid>. range: 1h|6h|24h (default)|7d|30d. Does not change state.",
        inputSchema: {
          id: z.string().optional().describe("Agent id"),
          hostname: z.string().optional().describe("Agent hostname"),
          metric: z.string().optional().describe("cpu, memory, or disk"),
          series: z.string().optional().describe("Named series, e.g. net_rx:enp3s0"),
          mount: z.string().optional().describe("Mount point for disk metric, default /"),
          range: z.string().optional().describe("Time range: 1h, 6h, 24h, 7d, 30d"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallMetricHistory(args)),
    );
  }

  if (allow("heimdall_uptime")) {
    server.registerTool(
      "heimdall_uptime",
      {
        description:
          "Read-only uptime check summary and status list (capped 20). Fields: name, kind, target, enabled, lastStatus, lastLatencyMs, lastError, lastRunAt, consecutiveFailures. Heartbeat tokens and paths are stripped. Does not change state.",
        annotations: READ_ONLY,
      },
      async () => guardTool(() => heimdallUptime()),
    );
  }

  if (allow("heimdall_forecast")) {
    server.registerTool(
      "heimdall_forecast",
      {
        description:
          "Read-only disk-fill forecast per mount, soonest-first (capped 20). days: forecast horizon 7–90 (default 90). Fields include agentId, hostname, mount, currentPct, slopePerDay, daysTo90/95/100, confidence, basis. Does not change state.",
        inputSchema: {
          days: z
            .number()
            .int()
            .min(7)
            .max(90)
            .optional()
            .describe("Forecast horizon in days (7–90, default 90)"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallForecast(args)),
    );
  }

  if (allow("heimdall_traces")) {
    server.registerTool(
      "heimdall_traces",
      {
        description:
          "Read-only trace listing or single-trace summary (capped 20 traces or 50 spans). If traceId is given, returns span summary for that trace (error when not found). Otherwise lists recent traces with optional service filter. Span attributes are secret-redacted. Does not change state.",
        inputSchema: {
          service: z.string().optional().describe("Filter by service name"),
          traceId: z.string().optional().describe("Return detail for this trace id"),
          limit: z.number().int().min(1).max(20).optional().describe("Max traces (default 20)"),
        },
        annotations: READ_ONLY,
      },
      async (args) => guardTool(() => heimdallTraces(args)),
    );
  }

  return server;
}

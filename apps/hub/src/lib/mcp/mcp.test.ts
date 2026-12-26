import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerAgent } from "@/lib/agents";
import { getDb, resetDbForTests } from "@/lib/db/client";
import { createOrgAndAdmin, insertAlertEvent, registerAgentPersistent } from "@/lib/db/store";
import { newId } from "@/lib/ids";
import { ingestAgentMetrics } from "@/lib/metrics/ingest";
import { ingestAgentLogs } from "@/lib/logs/ingest";
import { mkOrgAgent, addAgentSample } from "@/lib/rollups/test-helpers";
import { createUptimeCheck } from "@/lib/uptime/store";
import type { ContainerMetric, K8sPodMetric } from "@/lib/db/types";
import { POST } from "@/app/mcp/route";
import { wwwAuthenticate } from "./oauth";
import { authorizeMcpRequest } from "./auth";
import { createHeimdallMcpServer, HEIMDALL_MCP_TOOLS } from "./server";
import type { McpScope } from "./scopes";

const SENSITIVE_KEY = /token|secret|authorization/i;

function collectKeys(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, found);
    return found;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      found.push(key);
      collectKeys(child, found);
    }
  }
  return found;
}

async function withClient<T>(
  fn: (client: Client) => Promise<T>,
  scopes?: McpScope[] | null,
): Promise<T> {
  const server = createHeimdallMcpServer(scopes);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "heimdall-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function mcpRequest(url: string, headers: Record<string, string>, body?: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("heimdall mcp", () => {
  beforeEach(() => {
    process.env.HEIMDALL_DB_DRIVER = "pglite";
    process.env.HEIMDALL_BOOTSTRAP_TOKEN = "test-token";
    delete process.env.DATABASE_URL;
    delete process.env.HEIMDALL_MCP_TOKEN;
    delete process.env.HEIMDALL_MCP_ALLOWED_HOSTS;
    delete process.env.HEIMDALL_ORG_ID;
    resetDbForTests();
  });

  it("registers exactly the eleven read-only tools (unscoped)", async () => {
    const names = await withClient(async (client) => {
      const listed = await client.listTools();
      return listed.tools.map((tool) => tool.name);
    });
    expect(names).toEqual([...HEIMDALL_MCP_TOOLS]);
    expect(names).toHaveLength(11);
  });

  it("scoped server (logs only) lists exactly heimdall_logs", async () => {
    const names = await withClient(async (client) => {
      const listed = await client.listTools();
      return listed.tools.map((tool) => tool.name);
    }, ["logs"]);
    expect(names).toEqual(["heimdall_logs"]);
  });

  it("scoped server (fleet only) lists exactly the 3 fleet tools", async () => {
    const names = await withClient(async (client) => {
      const listed = await client.listTools();
      return listed.tools.map((tool) => tool.name);
    }, ["fleet"]);
    expect(names).toEqual(["heimdall_status", "heimdall_agents", "heimdall_agent"]);
  });

  it("scoped server (alerts only) lists heimdall_alerts, heimdall_findings, heimdall_incidents", async () => {
    const names = await withClient(async (client) => {
      const listed = await client.listTools();
      return listed.tools.map((tool) => tool.name);
    }, ["alerts"]);
    expect(names).toEqual(["heimdall_alerts", "heimdall_findings", "heimdall_incidents"]);
  });

  it("agent tool result has no token, secret, or authorization field", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    const registered = await registerAgent({
      token: "test-token",
      hostname: "edge-01",
      version: "0.1.0",
    });
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;

    const ingested = await ingestAgentMetrics({
      agentId: registered.agent.id,
      cpuPercent: 12,
      memPercent: 34,
      containerRuntime: "docker",
      containers: [
        {
          id: "c1",
          name: "web",
          image: "img",
          state: "running",
          status: "up",
          restartCount: 0,
          token: "leak-token-value",
          secret: "leak-secret-value",
          authorization: "Bearer leak",
        } as ContainerMetric,
      ],
      kubernetes: {
        enabled: true,
        clusterId: "default",
        apiServerReachable: true,
        nodesTotal: 1,
        nodesReady: 1,
        podsPending: 0,
        podsCrashLoop: 0,
        deploymentsTotal: 0,
        deploymentsUnhealthy: 0,
        pods: [
          {
            namespace: "default",
            name: "web",
            phase: "Running",
            ready: "1/1",
            restarts: 0,
            healthy: true,
            logTail: "secret log body should not leak",
            token: "pod-token",
          } as K8sPodMetric,
        ],
      },
    });
    expect(ingested.ok).toBe(true);

    const result = await withClient((client) =>
      client.callTool({
        name: "heimdall_agent",
        arguments: { hostname: "edge-01" },
      }),
    );
    const text = result.content?.find((part) => part.type === "text")?.text ?? "";
    const payload = JSON.parse(text) as { ok?: boolean; metrics?: { cpuPercent?: number } };
    expect(payload.ok).toBe(true);
    expect(Number(payload.metrics?.cpuPercent)).toBe(12);
    expect(collectKeys(payload).filter((key) => SENSITIVE_KEY.test(key))).toEqual([]);
    expect(text).not.toContain("leak-token-value");
    expect(text).not.toContain("leak-secret-value");
    expect(text).not.toContain("Bearer leak");
    expect(text).not.toContain("pod-token");
    expect(text).not.toContain("secret log body should not leak");
    vi.unstubAllGlobals();
  });

  it("bearer check: unset token rejects a non-local host; wrong bearer is 401; correct bearer passes", async () => {
    const unset = await authorizeMcpRequest(new Request("http://hub.example/mcp"));
    expect(unset.ok).toBe(false);
    if (!unset.ok) {
      expect(unset.response.status).toBe(401);
      expect(unset.response.headers.get("WWW-Authenticate")).toBe(
        wwwAuthenticate(new Request("http://hub.example/mcp")),
      );
    }

    const cookieOnly = await POST(
      mcpRequest("http://hub.example/mcp", { cookie: "heimdall_session=not-a-bearer" }),
    );
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.headers.get("WWW-Authenticate")).toBe(
      wwwAuthenticate(mcpRequest("http://hub.example/mcp", {})),
    );

    process.env.HEIMDALL_MCP_TOKEN = "correct-token-value";
    const wrong = await POST(
      mcpRequest("http://127.0.0.1/mcp", { authorization: "Bearer wrong" }),
    );
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("WWW-Authenticate")).toBe(
      wwwAuthenticate(mcpRequest("http://127.0.0.1/mcp", {})),
    );

    const right = await POST(
      mcpRequest("http://127.0.0.1/mcp", { authorization: "Bearer correct-token-value" }, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      }),
    );
    expect(right.status).not.toBe(401);
    expect(right.status).toBe(200);
    const body = (await right.json()) as { result?: { serverInfo?: { name?: string } } };
    expect(body.result?.serverInfo?.name).toBe("heimdall");

    process.env.HEIMDALL_MCP_ALLOWED_HOSTS = "hub.lan";
    const deniedHost = await authorizeMcpRequest(
      new Request("http://evil.example/mcp", {
        headers: { authorization: "Bearer correct-token-value" },
      }),
    );
    expect(deniedHost.ok).toBe(false);
    const allowedHost = await authorizeMcpRequest(
      new Request("http://hub.lan:43123/mcp", {
        headers: { authorization: "Bearer correct-token-value" },
      }),
    );
    expect(allowedHost.ok).toBe(true);
    const localStill = await authorizeMcpRequest(
      new Request("http://127.0.0.1/mcp", {
        headers: { authorization: "Bearer correct-token-value" },
      }),
    );
    expect(localStill.ok).toBe(true);

    process.env.HEIMDALL_MCP_ALLOWED_HOSTS = "";
    const anyHost = await authorizeMcpRequest(
      new Request("http://evil.example/mcp", {
        headers: { authorization: "Bearer correct-token-value" },
      }),
    );
    expect(anyHost.ok).toBe(true);
  });

  it("reports the org with an admin, and can filter past a newer flood", async () => {
    const { org: ops } = await createOrgAndAdmin({
      orgName: "Heimdall Ops",
      adminName: "Dan",
      email: "dan@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    const staleId = newId("org");
    await db.query(`INSERT INTO organizations (id, name) VALUES ($1, $2)`, [
      staleId,
      "Bootstrap",
    ]);
    await db.query(
      `UPDATE organizations SET created_at = NOW() - INTERVAL '2 days' WHERE id = $1`,
      [staleId],
    );
    const staleRule = await insertRule(staleId, "K8s API unreachable", "k8s_apiserver_unreachable");
    await insertAlertEvent({
      id: newId("evt"),
      orgId: staleId,
      ruleId: staleRule,
      severity: "warning",
      message: "k8s_apiserver_unreachable gte 1 (observed 1)",
      payload: { hostname: "compose-agent-01" },
    });

    const sshRule = await insertRule(ops.id, "Log: Failed SSH password", "log_match:ssh_failed_password");
    const k8sRule = await insertRule(ops.id, "K8s API unreachable", "k8s_apiserver_unreachable");
    const sshMessage = "Failed password for root from 203.0.113.50 port 22 ssh2";
    const leaked = `${sshMessage} hdt_abcdefghijklmnopqrstuvwxyz`;
    await insertAlertEvent({
      id: newId("evt"),
      orgId: ops.id,
      ruleId: sshRule,
      severity: "warning",
      message: leaked,
      payload: { hostname: "edge-01", source: "sshd.service" },
    });
    for (let i = 0; i < 21; i += 1) {
      await insertAlertEvent({
        id: newId("evt"),
        orgId: ops.id,
        ruleId: k8sRule,
        severity: "warning",
        message: "k8s_apiserver_unreachable gte 1 (observed 1)",
        payload: { hostname: "compose-agent-01" },
      });
    }

    // Inserts can share a timestamp; make the SSH alert unambiguously the oldest.
    await db.query(`UPDATE alert_events SET created_at = NOW() - INTERVAL '1 hour' WHERE rule_id = $1`, [sshRule]);

    const page = await alertPayload({});
    expect(page.open).toBe(22);
    expect(page.alerts).toHaveLength(20);
    expect(page.alerts.every((alert) => alert.rule === "K8s API unreachable")).toBe(true);
    expect(page.byRule).toEqual([
      { rule: "K8s API unreachable", count: 21 },
      { rule: "Log: Failed SSH password", count: 1 },
    ]);

    const ssh = await alertPayload({ rule: "Failed SSH", host: "edge-01" });
    expect(ssh.alerts).toHaveLength(1);
    expect(ssh.alerts[0]?.host).toBe("edge-01");
    expect(ssh.alerts[0]?.source).toBe("sshd.service");
    expect(ssh.alerts[0]?.message).toContain("203.0.113.50");
    expect(ssh.alerts[0]?.message).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(ssh.alerts[0]?.message).toContain("hdt_[REDACTED]");

    process.env.HEIMDALL_ORG_ID = staleId;
    const pinned = await alertPayload({ rule: "K8s" });
    expect(pinned.open).toBe(1);
    expect(pinned.alerts[0]?.host).toBe("compose-agent-01");
  });

  // ---------------------------------------------------------------------------
  // Phase 42: new tool tests
  // ---------------------------------------------------------------------------

  it("heimdall_logs: returns redacted lines; q and hostname filters work", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    await createOrgAndAdmin({
      orgName: "LogOrg",
      adminName: "Admin",
      email: "logs42@example.com",
      password: "CorrectHorse1",
    });
    const reg = await registerAgentPersistent({
      token: "test-token",
      hostname: "log-host-01",
      version: "0.5.0",
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    await ingestAgentLogs({
      agentId: reg.agent.id,
      lines: [
        { source: "/var/log/auth.log", line: "Failed password for root from 10.0.0.1 port 22 ssh2" },
        { source: "/var/log/syslog", line: `Normal message with secret hdt_abcdef1234567890abcdef1234567890ab` },
      ],
    });

    // All events (no filter)
    const all = await withClient((client) =>
      client.callTool({ name: "heimdall_logs", arguments: {} }),
    );
    const allResult = JSON.parse(
      (all.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; events: Array<{ host: string; line: string }> };
    expect(allResult.ok).toBe(true);
    expect(allResult.events.length).toBeGreaterThanOrEqual(2);

    // Secret token must be redacted
    const lines = allResult.events.map((e) => e.line);
    expect(lines.some((l) => l.includes("abcdef1234567890"))).toBe(false);
    expect(lines.some((l) => l.includes("[REDACTED]"))).toBe(true);

    // q filter
    const qResult = await withClient((client) =>
      client.callTool({ name: "heimdall_logs", arguments: { q: "Failed password" } }),
    );
    const qParsed = JSON.parse(
      (qResult.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; events: Array<{ host: string; line: string }> };
    expect(qParsed.ok).toBe(true);
    expect(qParsed.events.length).toBeGreaterThanOrEqual(1);
    expect(qParsed.events[0]?.line).toContain("Failed password");

    // hostname filter: existing host
    const hostResult = await withClient((client) =>
      client.callTool({ name: "heimdall_logs", arguments: { hostname: "log-host-01" } }),
    );
    const hostParsed = JSON.parse(
      (hostResult.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; events: Array<{ host: string }> };
    expect(hostParsed.ok).toBe(true);
    expect(hostParsed.events.every((e) => e.host === "log-host-01")).toBe(true);

    // hostname filter: unknown host → toolError
    const noHost = await withClient((client) =>
      client.callTool({ name: "heimdall_logs", arguments: { hostname: "nonexistent-host" } }),
    );
    const noHostParsed = JSON.parse(
      (noHost.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok?: boolean; error?: string };
    expect(noHostParsed.ok).toBe(false);

    vi.unstubAllGlobals();
  });

  it("heimdall_metric_history: returns ≤200 points for cpu; unknown agent → error", async () => {
    const { orgId, agentId } = await mkOrgAgent("mh1");
    const now = Date.now();
    // Seed ~24h of samples (one per 10 min = 144 samples)
    for (let i = 0; i < 144; i++) {
      await addAgentSample(orgId, agentId, new Date(now - i * 600_000), { cpu: 20 + (i % 30) });
    }

    const result = await withClient((client) =>
      client.callTool({ name: "heimdall_metric_history", arguments: { hostname: `host-mh1`, range: "24h" } }),
    );
    const parsed = JSON.parse(
      (result.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; metric: string; points: Array<{ t: string; v: number }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.metric).toBe("cpu");
    expect(parsed.points.length).toBeGreaterThan(0);
    expect(parsed.points.length).toBeLessThanOrEqual(200);

    // Unknown agent
    const bad = await withClient((client) =>
      client.callTool({ name: "heimdall_metric_history", arguments: { hostname: "unknown-agent-xyz" } }),
    );
    const badParsed = JSON.parse(
      (bad.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok?: boolean; error?: string };
    expect(badParsed.ok).toBe(false);
  });

  it("heimdall_uptime: heartbeat check output has no token or heartbeatPath", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "UptimeOrg",
      adminName: "Admin",
      email: "uptime42@example.com",
      password: "CorrectHorse1",
    });
    await createUptimeCheck(org.id, {
      name: "My heartbeat",
      kind: "heartbeat",
      target: "",
    });
    await createUptimeCheck(org.id, {
      name: "My http",
      kind: "http",
      target: "https://example.com",
    });

    const result = await withClient((client) =>
      client.callTool({ name: "heimdall_uptime", arguments: {} }),
    );
    const text =
      (result.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "";
    const parsed = JSON.parse(text) as {
      ok: boolean;
      summary: { total: number; up: number; down: number; disabled: number };
      checks: Array<{ name: string; kind: string; target: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.total).toBe(2);

    // No token-looking strings anywhere in the output
    expect(text).not.toMatch(/hdb_[A-Za-z0-9]{40}/);
    // heartbeat check target is empty
    const hb = parsed.checks.find((c) => c.kind === "heartbeat");
    expect(hb).toBeDefined();
    expect(hb?.target).toBe("");
  });

  it("heimdall_forecast: returns ok:true with mounts array (empty-DB case)", async () => {
    // With no samples, forecastDisk returns []; tool still returns ok:true.
    await createOrgAndAdmin({
      orgName: "ForecastOrg",
      adminName: "Admin",
      email: "forecast42@example.com",
      password: "CorrectHorse1",
    });
    const result = await withClient((client) =>
      client.callTool({ name: "heimdall_forecast", arguments: {} }),
    );
    const parsed = JSON.parse(
      (result.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; mounts: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.mounts)).toBe(true);
  });

  it("heimdall_traces: empty DB → traces:[]; unknown traceId → error (no throw)", async () => {
    await createOrgAndAdmin({
      orgName: "TracesOrg",
      adminName: "Admin",
      email: "traces42@example.com",
      password: "CorrectHorse1",
    });

    // Empty DB → traces:[]
    const listResult = await withClient((client) =>
      client.callTool({ name: "heimdall_traces", arguments: {} }),
    );
    const listParsed = JSON.parse(
      (listResult.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; traces: unknown[] };
    expect(listParsed.ok).toBe(true);
    expect(listParsed.traces).toEqual([]);

    // Unknown traceId → error result, not throw
    const errResult = await withClient((client) =>
      client.callTool({ name: "heimdall_traces", arguments: { traceId: "aabbccddeeff00112233445566778899" } }),
    );
    const errParsed = JSON.parse(
      (errResult.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok?: boolean; error?: string };
    expect(errParsed.ok).toBe(false);
    expect(errParsed.error).toContain("trace not found");
  });

  it("heimdall_incidents: empty DB → incidents:[]; non-empty → returns grouped incidents", async () => {
    const { org } = await createOrgAndAdmin({
      orgName: "IncidentsOrg",
      adminName: "Admin",
      email: "incidents46@example.com",
      password: "CorrectHorse1",
    });
    const db = await getDb();
    const agentId = `agt_${Date.now()}`;
    await db.query(
      `INSERT INTO agents (id, org_id, hostname, version) VALUES ($1, $2, 'inc-host-01', 'test')`,
      [agentId, org.id],
    );

    // Empty DB → empty list
    const emptyResult = await withClient((client) =>
      client.callTool({ name: "heimdall_incidents", arguments: { includeTimeline: false } }),
    );
    const emptyParsed = JSON.parse(
      (emptyResult.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; total: number; incidents: unknown[] };
    expect(emptyParsed.ok).toBe(true);
    expect(emptyParsed.incidents).toHaveLength(0);

    // Insert one open alert
    await db.query(
      `INSERT INTO alert_events (id, org_id, severity, message, payload_json, fingerprint, status)
       VALUES ($1, $2, 'warning', 'test incident', $3, NULL, 'open')`,
      [newId("evt"), org.id, JSON.stringify({ agentId })],
    );

    const result = await withClient((client) =>
      client.callTool({ name: "heimdall_incidents", arguments: { status: "open", includeTimeline: false } }),
    );
    const parsed = JSON.parse(
      (result.content as Array<{ type: string; text: string }>).find((p) => p.type === "text")?.text ?? "{}",
    ) as { ok: boolean; total: number; incidents: Array<{ id: string; status: string; severity: string; entityKind: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.incidents).toHaveLength(1);
    expect(parsed.incidents[0]?.status).toBe("open");
    expect(parsed.incidents[0]?.severity).toBe("warning");
    expect(parsed.incidents[0]?.entityKind).toBe("host");
  });

  it("HEIMDALL_MCP_TOKEN_SCOPES=logs,metrics: bearer auth gives scopes [logs, metrics]", async () => {
    process.env.HEIMDALL_MCP_TOKEN = "my-static-token";
    process.env.HEIMDALL_MCP_TOKEN_SCOPES = "logs,metrics";
    const result = await authorizeMcpRequest(
      new Request("http://127.0.0.1/mcp", {
        headers: { authorization: "Bearer my-static-token" },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.scopes).toEqual(["logs", "metrics"]);
    }
    delete process.env.HEIMDALL_MCP_TOKEN_SCOPES;
  });

  it("localhost without a token is 401", async () => {
    delete process.env.HEIMDALL_MCP_TOKEN;
    const result = await authorizeMcpRequest(
      new Request("http://localhost/mcp", { headers: { host: "localhost" } }),
    );
    expect(result.ok).toBe(false);
  });
});

async function insertRule(orgId: string, name: string, metric: string): Promise<string> {
  const db = await getDb();
  const id = newId("rul");
  await db.query(
    `INSERT INTO alert_rules (
       id, org_id, name, metric, operator, threshold, enabled
     ) VALUES ($1, $2, $3, $4, 'gte', 1, TRUE)`,
    [id, orgId, name, metric],
  );
  return id;
}

async function alertPayload(args: {
  rule?: string;
  host?: string;
  offset?: number;
}): Promise<{
  open: number;
  byRule: Array<{ rule: string; count: number }>;
  alerts: Array<{
    rule: string;
    host: string | null;
    source: string | null;
    message: string;
  }>;
}> {
  const result = await withClient((client) =>
    client.callTool({ name: "heimdall_alerts", arguments: args }),
  );
  const text = result.content?.find((part) => part.type === "text")?.text ?? "";
  return JSON.parse(text) as {
    open: number;
    byRule: Array<{ rule: string; count: number }>;
    alerts: Array<{
      rule: string;
      host: string | null;
      source: string | null;
      message: string;
    }>;
  };
}

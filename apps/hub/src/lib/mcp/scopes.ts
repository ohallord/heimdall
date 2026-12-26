/**
 * MCP scope groups (single source of truth).
 *
 * Each group maps to the tool names it covers.  A null scope list means
 * "all tools" (unscoped / full-access token).
 */
export const SCOPE_GROUPS = {
  fleet: ["heimdall_status", "heimdall_agents", "heimdall_agent"],
  alerts: ["heimdall_alerts", "heimdall_findings", "heimdall_incidents"],
  logs: ["heimdall_logs"],
  metrics: ["heimdall_metric_history"],
  uptime: ["heimdall_uptime"],
  forecast: ["heimdall_forecast"],
  traces: ["heimdall_traces"],
} as const;

export type McpScope = keyof typeof SCOPE_GROUPS;

const SCOPE_NAMES = new Set<string>(Object.keys(SCOPE_GROUPS));

const IDENTITY_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

function validScope(s: string): s is McpScope {
  return SCOPE_NAMES.has(s);
}

/**
 * Parse a comma-separated list of scope group names (e.g. the
 * `HEIMDALL_MCP_TOKEN_SCOPES` env var).  Unknown names are ignored.
 * Empty / unset → null (all tools allowed).
 * Only unknown names (a typo) → [] (no tools).
 */
export function parseScopes(raw?: string | null): McpScope[] | null {
  if (!raw?.trim()) return null;
  const scopes = raw
    .split(",")
    .map((s) => s.trim())
    .filter(validScope);
  return scopes;
}

/**
 * Parse the OAuth `scope` request parameter.  Accepts:
 *   - "mcp"              → null (all tools)
 *   - "mcp:logs"        → ["logs"]
 *   - "logs"            → ["logs"]  (bare group name)
 *   - space- or comma-separated combinations
 * Empty / unset → null (all tools).  Only unknown names → [] (no tools).
 */
export function scopesFromOAuthScopeParam(raw?: string | null): McpScope[] | null {
  if (!raw?.trim()) return null;
  // Standard OIDC scope names say nothing about which tools a client may use.
  const parts = raw.split(/[\s,]+/).filter((part) => part && !IDENTITY_SCOPES.has(part));
  if (parts.length === 0) return null;
  // "mcp" alone means unrestricted
  if (parts.includes("mcp")) return null;
  const scopes: McpScope[] = [];
  for (const part of parts) {
    const name = part.startsWith("mcp:") ? part.slice(4) : part;
    if (validScope(name) && !scopes.includes(name)) scopes.push(name);
  }
  return scopes;
}

/** Returns true when the tool is allowed by the given scope list (null = all). */
export function toolAllowed(toolName: string, scopes: McpScope[] | null | undefined): boolean {
  if (!scopes) return true;
  return scopes.some((scope) => (SCOPE_GROUPS[scope] as readonly string[]).includes(toolName));
}

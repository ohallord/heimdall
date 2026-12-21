import { safeEqual } from "@/lib/http-guard/compare";
import { findMcpTokenByHash, touchMcpTokenLastUsed } from "@/lib/db/store";
import { accessTokenOk, accessTokenScopes, wwwAuthenticate } from "@/lib/mcp/oauth";
import { type McpScope, parseScopes } from "@/lib/mcp/scopes";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export type McpAuthResult =
  | { ok: true; scopes: McpScope[] | null }
  | { ok: false; response: Response };

/** Hostname from a Host header or an allowlist entry (`localhost:43123`, `[::1]:43123`). */
export function hostnameFromHost(value: string): string {
  const raw = value.trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 1 ? raw.slice(1, end) : raw;
  }
  // Bare IPv6 has more than one colon and no brackets.
  if ((raw.match(/:/g) ?? []).length > 1) return raw;
  const colon = raw.lastIndexOf(":");
  if (colon > 0 && /^\d+$/.test(raw.slice(colon + 1))) return raw.slice(0, colon);
  return raw;
}

function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname);
}

/** Prefer the Host header (what the hub actually received). Fall back to the URL. */
function requestHostname(request: Request): string {
  const header = request.headers.get("host") ?? request.headers.get("Host");
  if (header) return hostnameFromHost(header);
  try {
    return hostnameFromHost(new URL(request.url).host);
  } catch {
    return "";
  }
}

function presentedBearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? "";
}

function allowedHosts(env: NodeJS.ProcessEnv): Set<string> | null {
  const raw = (env.HEIMDALL_MCP_ALLOWED_HOSTS ?? "").trim();
  if (!raw) return null;
  const allowed = new Set<string>();
  for (const part of raw.split(",")) {
    const host = hostnameFromHost(part);
    if (host) allowed.add(host);
  }
  for (const local of LOCAL_HOSTS) allowed.add(local);
  return allowed;
}

/**
 * Bearer check for `/mcp`. Dashboard session cookies are ignored.
 *
 * Auth order:
 * 1. Host allowlist (`HEIMDALL_MCP_ALLOWED_HOSTS`) — always enforced when set.
 * 2. Bearer starts with `hmcp_`: DB lookup; not found or revoked → 401; scopes from row.
 *    `last_used_at` touched at most once per minute.  Works from non-local hosts even
 *    when `HEIMDALL_MCP_TOKEN` is unset.
 * 3. OAuth access token (stateless, 1 h).
 * 4. Static bearer (`HEIMDALL_MCP_TOKEN`), scopes from `HEIMDALL_MCP_TOKEN_SCOPES`.
 * 5. No bearer + no static token: localhost only, null scopes (all tools).
 */
export async function authorizeMcpRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpAuthResult> {
  const hostname = requestHostname(request);

  // Step 1: host allowlist (always applied when set).
  const allow = allowedHosts(env);
  if (allow && !allow.has(hostname)) {
    return { ok: false, response: unauthorized(request) };
  }

  const presented = presentedBearer(request);

  // Step 2: named MCP token (hmcp_ prefix).
  if (presented.startsWith("hmcp_")) {
    const row = await findMcpTokenByHash(presented);
    if (!row) return { ok: false, response: unauthorized(request) };
    // Fire-and-forget touch (throttled inside the function).
    void touchMcpTokenLastUsed(row.id);
    return { ok: true, scopes: parseScopes(row.scopes) };
  }

  // Step 3: OAuth access token.
  if (presented && accessTokenOk(presented)) {
    return { ok: true, scopes: accessTokenScopes(presented) };
  }

  // Step 4: static bearer token.
  const expected = (env.HEIMDALL_MCP_TOKEN ?? "").trim();
  if (expected) {
    if (!presented || !safeEqual(presented, expected)) {
      return { ok: false, response: unauthorized(request) };
    }
    return { ok: true, scopes: parseScopes(env.HEIMDALL_MCP_TOKEN_SCOPES) };
  }

  // Step 5: no token configured — localhost only, all scopes.
  if (!isLocalHost(hostname)) {
    return { ok: false, response: unauthorized(request) };
  }
  return { ok: true, scopes: null };
}

export function unauthorized(request: Request): Response {
  return new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "WWW-Authenticate": wwwAuthenticate(request),
      "cache-control": "no-store",
    },
  });
}

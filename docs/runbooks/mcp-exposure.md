---
title: Expose the read-only Heimdall Monitoring MCP endpoint
description: "Expose the read-only Heimdall MCP endpoint: available tools, named, static and OAuth tokens, tool scopes and a Cloudflare tunnel setup."
---

# Runbook: expose the read-only MCP endpoint

The hub serves a read-only MCP endpoint at `/mcp` (streamable HTTP, one JSON-RPC call per POST). It reports fleet state for `HEIMDALL_ORG_ID` when that org exists, otherwise the org that has an admin, otherwise the oldest org. It cannot mute, dismiss, enroll, or change anything. Dashboard session cookies do not authorize it.

## Available tools (11)

| Tool | Scope group | What it returns |
|------|-------------|----------------|
| `heimdall_status` | `fleet` | Hub health, setup state, agent counts, open alert count |
| `heimdall_agents` | `fleet` | Agent list (id, hostname, version, lastSeenAt, online) |
| `heimdall_agent` | `fleet` | One agent's latest metrics, containers, and k8s snapshot |
| `heimdall_alerts` | `alerts` | Open alert counts by rule + event page (rule/host/offset filters) |
| `heimdall_findings` | `alerts` | Security finding counts + short list |
| `heimdall_incidents` | `alerts` | Grouped incidents with timeline |
| `heimdall_logs` | `logs` | Log event search: q, hostname, agentId, ruleId, matchesOnly, range, limit. Lines are secret-redacted. |
| `heimdall_metric_history` | `metrics` | CPU/memory/disk or named-series history (≤200 points). Args: id/hostname, metric, series, mount, range (1h/6h/24h/7d/30d). |
| `heimdall_uptime` | `uptime` | Uptime check summary + status list. Heartbeat tokens/paths stripped. |
| `heimdall_forecast` | `forecast` | Disk-fill forecast per mount (soonest 95% first). Args: days (7–90). |
| `heimdall_traces` | `traces` | Recent trace listing or single-trace span summary (traceId). Attrs redacted. |

The LAN keeps using the hub URL for the dashboard, agents, and `/api/v1`. This runbook publishes `/mcp` plus the OAuth routes Grok uses (`/oauth/` and `/.well-known/oauth-`). Tool results leave your network and are sent to the model connected to that endpoint. Grok does not send the static bearer. It opens `/oauth/authorize` in the browser. Sign in with the hub email, password, and authenticator code when MFA is enrolled.

Run `scripts/expose-mcp.py` by hand, not from CI.

## Credential options (Phase 48)

There are three ways to authenticate `/mcp`:

### 1. Named per-client tokens (recommended for new clients)

Go to **Settings → MCP tokens** (admin only) and click **Create token**. Enter a name (e.g. `home-assistant-yellow`) and select scopes. The token is shown once (`hmcp_…`). Give it to the client.

Named tokens can be revoked individually. They work from any host (subject to `HEIMDALL_MCP_ALLOWED_HOSTS`) even when `HEIMDALL_MCP_TOKEN` is unset. Each token's `last_used_at` is updated at most once per minute.

### 2. Static environment token (existing clients)

Generate a shared bearer and set it on the hub. Do not commit it.

```bash
openssl rand -hex 32
```

- Helm: `hub.env.HEIMDALL_MCP_TOKEN` (stored in the chart Secret as `mcp-token`, empty by default so an upgrade does not invent one) or `hub.mcp.existingSecret`. Also set `hub.env.HEIMDALL_MCP_ALLOWED_HOSTS`. Helm `--set-string` splits on commas, so put the allowlist in a values file or escape the commas (`hub.lan\,mcp.example.com`).
- Compose / `.env`: `HEIMDALL_MCP_TOKEN` and `HEIMDALL_MCP_ALLOWED_HOSTS`.

### 3. OAuth tokens (Grok, Claude)

See the OAuth section below. OAuth tokens end when the user is disabled, deleted or signs out; the client then authorizes again. Tokens issued before Phase 52 are refused, so existing clients authorize once after that upgrade. The consent page names the host that receives the sign-in code.

### Restricting a token to specific tool groups (Phase 42)

Set `HEIMDALL_MCP_TOKEN_SCOPES` to a comma-separated list of scope group names. Empty (default) = all 11 tools.

```bash
# Static bearer restricted to logs and metrics only
HEIMDALL_MCP_TOKEN_SCOPES=logs,metrics
```

Scope groups: `fleet`, `alerts`, `logs`, `metrics`, `uptime`, `forecast`, `traces`.

**OAuth tokens** carry scopes via the `scope` authorization request parameter:
- `scope=mcp` → all tools (same as unscoped)
- `scope=mcp:logs` → only `heimdall_logs`
- `scope=mcp:logs mcp:metrics` → logs and metric-history tools only
- Bare group name also works: `scope=logs`

The hub advertises these in `/.well-known/oauth-protected-resource` and the authorization server metadata.

`/mcp` always needs a bearer token (named, OAuth or static), from any Host including `localhost`. Without one the answer is `401` with `WWW-Authenticate: Bearer realm="heimdall"`.

A wrong bearer is the same `401`. `HEIMDALL_MCP_ALLOWED_HOSTS` (comma-separated) is the Host allowlist and should list the LAN host the hub sees and the public host. Localhost is always included. If the allowlist is empty, any Host is accepted and the bearer is the guard.

## Dry run

```bash
python3 scripts/expose-mcp.py
```

That prints the owner steps and the tunnel ingress. It does not call Cloudflare.

The public name must be a hostname in a Cloudflare zone you control. The script's placeholder is `heimdall-mcp.example`, not a real domain. Override it:

```bash
HEIMDALL_MCP_HOSTNAME=mcp.example.com python3 scripts/expose-mcp.py
```

`HEIMDALL_MCP_ORIGIN` is where cloudflared reaches the hub (default `http://127.0.0.1:43123`).

## Ingress

The tunnel named `heimdall-mcp` allows `^/mcp`, `^/oauth/`, and `^/.well-known/oauth-`. Every other path, including `/api/v1`, `/dashboard`, and `/health`, is `http_status:404`. After this list changes, run `--apply` again so the live tunnel picks it up.

## Apply

To apply, export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (do not put them in the repo) and run:

```bash
python3 scripts/expose-mcp.py --apply
```

It creates or reuses the tunnel, writes the ingress, points a proxied CNAME at `<tunnel-id>.cfargotunnel.com`, and starts pinned `cloudflare/cloudflared:2026.10.7` (not `latest`). The tunnel token is passed to the container by the environment and is not printed.

There is no Cloudflare Access policy and no Worker in this path.

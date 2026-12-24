#!/usr/bin/env python3
"""Publish only Heimdall's read-only MCP endpoint through a Cloudflare Tunnel.

Default (no --apply) prints the owner steps and the tunnel ingress. It does
not call Cloudflare. CI must not run this script. The owner runs it.

--apply needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. It creates or
reuses a remotely managed tunnel named heimdall-mcp, writes ingress that
allows only ^/mcp, ^/oauth/, and ^/.well-known/oauth-, points a proxied CNAME at <tunnel-id>.cfargotunnel.com,
and starts a pinned cloudflare/cloudflared container. Do not run --apply
from CI, and do not commit the token it uses.

The public hostname must be a name in a Cloudflare zone the token can edit.
The placeholder heimdall-mcp.example is not a real domain. Override it with
HEIMDALL_MCP_HOSTNAME. The hub origin cloudflared dials is HEIMDALL_MCP_ORIGIN
(default http://127.0.0.1:43123).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

TUNNEL_NAME = "heimdall-mcp"
# Grok discovers OAuth from /mcp and then calls the authorize and token routes.
PUBLIC_PATHS = ("^/mcp", "^/oauth/", r"^/\.well-known/oauth-")
PUBLIC_PATH_RES = tuple(re.compile(path) for path in PUBLIC_PATHS)
DEFAULT_HOSTNAME = "heimdall-mcp.example"
DEFAULT_ORIGIN = "http://127.0.0.1:43123"
# Dated tag. Never "latest".
CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.10.7"
API = "https://api.cloudflare.com/client/v4"
BLOCKED_EXAMPLES = ("/api/v1", "/dashboard", "/health")


def hostname() -> str:
    return os.environ.get("HEIMDALL_MCP_HOSTNAME", DEFAULT_HOSTNAME).strip() or DEFAULT_HOSTNAME


def origin() -> str:
    return os.environ.get("HEIMDALL_MCP_ORIGIN", DEFAULT_ORIGIN).strip() or DEFAULT_ORIGIN


def ingress_rules(public_host: str, service_origin: str) -> list[dict[str, str]]:
    """Public ingress allows /mcp and the OAuth routes Grok needs. Every other path is 404."""
    return [
        *[
            {"hostname": public_host, "path": path, "service": service_origin}
            for path in PUBLIC_PATHS
        ],
        {"hostname": public_host, "service": "http_status:404"},
        {"service": "http_status:404"},
    ]


def path_allowed(path: str) -> bool:
    return any(pattern.search(path) for pattern in PUBLIC_PATH_RES)


def owner_steps(public_host: str, service_origin: str) -> str:
    rules = ingress_rules(public_host, service_origin)
    return "\n".join(
        [
            "Heimdall MCP exposure (dry run — Cloudflare is not contacted)",
            "",
            "The LAN keeps using the hub URL for the dashboard, agents, and the API.",
            "Only /mcp and the OAuth routes (/oauth/ and /.well-known/oauth-) are published.",
            "/api/v1, /dashboard, and /health stay on the LAN",
            "and are http_status:404 on the public name.",
            "",
            "Tool results leave the homelab and go to whichever model is connected",
            "to this MCP endpoint. There is no write tool.",
            "",
            "The owner runs this script. CI must not.",
            "",
            f"Public hostname: {public_host}",
            "That name must be a hostname in a Cloudflare zone this account can edit.",
            f"Placeholder default is {DEFAULT_HOSTNAME}; override with HEIMDALL_MCP_HOSTNAME.",
            f"Tunnel origin (where cloudflared reaches the hub): {service_origin}",
            f"Pinned cloudflared image (not latest): {CLOUDFLARED_IMAGE}",
            "",
            "Before --apply:",
            "  1. Generate a token: openssl rand -hex 32",
            "  2. Set HEIMDALL_MCP_TOKEN on the hub (Helm: hub.env.HEIMDALL_MCP_TOKEN",
            "     or hub.mcp.existingSecret; Compose: the same env var). Empty stays",
            "     localhost-only. Do not commit the token.",
            "  3. Set HEIMDALL_MCP_ALLOWED_HOSTS to the LAN Host the hub sees and the",
            "     public hostname (comma-separated). Localhost is always allowed.",
            "     Leave it empty only if the bearer alone should accept any Host.",
            "",
            "Ingress:",
            json.dumps(rules, indent=2),
            "",
            "Re-run with --apply when CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID",
            "are set in the environment. This dry run does not do that.",
        ]
    )


def _ci_refused() -> bool:
    return os.environ.get("CI", "").lower() in {"1", "true", "yes"} or bool(
        os.environ.get("GITHUB_ACTIONS")
    )


def _cf(method: str, path: str, token: str, body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        API + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            payload = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        raise SystemExit(f"Cloudflare {method} {path} failed: HTTP {exc.code} {detail}") from exc
    if not payload.get("success", True):
        raise SystemExit(f"Cloudflare {method} {path} failed: {payload.get('errors')}")
    return payload


def _zone_id(token: str, public_host: str) -> str:
    labels = public_host.split(".")
    for i in range(len(labels) - 1):
        name = ".".join(labels[i:])
        payload = _cf(token=token, method="GET", path=f"/zones?name={name}")
        result = payload.get("result") or []
        if result:
            return str(result[0]["id"])
    raise SystemExit(
        f"{public_host} is not in a Cloudflare zone this token can see. "
        "Set HEIMDALL_MCP_HOSTNAME to a hostname in your zone."
    )


def _tunnel_id(token: str, account: str) -> str:
    listed = _cf(
        token=token,
        method="GET",
        path=f"/accounts/{account}/cfd_tunnel?name={TUNNEL_NAME}&is_deleted=false",
    )
    for item in listed.get("result") or []:
        if item.get("name") == TUNNEL_NAME:
            return str(item["id"])
    created = _cf(
        token=token,
        method="POST",
        path=f"/accounts/{account}/cfd_tunnel",
        body={"name": TUNNEL_NAME, "config_src": "cloudflare"},
    )
    return str(created["result"]["id"])


def _upsert_cname(token: str, zone: str, public_host: str, tunnel_id: str) -> None:
    target = f"{tunnel_id}.cfargotunnel.com"
    existing = _cf(
        token=token,
        method="GET",
        path=f"/zones/{zone}/dns_records?type=CNAME&name={public_host}",
    )
    body = {"type": "CNAME", "name": public_host, "content": target, "proxied": True}
    records = existing.get("result") or []
    if records:
        _cf(
            token=token,
            method="PUT",
            path=f"/zones/{zone}/dns_records/{records[0]['id']}",
            body=body,
        )
        return
    _cf(token=token, method="POST", path=f"/zones/{zone}/dns_records", body=body)


def _start_cloudflared(tunnel_token: str) -> None:
    name = "heimdall-mcp-cloudflared"
    # A second --apply must replace the running tunnel. docker rm -f exits 1 when it is absent.
    subprocess.run(["docker", "rm", "-f", name], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    cmd = [
        "docker",
        "run",
        "-d",
        "--name",
        name,
        "--restart",
        "unless-stopped",
        "--network",
        "host",
        "-e",
        "TUNNEL_TOKEN",
        CLOUDFLARED_IMAGE,
        "tunnel",
        "--no-autoupdate",
        "run",
    ]
    # Token is passed by the environment, not argv, and is not printed.
    env = os.environ.copy()
    env["TUNNEL_TOKEN"] = tunnel_token
    subprocess.run(cmd, check=True, env=env)


def apply(token: str, account: str, public_host: str, service_origin: str) -> int:
    tunnel_id = _tunnel_id(token, account)
    _cf(
        token=token,
        method="PUT",
        path=f"/accounts/{account}/cfd_tunnel/{tunnel_id}/configurations",
        body={"config": {"ingress": ingress_rules(public_host, service_origin)}},
    )
    zone = _zone_id(token, public_host)
    _upsert_cname(token, zone, public_host, tunnel_id)
    issued = _cf(
        token=token,
        method="GET",
        path=f"/accounts/{account}/cfd_tunnel/{tunnel_id}/token",
    )
    tunnel_token = str(issued.get("result") or "")
    if not tunnel_token:
        raise SystemExit("Cloudflare did not return a tunnel token")
    print(f"tunnel {TUNNEL_NAME} id {tunnel_id}")
    print(f"proxied CNAME {public_host} -> {tunnel_id}.cfargotunnel.com")
    print(f"starting {CLOUDFLARED_IMAGE} (token not printed)")
    _start_cloudflared(tunnel_token)
    return 0


def self_test() -> int:
    rules = ingress_rules(DEFAULT_HOSTNAME, DEFAULT_ORIGIN)
    allowed = [rule["path"] for rule in rules if "path" in rule]
    if allowed != list(PUBLIC_PATHS):
        print(f"allowed paths {allowed}", file=sys.stderr)
        return 1
    if any(rule.get("service") != "http_status:404" for rule in rules if "path" not in rule):
        print("unmatched ingress is not 404", file=sys.stderr)
        return 1
    for public in ("/mcp", "/oauth/register", "/.well-known/oauth-protected-resource"):
        if path_allowed(public) is not True:
            print(f"{public} must be public", file=sys.stderr)
            return 1
    for blocked in BLOCKED_EXAMPLES:
        if path_allowed(blocked):
            print(f"{blocked} must not be public", file=sys.stderr)
            return 1
    if CLOUDFLARED_IMAGE.endswith(":latest"):
        return 1
    text = owner_steps(DEFAULT_HOSTNAME, DEFAULT_ORIGIN)
    for needle in (DEFAULT_HOSTNAME, "CI must not", "HEIMDALL_MCP_ALLOWED_HOSTS", "^/oauth/"):
        if needle not in text:
            print(f"owner steps missing {needle}", file=sys.stderr)
            return 1
    saved = os.environ.get("CI")
    os.environ["CI"] = "true"
    try:
        refused = main([])
    finally:
        if saved is None:
            os.environ.pop("CI", None)
        else:
            os.environ["CI"] = saved
    if refused != 2:
        print("CI invocation was not refused", file=sys.stderr)
        return 1
    print("ok")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args == ["--self-test"]:
        return self_test()
    if _ci_refused():
        print("refusing: CI must not run scripts/expose-mcp.py", file=sys.stderr)
        return 2
    public_host = hostname()
    service_origin = origin()
    if not args:
        print(owner_steps(public_host, service_origin))
        return 0
    if args != ["--apply"]:
        print("usage: scripts/expose-mcp.py [--apply|--self-test]", file=sys.stderr)
        return 2
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    if not token or not account:
        print(
            "--apply needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID",
            file=sys.stderr,
        )
        return 2
    return apply(token, account, public_host, service_origin)


if __name__ == "__main__":
    raise SystemExit(main())

---
title: Heimdall Monitoring security model, secrets, and trust
description: "Heimdall security model: assets, trust boundaries, credentials, authentication, secrets at rest, SSRF protection and known limitations."
---

# Security model

This document describes how Heimdall is designed to be secure. For the formal review, findings and their dispositions, see [security-review.md](../security-review.md).

## Assets

1. **Control of the console**: admin sessions can change alerting, SSO and agent trust.
2. **Credentials Heimdall holds**: SMTP passwords, Slack, Discord, Twilio, ntfy, Pushover, Telegram, PagerDuty and webhook secrets, GitHub and GitLab tokens, OIDC client secrets, TOTP seeds.
3. **Agent identities**: a forged agent can inject false metrics or hide real ones.
4. **Collected data**: logs (which may contain sensitive lines), findings, and the topology of your estate.

## Trust boundaries

```
 Browser ──(session cookie, CSRF origin check)──┐
 Agents  ──(per-agent hda_ secret)──────────────┤
 OTel / UniFi / Falco ──(hdo_/hdu_/hdr_ token)──┼──► Hub ──► Postgres (secrets sealed with HEIMDALL_SECRET_KEY)
 IdP ◄──(OIDC + PKCE, JWKS verify)──────────────┤
 Webhooks / SCM APIs ◄──(safeFetch SSRF guard)──┘
```

Read-only MCP (`/mcp`) accepts `hmcp_`, OAuth or static bearer tokens. Unauthenticated endpoints: health, setup status, installer and downloads, `/status`, and uptime heartbeat URLs.

## Credentials

| Credential | Format | Stored as | Rotation |
| --- | --- | --- | --- |
| User password | — | bcrypt | (no self-service change yet) |
| Recovery codes | — | hash, single use | Re-enroll MFA |
| TOTP seed | — | `enc:v1:` AES-256-GCM | Re-enroll (requires verified MFA) |
| Session | iron-session sealed cookie | client side | Change `HEIMDALL_SESSION_SECRET` (logs everyone out) |
| Enrollment token | `hdt_…` | SHA-256 + hint | TTL, max uses, replace, revoke |
| Bootstrap token | env or `hdb_…` | env, or SHA-256 in `hub_bootstrap` | Rotate or disable in UI |
| Agent secret | `hda_…` | SHA-256 (hub), file 0600 (agent) | Revoke / Re-enroll |
| Integration tokens | `hdo_` `hdu_` `hdr_` | SHA-256, one per kind per org | Rotate in UI (old one dies immediately) |
| MCP token | `hmcp_…` | SHA-256 + hint | Revoke in UI |
| Uptime heartbeat token | in URL | SHA-256 | Delete and recreate the check |
| Channel, SCM, OIDC secrets | — | `enc:v1:` AES-256-GCM | Re-enter in UI |

Every token comparison hashes both sides with SHA-256 and compares in constant time (`safeEqual`). Plaintext tokens are shown exactly once.

## Authentication and authorization

- **Users.** bcrypt passwords. Login runs a dummy bcrypt compare for unknown emails, so response timing does not reveal which accounts exist. MFA uses TOTP, WebAuthn passkeys (assertion at login via `auth/mfa/webauthn/authenticate/{options,verify}`), or single-use recovery codes. Disabled users cannot sign in and their sessions are revoked. An admin with no second factor gets an unverified session, after password or SSO sign-in, that can only enrol one (`/mfa/enroll` and the enrolment API routes) or sign out; this also applies to cookies issued earlier. Changing MFA factors requires a session that has already passed MFA (fixes F11). Login and MFA attempts are counted before the check, so parallel bursts cannot exceed the limit; a TOTP code works once, and recovery codes are spent atomically.
- **SSO.** OIDC discovery with an issuer match, PKCE S256, nonce, and ID token signature verification against the IdP JWKS (alg allowlist, `iss`/`aud`/`exp` checks). New users get `viewer`. An existing account is linked only when the IdP asserts `email_verified=true`, and an account already linked to another subject is never re-pointed. Admins with MFA still verify TOTP after SSO; admins without it must enrol first. `HEIMDALL_OIDC_ALLOWED_DOMAINS`, when set, refuses creation and sign-in unless the verified email is in a listed domain; it is checked at sign-in, so existing sessions last until they expire or are revoked.
- **Sessions.** `httpOnly`, `SameSite=lax`. `Secure` is derived from `HEIMDALL_PUBLIC_URL` (override with `HEIMDALL_COOKIE_SECURE`). The hub refuses to start in production without a session secret of at least 32 characters, or with one that has appeared in a published file. Sessions last 12 hours and are re-checked against the database on every request: logout (`session_version`, from the API or the dashboard's sign-out), deletion and demotion take effect at once.
- **MCP.** `/mcp` always needs a bearer token. OAuth sign-ins, codes and tokens are checked against the user on every use and end when the user is disabled, deleted or signs out. OAuth sign-in shares the dashboard MFA attempt limit, and a cross-origin POST to `/oauth/authorize` is refused. An admin with no second factor is refused at sign-in and on every OAuth credential.
- **First-run setup.** Creating the first admin requires the bootstrap token and succeeds once. Wizard routes refuse once setup is complete.
- **Response headers.** CSP (`frame-ancestors 'none'`, `object-src 'none'`, `base-uri`/`form-action 'self'`), `X-Frame-Options: DENY`, `nosniff`, HSTS, Referrer-Policy, Permissions-Policy. Unexpected errors return `internal_error`; details stay in the server log.
- **RBAC.** A fixed matrix of three roles (viewer, operator, admin) over nine permissions (`lib/rbac/permissions.ts`). Every session route calls `requireSession({ permission })`, and every query is scoped to the session's org.
- **Admin-only actions.** Creating or seeing an integration ingest token (OTel, UniFi, runtime) and changing retention (which also prunes audit rows) need `settings:write`. Other roles see token status only.
- **MCP scopes.** An empty or unset scope list means all tools. A list naming only unknown scopes (a typo, or an OAuth `scope` Heimdall does not know) grants no tools. The standard identity scopes (`openid`, `profile`, `email`, `offline_access`) are ignored.
- **OTel host metrics.** An `hdo_` token can name any agent in the org, so its CPU and memory are mirrored onto a host only when the native agent has not reported metrics for 5 minutes (or never has). Raw OTel points are always stored. A host that is offline, or an agent with an interval over 5 minutes, can still be overwritten.
- **CSRF.** Mutating session routes require a same-origin `Origin` or `Sec-Fetch-Site`. Token-authenticated ingest routes are exempt because they never use cookies.
- **Host agent privileges.** The systemd unit runs as `heimdall` with no capabilities. S.M.A.R.T. disk health (`WITH_SMART=1`) adds group `disk`, `CAP_SYS_ADMIN` and `CAP_SYS_RAWIO`, and membership of the `docker` group (`DOCKER=0` to skip) is also root-equivalent.
- **Agents.** Per-agent secrets bound to one agent ID. A hostname cannot be rebound by someone holding a shared token (`409`). Revocation is immediate.

## Abuse resistance

| Control | Default |
| --- | --- |
| Failed-login limit (IP + email) | 10 per 15 min |
| MFA failure limit (user) | 5 per 5 min |
| Ingest limit (per token) | 600 per min |
| Register limit (agents, `/oauth/register`) | 30 per min |
| `/oauth/token` limit (per client IP) | 120 per min |
| Webhook limit | 120 per min |
| Body caps | 8 KB – 10 MB by route (OAuth: 8 KB register, 32 KB token and authorize) |

Limits are in memory and per process (see [limitations](#known-limitations)). `X-Forwarded-For` is trusted only with `HEIMDALL_TRUST_PROXY`.

## Secrets at rest

`HEIMDALL_SECRET_KEY` (32 bytes) seals sensitive columns as `enc:v1:<iv>:<ciphertext>:<tag>` (base64 parts) with AES-256-GCM. On startup, legacy plaintext rows are re-sealed. A value that fails to decrypt (wrong key, or tampering) is treated as **unset** and logged; it never falls back to plaintext. Backups are redacted by default. A backup with secrets holds plaintext and is re-sealed under the target hub's key on restore. Key rotation means export, then a fresh hub, then restore.

## Outbound requests (SSRF)

Every request to an admin-configured URL goes through `safeFetch`:

- `http` and `https` only, 10 s timeout, 2 MiB response cap;
- DNS is resolved once and the connection is pinned to that IP (prevents DNS rebinding);
- loopback, link-local (including `169.254.169.254`), RFC 1918, ULA and unspecified addresses are refused (`blocked_host`) unless listed in `HEIMDALL_ALLOW_PRIVATE_HOSTS`;
- at most 3 redirects, each validated again.

URLs are also checked when they are saved, so mistakes show up in the form.

## Supply chain and distribution

- No default credentials are shipped. CI runs `scripts/check-no-default-token.sh`, and Compose and Helm refuse to start or render without a bootstrap token.
- `/install.sh` checks every downloaded file against the hub's `SHA256SUMS` before installing. The collector download is checked against the upstream release checksums. Trust ultimately rests on TLS to the hub, so use `https://` outside a lab.
- Agent images are distroless and run as non-root by default. The Compose sample agent runs as root to read `docker.sock` (documented trade-off).
- Dependency audit status (`npm audit`, `govulncheck`) is tracked in the security review.

## Data handling

- Heimdall tokens (including `hmcp_` and `hmo.` credentials) are redacted from ingested log lines and from Kubernetes pod log tails and pod event messages. **Other secrets in logs are stored as-is.** Choose what you ship.
- Logs, metrics and traces are deleted by retention. Open alarms are kept.
- The hub is the only component with database access. Agents never read data back.

## Operator responsibilities

- Serve the hub over TLS, and set `HEIMDALL_PUBLIC_URL` to the `https://` origin.
- Back up `HEIMDALL_SECRET_KEY` separately from database dumps.
- Disable the bootstrap token once all hosts are enrolled. Prefer short-lived, limited-use enrollment tokens.
- Remember that Docker socket access is root-equivalent. Grant it only where container metrics are worth it (`DOCKER=0` to skip).
- Keep `HEIMDALL_ALLOW_PRIVATE_HOSTS` as narrow as possible.

## Known limitations

| Limitation | Impact | Status |
| --- | --- | --- |
| Rate limits, WebAuthn challenges, alert cooldown and pause are per process | Several replicas weaken limits | Deferred (F9) |
| Email lookup at login is global, not per org | Fine for a single tenant, not for multi-org SaaS | Deferred (F8) |
| Agent payloads are validated ad hoc, not with Zod | Malformed input is rejected less uniformly | Partial |
| No per-form CSRF tokens (origin check only) | Relies on browsers sending `Origin` or `Sec-Fetch-Site` | Accepted |
| Without `HEIMDALL_TRUST_PROXY` the hub cannot see client IPs | Per-IP buckets (login, setup, unauthenticated ingest) are shared by all clients | Run behind a proxy you control and set it |
| Sealed secrets carry no AAD | A database writer could swap two `enc:v1:` values between rows | Deferred (needs `v2` format + re-seal) |
| Passkeys are a second factor only, not passwordless sign-in | A password is still required first | By design (phase 34 added the MFA assertion) |

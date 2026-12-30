---
title: Run Heimdall Monitoring uptime checks and a public status page
description: How Heimdall uptime checks run and what counts as down, including heartbeat tokens, ping limits, the public status page and troubleshooting.
---

# Uptime checks

Synthetic http / keyword / tcp / tls / dns / ping / heartbeat checks run by the hub (Dashboard → **Uptime**, API `/api/v1/uptime`).

## How it runs

- A scheduler in the hub process (started from `instrumentation.ts`) wakes every 15 s and runs every enabled check
  whose `last_run_at + interval_seconds` has passed. Each run is claimed with a compare-and-swap on `last_run_at`,
  so a tick runs once even across restarts or a second replica. Up to 8 probes run at a time.
- Log lines are prefixed `[uptime]`: `scheduler started`, `DOWN <kind> <target>: <error>`, `UP … (recovered)`.
- **Turn it off:** `HEIMDALL_DISABLE_UPTIME_JOB=1`. Checks stop running; nothing is deleted.

## What counts as down

| Type | Probe |
| --- | --- |
| http | `GET` with a timeout. Up on the expected status, or any 2xx/3xx when none is set. Redirects are followed by the guarded client. |
| tcp | Opens a socket to the validated IP and closes it. |
| keyword | Same guarded `GET` as http (2xx/3xx required) and the first 1 MB of the body must contain the keyword (case-sensitive). Down with `keyword not found in response`. |
| dns | Resolves A, AAAA, CNAME, MX, TXT or NS for the host name with the hub's resolver. Down on no answer or, when an expected answer is set, when it is not among the results. DNS queries do not connect to the target, so the SSRF guard does not apply. |
| ping | One ICMP echo to the validated IP via the system `ping` binary (see Ping limits). |
| heartbeat | Push: your job calls `GET` or `POST /api/v1/uptime/heartbeat/<token>`. Down when no push arrived within `intervalSeconds` (a new or resumed check gets one full window). |
| tls | Full verification handshake (SNI = host). Down on any verification error, expired certificate, or fewer than `tlsWarnDays` days left. |

A failing probe becomes an alarm when it has been failing for the org **sustain window** (Settings → Alert sustain
window, default 120 s, `0` = first failure) **and** at least two probes in a row failed (a single dropped packet
never pages). The alarm is a critical `alert_events` row with `rule_id` NULL, `payload.source = "uptime"` and a
stable fingerprint (`org | uptime | <check id> | down`), so mute, dismiss and the pause switch all work. Alarms are
not opened while notifications are paused. When a probe passes the alarm resolves and one recovery message goes to
the channels (PagerDuty resolves the same `dedup_key`). Deleting or pausing a check closes its alarm without a message.

## Heartbeat tokens

The token (`hdb_` plus 40 alphanumerics) is generated at creation and shown once as the push URL; only its sha256
is stored. A leaked URL can only mark that one check alive: delete and recreate the check to rotate. No session or
CSRF applies to the push route (the token is the credential). Unknown tokens get 404.

## Ping limits

The runner image installs `iputils-ping`. Unprivileged ICMP needs either `CAP_NET_RAW` on the container or
`net.ipv4.ping_group_range` including the hub's gid (set via `securityContext.sysctls` or on the node). Where the
hub runs with `drop: [ALL]` capabilities and no sysctl (the Helm chart sets the sysctl by default; `hub.pingSysctl: false` turns it off), ping checks go down with `ping not permitted ...`; use a
tcp check instead. A missing binary reports `ping binary not installed`. The image strips ping's file capability (`cap_net_raw=ep`) because executing a binary that carries file capabilities fails with `EPERM` under `allowPrivilegeEscalation: false` and an empty bounding set; ping falls back to an unprivileged ICMP datagram socket permitted by `ping_group_range`.

## Public status page

`GET /status` (and `/status?format=json`) is unauthenticated and read-only. It lists only checks with the
**Show on /status** opt-in (per check, off by default) that are enabled, with the check name and `up` / `down` /
`unknown`. No target, error text, type, id or org is rendered, so keep internal host names out of check **names**.
The response is cached for 30 s (browser, CDN and an in-process cache that is cleared on create/delete/opt-in change).
If you front the hub with auth middleware or an ingress allowlist, allow `/status` through.

## SSRF

Targets are vetted at save time and again on every run with the same rules as webhooks: private, loopback,
link-local and metadata addresses are refused (`blocked_host` shown as the check's error) unless the host or CIDR
is in `HEIMDALL_ALLOW_PRIVATE_HOSTS`. TCP, TLS and ping connect to the IP that was validated; keyword uses the same guarded client as http.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Status stays `pending` | Scheduler off (`HEIMDALL_DISABLE_UPTIME_JOB`), or the hub restarted less than ~20 s ago |
| `blocked_host: … private address` | Target is on your LAN: add it to `HEIMDALL_ALLOW_PRIVATE_HOSTS` |
| TLS check down with a verify error but the site works in a browser | Missing intermediate certificate on the server, or the hub cannot reach the CA chain it needs |
| Down but no notification | Alerts paused, alarm muted, or no channel configured (check the `[uptime] … DOWN` log line) |

## Limits

At most 100 checks per organization. Interval 30 s to 24 h, timeout 0.5 to 30 s.

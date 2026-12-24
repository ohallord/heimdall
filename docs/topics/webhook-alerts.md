---
title: Alert channels and webhooks
description: Send Heimdall Monitoring alerts to Slack, Discord, email, SMS, ntfy, Pushover, Telegram, PagerDuty and generic webhooks, and receive UniFi and Falco webhooks. Sustain windows, quiet hours and an SSRF guard.
---

# Alert channels and webhooks

## Where alerts go

| Channel | Notes |
| --- | --- |
| Slack, Discord | Incoming webhook URLs |
| Email | SMTP |
| SMS | Twilio, or any API compatible with Twilio's Messages API |
| ntfy | Public ntfy.sh or your own server, with an optional token |
| Pushover | Critical maps to high priority |
| Telegram | A bot token and a chat ID |
| PagerDuty | Events API v2. Recovery resolves the incident |
| Webhook | Generic JSON POST, optionally HMAC-signed |

Add, edit and test channels in **Settings → Alert channels**. Slack, Discord, email and SMS can also be set in the setup wizard. See [Configure alert channels](../user-guide/how-to.md#configure-alert-channels).

## Keeping noise down

- A per-rule **sustain window** means a short blip does not alert.
- Alarms **auto-recover** and send a recovery notice.
- **Mute** an alarm, set **quiet hours**, or **pause all notifications**. Critical alerts always go out during quiet hours.
- Each user picks which of email, Slack, Discord and SMS they want.

Send a test with `POST /api/v1/alerts/test`. See [Send a test alert](../user-guide/how-to.md#send-a-test-alert).

## Webhooks into Heimdall

| Source | Endpoint | Guide |
| --- | --- | --- |
| UniFi Alarm Manager | `/api/v1/integrations/unifi/webhook` | [UniFi alerts](unifi-monitoring.md) |
| Falco Sidekick | `/api/v1/integrations/runtime/webhook` | [Runtime threats](../runtime.md) |

Each uses its own rotating bearer token, minted under **Settings → Integrations**.

## Outbound safety

The hub refuses to call private, loopback and link-local addresses, which blocks SSRF through webhook URLs. If a channel lives on your LAN, allow the narrowest entry you can:

```bash
HEIMDALL_ALLOW_PRIVATE_HOSTS=ntfy.lan
```

A saved channel that fails with `blocked_host` needs this. See [troubleshooting](../user-guide/troubleshooting.md#saving-a-webhook-idp-or-gitlab-url-fails-with-blocked_host).

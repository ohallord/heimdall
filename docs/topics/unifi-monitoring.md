---
title: UniFi alerts and monitoring
description: Send UniFi Alarm Manager events into Heimdall Monitoring with a webhook. See internet drops, device offline and packet loss alarms in one self-hosted console, with notifications.
---

# UniFi alerts and monitoring

Heimdall receives UniFi **Alarm Manager** events through a shared-secret webhook. Events show up under **Network** and in alert history, and critical ones go out to your notification channels.

Heimdall does not replace the UniFi Network application. It collects the alarms so they sit next to your servers, containers and Kubernetes alerts.

## Set it up

1. Sign in as an admin. Under **Settings → Integrations → UniFi webhook**, click **Rotate UniFi token** and copy the `hdu_…` token. It is shown once.
2. In UniFi Network (9.3 or later), open **Alarm Manager** and create or edit an alarm.
3. Add the **Custom Webhook** action: `POST https://<your-hub>/api/v1/integrations/unifi/webhook`.
4. Authenticate with a Bearer token, or send the header `X-Heimdall-Token: <token>`.

Good triggers: internet disconnected, high latency, packet loss and device offline.

## What you see

Events are grouped by category (or alarm name), then by device, on **Dashboard → Network**. Offline and outage events are treated as critical. Critical events fan out to Slack, Discord, email and SMS, subject to pause and quiet hours.

## Rotating the token

Rotating invalidates the old token immediately. Update Alarm Manager before you rotate in production.

Full reference: [UniFi setup](../unifi.md). The hub must be reachable from your UniFi console, and HTTPS is recommended.

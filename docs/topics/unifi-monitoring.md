---
title: Send UniFi alarms to Discord or Slack
description: Forward UniFi Alarm Manager alarms to Discord or Slack through a self-hosted Heimdall Monitoring webhook. Setup and testing.
---

# Send UniFi alarms to Discord or Slack

Yes. Heimdall Monitoring can send UniFi alarms to Discord or Slack. UniFi Alarm Manager posts a webhook to your hub, the hub records the event, and critical alarms go to the Discord or Slack channel you configure.

```text
UniFi Alarm Manager  ->  Heimdall hub (<hub>)  ->  Discord or Slack
```

## Before you start

- A running hub ([installation](../user-guide/installation.md)) that your UniFi console can reach. Use HTTPS.
- An admin account on the hub.
- UniFi Network with Alarm Manager (9.3 or later).
- A Discord or Slack incoming webhook URL.

## Which alarms reach Discord or Slack

Only events that Heimdall rates **critical** send a notification. Every accepted event is recorded unless you have muted it.

| Incoming event | Rating |
| --- | --- |
| Severity number 3 or higher | Critical |
| Severity text `high`, or containing `crit` or `error` | Critical |
| Other recognised severity (warning, medium, info, low, or a number below 3) | Not critical |
| No recognised severity, and the name or message contains `offline`, `disconnected`, `outage` or `failover` | Critical |
| Anything else without a severity | Warning, recorded only |

So a "device offline" or "internet disconnected" alarm notifies you. A packet loss or high latency alarm notifies you only if UniFi sends it with a critical severity.

## 1. Get the webhook token

1. Sign in as admin and open **Settings**.
2. Under **Integrations**, find **UniFi webhook** and click **Rotate UniFi token**.
3. Copy the `hdu_…` token. It is shown once.

Rotating invalidates the previous token immediately.

## 2. Add the webhook in UniFi

1. Open UniFi Network, go to **Alarm Manager**, and create or edit an alarm.
2. Add the **Webhook** action and choose **Custom Webhook**.
3. Set the URL to `https://<hub>/api/v1/integrations/unifi/webhook` and the method to **POST**.
4. Authenticate with a Bearer token (the `hdu_…` value), or add the header `X-Heimdall-Token: <token>`.

## 3. Add the Discord or Slack channel

1. In Discord or Slack, create an incoming webhook for the target channel and copy its URL.
2. In Heimdall, open **Settings → Alert channels** and use **+ Add a channel**.
3. Choose **Slack** or **Discord**, paste the URL into **Webhook URL**, and click **Save channel**.

Each user can turn Slack and Discord off under their notification preferences. If everyone turns a channel off, nothing is sent to it.

## 4. Test it

First, test the channel: press **Test alert** next to it in **Settings → Alert channels** (operator or admin). A message should arrive in Discord or Slack.

Then test the whole path by posting a sample event the way UniFi would. This raises a real critical notification:

```bash
read -rs UNIFI_TOKEN   # paste the hdu_ token
curl -sS -X POST https://<hub>/api/v1/integrations/unifi/webhook \
  -H "Authorization: Bearer $UNIFI_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Webhook test","message":"Internet disconnected (test)"}'
```

The reply includes `"severity":"critical"` and `"notified":true`. `notified` means the hub queued the notification, not that Discord or Slack accepted it.

Finally, trigger or test an alarm from UniFi and check **Dashboard → Network**, which groups events by category (or alarm name) and then device.

## If nothing arrives

| Symptom | Check |
| --- | --- |
| `401` reply | The token is wrong or was rotated |
| Event on **Network**, no message | The event was not critical, notifications are paused, or the channel is disabled or turned off in preferences |
| Nothing on **Network** | UniFi cannot reach the hub, or the alarm has no webhook action |

Quiet hours do not hold back critical alerts. To silence these, mute the alarm or pause notifications.

## Related

- [UniFi setup reference](../unifi.md): payload fields and what is stored
- [Alert channels and webhooks](webhook-alerts.md)
- [Monitor servers behind NAT without opening inbound ports](monitor-behind-nat.md)
- [Scan Linux servers for vulnerabilities with Trivy](../host-posture.md)
- [How Heimdall Monitoring compares](../user-guide/comparison.md)

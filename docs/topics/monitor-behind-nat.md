---
title: Monitor servers behind NAT without opening inbound ports
description: Monitor Linux servers behind NAT or a firewall with an outbound-only agent. No inbound ports or port forwarding on the servers.
---

# Monitor servers behind NAT without opening inbound ports

Yes. You can monitor servers behind NAT without opening inbound ports. The Heimdall Monitoring agent connects out to your hub over HTTP or HTTPS and does not listen on any port, so those servers need no port forwarding, public IP or inbound firewall rule.

```text
server behind NAT  --- outbound HTTPS --->  hub (<hub>)
```

## What needs to be reachable

**The hub must be reachable from every agent.** This design moves the requirement to one place; it does not remove it.

| Machine | Inbound access needed | Outbound access needed |
| --- | --- | --- |
| Monitored server | None | To the hub URL |
| Hub | From agents, your browser and any webhook senders | To your notification services |

If the hub is also behind NAT, give the agents a route to it: for example a VPN they all join, a reverse proxy on a public host, a tunnel, or a port forward to the hub only. Heimdall does not set that up for you.

The hub listens on port 43123. For agents that cross the internet, put it behind a TLS reverse proxy and use `https://`.

- The installer refuses a plain-http hub URL unless the host is loopback, or you set `HEIMDALL_ALLOW_INSECURE=1` on a trusted network.
- The agent does not follow redirects. Use the hub's final URL.

## Set it up

1. Run the hub: see [installation](../user-guide/installation.md).
2. In the console, go to **Settings → Agents → + Add a server** and copy the command.
3. On the server behind NAT, run it and paste the `hdt_…` token when prompted:

   ```bash
   curl -fsSL https://<hub>/install.sh | sudo bash
   ```

4. Check that the server appears under **Fleet → Servers**, and on the server:

   ```bash
   journalctl -u heimdall-agent -n 50
   ```

Agents need Linux with systemd on x86_64 or aarch64. For Docker-only hosts and Kubernetes, see [other ways to run an agent](../user-guide/installation.md#other-ways-to-run-an-agent).

## What you get

- CPU, memory, disk and container metrics, sent by the agent about every 10 seconds.
- An **Agent offline** alarm when a server stops reporting (5 minutes by default).
- Optional [vulnerability scanning with Trivy](../host-posture.md), run on the server and uploaded to the hub.

## Uptime checks for private services

Uptime checks run from the hub, so the hub cannot probe a service that only exists on a private network it has no route to. For jobs behind NAT, use a **heartbeat** check: your job calls a URL on the hub, and the check goes down when the call stops arriving. See [uptime checks](../runbooks/uptime-checks.md).

## Related

- [Send UniFi alarms to Discord or Slack](unifi-monitoring.md)
- [Scan Linux servers for vulnerabilities with Trivy](../host-posture.md)
- [How Heimdall Monitoring compares](../user-guide/comparison.md)
- [Security model](../design/security-model.md)

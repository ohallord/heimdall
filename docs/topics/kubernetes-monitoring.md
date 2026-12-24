---
title: Kubernetes monitoring
description: Monitor Kubernetes clusters with Heimdall Monitoring. One Helm install gives you an in-cluster agent, pod and node health, exposure and NetworkPolicy checks, and alerts. Self-hosted, multi-cluster.
---

# Kubernetes monitoring

Heimdall watches a Kubernetes cluster with a single in-cluster agent. The agent reports out to the hub, so the cluster needs no inbound ports.

## What you get

- Node, pod and deployment health, with pod detail pages showing phase, restarts and reason.
- Node, namespace and pod CPU and memory charts, and node condition badges (usage needs metrics-server).
- Alarms for pending and crash-looping pods. A short blip does not alarm under the default 120 second sustain window.
- **K8s exposure**: Services exposed as NodePort, LoadBalancer or ExternalIP, and NetworkPolicy coverage per namespace.
- Several clusters in one hub, with one active cluster driving the fleet summary.
- Host disk usage for the node, when you turn on host mounts.

## Install

The Helm chart installs the hub, Postgres and an in-cluster agent with the RBAC it needs.

```bash
kubectl create namespace heimdall
kubectl -n heimdall create secret generic heimdall-bootstrap \
  --from-literal=bootstrap-token="$(openssl rand -hex 32)"

helm upgrade --install heimdall deploy/helm/heimdall -n heimdall \
  --set hub.existingSecret.name=heimdall-bootstrap \
  --set-string hub.env.HEIMDALL_PUBLIC_URL=https://heimdall.example.com \
  --set-string hub.env.HEIMDALL_ORIGIN=https://heimdall.example.com \
  --set-string hub.env.HEIMDALL_RP_ID=heimdall.example.com \
  --set agent.clusterId=prod-a
```

The full walkthrough, including the generated secrets you must back up, is in the [installation guide](../user-guide/installation.md#option-b-kubernetes-helm).

## Several clusters

Deploy one agent per cluster, each with its own `agent.clusterId`. Register each ID under **Fleet → Kubernetes → Clusters**, then click **Activate** on the one the Fleet summary should show. Data from every cluster is kept.

## Common fixes

- **Empty Kubernetes section:** the cluster must be active and its ID must match `agent.clusterId`.
- **Disk shows the container overlay:** set `agent.hostMounts.enabled=true`.

See [troubleshooting](../user-guide/troubleshooting.md#kubernetes-section-is-empty) and [network security](../network-security.md) for the exposure checks.

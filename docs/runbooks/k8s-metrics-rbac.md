---
title: Grant Kubernetes metrics RBAC to the Heimdall Monitoring agent
description: The read-only metrics.k8s.io permissions the Heimdall agent uses for node and pod CPU and memory, what happens without them and how to verify.
---

# Kubernetes usage metrics (metrics.k8s.io) RBAC

Phase 38 tier 3. The agent (not the hub) talks to the Kubernetes API. It now also reads
`metrics.k8s.io` (metrics-server) for node and pod CPU/memory.

## RBAC added
Agent ClusterRole (`deploy/helm/heimdall/templates/agent-rbac.yaml`):

```yaml
- apiGroups: ["metrics.k8s.io"]
  resources: ["nodes", "pods"]
  verbs: ["get", "list"]
```

Read-only. No kubelet access, no new write verbs.

## Behaviour without it
Usage is optional. If metrics-server is missing or the call is forbidden, the agent omits
`cpuMillicores` / `memBytes` and still sends allocatable, pod counts, conditions and restarts.
The sample never fails because of it.

## Upgrading an existing install
`helm upgrade` the chart so the ClusterRole picks up the rule (see `helm-upgrade-new-values.md`).

## Verify
```
kubectl auth can-i list nodes.metrics.k8s.io --as system:serviceaccount:<ns>:heimdall-agent
kubectl top nodes
```
Compare with the `kubernetes.nodes[]` / `kubernetes.podUsage[]` fields in the agent payload.

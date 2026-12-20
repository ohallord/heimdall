# Upgrading

Heimdall upgrades in place. The hub applies its database schema changes automatically at startup. Every schema change is additive (`CREATE … IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), so there is no separate migration step.

## Before you upgrade

1. **Back up the database.**
   - Compose: `docker compose exec postgres pg_dump -U heimdall -Fc heimdall > heimdall-$(date +%F).dump`
   - Helm: `kubectl -n heimdall exec deploy/heimdall-postgres -- pg_dump -U heimdall -Fc heimdall > heimdall-$(date +%F).dump`
2. **Confirm you have `HEIMDALL_SECRET_KEY` saved** somewhere other than the server. A database restore is useless without it.
3. **Optionally, export a configuration backup** from **Admin → Backup / restore**.
4. **Read the release notes** for the commits you are pulling (`git log --oneline <old>..<new>`), and check for new required settings.

## Upgrade order

Upgrade the **hub first, then agents**. The hub accepts older agents. Where a feature needs both sides, the hub keeps a compatibility path (for example, shared tokens keep working until you set `HEIMDALL_LEGACY_TOKENS=off`).

## Upgrade the hub

### Docker Compose

```bash
cd heimdall && git pull
cd deploy/docker
docker compose build hub agent
docker compose up -d
```

The sample `agent` service is rebuilt along with the hub.

### Kubernetes (single-node k3s with the repo script)

```bash
# from your clone of the repository
./scripts/deploy-cluster.sh
```

The script pulls `main`, builds both images tagged with the git SHA, imports them into k3s, runs `helm upgrade --reset-then-reuse-values` (so new chart defaults are applied while your values are kept), restarts and verifies. Useful variants:

| Command | Does |
| --- | --- |
| `SKIP_IMAGE_BUILD=1 ./scripts/deploy-cluster.sh` | Chart and values changes only |
| `SKIP_GIT_PULL=1 ./scripts/deploy-cluster.sh images helm restart verify` | Rebuild and apply what is already checked out |
| `./scripts/deploy-cluster.sh status` | Dump pods, services, PVCs and events |
| `FORCE_NO_CACHE=1 ./scripts/deploy-cluster.sh` | Rebuild without the layer cache |
| `OTEL_COLLECTOR=1 ./scripts/deploy-cluster.sh` | Also (re)apply the OTel collector after the Helm step |

If the script itself changed during `git pull`, it re-executes the new version. If a deploy log looks stale, run the script once more.

### Kubernetes (any cluster)

Build and push new images, then:

```bash
helm upgrade heimdall deploy/helm/heimdall -n heimdall --reset-then-reuse-values \
  --set image.hub=<registry>/heimdall-hub:<new-tag> \
  --set image.agent=<registry>/heimdall-agent:<new-tag>
```

Use `--reset-then-reuse-values` (Helm 3.14+), not `--reuse-values`. With plain `--reuse-values`, values blocks added to the chart since your install are missing, and templates fail with `nil pointer evaluating interface {}`. See the [runbook](../runbooks/helm-upgrade-new-values.md).

Tag images with something unique, such as the git SHA, rather than `:latest`. With `pullPolicy: IfNotPresent`, a node that already has `:latest` keeps running the old image.

### Standalone hub

```bash
git pull
./scripts/build-dist.sh
cd apps/hub && npm ci && npm run build
# restart your process manager (systemd, pm2, …)
```

## Upgrade agents

Agents do not update themselves. To upgrade a host installed with the one-command installer, **run the installer again**. It downloads the agent build that the hub currently serves, verifies it, and restarts the service:

```bash
curl -fsSL https://<hub>/install.sh | sudo bash
```

You need a valid enrollment token for the prompt, but the agent keeps its existing identity and secret from `/var/lib/heimdall`, so the host keeps its history.

| Install type | Upgrade by |
| --- | --- |
| One-command installer | Re-run `install.sh` |
| `scripts/install-agent.sh` | Rebuild the binary, re-run the script |
| Helm in-cluster agent | Comes with the Helm upgrade |
| Compose sample agent | Comes with `docker compose build && up -d` |

Each agent reports its version at registration. The version is the git short SHA when it is built by `build-dist.sh` or `deploy-cluster.sh`.

## After upgrading

- [ ] `curl -s <hub>/api/v1/health` returns `"status":"ok"`
- [ ] You can sign in, and MFA still works (if it does not, the secret key changed; see [troubleshooting](troubleshooting.md#mfa-or-sso-stopped-working-after-a-restart-or-restore))
- [ ] Hosts on **Fleet** are green within a minute
- [ ] **Alarms** shows no sudden flood (a new built-in rule can fire on its first evaluation)

## OTel metric filter (on by default)

The hub now drops noisy OTel host metrics at ingest: `system.network.*` points for virtual interfaces (`veth*`, `lxc*`, `cali*`, `lo`) and `system.filesystem.*` points for pseudo mounts (snap, overlay, tmpfs, kubelet and containerd paths). This applies to new rows only and does not delete existing ones. They age out under normal retention. To turn it off, clear **Filter enabled** under **Settings → OTel host-metric noise filter**, or send `PATCH /api/v1/org/settings` with `{"otelMetricFilter":{"enabled":false}}`. See the [configuration reference](../reference/configuration.md#otel-metric-noise-filter-org-setting).

## OTel span sampling (on by default)

The hub now samples OTel spans at ingest: every error and every span slower than 1 s is kept, the hub's own database spans are dropped, and about 10% of the remaining traces are kept (chosen by trace id, so a trace is kept or dropped whole). This applies to new spans only and does not delete existing ones. The upgrade adds a `sample_weight` column (default 1) to `otel_spans`. Service and operation RED stats on the Services pages are weight-corrected, so counts, rates, error % and p50/p95 stay accurate. Trace lists and waterfalls show only the spans that were kept. To turn it off, clear **Sampling enabled** under **Settings → OTel span sampling**, or send `PATCH /api/v1/org/settings` with `{"otelSpanSampling":{"enabled":false}}`. See the [configuration reference](../reference/configuration.md#otel-span-sampling-org-setting).

## Rollups and disk forecast (on by default)

The upgrade adds hourly rollups of host CPU, memory, load, per-mount disk use and OTel metrics, and daily rollups of span RED stats and log counts, kept 13 months. A background job fills them in 24 hours of raw data per org per run, hourly, so a large table converges over a day or two. It only reads raw tables and writes the new ones. **Retention defaults are unchanged and nothing new is deleted**; raw rows are now purged only once they have been rolled up, so while the backlog exists old raw rows wait. **Dashboard → Forecast** and `GET /api/v1/forecast/disk` show days until each mount reaches 90, 95 and 100%. To turn the job off set `HEIMDALL_DISABLE_ROLLUP_JOB=1` (see the [configuration reference](../reference/configuration.md#runtime-and-storage)).

## Narrow metric tables (on by default)

The upgrade adds `otel_metric_series` and `otel_metric_points` (partitioned by day) and `agent_mount_points`, plus the view `otel_metric_samples_all`. **No downtime, no copy and no backfill**: from the first start, new OTel metric points are written to the narrow tables (an estimated 70 B a point instead of about 330 B), and new host samples store `'[]'` in `disks_json` and `mounts_json` (the full JSON stays in the latest-state table) with per-mount percents in `agent_mount_points`. Existing rows stay where they are and keep working: every reader reads both shapes and gives the same result. The old `otel_metric_samples` table stops growing and drains through the normal purge. Old day partitions are dropped whole once they are past retention and rolled up, which returns disk straight away.

Rollback switches (both are environment variables, see the [configuration reference](../reference/configuration.md#runtime-and-storage)): `HEIMDALL_OTEL_NARROW_WRITE=0` writes new metrics to the legacy table again, and `HEIMDALL_HOST_SAMPLE_JSON=1` writes the JSON into host samples again. Neither deletes anything. An older hub does not read the narrow tables, so after a downgrade it shows only metrics written before the upgrade (and the rows written during it stay in the database).

### Reclaiming disk on a large install

Rollups let you shorten raw retention later, but deleting rows does not return space. With the narrow tables the legacy `otel_metric_samples` table drains by itself, and `ops/reclaim/reclaim-otel-metrics.sh` tells you when it can be dropped (it prints the command, it never runs it):

```sh
DATABASE_URL=postgres://... ops/reclaim/reclaim-otel-metrics.sh --keep-days 14          # dry run: report only
DATABASE_URL=postgres://... ops/reclaim/reclaim-otel-metrics.sh --keep-days 14 --apply  # maintenance window
```

The dry run prints the legacy table's rows, size, oldest and newest row, the narrow points' size, the expected size of the kept window, and whether the rollups cover the rows that would be left behind. `--apply` refuses to run until that check passes. **Run it in a maintenance window with the hub stopped, and with free disk for the kept window**: the swap takes an exclusive lock and rows that arrive while it copies can be missed. The old table is renamed `otel_metric_samples_old` and is never dropped by the script. Recommended order: upgrade, wait for the rollups to catch up and the legacy table to drain, dry run, run the printed `otel-metrics-drop-legacy.sql` yourself (no downtime), then lower the retention window. `--apply` (copy and swap, hub stopped) is now only a fallback for installs running with `HEIMDALL_OTEL_NARROW_WRITE=0`; it refuses to run when narrow points exist unless `--force-legacy` is given.

## Rolling back

Schema changes are additive, so running an older hub against a newer database normally works.

- **Compose:** `git checkout <previous-sha>` and `docker compose up -d --build`.
- **Helm:** `helm -n heimdall rollback heimdall` (the previous image tags are in the release history).
- **Data:** if you must restore, stop the hub and run `pg_restore --clean -d heimdall <dump>`. Use the **same** `HEIMDALL_SECRET_KEY` the dump was taken with.

## Moving from Compose to Kubernetes

Follow [migrate-compose-to-k8s.md](../migrate-compose-to-k8s.md). The script `scripts/migrate-compose-to-k8s.sh` dumps the Compose database, installs the chart and restores the dump into it.

## Rotating the secret key

There is no in-place key rotation. To rotate:

1. Export a backup **with secrets** (`Admin → Backup`, or `GET /api/v1/admin/backup?includeSecrets=1`). The file contains plaintext secrets, so protect it.
2. Deploy a fresh hub with the new key.
3. Restore the backup. Secrets are re-encrypted under the new key.
4. Securely delete the backup file.

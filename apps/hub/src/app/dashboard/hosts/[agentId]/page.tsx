import Link from "next/link";
import { redirect, notFound } from "next/navigation";
import { ScrollTable } from "@/components/scroll-table";
import { ContainersTable } from "@/components/containers-table";
import { K8sPodsTable } from "@/components/k8s-pods-table";
import { SeriesCard } from "@/components/series-card";
import { K8sCharts, NodeBadges } from "@/components/k8s-charts";
import { HostTabs, type HostTab } from "@/components/host-tabs";
import { HostOverview } from "@/components/host-overview";
import { buildK8sView } from "@/lib/charts/k8s-cards";
import { buildDetailSeriesCards } from "@/lib/charts/series-cards";
import { listRecentSeriesNames } from "@/lib/metrics/series";
import { getMetricsRetentionDays } from "@/lib/metrics/retention";
import { bandDotClass, bandTextClass } from "@/lib/alerts/bands";
import { bandForHostMetric, findHostRule } from "@/lib/alerts/host-thresholds";
import { getSession } from "@/lib/auth/session";
import { filesystemRowsFromJson, formatBytes } from "@/lib/metrics/mounts-display";
import { isSetupComplete, listAlertRules } from "@/lib/db/store";
import {
  getAgentById,
  getLatestContainers,
  getLatestK8s,
  getLatestMetrics,
  getLatestSmart,
  isAgentOnline,
} from "@/lib/metrics/ingest";
import {
  isK8sCollectionEnabled,
  k8sApiLabel,
} from "@/lib/metrics/k8s-status";
import { countOpenFindings, listFindings } from "@/lib/security/store";
import { USAGE_LABELS, toFindingUsage } from "@/lib/security/usage";
import type {
  ContainerMetric,
  K8sClusterMetric,
  SmartDevice,
} from "@/lib/db/types";

export const dynamic = "force-dynamic";

const VALID_TABS = new Set<HostTab>(["overview", "containers", "kubernetes", "filesystems", "security", "details"]);

function resolveTab(raw: string | undefined, hasK8s: boolean): HostTab {
  const t = (raw ?? "overview") as HostTab;
  if (!VALID_TABS.has(t)) return "overview";
  if (t === "kubernetes" && !hasK8s) return "overview";
  return t;
}

export default async function HostDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ agentId: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  if (!(await isSetupComplete())) redirect("/setup");
  const session = await getSession();
  if (!session.isLoggedIn) redirect("/login");
  if (session.role === "admin" && !session.mfaVerified) redirect("/mfa/enroll");

  const { agentId } = await params;
  const agent = await getAgentById(agentId);
  if (!agent || (session.orgId && agent.org_id !== session.orgId)) {
    notFound();
  }

  const sp = await searchParams;

  const latest = await getLatestMetrics(agent.id);
  const online = isAgentOnline(agent.last_seen_at);
  const retentionDays = session.orgId ? await getMetricsRetentionDays(session.orgId) : 60;

  const k8sRow = await getLatestK8s(agent.id);
  const k8s = k8sRow ? (JSON.parse(k8sRow.summary_json) as K8sClusterMetric) : null;
  const showKubernetes = Boolean(k8s && isK8sCollectionEnabled(k8s));

  const tab = resolveTab(sp.tab, showKubernetes);

  // Fetch only what the active tab needs to avoid unnecessary work
  const [containerRow, smartRow, postureFindings, postureCounts, recentSeriesNames] = await Promise.all([
    (tab === "containers" || tab === "details") ? getLatestContainers(agent.id) : Promise.resolve(null),
    tab === "filesystems" ? getLatestSmart(agent.id) : Promise.resolve(null),
    tab === "security" && session.orgId
      ? listFindings(session.orgId, { source: "host_posture", agentId: agent.id, limit: 100 })
      : Promise.resolve([]),
    tab === "security" && session.orgId
      ? countOpenFindings(session.orgId, { source: "host_posture", agentId: agent.id })
      : Promise.resolve(null),
    tab === "details" ? listRecentSeriesNames(agent.id, 7) : Promise.resolve([] as string[]),
  ]);

  const containers = containerRow
    ? (JSON.parse(containerRow.containers_json) as ContainerMetric[])
    : [];
  const smartDevices = smartRow ? (JSON.parse(smartRow.data_json) as SmartDevice[]) : [];
  const seriesCards = tab === "details" ? buildDetailSeriesCards(recentSeriesNames) : [];

  const rules = session.orgId ? await listAlertRules(session.orgId) : [];
  const diskRule = findHostRule(rules, "disk_percent");

  const filesystems = tab === "filesystems"
    ? filesystemRowsFromJson(latest?.mounts_json, latest?.disks_json)
    : [];

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
      {/* Header */}
      <header className="border-b border-border pb-6">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">
          Servers · detail
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">{agent.hostname}</h1>
          <StatusDot online={online} />
        </div>
        <p className="mt-2 font-mono text-xs text-muted">
          {agent.id}
          {" · "}v{agent.version}
          {" · "}cluster {agent.cluster_id ?? "default"}
          {" · "}last seen {new Date(agent.last_seen_at).toISOString()}
          {latest ? (
            <>
              {" · "}cpu {Number(latest.cpu_percent).toFixed(1)}%
              {" · "}mem {Number(latest.mem_percent).toFixed(1)}%
              {" · "}load {Number(latest.load1).toFixed(2)}
            </>
          ) : null}
        </p>
        {/* Follow-up: OS, kernel, CPU model/cores not yet in agent payload */}
      </header>

      {/* Tab navigation */}
      <HostTabs
        agentId={agent.id}
        activeTab={tab}
        hasKubernetes={showKubernetes}
      />

      {/* Overview tab — client component, one batched fetch per range change */}
      {tab === "overview" ? (
        <HostOverview agentId={agent.id} retentionDays={retentionDays} />
      ) : null}

      {/* Containers tab */}
      {tab === "containers" ? (
        <section className="border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide">Containers</h2>
            <span className="font-mono text-xs text-muted">
              runtime {containerRow?.runtime ?? "none"}
              {" · "}
              <Link href="/dashboard/containers" className="text-signal underline">
                Fleet containers
              </Link>
            </span>
          </div>
          <ContainersTable containers={containers} />
        </section>
      ) : null}

      {/* Kubernetes tab */}
      {tab === "kubernetes" && showKubernetes ? (
        <section className="border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide">Kubernetes</h2>
            <span className="font-mono text-xs text-muted">
              {k8sRow ? `cluster ${k8sRow.cluster_id}` : "none"}
            </span>
          </div>
          <>
            <div className="grid gap-4 px-4 py-4 sm:grid-cols-4">
              <MetricCard label="API" value={k8sApiLabel(k8s!)} />
              <MetricCard label="Nodes" value={`${k8s!.nodesReady}/${k8s!.nodesTotal}`} />
              <MetricCard label="Pending / Crash" value={`${k8s!.podsPending}/${k8s!.podsCrashLoop}`} />
              <MetricCard label="Unhealthy deps" value={String(k8s!.deploymentsUnhealthy)} />
            </div>
            {(k8s!.nodes ?? []).length > 0 ? (
              <div className="border-t border-border" data-testid="k8s-nodes">
                <div className="border-b border-border px-4 py-2">
                  <p className="font-mono text-xs uppercase tracking-wide text-muted">Nodes</p>
                </div>
                <ul className="divide-y divide-border">
                  {k8s!.nodes!.map((n) => (
                    <li key={n.name} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                      <span className="font-mono text-xs">
                        {n.name}{" "}
                        <span className="text-muted">· {n.podCount}/{n.podCapacity} pods</span>
                      </span>
                      <NodeBadges conditions={n.conditions} />
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <K8sCharts
              agentId={agent.id}
              view={buildK8sView(recentSeriesNames, k8s)}
              retentionDays={retentionDays}
            />
            <div className="border-t border-border">
              <div className="border-b border-border px-4 py-2">
                <p className="font-mono text-xs uppercase tracking-wide text-muted">Pods</p>
              </div>
              <K8sPodsTable
                pods={k8s!.pods ?? []}
                agentId={agent.id}
                emptyMessage="No pod list in this sample (rebuild/redeploy agent for pod rows)."
              />
            </div>
          </>
        </section>
      ) : null}

      {/* Filesystems tab */}
      {tab === "filesystems" ? (
        <>
          <section className="border border-border bg-surface">
            <div className="border-b border-border px-4 py-3">
              <h2 className="text-sm font-semibold uppercase tracking-wide">Filesystems</h2>
              <p className="mt-1 text-xs text-muted">
                Mounts the host has. Only paths marked required (agent{" "}
                <span className="font-mono">HEIMDALL_WATCH_MOUNTS</span>) can be missing.
              </p>
            </div>
            {filesystems.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted">No filesystem samples yet.</p>
            ) : (
              <ScrollTable>
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-background font-mono text-xs uppercase text-muted">
                  <tr>
                    <th className="px-4 py-2">Path</th>
                    <th className="px-4 py-2">Status</th>
                    <th className="px-4 py-2">Required</th>
                    <th className="px-4 py-2">Used %</th>
                    <th className="px-4 py-2">Size</th>
                    <th className="px-4 py-2">FS</th>
                    <th className="px-4 py-2">Device</th>
                  </tr>
                </thead>
                <tbody>
                  {filesystems.map((m) => {
                    const mountBand = !m.present
                      ? ("red" as const)
                      : bandForHostMetric(m.usedPercent, diskRule, 90, 98);
                    const diskHref = `/dashboard/hosts/${agent.id}/disk?mount=${encodeURIComponent(m.path)}`;
                    return (
                      <tr key={m.path} className="border-b border-border last:border-0">
                        <td className="px-4 py-3 font-mono text-xs">
                          {m.present ? (
                            <Link href={diskHref} className="text-signal underline">{m.path}</Link>
                          ) : m.path}
                        </td>
                        <td className="px-4 py-3">
                          <span className="inline-flex items-center gap-2">
                            <span className={`h-2 w-2 rounded-full ${bandDotClass(mountBand)}`} aria-hidden />
                            <span className={`font-mono text-xs uppercase ${bandTextClass(mountBand)}`}>
                              {m.present ? mountBand : "missing"}
                            </span>
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-muted">{m.expected ? "yes" : "—"}</td>
                        <td className="px-4 py-3 font-mono text-xs">{m.usedPercent != null ? m.usedPercent.toFixed(1) : "—"}</td>
                        <td className="px-4 py-3 font-mono text-xs text-muted">{formatBytes(m.totalBytes)}</td>
                        <td className="px-4 py-3 font-mono text-xs text-muted">{m.fsType ?? "—"}</td>
                        <td className="px-4 py-3 font-mono text-xs text-muted">{m.device ?? "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </ScrollTable>
            )}
          </section>

          {/* S.M.A.R.T. disk health (Phase 43) — moved unchanged into Filesystems tab */}
          {smartDevices.length > 0 ? (
            <section className="border border-border bg-surface">
              <div className="border-b border-border px-4 py-3">
                <h2 className="text-sm font-semibold uppercase tracking-wide">Disk health</h2>
                <p className="mt-1 text-xs text-muted">
                  S.M.A.R.T. data reported by the agent.{" "}
                  {smartRow ? `Collected ${new Date(smartRow.collected_at).toISOString()}` : ""}
                </p>
              </div>
              <ScrollTable>
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-background font-mono text-xs uppercase text-muted">
                  <tr>
                    <th className="px-4 py-2">Device</th>
                    <th className="px-4 py-2">Model</th>
                    <th className="px-4 py-2">Status</th>
                    <th className="px-4 py-2">Temp °C</th>
                    <th className="px-4 py-2">Power-on h</th>
                    <th className="px-4 py-2">Wear %</th>
                  </tr>
                </thead>
                <tbody>
                  {smartDevices.map((d) => (
                    <tr key={d.device} className="border-b border-border last:border-0">
                      <td className="px-4 py-3 font-mono text-xs">{d.device}</td>
                      <td className="px-4 py-3 text-xs text-muted">{d.model ?? "—"}</td>
                      <td className="px-4 py-3">
                        {d.passed === true ? (
                          <span className="font-mono text-xs text-ok">✓ passed</span>
                        ) : d.passed === false ? (
                          <span className="font-mono text-xs font-semibold text-danger">✗ FAILED</span>
                        ) : (
                          <span className="font-mono text-xs text-muted">unknown</span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs">{d.tempC != null ? d.tempC.toFixed(0) : "—"}</td>
                      <td className="px-4 py-3 font-mono text-xs">{d.powerOnHours != null ? d.powerOnHours.toLocaleString() : "—"}</td>
                      <td className="px-4 py-3 font-mono text-xs">{d.wearPct != null ? `${d.wearPct.toFixed(0)}%` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </ScrollTable>
            </section>
          ) : null}
        </>
      ) : null}

      {/* Security tab */}
      {tab === "security" ? (
        <section className="border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide">Security / Posture</h2>
            <span className="font-mono text-xs text-muted">
              {Object.values(postureCounts ?? {}).reduce((sum, n) => sum + n, 0)} open
              {" · "}
              <Link href="/dashboard/security?source=host_posture" className="text-signal underline">
                All host posture
              </Link>
            </span>
          </div>
          {postureFindings.length === 0 ? (
            <div className="px-4 py-6 text-sm text-muted space-y-3">
              <p className="font-medium text-foreground">No host posture findings yet — enable scanning to get started:</p>
              <div className="space-y-2">
                <p className="font-semibold text-xs uppercase tracking-wide text-muted">Bare-metal agent</p>
                <pre className="overflow-x-auto rounded border border-border bg-background px-3 py-2 font-mono text-xs">
                  {`curl -fsSL https://<your-hub>/install.sh | sudo bash -s -- --with-trivy\n# or from repo:\n./scripts/install-agent.sh --with-trivy`}
                </pre>
              </div>
              <div className="space-y-2">
                <p className="font-semibold text-xs uppercase tracking-wide text-muted">Kubernetes (Helm)</p>
                <pre className="overflow-x-auto rounded border border-border bg-background px-3 py-2 font-mono text-xs">
                  {`helm upgrade --install heimdall deploy/helm/heimdall \\\n  --set agent.hostPosture.enabled=true \\\n  --set agent.hostMounts.enabled=true`}
                </pre>
              </div>
              <div className="space-y-2">
                <p className="font-semibold text-xs uppercase tracking-wide text-muted">Docker Compose</p>
                <pre className="overflow-x-auto rounded border border-border bg-background px-3 py-2 font-mono text-xs">
                  {`docker compose --profile with-trivy up -d agent-posture`}
                </pre>
              </div>
              <p className="text-xs text-muted">
                Trivy is optional and not in the default distroless image. See{" "}
                <a href="/docs/host-posture.md" className="text-signal underline">docs/host-posture.md</a>.
              </p>
            </div>
          ) : (
            <ScrollTable>
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-background font-mono text-xs uppercase text-muted">
                <tr>
                  <th className="px-4 py-2">Severity</th>
                  <th className="px-4 py-2">Use</th>
                  <th className="px-4 py-2">Title</th>
                  <th className="px-4 py-2">Package</th>
                  <th className="px-4 py-2">Resource</th>
                </tr>
              </thead>
              <tbody>
                {postureFindings.map((f) => (
                  <tr key={f.id} className="border-b border-border last:border-0">
                    <td className="px-4 py-3 font-mono text-xs">
                      <span
                        className={
                          f.severity === "critical" || f.severity === "high"
                            ? "text-danger"
                            : f.severity === "medium"
                              ? "text-warn"
                              : "text-muted"
                        }
                      >
                        {f.severity}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">
                      {USAGE_LABELS[toFindingUsage(f.usage)]}
                    </td>
                    <td className="px-4 py-3">
                      <Link href={`/dashboard/security/findings/${f.id}`} className="text-signal underline">
                        {f.title}
                      </Link>
                      {f.cve ? (
                        <span className="ml-2 font-mono text-xs text-muted">{f.cve}</span>
                      ) : (
                        <span className="ml-2 font-mono text-xs text-muted">{f.external_id}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">
                      {f.package_name ? `${f.package_name}@${f.package_version ?? "?"}` : "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">{f.resource ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </ScrollTable>
          )}
        </section>
      ) : null}

      {/* Details tab — existing SeriesCard small-multiples for drill-down */}
      {tab === "details" ? (
        <section>
          <p className="mb-4 text-sm text-muted">
            Additional host signals not shown on Overview (processes, TCP connections, uptime).
          </p>
          {seriesCards.length === 0 ? (
            <p className="text-sm text-muted">No series data reported yet.</p>
          ) : (
            <div className="grid gap-4 md:grid-cols-2" aria-label="Host series detail">
              {seriesCards.map((c) => (
                <SeriesCard
                  key={c.id}
                  agentId={agent.id}
                  title={c.title}
                  kind={c.kind}
                  series={c.series}
                  retentionDays={
                    c.id === "disk-io" || c.id.startsWith("container-")
                      ? Math.min(retentionDays, 14)
                      : retentionDays
                  }
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
    </main>
  );
}

function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="border border-border bg-surface px-4 py-4">
      <p className="font-mono text-xs uppercase tracking-wide text-muted">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-foreground">{value}</p>
    </div>
  );
}

function StatusDot({ online }: { online: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 font-mono text-xs uppercase tracking-wide">
      <span
        className={`h-2 w-2 rounded-full ${online ? "bg-ok" : "bg-danger"}`}
        aria-hidden
      />
      <span className={online ? "text-ok" : "text-danger"}>
        {online ? "online" : "offline"}
      </span>
    </span>
  );
}

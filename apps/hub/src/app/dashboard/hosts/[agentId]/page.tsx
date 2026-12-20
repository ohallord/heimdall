import Link from "next/link";
import { redirect, notFound } from "next/navigation";
import { ContainersTable } from "@/components/containers-table";
import { K8sPodsTable } from "@/components/k8s-pods-table";
import { AreaChart } from "@/components/area-chart";
import { SeriesCard } from "@/components/series-card";
import { K8sCharts, NodeBadges } from "@/components/k8s-charts";
import { buildK8sView } from "@/lib/charts/k8s-cards";
import { buildSeriesCards } from "@/lib/charts/series-cards";
import { listRecentSeriesNames } from "@/lib/metrics/series";
import { getMetricsRetentionDays } from "@/lib/metrics/retention";
import type { HistoryPoint, ValueKind } from "@/lib/charts/chart-math";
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
  listMetricHistory,
} from "@/lib/metrics/ingest";
import {
  isK8sCollectionEnabled,
  k8sApiLabel,
} from "@/lib/metrics/k8s-status";
import { listFindings } from "@/lib/security/store";
import type {
  ContainerMetric,
  K8sClusterMetric,
  SmartDevice,
} from "@/lib/db/types";

export const dynamic = "force-dynamic";

export default async function HostDetailPage({
  params,
}: {
  params: Promise<{ agentId: string }>;
}) {
  if (!(await isSetupComplete())) redirect("/setup");
  const session = await getSession();
  if (!session.isLoggedIn) redirect("/login");
  if (session.role === "admin" && !session.mfaVerified) redirect("/login");

  const { agentId } = await params;
  const agent = await getAgentById(agentId);
  if (!agent || (session.orgId && agent.org_id !== session.orgId)) {
    notFound();
  }

  const latest = await getLatestMetrics(agent.id);
  const history = await listMetricHistory(agent.id, 48);
  // listMetricHistory is newest-first; charts want oldest-first and skip samples without a value.
  const series = (pick: (h: (typeof history)[number]) => number | null | undefined): HistoryPoint[] =>
    [...history]
      .reverse()
      .flatMap((h) => {
        const v = pick(h);
        return v == null || !Number.isFinite(v) ? [] : [{ t: new Date(h.collected_at).toISOString(), v }];
      });
  // Tier 2 cards exist only for signals this host actually reported in the last 7 days.
  const recentSeriesNames = await listRecentSeriesNames(agent.id, 7);
  const seriesCards = buildSeriesCards(recentSeriesNames);
  const retentionDays = session.orgId ? await getMetricsRetentionDays(session.orgId) : 60;
  const online = isAgentOnline(agent.last_seen_at);
  const filesystems = filesystemRowsFromJson(latest?.mounts_json, latest?.disks_json);
  const containerRow = await getLatestContainers(agent.id);
  const containers = containerRow
    ? (JSON.parse(containerRow.containers_json) as ContainerMetric[])
    : [];
  const k8sRow = await getLatestK8s(agent.id);
  const k8s = k8sRow
    ? (JSON.parse(k8sRow.summary_json) as K8sClusterMetric)
    : null;
  const smartRow = await getLatestSmart(agent.id);
  const smartDevices = smartRow
    ? (JSON.parse(smartRow.data_json) as SmartDevice[])
    : [];

  const rules = session.orgId ? await listAlertRules(session.orgId) : [];
  const cpuRule = findHostRule(rules, "cpu_percent");
  const memRule = findHostRule(rules, "mem_percent");
  const diskRule = findHostRule(rules, "disk_percent");

  const cpuBand = bandForHostMetric(
    latest ? Number(latest.cpu_percent) : null,
    cpuRule,
    85,
    95,
  );
  const memBand = bandForHostMetric(
    latest ? Number(latest.mem_percent) : null,
    memRule,
    90,
    98,
  );

  const showKubernetes = Boolean(k8s && isK8sCollectionEnabled(k8s));
  const showContainers = containers.length > 0;
  const postureFindings = session.orgId
    ? await listFindings(session.orgId, {
        source: "host_posture",
        agentId: agent.id,
        limit: 100,
      })
    : [];

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-6 py-10">
      <header className="border-b border-border pb-6">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">
          Servers · detail
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">{agent.hostname}</h1>
          <StatusDot online={online} />
        </div>
        <p className="mt-2 font-mono text-xs text-muted">
          {agent.id} · v{agent.version} · cluster {agent.cluster_id ?? "default"} ·
          last seen {new Date(agent.last_seen_at).toISOString()}
        </p>
      </header>

      <section className="grid gap-4 sm:grid-cols-3">
        <MetricCard
          label="CPU %"
          value={fmt(latest?.cpu_percent)}
          band={cpuBand}
          href={`/dashboard/hosts/${agent.id}/cpu`}
        />
        <MetricCard
          label="Memory %"
          value={fmt(latest?.mem_percent)}
          band={memBand}
          href={`/dashboard/hosts/${agent.id}/memory`}
        />
        <MetricCard label="Load 1" value={fmt(latest?.load1)} />
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <ChartCard
          title="CPU"
          href={`/dashboard/hosts/${agent.id}/cpu`}
          points={series((h) => Number(h.cpu_percent))}
        />
        <ChartCard
          title="Memory"
          href={`/dashboard/hosts/${agent.id}/memory`}
          points={series((h) => Number(h.mem_percent))}
        />
        <ChartCard
          title="Load 1"
          kind="load"
          points={series((h) => Number(h.load1))}
        />
        <ChartCard
          title="Root disk"
          href={`/dashboard/hosts/${agent.id}/disk?mount=${encodeURIComponent("/")}`}
          points={series((h) => rootDiskPercent(h.disks_json))}
        />
      </section>

      {seriesCards.length > 0 ? (
        <section className="grid gap-4 md:grid-cols-2" aria-label="Host signals">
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
        </section>
      ) : null}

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
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-[#f8fafb] font-mono text-xs uppercase text-muted">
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
                        <Link href={diskHref} className="text-signal underline">
                          {m.path}
                        </Link>
                      ) : (
                        m.path
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center gap-2">
                        <span
                          className={`h-2 w-2 rounded-full ${bandDotClass(mountBand)}`}
                          aria-hidden
                        />
                        <span className={`font-mono text-xs uppercase ${bandTextClass(mountBand)}`}>
                          {m.present ? mountBand : "missing"}
                        </span>
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">
                      {m.expected ? "yes" : "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">
                      {m.usedPercent != null ? m.usedPercent.toFixed(1) : "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">
                      {formatBytes(m.totalBytes)}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">
                      {m.fsType ?? "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted">
                      {m.device ?? "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {showKubernetes ? (
        <section className="border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide">
              Kubernetes
            </h2>
            <span className="font-mono text-xs text-muted">
              {k8sRow ? `cluster ${k8sRow.cluster_id}` : "none"}
            </span>
          </div>
          <>
            <div className="grid gap-4 px-4 py-4 sm:grid-cols-4">
              <MetricCard label="API" value={k8sApiLabel(k8s!)} />
              <MetricCard
                label="Nodes"
                value={`${k8s!.nodesReady}/${k8s!.nodesTotal}`}
              />
              <MetricCard
                label="Pending / Crash"
                value={`${k8s!.podsPending}/${k8s!.podsCrashLoop}`}
              />
              <MetricCard
                label="Unhealthy deps"
                value={String(k8s!.deploymentsUnhealthy)}
              />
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
                        <span className="text-muted">
                          · {n.podCount}/{n.podCapacity} pods
                        </span>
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
                <p className="font-mono text-xs uppercase tracking-wide text-muted">
                  Pods
                </p>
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

      {showContainers ? (
        <section className="border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide">
              Containers
            </h2>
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

      {smartDevices.length > 0 ? (
        <section className="border border-border bg-surface">
          <div className="border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide">Disk health</h2>
            <p className="mt-1 text-xs text-muted">
              S.M.A.R.T. data reported by the agent.{" "}
              {smartRow ? `Collected ${new Date(smartRow.collected_at).toISOString()}` : ""}
            </p>
          </div>
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-[#f8fafb] font-mono text-xs uppercase text-muted">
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
                  <td className="px-4 py-3 font-mono text-xs">
                    {d.tempC != null ? d.tempC.toFixed(0) : "—"}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">
                    {d.powerOnHours != null ? d.powerOnHours.toLocaleString() : "—"}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">
                    {d.wearPct != null ? `${d.wearPct.toFixed(0)}%` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      <section className="border border-border bg-surface">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide">
            Security / Posture
          </h2>
          <span className="font-mono text-xs text-muted">
            {postureFindings.length} open
            {" · "}
            <Link
              href="/dashboard/security?source=host_posture"
              className="text-signal underline"
            >
              All host posture
            </Link>
          </span>
        </div>
        {postureFindings.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted">
            No host posture findings yet. Install Trivy beside the agent, mount
            the host root (Helm uses{" "}
            <span className="font-mono text-xs">/host</span>), then run{" "}
            <span className="font-mono text-xs">heimdall-agent scan-host</span>{" "}
            or set{" "}
            <span className="font-mono text-xs">HEIMDALL_HOST_POSTURE=1</span>.
            See deploy docs — Trivy is optional and not in the default
            distroless image.
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-[#f8fafb] font-mono text-xs uppercase text-muted">
              <tr>
                <th className="px-4 py-2">Severity</th>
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
                  <td className="px-4 py-3">
                    <Link
                      href={`/dashboard/security/findings/${f.id}`}
                      className="text-signal underline"
                    >
                      {f.title}
                    </Link>
                    {f.cve ? (
                      <span className="ml-2 font-mono text-xs text-muted">
                        {f.cve}
                      </span>
                    ) : (
                      <span className="ml-2 font-mono text-xs text-muted">
                        {f.external_id}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">
                    {f.package_name
                      ? `${f.package_name}@${f.package_version ?? "?"}`
                      : "—"}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-muted">
                    {f.resource ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}

function fmt(v: number | null | undefined) {
  if (v == null || Number.isNaN(Number(v))) return "—";
  return Number(v).toFixed(1);
}

function rootDiskPercent(disksJson?: string) {
  if (!disksJson) return null;
  try {
    const disks = JSON.parse(disksJson) as { mountPoint: string; usedPercent: number }[];
    return disks.find((d) => d.mountPoint === "/")?.usedPercent ?? null;
  } catch {
    return null;
  }
}

function MetricCard({
  label,
  value,
  band,
  href,
}: {
  label: string;
  value: string;
  band?: "green" | "yellow" | "red";
  href?: string;
}) {
  const inner = (
    <>
      <div className="flex items-center gap-2">
        {band ? (
          <span
            className={`h-2 w-2 rounded-full ${bandDotClass(band)}`}
            aria-hidden
          />
        ) : null}
        <p className="font-mono text-xs uppercase tracking-wide text-muted">
          {label}
          {href ? " · history" : null}
        </p>
      </div>
      <p
        className={`mt-2 text-2xl font-semibold ${band ? bandTextClass(band) : "text-foreground"}`}
      >
        {value}
      </p>
    </>
  );
  if (href) {
    return (
      <Link
        href={href}
        className="border border-border bg-surface px-4 py-4 transition hover:border-signal"
      >
        {inner}
      </Link>
    );
  }
  return (
    <div className="border border-border bg-surface px-4 py-4">{inner}</div>
  );
}

function ChartCard({
  title,
  points,
  href,
  kind = "percent",
}: {
  title: string;
  points: HistoryPoint[];
  href?: string;
  kind?: ValueKind;
}) {
  const heading = href ? (
    <Link href={href} className="text-signal underline">
      {title}
    </Link>
  ) : (
    title
  );
  return (
    <div className="border border-border bg-surface px-4 py-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold uppercase tracking-wide">{heading}</h3>
        <span className="font-mono text-xs text-muted">{points.length} pts</span>
      </div>
      <AreaChart points={points} kind={kind} />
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

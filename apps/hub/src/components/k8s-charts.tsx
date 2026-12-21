"use client";

import { useEffect, useRef, useState } from "react";
import { AreaChart, RangeSelector } from "@/components/area-chart";
import {
  PAD,
  buildGeometry,
  formatTime,
  formatValue,
  seriesQuery,
  stackSeries,
  type HistoryPoint,
  type RangeId,
  type ValueKind,
} from "@/lib/charts/chart-math";
import { nodeConditionBadges, type K8sView } from "@/lib/charts/k8s-cards";
import type { K8sNodeUsageMetric } from "@/lib/db/types";

const PALETTE = ["#2563eb", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0891b2", "#be185d", "#65a30d"];
const W = 480;
const H = 160;

export function NodeBadges({ conditions }: { conditions: K8sNodeUsageMetric["conditions"] }) {
  return (
    <div className="flex flex-wrap gap-1" data-testid="node-badges">
      {nodeConditionBadges(conditions).map((b) => (
        <span
          key={b.label}
          className={`border border-border px-2 py-0.5 font-mono text-xs ${b.tone === "ok" ? "text-ok" : "text-danger"}`}
        >
          {b.label}
        </span>
      ))}
    </div>
  );
}

type Usage = { points: HistoryPoint[]; allocatable: number | null } | null;

/** One node: CPU and memory against allocatable (reference line) and pod count against capacity. */
export function NodeUsageCardView({
  name,
  cpu,
  mem,
  pods,
  conditions,
}: {
  name: string;
  cpu: Usage;
  mem: Usage;
  pods: { points: HistoryPoint[]; capacity: number | null } | null;
  conditions?: K8sNodeUsageMetric["conditions"] | null;
}) {
  const block = (label: string, kind: ValueKind, u: Usage) =>
    u ? (
      <div>
        <p className="mb-1 font-mono text-xs text-muted">
          {label}
          {u.allocatable != null ? ` · allocatable ${formatValue(kind, u.allocatable)}` : ""}
        </p>
        <AreaChart points={u.points} kind={kind} reference={u.allocatable ?? undefined} />
      </div>
    ) : null;
  return (
    <div className="border border-border bg-surface px-4 py-4" data-testid="node-card">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-mono text-sm font-semibold">{name}</h3>
        {conditions ? <NodeBadges conditions={conditions} /> : null}
      </div>
      <div className="flex flex-col gap-3">
        {block("CPU", "millicores", cpu)}
        {block("Memory", "bytes", mem)}
        {pods ? (
          <div>
            <p className="mb-1 font-mono text-xs text-muted">
              Pods{pods.capacity != null ? ` · capacity ${pods.capacity}` : ""}
            </p>
            <AreaChart points={pods.points} kind="count" reference={pods.capacity ?? undefined} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Stacked area: one band per layer (namespace) on a shared time axis, with a legend. */
export function StackedAreaChartView({
  layers,
  kind,
}: {
  layers: Array<{ key: string; label: string; points: HistoryPoint[] }>;
  kind: ValueKind;
}) {
  const st = stackSeries(layers);
  if (st.layers.length === 0 || st.times.length === 0) {
    return (
      <div
        className="flex items-center justify-center border border-dashed border-border text-sm text-muted"
        style={{ height: H }}
      >
        No samples in this range.
      </div>
    );
  }
  const g = buildGeometry(
    st.times.map((t) => ({ t, v: st.max })),
    W,
    H,
    kind,
  )!;
  const ih = H - PAD.top - PAD.bottom;
  const y = (v: number) => PAD.top + ih - (Math.min(v, g.yMax) / g.yMax) * ih;
  const f = (n: number) => n.toFixed(1);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="stacked usage chart">
        {[0, 0.5, 1].map((fr) => (
          <text key={fr} x={PAD.left - 4} y={y(g.yMax * fr) + 3} textAnchor="end" fontSize="9" fill="var(--muted)">
            {formatValue(kind, g.yMax * fr)}
          </text>
        ))}
        {st.layers.map((l, li) => {
          const top = g.xs.map((x, i) => `${i === 0 ? "M" : "L"}${f(x)},${f(y(l.upper[i]))}`).join(" ");
          const bottom = [...g.xs]
            .map((x, i) => `L${f(x)},${f(y(l.lower[i]))}`)
            .reverse()
            .join(" ");
          return (
            <path
              key={l.key}
              d={`${top} ${bottom} Z`}
              fill={PALETTE[li % PALETTE.length]}
              fillOpacity="0.55"
              data-testid="stack-band"
            />
          );
        })}
        <text x={PAD.left} y={H - 4} fontSize="9" fill="var(--muted)">
          {formatTime(st.times[0], false)}
        </text>
        <text x={W - PAD.right} y={H - 4} fontSize="9" textAnchor="end" fill="var(--muted)">
          {formatTime(st.times[st.times.length - 1], false)}
        </text>
      </svg>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs">
        {st.layers.map((l, li) => (
          <li key={l.key} className="flex items-center gap-1">
            <span className="inline-block h-2 w-2" style={{ background: PALETTE[li % PALETTE.length] }} />
            {l.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

async function fetchSeries(agentId: string, key: string, range: RangeId): Promise<HistoryPoint[]> {
  const res = await fetch(`/api/v1/agents/${agentId}/metrics/history?${seriesQuery(key, range)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : res.statusText);
  return (body.points ?? []) as HistoryPoint[];
}

/** Loads a set of series for one range; reloads when the key list or range changes. */
function useSeries(agentId: string, keys: string[], retentionDays: number) {
  const [range, setRange] = useState<RangeId>("24h");
  const [data, setData] = useState<Record<string, HistoryPoint[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const joined = keys.join("|");
  useEffect(() => {
    const mine = ++seq.current;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load gated by ids
    setBusy(true);
    setError(null);
    Promise.all(keys.map(async (k) => [k, await fetchSeries(agentId, k, range)] as const))
      .then((e) => mine === seq.current && setData(Object.fromEntries(e)))
      .catch((err) => mine === seq.current && setError(err instanceof Error ? err.message : "load failed"))
      .finally(() => mine === seq.current && setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keys identity is `joined`
  }, [agentId, joined, range]);
  const selector = <RangeSelector value={range} onChange={setRange} retentionDays={retentionDays} disabled={busy} />;
  return { data, error, selector };
}

function Panel({ title, selector, error, children }: { title: string; selector: React.ReactNode; error: string | null; children: React.ReactNode }) {
  return (
    <div className="border border-border bg-surface px-4 py-4" data-testid="series-card">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide">{title}</h3>
        {selector}
      </div>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {children}
    </div>
  );
}

function NodeCard({ agentId, node, retentionDays }: { agentId: string; node: K8sView["nodes"][number]; retentionDays: number }) {
  const keys = [node.cpu?.key, node.mem?.key, node.pods?.key].filter((k): k is string => !!k);
  const { data, error, selector } = useSeries(agentId, keys, retentionDays);
  return (
    <div>
      <div className="mb-1 flex justify-end">{selector}</div>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      <NodeUsageCardView
        name={node.name}
        conditions={node.conditions}
        cpu={node.cpu ? { points: data[node.cpu.key] ?? [], allocatable: node.cpu.allocatable } : null}
        mem={node.mem ? { points: data[node.mem.key] ?? [], allocatable: node.mem.allocatable } : null}
        pods={node.pods ? { points: data[node.pods.key] ?? [], capacity: node.pods.capacity } : null}
      />
    </div>
  );
}

function Stacked({ agentId, title, kind, layers, retentionDays }: { agentId: string; title: string; kind: ValueKind; layers: Array<{ key: string; label: string }>; retentionDays: number }) {
  const { data, error, selector } = useSeries(agentId, layers.map((l) => l.key), retentionDays);
  return (
    <Panel title={title} selector={selector} error={error}>
      <StackedAreaChartView kind={kind} layers={layers.map((l) => ({ ...l, points: data[l.key] ?? [] }))} />
    </Panel>
  );
}

function PodDrillDown({ agentId, pods, retentionDays }: { agentId: string; pods: K8sView["pods"]; retentionDays: number }) {
  const [sel, setSel] = useState(0);
  const pod = pods[Math.min(sel, pods.length - 1)];
  const keys = [pod.cpuKey, pod.memKey].filter((k): k is string => !!k);
  const { data, error, selector } = useSeries(agentId, keys, Math.min(retentionDays, 14));
  return (
    <Panel title="Pod usage" selector={selector} error={error}>
      <select
        aria-label="pod"
        className="mb-3 w-full border border-border bg-surface px-2 py-1 font-mono text-base sm:text-xs"
        value={sel}
        onChange={(e) => setSel(Number(e.target.value))}
      >
        {pods.map((p, i) => (
          <option key={`${p.namespace}/${p.name}`} value={i}>
            {p.namespace}/{p.name}
          </option>
        ))}
      </select>
      <div className="flex flex-col gap-3">
        {pod.cpuKey ? (
          <div>
            <p className="mb-1 font-mono text-xs text-muted">CPU</p>
            <AreaChart points={data[pod.cpuKey] ?? []} kind="millicores" />
          </div>
        ) : null}
        {pod.memKey ? (
          <div>
            <p className="mb-1 font-mono text-xs text-muted">Memory</p>
            <AreaChart points={data[pod.memKey] ?? []} kind="bytes" />
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

/** Kubernetes charts for one agent. Every card is hidden when its series are absent. */
export function K8sCharts({ agentId, view, retentionDays }: { agentId: string; view: K8sView; retentionDays: number }) {
  const { nodes, namespaces, pods } = view;
  if (nodes.length === 0 && namespaces.cpu.length === 0 && namespaces.mem.length === 0 && pods.length === 0) return null;
  return (
    <div className="flex flex-col gap-4 border-t border-border p-4" data-testid="k8s-charts">
      {nodes.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2">
          {nodes.map((n) => (
            <NodeCard key={n.name} agentId={agentId} node={n} retentionDays={retentionDays} />
          ))}
        </div>
      ) : null}
      {namespaces.cpu.length > 0 || namespaces.mem.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2">
          {namespaces.cpu.length > 0 ? (
            <Stacked agentId={agentId} title="CPU by namespace" kind="millicores" layers={namespaces.cpu} retentionDays={retentionDays} />
          ) : null}
          {namespaces.mem.length > 0 ? (
            <Stacked agentId={agentId} title="Memory by namespace" kind="bytes" layers={namespaces.mem} retentionDays={retentionDays} />
          ) : null}
        </div>
      ) : null}
      {pods.length > 0 ? <PodDrillDown agentId={agentId} pods={pods} retentionDays={retentionDays} /> : null}
    </div>
  );
}

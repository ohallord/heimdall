"use client";

import { useEffect, useRef, useState } from "react";
import { AreaChart, RangeSelector } from "@/components/area-chart";
import { seriesQuery, type HistoryPoint, type RangeId, type ValueKind } from "@/lib/charts/chart-math";

export type SeriesData = { key: string; label: string; points: HistoryPoint[] };

/** Presentational card: one small area chart per series (small multiples), shared title. */
export function SeriesCardView({
  title,
  kind,
  series,
  controls,
  error,
}: {
  title: string;
  kind: ValueKind;
  series: SeriesData[];
  controls?: React.ReactNode;
  error?: string | null;
}) {
  if (series.length === 0) return null;
  return (
    <div className="border border-border bg-surface px-4 py-4" data-testid="series-card">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide">{title}</h3>
        {controls}
      </div>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      <div className="flex flex-col gap-3">
        {series.map((s) => (
          <div key={s.key}>
            <p className="mb-1 font-mono text-xs text-muted">{s.label}</p>
            <AreaChart points={s.points} kind={kind} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Host-page card for one signal group. Loads each series from the history API for the chosen range. */
export function SeriesCard({
  agentId,
  title,
  kind,
  series,
  retentionDays,
}: {
  agentId: string;
  title: string;
  kind: ValueKind;
  series: Array<{ key: string; label: string }>;
  retentionDays: number;
}) {
  const [range, setRange] = useState<RangeId>("24h");
  const [data, setData] = useState<Record<string, HistoryPoint[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const keys = series.map((s) => s.key).join("|");

  async function load(next: RangeId) {
    const mine = ++seq.current;
    setRange(next);
    setBusy(true);
    setError(null);
    try {
      const entries = await Promise.all(
        series.map(async (s) => {
          const res = await fetch(`/api/v1/agents/${agentId}/metrics/history?${seriesQuery(s.key, next)}`);
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : res.statusText);
          return [s.key, (body.points ?? []) as HistoryPoint[]] as const;
        }),
      );
      if (mine === seq.current) setData(Object.fromEntries(entries));
    } catch (err) {
      if (mine === seq.current) setError(err instanceof Error ? err.message : "load failed");
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load gated by ids
    void load(range);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial + series identity
  }, [agentId, keys]);

  return (
    <SeriesCardView
      title={title}
      kind={kind}
      error={error}
      series={series.map((s) => ({ ...s, points: data[s.key] ?? [] }))}
      controls={
        <RangeSelector value={range} onChange={(r) => void load(r)} retentionDays={retentionDays} disabled={busy} />
      }
    />
  );
}

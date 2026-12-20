"use client";

import { useEffect, useRef, useState } from "react";
import { AreaChart, RangeSelector } from "@/components/area-chart";
import {
  historyQuery,
  type HistoryPoint,
  type RangeId,
} from "@/lib/charts/chart-math";

export type { HistoryPoint };

type Props = {
  agentId: string;
  metric: "cpu" | "memory" | "disk";
  mount?: string;
  title: string;
  retentionDays: number;
  initialPoints?: HistoryPoint[];
};

/** History view for one host signal: shared area chart plus range selector over the history API. */
export function MetricHistoryChart({
  agentId,
  metric,
  mount,
  title,
  retentionDays,
  initialPoints = [],
}: Props) {
  const [points, setPoints] = useState<HistoryPoint[]>(initialPoints);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [range, setRange] = useState<RangeId>("24h");
  const seq = useRef(0);

  async function load(next: RangeId) {
    const mine = ++seq.current;
    setRange(next);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/v1/agents/${agentId}/metrics/history?${historyQuery({ metric, mount, range: next })}`,
      );
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(typeof body.error === "string" ? body.error : res.statusText);
      }
      if (mine === seq.current) setPoints(body.points ?? []);
    } catch (err) {
      if (mine === seq.current) setError(err instanceof Error ? err.message : "load failed");
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }

  useEffect(() => {
    // Fetch on mount / identity change; load owns busy/error/points state.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load gated by ids
    void load(range);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial + metric/mount
  }, [agentId, metric, mount]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <RangeSelector
          value={range}
          onChange={(r) => void load(r)}
          retentionDays={retentionDays}
          disabled={busy}
        />
        {busy ? <span className="font-mono text-xs text-muted">Loading…</span> : null}
      </div>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      <div className="border border-border bg-surface p-3" aria-label={title}>
        <AreaChart points={points} kind="percent" />
      </div>
      <p className="font-mono text-xs text-muted">
        Hover for values · retention {retentionDays}d · {points.length} points
      </p>
    </div>
  );
}

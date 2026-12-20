"use client";

import { useEffect, useRef, useState } from "react";
import { buildOverviewCards } from "@/lib/charts/overview-cards";
import { OVERVIEW_RANGE_IDS, type OverviewRangeId } from "@/lib/metrics/overview-range";
import { OverviewChartCardView, unitToValueKind } from "./multi-area-chart";
import type { HistoryPoint } from "@/lib/charts/chart-math";

type SeriesMap = Record<string, HistoryPoint[]>;

const RANGE_LABELS: Record<OverviewRangeId, string> = {
  "1h": "1h",
  "6h": "6h",
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
};

/**
 * Fetch the overview series map for the given agent and range.
 * Exactly one HTTP request per call — the batched endpoint returns all card data.
 */
export async function loadOverview(agentId: string, range: OverviewRangeId): Promise<SeriesMap> {
  const res = await fetch(`/api/v1/agents/${agentId}/metrics/overview?range=${range}`);
  const body = (await res.json().catch(() => ({}))) as { series?: SeriesMap; error?: string };
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body.series ?? {};
}

/** Page-level overview grid with a single range selector. */
export function HostOverview({
  agentId,
  retentionDays,
}: {
  agentId: string;
  retentionDays: number;
}) {
  const [range, setRange] = useState<OverviewRangeId>("1h");
  const [data, setData] = useState<SeriesMap | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const MAX_DAYS = retentionDays;

  async function load(r: OverviewRangeId) {
    const mine = ++seq.current;
    setRange(r);
    setBusy(true);
    setError(null);
    try {
      const series = await loadOverview(agentId, r);
      if (mine === seq.current) setData(series);
    } catch (err) {
      if (mine === seq.current)
        setError(err instanceof Error ? err.message : "load failed");
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load
    void load("1h");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, [agentId]);

  const cards = data ? buildOverviewCards(data) : [];

  const RANGE_MS: Record<OverviewRangeId, number> = {
    "1h": 3_600_000,
    "6h": 6 * 3_600_000,
    "24h": 86_400_000,
    "7d": 7 * 86_400_000,
    "30d": 30 * 86_400_000,
  };

  return (
    <div>
      {/* Range selector */}
      <div
        className="mb-4 flex flex-wrap items-center gap-2"
        role="group"
        aria-label="time range"
      >
        {OVERVIEW_RANGE_IDS.map((r) => {
          const over = RANGE_MS[r] > MAX_DAYS * 86_400_000;
          return (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              disabled={busy || over}
              title={over ? `Retention is ${MAX_DAYS}d` : RANGE_LABELS[r]}
              onClick={() => void load(r)}
              className={`border px-3 py-1 font-mono text-xs uppercase tracking-wide ${
                range === r
                  ? "border-signal text-signal"
                  : "border-border text-muted hover:border-signal hover:text-signal"
              } disabled:opacity-40`}
            >
              {RANGE_LABELS[r]}
            </button>
          );
        })}
        {busy ? (
          <span className="font-mono text-xs text-muted" aria-live="polite">
            loading…
          </span>
        ) : null}
      </div>

      {error ? <p className="mb-4 text-sm text-danger">{error}</p> : null}

      {/* Overview card grid */}
      {cards.length === 0 && !busy ? (
        <p className="text-sm text-muted">No overview data yet. Waiting for metrics to arrive.</p>
      ) : (
        <div
          className="grid gap-4 md:grid-cols-2"
          aria-label="Overview metrics"
          data-testid="overview-grid"
        >
          {cards.map((card) => (
            <OverviewChartCardView
              key={card.id}
              id={card.id}
              title={card.title}
              unit={card.unit}
              kind={card.kind}
              series={card.series}
              reference={card.reference}
              valueKind={unitToValueKind(card.unit)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

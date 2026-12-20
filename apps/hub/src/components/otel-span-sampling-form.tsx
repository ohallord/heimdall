"use client";

import { useState } from "react";

type Sampling = {
  enabled: boolean;
  okRate: number;
  slowMs: number;
  dropSelfSql: boolean;
};

export function OtelSpanSamplingForm({
  initial,
  drops,
  canEdit,
}: {
  initial: Sampling;
  drops: Array<{ reason: string; dropped: number }>;
  canEdit: boolean;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [dropSelfSql, setDropSelfSql] = useState(initial.dropSelfSql);
  const [okPct, setOkPct] = useState(String(Math.round(initial.okRate * 100)));
  const [slowMs, setSlowMs] = useState(String(initial.slowMs));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const spanDrops = drops.filter((d) => d.reason.startsWith("span_"));
  const total = spanDrops.reduce((n, d) => n + d.dropped, 0);

  async function save() {
    if (!canEdit) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch("/api/v1/org/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          otelSpanSampling: {
            enabled,
            dropSelfSql,
            okRate: Number(okPct) / 100,
            slowMs: Number(slowMs),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(JSON.stringify(data.error ?? res.statusText));
      const s = data.otelSpanSampling as Sampling | undefined;
      if (s) {
        setEnabled(s.enabled);
        setDropSelfSql(s.dropSelfSql);
        setOkPct(String(Math.round(s.okRate * 100)));
        setSlowMs(String(s.slowMs));
      }
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  const disabled = !canEdit || busy;
  return (
    <div className="border border-border bg-surface">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide">OTel span sampling</h2>
        <p className="mt-1 text-xs text-muted">
          Keeps every error and slow span, drops the hub&apos;s own database spans, and keeps a
          share of the rest by trace. Service rate, error and latency stats are weight-corrected.
          Existing spans are not deleted.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-4 px-4 py-4 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={enabled}
            disabled={disabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span>Sampling enabled</span>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={dropSelfSql}
            disabled={disabled}
            onChange={(e) => setDropSelfSql(e.target.checked)}
          />
          <span>Drop hub SQL spans</span>
        </label>
        <label className="flex items-center gap-2">
          <span>Keep healthy traces (%)</span>
          <input
            type="number"
            min={1}
            max={100}
            value={okPct}
            disabled={disabled}
            onChange={(e) => setOkPct(e.target.value)}
            className="w-20 border border-border bg-background px-2 py-1"
          />
        </label>
        <label className="flex items-center gap-2">
          <span>Always keep slower than (ms)</span>
          <input
            type="number"
            min={100}
            max={60000}
            value={slowMs}
            disabled={disabled}
            onChange={(e) => setSlowMs(e.target.value)}
            className="w-24 border border-border bg-background px-2 py-1"
          />
        </label>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void save()}
          className="border border-border px-3 py-1 disabled:opacity-50"
        >
          Save
        </button>
        {saved ? <span className="text-xs text-muted">Saved.</span> : null}
        <p className="w-full text-xs text-muted">
          Dropped in the last 30 days: <span className="font-mono">{total}</span>
          {spanDrops.length > 0
            ? ` (${spanDrops.map((d) => `${d.reason}: ${d.dropped}`).join(", ")})`
            : ""}
        </p>
        {!canEdit ? <p className="text-xs text-muted">Requires operator or admin.</p> : null}
      </div>
      {error ? <p className="px-4 pb-4 text-sm text-danger">{error}</p> : null}
    </div>
  );
}

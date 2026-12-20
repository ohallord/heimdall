"use client";

import { useState } from "react";

export function OtelFilterForm({
  initialEnabled,
  drops,
  canEdit,
}: {
  initialEnabled: boolean;
  drops: Array<{ reason: string; dropped: number }>;
  canEdit: boolean;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const metricDrops = drops.filter((d) => d.reason.startsWith("metric_"));
  const total = metricDrops.reduce((n, d) => n + d.dropped, 0);

  async function toggle(next: boolean) {
    if (!canEdit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/v1/org/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ otelMetricFilter: { enabled: next } }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(JSON.stringify(data.error ?? res.statusText));
      setEnabled(Boolean(data.otelMetricFilter?.enabled));
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border border-border bg-surface">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide">
          OTel host-metric noise filter
        </h2>
        <p className="mt-1 text-xs text-muted">
          Drops virtual-interface network points (veth, lxc, cali, lo) and
          pseudo-filesystem points (snap, overlay, tmpfs, kubelet mounts) at ingest. Existing
          rows are not deleted.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-4 px-4 py-4 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!canEdit || busy}
            onChange={(e) => void toggle(e.target.checked)}
          />
          <span>Filter enabled</span>
        </label>
        <p className="text-xs text-muted">
          Dropped in the last 30 days: <span className="font-mono">{total}</span>
          {metricDrops.length > 0
            ? ` (${metricDrops.map((d) => `${d.reason}: ${d.dropped}`).join(", ")})`
            : ""}
        </p>
        {!canEdit ? <p className="text-xs text-muted">Requires operator or admin.</p> : null}
      </div>
      {error ? <p className="px-4 pb-4 text-sm text-danger">{error}</p> : null}
    </div>
  );
}

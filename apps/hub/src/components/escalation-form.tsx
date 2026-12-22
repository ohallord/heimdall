"use client";

import { useState } from "react";

export function EscalationForm({
  initialChannelId,
  initialDelayMinutes,
  channels,
  canEdit,
}: {
  initialChannelId: string | null;
  initialDelayMinutes: number;
  channels: { id: string; label: string }[];
  canEdit: boolean;
}) {
  const [channelId, setChannelId] = useState(initialChannelId ?? "");
  const [delay, setDelay] = useState(initialDelayMinutes);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const valid = Number.isInteger(delay) && delay >= 1 && delay <= 1440;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit || !valid) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/v1/org/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ alertEscalation: { channelId: channelId || null, delayMinutes: delay } }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(typeof data.error === "string" ? data.error : JSON.stringify(data.error ?? res.statusText));
      }
      setMessage(channelId ? `Unacknowledged alerts escalate after ${delay} min.` : "Escalation is off.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="border border-border bg-surface">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide">Escalation</h2>
        <p className="mt-1 text-xs text-muted">
          If an alert is not acknowledged within the delay, notify one more channel once. Acknowledging or recovering
          cancels it. Applies to new alerts.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3 px-4 py-3 min-w-0">
        <label className="flex flex-col gap-1 text-xs min-w-0 flex-1">
          Escalate to
          <select
            disabled={!canEdit}
            value={channelId}
            onChange={(e) => setChannelId(e.target.value)}
            className="w-full max-w-full min-w-0 border border-border bg-surface px-2 py-1 font-mono text-base sm:text-xs"
          >
            <option value="">Off</option>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          After (minutes)
          <input
            type="number"
            min={1}
            max={1440}
            disabled={!canEdit}
            value={delay}
            onChange={(e) => setDelay(Number(e.target.value))}
            className="w-24 border border-border bg-surface px-2 py-1 font-mono text-base sm:text-xs"
          />
        </label>
        {canEdit ? (
          <button type="submit" disabled={busy || !valid} className="border border-border bg-surface px-3 py-1 font-mono text-xs uppercase">
            Save
          </button>
        ) : null}
      </div>
      {message ? <p className="px-4 pb-3 text-xs text-muted">{message}</p> : null}
      {error ? <p className="px-4 pb-3 text-xs text-danger">{error}</p> : null}
    </form>
  );
}

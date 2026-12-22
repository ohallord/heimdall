"use client";

import { useState } from "react";

type FindingsAlarmMinSeverity = "off" | "low" | "medium" | "high" | "critical";

const SEVERITY_OPTIONS: { value: FindingsAlarmMinSeverity; label: string }[] = [
  { value: "off", label: "Off (never raise alarms)" },
  { value: "low", label: "Low and above" },
  { value: "medium", label: "Medium and above" },
  { value: "high", label: "High and above (default)" },
  { value: "critical", label: "Critical only" },
];

export function CriticalFindingsAlarmsForm({
  initialMinSeverity,
  canEdit,
}: {
  /** Phase 40: min-severity value from GET /api/v1/org/settings. */
  initialMinSeverity?: FindingsAlarmMinSeverity;
  /** @deprecated Use initialMinSeverity. Back-compat: false → 'off', true → 'high'. */
  initialEnabled?: boolean;
  canEdit: boolean;
}) {
  const deriveInitial = (): FindingsAlarmMinSeverity => {
    if (initialMinSeverity) return initialMinSeverity;
    return "high";
  };

  const [minSeverity, setMinSeverity] = useState<FindingsAlarmMinSeverity>(deriveInitial());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/v1/org/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ findingsAlarmMinSeverity: minSeverity }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data.error === "string"
            ? data.error
            : JSON.stringify(data.error ?? res.statusText),
        );
      }
      const saved: FindingsAlarmMinSeverity = data.findingsAlarmMinSeverity ?? "high";
      setMinSeverity(saved);
      setMessage(
        saved === "off"
          ? "Findings will not open Alarms."
          : `Findings at severity ${saved} and above will open Alarms.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <div className="border border-border bg-surface">
        <div className="border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide">
            Findings → Alarms
          </h2>
          <p className="mt-1 text-xs text-muted">
            Raise alarms for newly ingested findings at or above a severity threshold.
            Alarms use a stable fingerprint so muting or dismissing one suppresses
            re-notification until the finding reopens or its severity increases.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-4 px-4 py-4">
          <label className="flex items-center gap-2 text-sm">
            Raise alarms for findings at or above:
            <select
              value={minSeverity}
              disabled={!canEdit || busy}
              onChange={(e) => setMinSeverity(e.target.value as FindingsAlarmMinSeverity)}
              className="border border-border bg-background px-2 py-1 text-base sm:text-sm disabled:opacity-50"
            >
              {SEVERITY_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {canEdit ? (
            <button
              type="submit"
              disabled={busy}
              className="border border-border bg-background px-4 py-2 text-sm font-medium hover:border-signal disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          ) : (
            <p className="text-xs text-muted">Requires operator or admin.</p>
          )}
        </div>
        {message ? <p className="px-4 pb-4 text-sm text-signal">{message}</p> : null}
        {error ? <p className="px-4 pb-4 text-sm text-danger">{error}</p> : null}
      </div>
    </form>
  );
}

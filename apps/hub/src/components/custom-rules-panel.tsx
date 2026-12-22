"use client";

import { useState } from "react";
import { apiErrorMessage } from "@/lib/api-error";

export type CustomRuleView = {
  id: string;
  kind: "metric" | "log";
  name: string;
  metric: string;
  operator: string;
  threshold: number;
  enabled: boolean;
  sustainSeconds: number | null;
  severity: "warning" | "critical" | null;
  channelIds: string[] | null;
  logPattern: string | null;
};

export type ChannelOption = { id: string; kind: string };

const OPERATORS = [
  ["gt", ">"],
  ["gte", "≥"],
  ["lt", "<"],
  ["lte", "≤"],
  ["eq", "="],
] as const;

const OPERATOR_SYMBOL: Record<string, string> = Object.fromEntries(OPERATORS);

function describe(r: CustomRuleView): string {
  if (r.kind === "log") return `log line contains "${r.logPattern ?? ""}"`;
  const sustain = r.sustainSeconds == null ? "org default window" : `for ${r.sustainSeconds}s`;
  return `${r.metric} ${OPERATOR_SYMBOL[r.operator] ?? r.operator} ${r.threshold}, ${sustain}`;
}

export function CustomRulesPanel({
  initial,
  metrics,
  channels,
  canWrite,
}: {
  initial: CustomRuleView[];
  metrics: readonly string[];
  channels: ChannelOption[];
  canWrite: boolean;
}) {
  const [rules, setRules] = useState(initial);
  const [kind, setKind] = useState<"metric" | "log">("metric");
  const [name, setName] = useState("");
  const [metric, setMetric] = useState(metrics[0] ?? "cpu_percent");
  const [operator, setOperator] = useState("gte");
  const [threshold, setThreshold] = useState("90");
  const [sustain, setSustain] = useState("120");
  const [pattern, setPattern] = useState("");
  const [severity, setSeverity] = useState<"warning" | "critical">("warning");
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(method: string, id: string, body?: unknown) {
    const res = await fetch(`/api/v1/alerts/rules${id ? `/${id}` : ""}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(apiErrorMessage(data, "request failed"));
    return data as { rule?: CustomRuleView };
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    setBusy(true);
    setError(null);
    try {
      const common = { name, severity, channelIds: picked.length > 0 ? picked : null };
      const payload =
        kind === "log"
          ? { kind, logPattern: pattern, ...common }
          : {
              kind,
              metric,
              operator,
              threshold: Number(threshold),
              sustainSeconds: sustain.trim() === "" ? null : Number(sustain),
              ...common,
            };
      const data = await call("POST", "", payload);
      if (data.rule) setRules((prev) => [...prev, data.rule!]);
      setName("");
      setPattern("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(r: CustomRuleView) {
    setBusy(true);
    setError(null);
    try {
      await call("PATCH", r.id, { enabled: !r.enabled });
      setRules((prev) => prev.map((x) => (x.id === r.id ? { ...x, enabled: !r.enabled } : x)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "update failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(r: CustomRuleView) {
    if (!window.confirm(`Delete rule "${r.name}"?`)) return;
    setBusy(true);
    setError(null);
    try {
      await call("DELETE", r.id);
      setRules((prev) => prev.filter((x) => x.id !== r.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "delete failed");
    } finally {
      setBusy(false);
    }
  }

  const field = "border border-border bg-background px-3 py-2 text-base sm:text-sm disabled:opacity-50";

  return (
    <div className="border border-border bg-surface">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide">Custom alert rules</h2>
        <p className="mt-1 text-xs text-muted">
          Alert on a stored metric crossing a threshold, or on log lines containing a text snippet. Rules use the
          same sustain window, mute, quiet hours and auto-recovery as the built-in alerts. Log text is matched as a
          plain, case-insensitive substring (no regular expressions).
        </p>
      </div>
      {rules.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted">No custom rules yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {rules.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className="font-medium">{r.name}</span>
              <span className="font-mono text-xs text-muted">{describe(r)}</span>
              <span className="text-xs uppercase tracking-wide text-muted">{r.severity}</span>
              <span className="text-xs text-muted">
                {r.channelIds ? `${r.channelIds.length} channel(s)` : "all channels"}
              </span>
              <span className="ml-auto flex gap-2">
                {canWrite ? (
                  <>
                    <button type="button" disabled={busy} onClick={() => toggle(r)} className={field}>
                      {r.enabled ? "Disable" : "Enable"}
                    </button>
                    <button type="button" disabled={busy} onClick={() => remove(r)} className={field}>
                      Delete
                    </button>
                  </>
                ) : (
                  <span className="text-xs text-muted">{r.enabled ? "enabled" : "disabled"}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
        <form onSubmit={add} className="flex flex-wrap items-end gap-3 border-t border-border px-4 py-4">
          <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
            Type
            <select className={field} value={kind} onChange={(e) => setKind(e.target.value as "metric" | "log")}>
              <option value="metric">Metric threshold</option>
              <option value="log">Log text</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
            Name
            <input className={field} value={name} maxLength={80} required onChange={(e) => setName(e.target.value)} />
          </label>
          {kind === "metric" ? (
            <>
              <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
                Metric
                <select className={field} value={metric} onChange={(e) => setMetric(e.target.value)}>
                  {metrics.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
                Operator
                <select className={field} value={operator} onChange={(e) => setOperator(e.target.value)}>
                  {OPERATORS.map(([v, sym]) => (
                    <option key={v} value={v}>
                      {sym}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
                Threshold
                <input className={`${field} w-24 font-mono`} type="number" step="any" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
                Sustain (s)
                <input className={`${field} w-24 font-mono`} type="number" min={0} max={3600} placeholder="org" value={sustain} onChange={(e) => setSustain(e.target.value)} />
              </label>
            </>
          ) : (
            <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
              Log text contains
              <input className={`${field} w-64`} value={pattern} maxLength={120} required onChange={(e) => setPattern(e.target.value)} />
            </label>
          )}
          <label className="flex flex-col gap-1 text-xs uppercase tracking-wide text-muted">
            Severity
            <select className={field} value={severity} onChange={(e) => setSeverity(e.target.value as "warning" | "critical")}>
              <option value="warning">warning</option>
              <option value="critical">critical</option>
            </select>
          </label>
          {channels.length > 0 ? (
            <fieldset className="flex flex-col gap-1 text-xs text-muted">
              <legend className="uppercase tracking-wide">Channels (none = all)</legend>
              <div className="flex gap-3">
                {channels.map((c) => (
                  <label key={c.id} className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={picked.includes(c.id)}
                      onChange={(e) =>
                        setPicked((prev) => (e.target.checked ? [...prev, c.id] : prev.filter((x) => x !== c.id)))
                      }
                    />
                    {c.kind}
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          <button type="submit" disabled={busy} className="border border-border bg-background px-4 py-2 text-sm font-medium hover:border-signal disabled:opacity-50">
            {busy ? "Saving…" : "Add rule"}
          </button>
        </form>
      ) : (
        <p className="border-t border-border px-4 py-3 text-xs text-muted">Requires operator or admin.</p>
      )}
      {error ? <p className="px-4 pb-4 text-sm text-danger">{error}</p> : null}
    </div>
  );
}

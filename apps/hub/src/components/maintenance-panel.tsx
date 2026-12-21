"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export type MaintenanceWindowView = {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  scopeHost: string | null;
};

const inputCls = "border border-border bg-surface px-2 py-1 font-mono text-base sm:text-xs";

export function MaintenancePanel({
  initial,
  hosts,
  canWrite,
}: {
  initial: MaintenanceWindowView[];
  hosts: string[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [scopeHost, setScopeHost] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(path: string, init: RequestInit) {
    const res = await fetch(path, { ...init, headers: { "content-type": "application/json" } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data.error === "string" ? data.error : JSON.stringify(data.error ?? res.statusText));
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // datetime-local values are the browser's local time; send them as UTC instants.
      await call("/api/v1/alerts/maintenance", {
        method: "POST",
        body: JSON.stringify({
          name,
          startsAt: new Date(startsAt).toISOString(),
          endsAt: new Date(endsAt).toISOString(),
          scopeHost: scopeHost || null,
        }),
      });
      setName("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    try {
      await call(`/api/v1/alerts/maintenance/${id}`, { method: "DELETE" });
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "delete failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border border-border bg-surface">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide">Maintenance windows</h2>
        <p className="mt-1 text-xs text-muted">
          Alerts that open inside a window are recorded but not sent. Scope a window to one host or all hosts.
        </p>
      </div>
      <ul className="divide-y divide-border">
        {initial.length === 0 ? <li className="px-4 py-3 text-xs text-muted">No windows scheduled.</li> : null}
        {initial.map((w) => (
          <li key={w.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs">
            <span>
              <span className="font-semibold">{w.name}</span>{" "}
              <span className="font-mono text-muted">
                {new Date(w.startsAt).toLocaleString()} to {new Date(w.endsAt).toLocaleString()} ·{" "}
                {w.scopeHost ?? "all hosts"}
              </span>
            </span>
            {canWrite ? (
              <button type="button" disabled={busy} onClick={() => remove(w.id)} className={inputCls}>
                Delete
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {canWrite ? (
        <form onSubmit={add} className="flex flex-wrap items-end gap-3 border-t border-border px-4 py-3">
          <label className="flex flex-col gap-1 text-xs">
            Name
            <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Starts
            <input required type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Ends
            <input required type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Scope
            <select value={scopeHost} onChange={(e) => setScopeHost(e.target.value)} className={inputCls}>
              <option value="">All hosts</option>
              {hosts.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy} className="border border-border bg-surface px-3 py-1 font-mono text-xs uppercase">
            Add window
          </button>
        </form>
      ) : null}
      {error ? <p className="px-4 pb-3 text-xs text-danger">{error}</p> : null}
    </div>
  );
}

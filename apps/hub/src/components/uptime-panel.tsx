"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiErrorMessage } from "@/lib/api-error";
import type { UptimeCheckView } from "@/lib/uptime/store";
import { DataCards } from "@/components/data-cards";
import { ScrollTable } from "@/components/scroll-table";

const STATUS_CLASS: Record<string, string> = { up: "text-ok", down: "text-danger" };

const PLACEHOLDER = {
  http: "https://example.com/health",
  tcp: "db.example.com:5432",
  tls: "example.com (port 443) or example.com:8443",
  keyword: "https://example.com/health",
  dns: "example.com",
  ping: "host.example.com or 203.0.113.7",
  heartbeat: "(none: a push URL is generated)",
} as const;

type Kind = keyof typeof PLACEHOLDER;

export function UptimePanel({
  initial,
  canWrite,
  availability = {},
  sloByCheckId = {},
}: {
  initial: UptimeCheckView[];
  canWrite: boolean;
  availability?: Record<string, number | null>;
  sloByCheckId?: Record<string, { objective: number; budgetRemaining: number } | null>;
}) {
  const router = useRouter();
  const [checks, setChecks] = useState(initial);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Kind>("http");
  const [target, setTarget] = useState("");
  const [interval, setIntervalSeconds] = useState("60");
  const [expected, setExpected] = useState("");
  const [warnDays, setWarnDays] = useState("14");
  const [keyword, setKeyword] = useState("");
  const [dnsType, setDnsType] = useState("A");
  const [dnsExpected, setDnsExpected] = useState("");
  const [statusPublic, setStatusPublic] = useState(false);
  const [pushUrl, setPushUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(method: string, qs: string, body?: unknown) {
    const res = await fetch(`/api/v1/uptime${qs}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(apiErrorMessage(data, "request failed"));
    return data as { check?: UptimeCheckView; heartbeatPath?: string };
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        name,
        kind,
        target: kind === "heartbeat" ? "" : target,
        intervalSeconds: Number(interval),
        statusPublic,
      };
      if (kind === "keyword") payload.keyword = keyword;
      if (kind === "dns") {
        payload.dnsRecordType = dnsType;
        if (dnsExpected) payload.dnsExpected = dnsExpected;
      }
      if ((kind === "http") && expected) payload.expectedStatus = Number(expected);
      if (kind === "tls") payload.tlsWarnDays = Number(warnDays);
      const { check, heartbeatPath } = await call("POST", "", payload);
      if (check) setChecks((prev) => [...prev, check]);
      setPushUrl(heartbeatPath ? `${window.location.origin}${heartbeatPath}` : null);
      setName("");
      setTarget("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "add failed");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(c: UptimeCheckView) {
    setError(null);
    try {
      const { check } = await call("PATCH", "", { id: c.id, enabled: !c.enabled });
      if (check) setChecks((prev) => prev.map((x) => (x.id === c.id ? check : x)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "update failed");
    }
  }

  async function togglePublic(c: UptimeCheckView) {
    setError(null);
    try {
      const { check } = await call("PATCH", "", { id: c.id, statusPublic: !c.statusPublic });
      if (check) setChecks((prev) => prev.map((x) => (x.id === c.id ? check : x)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "update failed");
    }
  }

  async function remove(c: UptimeCheckView) {
    if (!window.confirm(`Delete the check "${c.name}"?`)) return;
    setError(null);
    try {
      await call("DELETE", `?id=${encodeURIComponent(c.id)}`);
      setChecks((prev) => prev.filter((x) => x.id !== c.id));
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "delete failed");
    }
  }

  const input = "border border-border bg-background px-2 py-1 text-base sm:text-sm";

  return (
    <div className="flex flex-col gap-6">
      {error ? <p className="text-sm text-danger">{error}</p> : null}

      <DataCards
        rows={checks}
        keyFn={(c) => c.id}
        fields={[
          {
            label: "Status",
            status: true,
            value: (c) =>
              !c.enabled ? (
                <span className="font-mono text-xs text-muted">paused</span>
              ) : c.lastStatus ? (
                <span className={`font-mono text-xs ${STATUS_CLASS[c.lastStatus] ?? ""}`}>
                  {c.lastStatus}
                </span>
              ) : (
                <span className="font-mono text-xs text-muted">pending</span>
              ),
          },
          {
            label: "Check",
            primary: true,
            value: (c) => (
              <>
                {c.name}
                <span className="ml-1 font-mono text-[10px] text-muted">
                  {c.kind}
                  {c.target ? ` · ${c.target}` : ""}
                </span>
              </>
            ),
          },
          {
            label: "Latency",
            value: (c) => c.lastLatencyMs != null ? `${c.lastLatencyMs} ms` : "—",
          },
          {
            label: "30d avail",
            value: (c) =>
              availability[c.id] != null
                ? `${(availability[c.id]! * 100).toFixed(2)}%`
                : "—",
          },
          {
            label: "Every",
            value: (c) => `${c.intervalSeconds}s`,
          },
        ]}
        emptyMessage="No checks yet."
      />
      <div className="hidden md:block border border-border bg-surface">
      <ScrollTable>
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border bg-background font-mono text-xs uppercase text-muted">
            <tr>
              <th className="px-4 py-2">Check</th>
              <th className="px-4 py-2">Status</th>
              <th className="px-4 py-2">Latency</th>
              <th className="px-4 py-2">Every</th>
              <th className="px-4 py-2">30d avail</th>
              <th className="px-4 py-2">Last run</th>
              {canWrite ? <th className="px-4 py-2" /> : null}
            </tr>
          </thead>
          <tbody>
            {checks.map((c) => (
              <tr key={c.id} className="border-b border-border align-top last:border-0">
                <td className="px-4 py-3">
                  <p className="font-medium">{c.name}</p>
                  <p className="font-mono text-xs text-muted">
                    {c.kind}
                    {c.target ? ` · ${c.target}` : ""}
                    {c.kind === "heartbeat" ? ` · last push ${c.heartbeatLastPingAt ? new Date(c.heartbeatLastPingAt).toLocaleString() : "never"}` : ""}
                    {c.statusPublic ? " · on /status" : ""}
                  </p>
                </td>
                <td className="px-4 py-3">
                  {!c.enabled ? (
                    <span className="text-muted">paused</span>
                  ) : c.lastStatus ? (
                    <span className={STATUS_CLASS[c.lastStatus]}>{c.lastStatus}</span>
                  ) : (
                    <span className="text-muted">pending</span>
                  )}
                  {c.lastStatus === "down" && c.lastError ? (
                    <p className="max-w-xs break-words font-mono text-xs text-muted">{c.lastError}</p>
                  ) : null}
                </td>
                <td className="px-4 py-3 font-mono text-xs">{c.lastLatencyMs != null ? `${c.lastLatencyMs} ms` : "—"}</td>
                <td className="px-4 py-3 font-mono text-xs">{c.intervalSeconds}s</td>
                <td className="px-4 py-3 font-mono text-xs">
                  {availability[c.id] != null
                    ? `${(availability[c.id]! * 100).toFixed(2)}%`
                    : "—"}
                  {sloByCheckId[c.id] ? (
                    <span className="ml-1 text-muted">
                      {` / ${(sloByCheckId[c.id]!.objective * 100).toFixed(2)}% SLO`}
                      {` · ${(sloByCheckId[c.id]!.budgetRemaining * 100).toFixed(0)}% budget`}
                    </span>
                  ) : null}
                </td>
                <td className="px-4 py-3 font-mono text-xs">{c.lastRunAt ? new Date(c.lastRunAt).toLocaleString() : "—"}</td>
                {canWrite ? (
                  <td className="whitespace-nowrap px-4 py-3 text-right">
                    <button type="button" onClick={() => void togglePublic(c)} className="mr-3 text-xs underline">
                      {c.statusPublic ? "Hide from /status" : "Show on /status"}
                    </button>
                    <button type="button" onClick={() => void toggle(c)} className="mr-3 text-xs underline">
                      {c.enabled ? "Pause" : "Resume"}
                    </button>
                    <button type="button" onClick={() => void remove(c)} className="text-xs text-danger underline">
                      Delete
                    </button>
                  </td>
                ) : null}
              </tr>
            ))}
            {checks.length === 0 ? (
              <tr>
                <td colSpan={canWrite ? 7 : 6} className="px-4 py-6 text-muted">
                  No checks yet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </ScrollTable>
      </div>

      {canWrite ? (
        <form onSubmit={add} className="flex flex-col gap-3 border border-border bg-surface p-4">
          <h2 className="text-sm font-semibold uppercase tracking-wide">Add a check</h2>
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-col gap-1 text-xs text-muted">
              Name
              <input className={input} value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              Type
              <select className={input} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="http">HTTP(S)</option>
                <option value="tcp">TCP port</option>
                <option value="tls">TLS certificate</option>
                <option value="keyword">Keyword in page</option>
                <option value="dns">DNS record</option>
                <option value="ping">Ping (ICMP)</option>
                <option value="heartbeat">Heartbeat (push)</option>
              </select>
            </label>
            <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs text-muted">
              Target
              <input
                className={`${input} font-mono`}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                placeholder={PLACEHOLDER[kind]}
                required={kind !== "heartbeat"}
                disabled={kind === "heartbeat"}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              {kind === "heartbeat" ? "Alert if silent for (s)" : "Every (s)"}
              <input className={`${input} w-24`} type="number" min={30} max={86400} value={interval} onChange={(e) => setIntervalSeconds(e.target.value)} />
            </label>
            {kind === "http" ? (
              <label className="flex flex-col gap-1 text-xs text-muted">
                Expected status
                <input className={`${input} w-28`} type="number" min={100} max={599} placeholder="any 2xx/3xx" value={expected} onChange={(e) => setExpected(e.target.value)} />
              </label>
            ) : null}
            {kind === "keyword" ? (
              <label className="flex flex-col gap-1 text-xs text-muted">
                Keyword that must appear
                <input className={input} value={keyword} onChange={(e) => setKeyword(e.target.value)} required maxLength={200} />
              </label>
            ) : null}
            {kind === "dns" ? (
              <>
                <label className="flex flex-col gap-1 text-xs text-muted">
                  Record
                  <select className={input} value={dnsType} onChange={(e) => setDnsType(e.target.value)}>
                    {["A", "AAAA", "CNAME", "MX", "TXT", "NS"].map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted">
                  Expected answer (optional)
                  <input className={`${input} font-mono`} value={dnsExpected} onChange={(e) => setDnsExpected(e.target.value)} maxLength={255} />
                </label>
              </>
            ) : null}
            {kind === "tls" ? (
              <label className="flex flex-col gap-1 text-xs text-muted">
                Warn (days left)
                <input className={`${input} w-24`} type="number" min={1} max={365} value={warnDays} onChange={(e) => setWarnDays(e.target.value)} />
              </label>
            ) : null}
          </div>
          <label className="flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={statusPublic} onChange={(e) => setStatusPublic(e.target.checked)} />
            Show on the public status page (/status, name and up/down only)
          </label>
          {pushUrl ? (
            <p className="break-all border border-border bg-background p-2 font-mono text-xs">
              Push URL (shown once, call it with GET or POST from your job): {pushUrl}
            </p>
          ) : null}
          <button
            type="submit"
            disabled={busy}
            className="self-start border border-signal bg-signal px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Adding…" : "Add check"}
          </button>
          <p className="text-xs text-muted">
            Private and loopback targets are refused unless allowed with HEIMDALL_ALLOW_PRIVATE_HOSTS on the hub.
          </p>
        </form>
      ) : (
        <p className="text-sm text-muted">Adding checks requires operator or admin role.</p>
      )}
    </div>
  );
}

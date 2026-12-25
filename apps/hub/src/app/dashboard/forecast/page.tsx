import Link from "next/link";
import { redirect } from "next/navigation";
import { EmptyState } from "@/components/empty-state";
import { ScrollTable } from "@/components/scroll-table";
import { getSession } from "@/lib/auth/session";
import { isSetupComplete } from "@/lib/db/store";
import { forecastDisk, type MountForecast } from "@/lib/forecast/disk";

export const dynamic = "force-dynamic";

function days(v: number | null): string {
  if (v == null) return "—";
  if (v === 0) return "now";
  return v < 1 ? "<1 d" : `${Math.round(v)} d`;
}

function Row({ m }: { m: MountForecast }) {
  return (
    <tr className="border-t border-border">
      <td className="px-4 py-2">
        <Link href={`/dashboard/hosts/${m.agentId}`} className="hover:text-signal">
          {m.hostname}
        </Link>
      </td>
      <td className="px-4 py-2 font-mono">{m.mount}</td>
      <td className="px-4 py-2 font-mono">{m.currentPct.toFixed(1)}%</td>
      <td className="px-4 py-2 font-mono">
        {m.slopePerDay > 0 ? `+${m.slopePerDay.toFixed(2)}` : m.slopePerDay.toFixed(2)} pp/d
      </td>
      <td className="px-4 py-2 font-mono">{days(m.daysTo90)}</td>
      <td className="px-4 py-2 font-mono font-semibold">{days(m.daysTo95)}</td>
      <td className="px-4 py-2 font-mono">{days(m.daysTo100)}</td>
      <td className="px-4 py-2 font-mono text-xs text-muted">
        {m.confidence === "low" ? "low" : "ok"} · r² {m.r2.toFixed(2)} · {Math.round(m.spanDays)}d {m.basis}
      </td>
    </tr>
  );
}

export default async function ForecastPage() {
  if (!(await isSetupComplete())) redirect("/setup");
  const session = await getSession();
  if (!session.isLoggedIn) redirect("/login");
  if (session.role === "admin" && !session.mfaVerified) redirect("/mfa/enroll");

  const mounts = session.orgId ? await forecastDisk(session.orgId) : [];

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-10">
      <header className="border-b border-border pb-6">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">Forecast</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Disk fill</h1>
        <p className="mt-2 text-sm text-muted">
          A straight line fitted to up to 90 days of hourly per-mount usage, soonest 95% first. Mounts that are flat or
          shrinking show no date. Low confidence means under 7 days of data or an uneven trend; treat the date as a hint.
        </p>
      </header>
      <section className="border border-border bg-surface">
        {mounts.length === 0 ? (
          <EmptyState>No mount history yet. Hourly rollups appear after the first complete hour.</EmptyState>
        ) : (
          <ScrollTable>
          <table className="w-full text-left text-sm">
            <thead className="font-mono text-xs uppercase tracking-wide text-muted">
              <tr>
                <th className="px-4 py-2">Host</th>
                <th className="px-4 py-2">Mount</th>
                <th className="px-4 py-2">Used</th>
                <th className="px-4 py-2">Trend</th>
                <th className="px-4 py-2">90%</th>
                <th className="px-4 py-2">95%</th>
                <th className="px-4 py-2">100%</th>
                <th className="px-4 py-2">Fit</th>
              </tr>
            </thead>
            <tbody>
              {mounts.map((m) => (
                <Row key={`${m.agentId}:${m.mount}`} m={m} />
              ))}
            </tbody>
          </table>
          </ScrollTable>
        )}
      </section>
    </main>
  );
}

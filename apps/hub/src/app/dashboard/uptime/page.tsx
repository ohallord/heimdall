import { redirect } from "next/navigation";
import { UptimePanel } from "@/components/uptime-panel";
import { getSession } from "@/lib/auth/session";
import { isSetupComplete } from "@/lib/db/store";
import { can } from "@/lib/rbac/permissions";
import { computeAvailability, computeBudgetRemaining } from "@/lib/slo/math";
import { listSlos, listUptimeAvailability } from "@/lib/slo/store";
import { listUptimeChecks, toView } from "@/lib/uptime/store";

export const dynamic = "force-dynamic";

export default async function UptimePage() {
  if (!(await isSetupComplete())) redirect("/setup");
  const session = await getSession();
  if (!session.isLoggedIn) redirect("/login");
  if (session.role === "admin" && !session.mfaVerified) redirect("/mfa/enroll");

  const orgId = session.orgId;
  const [rawChecks, availMap, sloRows] = orgId
    ? await Promise.all([
        listUptimeChecks(orgId).then((cs) => cs.map(toView)),
        listUptimeAvailability(orgId, 30),
        listSlos(orgId),
      ])
    : [[], new Map(), []];

  // Availability percentage per check (null = no data → "—").
  const availability: Record<string, number | null> = {};
  for (const c of rawChecks) {
    const agg = availMap.get(c.id);
    availability[c.id] = agg ? computeAvailability(agg.failures, agg.total) : null;
  }

  // SLO badge per check: { objective, budgetRemaining } or null.
  const sloByCheckId: Record<string, { objective: number; budgetRemaining: number } | null> = {};
  for (const slo of sloRows.filter((s) => s.target_kind === "uptime")) {
    const agg = availMap.get(slo.target_id);
    const budget = agg
      ? computeBudgetRemaining(agg.failures, agg.total, Number(slo.objective))
      : 1;
    sloByCheckId[slo.target_id] = { objective: Number(slo.objective), budgetRemaining: budget };
  }

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-10">
      <header className="border-b border-border pb-6">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">Uptime</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Synthetic checks</h1>
        <p className="mt-2 text-sm text-muted">
          Probe a URL, a keyword in a page, a TCP port, a TLS certificate, a DNS record or a ping from the hub, or let a job push a heartbeat. Opted-in checks appear on the public /status page. A check that keeps failing for the alert sustain
          window opens an alarm and notifies your channels; it resolves and sends a recovery when it passes again.
        </p>
      </header>
      <UptimePanel
        initial={rawChecks}
        canWrite={can(session.role!, "alerts:write")}
        availability={availability}
        sloByCheckId={sloByCheckId}
      />
    </main>
  );
}

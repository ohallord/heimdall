/**
 * Phase 45 — SLO burn-rate evaluator.
 *
 * Multi-window multi-burn alerts (Google SRE Workbook):
 *   critical: burn ≥ 14.4 over 1 h AND 5 min (uptime: AND currently_down)
 *   warning:  burn ≥ 6   over 6 h AND 30 min (uptime: AND currently_down)
 *
 * Windows with < 10 probes are skipped. Fingerprint: slo:burn:<orgId>:<sloId>
 * Severity can rise from warning to critical (resolve-then-raise).
 */

import {
  raiseAlarm,
  resolveByFingerprint,
} from "@/lib/alerts/predictive";
import { getDb } from "@/lib/db/client";
import { computeBurnRate, decideBurnSeverity } from "./math";
import { getServiceSpanWindow, getUptimeTallyWindow, listSlos } from "./store";

function sloBurnFingerprint(orgId: string, sloId: string): string {
  return `slo:burn:${orgId}:${sloId}`;
}

async function getActiveAlarmSeverity(
  orgId: string,
  fingerprint: string,
): Promise<"warning" | "critical" | null> {
  const db = await getDb();
  const r = await db.query<{ severity: string }>(
    `SELECT severity FROM alert_events
     WHERE org_id = $1 AND fingerprint = $2 AND status IN ('open', 'muted')
     ORDER BY created_at DESC LIMIT 1`,
    [orgId, fingerprint],
  );
  const s = r.rows[0]?.severity;
  if (s === "warning" || s === "critical") return s;
  return null;
}

export async function evaluateSloAlarms(orgId: string, now = new Date()): Promise<void> {
  const slos = await listSlos(orgId);
  if (slos.length === 0) return;

  for (const slo of slos) {
    const fingerprint = sloBurnFingerprint(orgId, slo.id);
    const objective = Number(slo.objective);

    try {
      let severity: "critical" | "warning" | null = null;
      let targetLabel = slo.target_id;

      if (slo.target_kind === "uptime") {
        // Long windows from hourly tally; short-window guard = currently_down.
        const [w1h, w6h] = await Promise.all([
          getUptimeTallyWindow(orgId, slo.target_id, 1, now),
          getUptimeTallyWindow(orgId, slo.target_id, 6, now),
        ]);

        const db = await getDb();
        const statusRow = await db.query<{ last_status: string | null; name: string }>(
          `SELECT last_status, name FROM uptime_checks WHERE org_id = $1 AND id = $2`,
          [orgId, slo.target_id],
        );
        if (statusRow.rows.length === 0) continue;
        targetLabel = statusRow.rows[0].name;
        const currentlyDown = statusRow.rows[0].last_status !== "up";

        const burn1h = computeBurnRate(w1h.failures, w1h.total, objective);
        const burn6h = computeBurnRate(w6h.failures, w6h.total, objective);

        severity = decideBurnSeverity({
          burn1h,
          burn6h,
          burn5min: null,
          burn30min: null,
          currentlyDown,
        });
      } else {
        // Service SLO: use entry spans from otel_spans for all windows.
        const [w1h, w6h, w5min, w30min] = await Promise.all([
          getServiceSpanWindow(orgId, slo.target_id, 60 * 60_000, now),
          getServiceSpanWindow(orgId, slo.target_id, 6 * 60 * 60_000, now),
          getServiceSpanWindow(orgId, slo.target_id, 5 * 60_000, now),
          getServiceSpanWindow(orgId, slo.target_id, 30 * 60_000, now),
        ]);

        const burn1h = computeBurnRate(w1h.failures, w1h.total, objective);
        const burn6h = computeBurnRate(w6h.failures, w6h.total, objective);
        const burn5min = computeBurnRate(w5min.failures, w5min.total, objective);
        const burn30min = computeBurnRate(w30min.failures, w30min.total, objective);

        severity = decideBurnSeverity({
          burn1h,
          burn6h,
          burn5min,
          burn30min,
          currentlyDown: false,
        });
      }

      if (!severity) {
        await resolveByFingerprint(orgId, fingerprint);
        continue;
      }

      // Severity escalation: resolve warning before raising critical.
      if (severity === "critical") {
        const existingSeverity = await getActiveAlarmSeverity(orgId, fingerprint);
        if (existingSeverity === "warning") {
          await resolveByFingerprint(orgId, fingerprint);
        }
      }

      await raiseAlarm({
        orgId,
        fingerprint,
        severity,
        subject: `SLO burn rate ${severity}: ${slo.target_kind} ${targetLabel}`,
        message:
          `SLO ${slo.target_kind} target "${targetLabel}" is burning error budget at a ${severity} rate ` +
          `(objective: ${(objective * 100).toFixed(2)}%, window: ${slo.window_days}d)`,
        payload: {
          source: "slo:burn",
          sloId: slo.id,
          targetKind: slo.target_kind,
          targetId: slo.target_id,
          objective,
        },
      });
    } catch (err) {
      console.error(
        `[slo] evaluate slo=${slo.id} org=${orgId}`,
        err instanceof Error ? err.message : err,
      );
    }
  }
}

export async function runAllSloAlarms(now = new Date()): Promise<void> {
  const db = await getDb();
  const orgs = await db.query<{ id: string }>(`SELECT id FROM organizations`);
  for (const { id } of orgs.rows) {
    try {
      await evaluateSloAlarms(id, now);
    } catch (err) {
      console.error(`[slo] org=${id}`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Phase 44 — Deterministic predictive alarming module.
 *
 * Three evaluators, all using existing rollups + DB data with no ML:
 *   1. evaluateDiskForecastAlarms  — disk-fill forecast (days-to-95%)
 *   2. evaluateBaselineAnomalies   — hourly z-score anomaly detection
 *   3. evaluateHttpsCertExpiryAlarms — HTTPS uptime-check cert expiry
 *
 * All raise events via insertAlertEvent + enqueueAlert with fingerprint
 * dedupe and auto-resolution.
 */

import { isIP } from "node:net";
import tls from "node:tls";
import { alertDeepLink } from "@/lib/alerts/format";
import { enqueueAlert } from "@/lib/alerts/queue";
import { getDb } from "@/lib/db/client";
import { insertAlertEvent, isFingerprintMuted, listAlertChannels, listNotificationPrefs } from "@/lib/db/store";
import { forecastDisk } from "@/lib/forecast/disk";
import { assertPublicUrl } from "@/lib/http-guard/safe-fetch";
import { newId } from "@/lib/ids";
import { listUptimeChecks } from "@/lib/uptime/store";

// ---------------------------------------------------------------------------
// Pure statistical helper
// ---------------------------------------------------------------------------

export type AnomalyResult = {
  anomalous: boolean;
  mean: number;
  stddev: number;
  zScore: number;
};

/**
 * Decide whether `current` is anomalous relative to `history` values for the
 * same UTC hour of day.
 *
 * Defaults: minSamples=5, zThreshold=3.0, minDelta=15 (percentage points).
 * Both z >= threshold AND delta >= minDelta must hold — the delta guard
 * prevents paging on flat hosts that move from 1 % → 3 %.
 */
export function detectHourAnomaly(
  current: number,
  history: number[],
  opts?: { minSamples?: number; zThreshold?: number; minDelta?: number },
): AnomalyResult {
  const minSamples = opts?.minSamples ?? 5;
  const zThreshold = opts?.zThreshold ?? 3.0;
  const minDelta = opts?.minDelta ?? 15;

  const n = history.length;
  if (n < minSamples) {
    return { anomalous: false, mean: 0, stddev: 0, zScore: 0 };
  }

  const mean = history.reduce((a, b) => a + b, 0) / n;
  const variance = history.reduce((a, x) => a + (x - mean) ** 2, 0) / n;
  const stddev = Math.sqrt(variance);
  // Avoid div-by-zero on perfectly flat hosts; still guarded by minDelta.
  const effectiveStddev = stddev < 1 ? 1 : stddev;
  const zScore = (current - mean) / effectiveStddev;
  const anomalous = zScore >= zThreshold && current - mean >= minDelta;

  return { anomalous, mean, stddev, zScore };
}

// ---------------------------------------------------------------------------
// Shared alarm primitives
// ---------------------------------------------------------------------------

export async function hasActiveFingerprintAlarm(orgId: string, fingerprint: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.query<{ id: string }>(
    `SELECT id FROM alert_events
     WHERE org_id = $1 AND fingerprint = $2 AND status IN ('open', 'muted')
     ORDER BY created_at DESC LIMIT 1`,
    [orgId, fingerprint],
  );
  return Boolean(result.rows[0]);
}

/** Silently resolve all open/muted events for a fingerprint (no recovery notification). */
export async function resolveByFingerprint(orgId: string, fingerprint: string): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE alert_events
     SET status = 'resolved', resolved_at = NOW(), muted_until = NULL
     WHERE org_id = $1 AND fingerprint = $2 AND status IN ('open', 'muted')`,
    [orgId, fingerprint],
  );
}

/** Insert + enqueue a new alarm, respecting mute and active-fingerprint dedupe. */
export async function raiseAlarm(input: {
  orgId: string;
  fingerprint: string;
  severity: "warning" | "critical";
  message: string;
  subject: string;
  payload: unknown;
}): Promise<{ raised: boolean }> {
  if (await isFingerprintMuted(input.orgId, input.fingerprint)) return { raised: false };
  if (await hasActiveFingerprintAlarm(input.orgId, input.fingerprint)) return { raised: false };

  const eventId = newId("evt");
  await insertAlertEvent({
    id: eventId,
    orgId: input.orgId,
    ruleId: null,
    severity: input.severity,
    message: input.message,
    fingerprint: input.fingerprint,
    payload: input.payload,
  });

  const [channels, prefs] = await Promise.all([
    listAlertChannels(input.orgId),
    listNotificationPrefs(input.orgId),
  ]);
  enqueueAlert({
    channels,
    prefs,
    payload: {
      subject: input.subject,
      message: input.message,
      severity: input.severity,
      deepLink: alertDeepLink(eventId),
    },
  });

  return { raised: true };
}

// ---------------------------------------------------------------------------
// 1. Disk-fill forecast alarms
// ---------------------------------------------------------------------------

/**
 * Evaluate disk-fill forecasts for an org and open/keep/resolve alarms.
 *
 * Uses forecastDisk() (hourly rollups + raw fallback). Skips low-confidence
 * mounts (confidence="low" AND r2 < 0.5). Fingerprint:
 *   `forecast:disk:${orgId}:${agentId}:${mount}`
 */
export async function evaluateDiskForecastAlarms(
  orgId: string,
  opts?: { critDays?: number; warnDays?: number; now?: number },
): Promise<void> {
  const critDays = opts?.critDays ?? 3;
  const warnDays = opts?.warnDays ?? 14;

  const forecasts = await forecastDisk(orgId, { now: opts?.now });

  // Track fingerprints that are currently breaching so we can resolve the rest.
  const breachingFingerprints = new Set<string>();

  for (const mount of forecasts) {
    if (mount.daysTo95 == null) continue;
    // Skip low-quality forecasts: low confidence AND poor r2.
    if (mount.confidence === "low" && mount.r2 < 0.5) continue;

    const fingerprint = `forecast:disk:${orgId}:${mount.agentId}:${mount.mount}`;
    const days = Math.round(mount.daysTo95);

    if (mount.daysTo95 <= critDays) {
      breachingFingerprints.add(fingerprint);
      await raiseAlarm({
        orgId,
        fingerprint,
        severity: "critical",
        message: `Disk ${mount.mount} on ${mount.hostname} forecast to hit 95% in ${days} day(s)`,
        subject: `Disk forecast critical: ${mount.mount} on ${mount.hostname}`,
        payload: {
          source: "predictive:disk",
          agentId: mount.agentId,
          hostname: mount.hostname,
          mount: mount.mount,
          daysTo95: mount.daysTo95,
        },
      });
    } else if (mount.daysTo95 <= warnDays) {
      breachingFingerprints.add(fingerprint);
      await raiseAlarm({
        orgId,
        fingerprint,
        severity: "warning",
        message: `Disk ${mount.mount} on ${mount.hostname} forecast to hit 95% in ${days} day(s)`,
        subject: `Disk forecast warning: ${mount.mount} on ${mount.hostname}`,
        payload: {
          source: "predictive:disk",
          agentId: mount.agentId,
          hostname: mount.hostname,
          mount: mount.mount,
          daysTo95: mount.daysTo95,
        },
      });
    } else {
      // daysTo95 > warnDays — no longer breaching; resolve if open.
      await resolveByFingerprint(orgId, fingerprint);
    }
  }

  // Resolve any other open forecast:disk alarms for mounts that are no longer
  // in the forecast at all (mount disappeared from data or daysTo95 became null).
  const db = await getDb();
  const openAlarms = await db.query<{ fingerprint: string }>(
    `SELECT DISTINCT fingerprint FROM alert_events
     WHERE org_id = $1
       AND fingerprint LIKE $2
       AND status IN ('open', 'muted')`,
    [orgId, `forecast:disk:${orgId}:%`],
  );
  for (const row of openAlarms.rows) {
    if (row.fingerprint && !breachingFingerprints.has(row.fingerprint)) {
      await resolveByFingerprint(orgId, row.fingerprint);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Baseline anomaly alarms ("unusual for this hour")
// ---------------------------------------------------------------------------

/** Short bursts (a deploy build) average out instead of tripping the alarm. */
const ANOMALY_WINDOW_MS = 30 * 60 * 1000;

/**
 * Compare each online agent's CPU and memory, averaged over the last 30
 * minutes, against its historical average for the same UTC hour of day
 * (prior 14 days). Raises a warning when z >= 3.0 AND delta >= 15 pp;
 * auto-resolves when z < 2.0.
 *
 * Fingerprint: `anomaly:${orgId}:${agentId}:${metric}`
 */
export async function evaluateBaselineAnomalies(orgId: string, now?: Date): Promise<void> {
  const nowDate = now ?? new Date();
  // UTC hour of the current moment (what hour we're alarming on).
  const utcHour = nowDate.getUTCHours();
  const db = await getDb();

  const agents = await db.query<{ id: string; hostname: string }>(
    `SELECT id, hostname FROM agents WHERE org_id = $1`,
    [orgId],
  );

  const since14 = new Date(nowDate.getTime() - 14 * 24 * 3600 * 1000).toISOString();

  const windowStart = new Date(nowDate.getTime() - ANOMALY_WINDOW_MS).toISOString();

  for (const agent of agents.rows) {
    const recent = await db.query<{ cpu: number | null; mem: number | null }>(
      `SELECT AVG(cpu_percent) AS cpu, AVG(mem_percent) AS mem
       FROM agent_metric_samples
       WHERE agent_id = $1 AND collected_at > $2 AND collected_at <= $3`,
      [agent.id, windowStart, nowDate.toISOString()],
    );
    const cpuNow = recent.rows[0]?.cpu;
    const memNow = recent.rows[0]?.mem;
    if (cpuNow == null || memNow == null) continue;

    // Hourly history for the same UTC hour-of-day, prior 14 days (not including current hour).
    // Use epoch-based hour extraction to avoid session-timezone issues.
    const history = await db.query<{ cpu_avg: number; mem_avg: number }>(
      `SELECT cpu_avg, mem_avg
       FROM agent_metric_hourly
       WHERE agent_id = $1
         AND (floor(extract(epoch from hour) / 3600)::bigint % 24)::int = $2
         AND hour >= $3
         AND hour < $4
       ORDER BY hour DESC`,
      [agent.id, utcHour, since14, nowDate.toISOString()],
    );

    const cpuHistory = history.rows.map((r) => Number(r.cpu_avg));
    const memHistory = history.rows.map((r) => Number(r.mem_avg));

    for (const [metric, hist, current] of [
      ["cpu", cpuHistory, Number(cpuNow)],
      ["memory", memHistory, Number(memNow)],
    ] as Array<[string, number[], number]>) {
      const result = detectHourAnomaly(current, hist);
      const fingerprint = `anomaly:${orgId}:${agent.id}:${metric}`;

      if (result.anomalous) {
        const h = String(utcHour).padStart(2, "0");
        const message =
          `Unusual ${metric} on ${agent.hostname} for ${h}:00 UTC: ` +
          `${current.toFixed(1)}% vs ${result.mean.toFixed(1)}% baseline (z=${result.zScore.toFixed(1)})`;
        await raiseAlarm({
          orgId,
          fingerprint,
          severity: "warning",
          message,
          subject: `Unusual ${metric}: ${agent.hostname}`,
          payload: {
            source: "predictive:anomaly",
            agentId: agent.id,
            hostname: agent.hostname,
            metric,
            current,
            mean: result.mean,
            zScore: result.zScore,
          },
        });
      } else if (result.zScore < 2.0) {
        await resolveByFingerprint(orgId, fingerprint);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Certificate expiry alarms for HTTPS uptime checks
// ---------------------------------------------------------------------------

/** Injectable cert-expiry helper: returns days until expiry (negative if expired). */
export type CertExpiryFn = (host: string, port: number, timeoutMs: number) => Promise<number>;

/** Default real TLS implementation. Connects only to an address the SSRF guard accepts. */
export async function certExpiryDaysDefault(host: string, port: number, timeoutMs: number): Promise<number> {
  const name = host.replace(/^\[|\]$/g, "");
  const { addresses } = await assertPublicUrl(`https://${isIP(name) === 6 ? `[${name}]` : name}:${port}`);
  return new Promise((resolve, reject) => {
    // Connect to the checked IP; SNI and certificate name checks still use the hostname.
    const socket = tls.connect({
      host: addresses[0],
      port,
      ...(isIP(name) ? {} : { servername: name }),
      rejectUnauthorized: true,
    });
    const done = (err?: Error, daysLeft?: number) => {
      socket.destroy();
      if (err) reject(err);
      else resolve(daysLeft!);
    };
    socket.setTimeout(timeoutMs, () => done(new Error(`TLS connect timeout after ${timeoutMs}ms`)));
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
      if (!validTo || Number.isNaN(validTo.getTime())) {
        done(new Error("certificate has no expiry date"));
      } else {
        const daysLeft = Math.floor((validTo.getTime() - Date.now()) / 86_400_000);
        done(undefined, daysLeft);
      }
    });
    socket.once("error", (e) => done(e));
  });
}

/**
 * Check TLS certificate expiry for HTTPS uptime checks (http and keyword kinds
 * with `https://` targets). TLS checks are skipped — probe.ts already alarms
 * on them.
 *
 * Fingerprint: `cert:expiry:${orgId}:${checkId}`
 */
export async function evaluateHttpsCertExpiryAlarms(
  orgId: string,
  opts?: { certExpiryFn?: CertExpiryFn; critDays?: number },
): Promise<void> {
  const critDays = opts?.critDays ?? 3;
  const certFn = opts?.certExpiryFn ?? certExpiryDaysDefault;

  const checks = await listUptimeChecks(orgId);
  const httpsChecks = checks.filter(
    (c) => c.enabled && (c.kind === "http" || c.kind === "keyword") && c.target.startsWith("https://"),
  );

  for (const check of httpsChecks) {
    const fingerprint = `cert:expiry:${orgId}:${check.id}`;
    let daysLeft: number;

    try {
      let url: URL;
      try {
        url = new URL(check.target);
      } catch {
        continue;
      }
      const host = url.hostname;
      const port = url.port ? Number(url.port) : 443;
      daysLeft = await certFn(host, port, check.timeout_ms);
    } catch {
      // Skip unreachable or erroring hosts — HTTP uptime check handles reachability.
      continue;
    }

    const warnDays = check.tls_warn_days ?? 14;

    if (daysLeft < critDays) {
      const daysStr =
        daysLeft < 0 ? `expired ${-daysLeft} day(s) ago` : `in ${daysLeft} day(s)`;
      await raiseAlarm({
        orgId,
        fingerprint,
        severity: "critical",
        message: `Certificate for ${check.target} ${daysStr}`,
        subject: `Certificate critical: ${check.name}`,
        payload: {
          source: "predictive:cert",
          checkId: check.id,
          target: check.target,
          daysLeft,
        },
      });
    } else if (daysLeft < warnDays) {
      await raiseAlarm({
        orgId,
        fingerprint,
        severity: "warning",
        message: `Certificate for ${check.target} expires in ${daysLeft} day(s)`,
        subject: `Certificate expiring: ${check.name}`,
        payload: {
          source: "predictive:cert",
          checkId: check.id,
          target: check.target,
          daysLeft,
        },
      });
    } else {
      await resolveByFingerprint(orgId, fingerprint);
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Scheduler + top-level runners
// ---------------------------------------------------------------------------

/** Run all three evaluators for one org, catching errors per evaluator. */
export async function runPredictiveAlarmsForOrg(orgId: string): Promise<void> {
  for (const [name, fn] of [
    ["disk", () => evaluateDiskForecastAlarms(orgId)],
    ["anomaly", () => evaluateBaselineAnomalies(orgId)],
    ["cert", () => evaluateHttpsCertExpiryAlarms(orgId)],
  ] as Array<[string, () => Promise<void>]>) {
    try {
      await fn();
    } catch (err) {
      console.error(
        `[predictive] ${name} org=${orgId}`,
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/** Run all orgs; one org error never blocks the others. */
export async function runAllPredictiveAlarms(): Promise<void> {
  const db = await getDb();
  const orgs = await db.query<{ id: string }>(`SELECT id FROM organizations`);
  for (const { id } of orgs.rows) {
    try {
      await runPredictiveAlarmsForOrg(id);
    } catch (err) {
      console.error(`[predictive] org=${id}`, err instanceof Error ? err.message : err);
    }
  }
}

const g = globalThis as {
  __heimdallPredictiveTimer?: ReturnType<typeof setInterval>;
  __heimdallSloTimer?: ReturnType<typeof setInterval>;
};

/**
 * Start the hourly predictive alarm scheduler, plus a 5-minute SLO burn-rate tick.
 * First tick fires after 90 s; subsequent ticks every `intervalMs` (default 1 h).
 */
export function startPredictiveAlarmScheduler(intervalMs = 60 * 60 * 1000): void {
  if (g.__heimdallPredictiveTimer) return;
  g.__heimdallPredictiveTimer = setInterval(() => {
    void runAllPredictiveAlarms().catch((err) =>
      console.error("[predictive] scheduler tick failed", err instanceof Error ? err.message : err),
    );
  }, intervalMs);
  g.__heimdallPredictiveTimer.unref?.();
  setTimeout(() => {
    void runAllPredictiveAlarms().catch((err) =>
      console.error("[predictive] initial tick failed", err instanceof Error ? err.message : err),
    );
  }, 90_000).unref?.();
  console.log("[predictive] alarm scheduler started");

  // Phase 45: 5-minute SLO burn-rate evaluation tick.
  if (!g.__heimdallSloTimer) {
    const sloTick = async () => {
      const { runAllSloAlarms } = await import("@/lib/slo/evaluator");
      await runAllSloAlarms();
    };
    g.__heimdallSloTimer = setInterval(() => {
      void sloTick().catch((err) =>
        console.error("[slo] scheduler tick failed", err instanceof Error ? err.message : err),
      );
    }, 5 * 60 * 1000);
    g.__heimdallSloTimer.unref?.();
    setTimeout(() => {
      void sloTick().catch((err) =>
        console.error("[slo] initial tick failed", err instanceof Error ? err.message : err),
      );
    }, 30_000).unref?.();
    console.log("[slo] burn-rate scheduler started");
  }
}

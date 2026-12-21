/**
 * Outbound heartbeat sender (Phase 47).
 *
 * When HEIMDALL_HEARTBEAT_URL is set, the hub calls a dead man's switch URL (e.g. Healthchecks.io)
 * on every tick. Healthy → GET <url>. Degraded → GET <url>/fail (Healthchecks.io convention).
 *
 * The URL is a secret: it is never written to any log line, and it does not appear in backups
 * because it is an environment variable, not a database record.
 *
 * Only one scheduler is started per process (global guard). Single-replica only today; note in how-to.
 */

import { deepHealth, type DeepHealthDeps } from "./deepHealth";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type HeartbeatDeps = DeepHealthDeps & {
  fetch?: FetchFn;
};

function resolveIntervalMs(): number {
  const s = Number(process.env.HEIMDALL_HEARTBEAT_INTERVAL_S);
  if (Number.isFinite(s) && s >= 30) return s * 1_000;
  return 60_000; // default 60 s
}

const g = globalThis as { __heimdallHeartbeatTimer?: ReturnType<typeof setInterval> };

// Module-level state: last known health status, used to log once per state change.
let _lastHealthy: boolean | null = null;

/** Reset module-level heartbeat state between tests. */
export function _resetHeartbeatStateForTests(): void {
  _lastHealthy = null;
  if (g.__heimdallHeartbeatTimer) {
    clearInterval(g.__heimdallHeartbeatTimer);
    delete g.__heimdallHeartbeatTimer;
  }
}

/**
 * Run a single heartbeat tick: check deep health and ping the dead man's switch.
 * The URL parameter is intentionally not logged anywhere in this function.
 */
export async function sendHeartbeat(url: string, deps: HeartbeatDeps = {}): Promise<void> {
  const result = await deepHealth(deps);
  const healthy = result.status === "ok";
  // Append /fail on degraded — Healthchecks.io convention; other services ignore the suffix.
  const pingUrl = healthy ? url : `${url}/fail`;

  const fetchFn: FetchFn = deps.fetch ?? (globalThis as { fetch?: FetchFn }).fetch ?? fetch;
  try {
    const res = await fetchFn(pingUrl, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    if (healthy !== _lastHealthy) {
      console.log(`[heartbeat] status changed to ${result.status}`);
      _lastHealthy = healthy;
    }
    if (!res.ok) {
      console.error(`[heartbeat] ping returned HTTP ${res.status}`);
    }
  } catch (err) {
    if (healthy !== _lastHealthy) {
      // Log state change without the URL.
      console.error(`[heartbeat] ping failed (${result.status}): ${err instanceof Error ? err.message : err}`);
      _lastHealthy = healthy;
    }
  }
}

/**
 * Start the outbound heartbeat scheduler.
 * No-op when HEIMDALL_HEARTBEAT_URL is unset or the scheduler is already running.
 */
export function startHeartbeatScheduler(deps: HeartbeatDeps = {}): void {
  const url = process.env.HEIMDALL_HEARTBEAT_URL;
  if (!url) return; // env var unset → no outbound requests
  if (g.__heimdallHeartbeatTimer) return; // already running

  const ms = resolveIntervalMs();
  // Log the interval but never the URL.
  console.log(`[heartbeat] scheduler started, interval ${ms / 1_000}s`);

  const tick = () => {
    sendHeartbeat(url, deps).catch((err) => {
      console.error("[heartbeat] tick error:", err instanceof Error ? err.message : err);
    });
  };

  g.__heimdallHeartbeatTimer = setInterval(tick, ms);
  g.__heimdallHeartbeatTimer.unref?.();
  // Fire an initial ping shortly after start so the check doesn't go stale on first deploy.
  setTimeout(tick, 5_000).unref?.();
}

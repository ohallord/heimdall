/**
 * Phase 45 — Pure SLO budget and burn-rate math.
 * No I/O; all functions are deterministic given their inputs.
 */

/** Total samples below this threshold → window is skipped, never alarmed. */
export const MIN_SAMPLES = 10;

/** Multi-window multi-burn thresholds (Google SRE Workbook). */
export const BURN_CRITICAL = 14.4;
export const BURN_WARNING = 6;

/**
 * Availability = 1 − failures/total.
 * Returns null when total === 0 (no data → show "—", not 100%).
 */
export function computeAvailability(failures: number, total: number): number | null {
  if (total === 0) return null;
  return 1 - failures / total;
}

/**
 * Burn rate = error_rate / (1 − objective).
 * Returns null when total < MIN_SAMPLES (window skipped, never alarmed).
 */
export function computeBurnRate(
  failures: number,
  total: number,
  objective: number,
  minSamples = MIN_SAMPLES,
): number | null {
  if (total < minSamples) return null;
  const errorRate = failures / total;
  return errorRate / (1 - objective);
}

/**
 * Budget remaining = 1 − (failures/total) / (1 − objective), clamped to (−∞, 1].
 * Returns 1 when total === 0 (no data → full budget).
 */
export function computeBudgetRemaining(
  failures: number,
  total: number,
  objective: number,
): number {
  if (total === 0) return 1;
  const consumed = failures / total / (1 - objective);
  return Math.min(1, 1 - consumed);
}

/**
 * Decide whether to raise a critical or warning burn alarm.
 * Returns 'critical' | 'warning' | null.
 *
 * For uptime checks the short-window guard is replaced by `currentlyDown`
 * (last_status !== 'up'); pass shortWindowBurn = null and currentlyDown.
 * For service checks pass short-window burns and leave currentlyDown = false.
 */
export function decideBurnSeverity(opts: {
  burn1h: number | null;
  burn6h: number | null;
  burn5min: number | null;
  burn30min: number | null;
  currentlyDown: boolean;
}): "critical" | "warning" | null {
  const { burn1h, burn6h, burn5min, burn30min, currentlyDown } = opts;

  // Critical: long window 1h and short window (5min or currently-down guard).
  if (burn1h !== null && burn1h >= BURN_CRITICAL) {
    const shortOk = currentlyDown || (burn5min !== null && burn5min >= BURN_CRITICAL);
    if (shortOk) return "critical";
  }

  // Warning: long window 6h and short window (30min or currently-down guard).
  if (burn6h !== null && burn6h >= BURN_WARNING) {
    const shortOk = currentlyDown || (burn30min !== null && burn30min >= BURN_WARNING);
    if (shortOk) return "warning";
  }

  return null;
}

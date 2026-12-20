export type CounterSample = { t: number; v: number };

/**
 * Per-second rate between two cumulative counter samples (t in epoch ms).
 * Returns null, never a negative or invented value, when the interval cannot be trusted:
 * no previous sample, time not advancing, a non-finite value, or a counter reset (new value
 * lower than the previous one).
 */
export function counterRate(prev: CounterSample | null, cur: CounterSample): number | null {
  if (!prev) return null;
  if (!Number.isFinite(prev.v) || !Number.isFinite(cur.v)) return null;
  const dt = (cur.t - prev.t) / 1000;
  if (!(dt > 0)) return null;
  if (cur.v < prev.v) return null;
  return (cur.v - prev.v) / dt;
}

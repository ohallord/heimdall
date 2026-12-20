export const DEFAULT_LOG_WINDOW_MS = 7 * 86_400_000;

export type LogRange = {
  range: "7d" | "all" | "since";
  since: Date | null;
};

/**
 * Parse the `range` query param: `7d` (default), `all` (no lower bound) or an
 * ISO date/time (explicit lower bound). Anything unparseable falls back to 7d.
 */
export function parseLogRange(raw: string | null | undefined, now = Date.now()): LogRange {
  const value = raw?.trim();
  if (value === "all") return { range: "all", since: null };
  if (value && value !== "7d") {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return { range: "since", since: new Date(t) };
  }
  return { range: "7d", since: new Date(now - DEFAULT_LOG_WINDOW_MS) };
}

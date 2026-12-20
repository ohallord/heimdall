import { getDb } from "@/lib/db/client";

/** Only these two fields ever leave the hub: no target, error, id, org or check type. */
export type PublicCheck = { name: string; status: "up" | "down" | "unknown" };
export type PublicStatus = { overall: "operational" | "degraded" | "unknown"; checks: PublicCheck[]; generatedAt: string };

const CACHE_MS = 30_000;
let cache: { at: number; value: PublicStatus } | null = null;

/** Called when a check is created, deleted or its opt-in changes so the page does not lag 30 s. */
export function invalidateStatusCache(): void {
  cache = null;
}

/** Enabled, opted-in checks across the hub (single-tenant status page). Cached for 30 s. */
export async function getPublicStatus(now: number = Date.now()): Promise<PublicStatus> {
  if (cache && now - cache.at < CACHE_MS) return cache.value;
  const db = await getDb();
  const r = await db.query<{ name: string; last_status: "up" | "down" | null }>(
    `SELECT name, last_status FROM uptime_checks WHERE status_public = TRUE AND enabled = TRUE ORDER BY created_at ASC, id ASC`,
  );
  const checks: PublicCheck[] = r.rows.map((c) => ({ name: c.name, status: c.last_status ?? "unknown" }));
  const overall = checks.some((c) => c.status === "down")
    ? "degraded"
    : checks.length > 0 && checks.every((c) => c.status === "up")
      ? "operational"
      : "unknown";
  const value: PublicStatus = { overall, checks, generatedAt: new Date(now).toISOString() };
  cache = { at: now, value };
  return value;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const HEADLINE = { operational: "All systems operational", degraded: "Some systems are down", unknown: "Status unknown" } as const;

/** Self-contained HTML (no scripts, no external assets). */
export function renderStatusHtml(s: PublicStatus): string {
  const rows = s.checks
    .map((c) => `<li><span class="n">${esc(c.name)}</span><span class="s ${c.status}">${c.status}</span></li>`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Status</title><style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#111}ul{list-style:none;padding:0}li{display:flex;justify-content:space-between;border-bottom:1px solid #ddd;padding:.6rem 0}.up{color:#0a7d33}.down{color:#b00020}.unknown{color:#666}</style></head><body><h1>${esc(HEADLINE[s.overall])}</h1><ul>${rows || "<li>No services are published.</li>"}</ul><p class="unknown">Updated ${esc(s.generatedAt)}</p></body></html>`;
}

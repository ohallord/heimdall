import { getDb } from "@/lib/db/client";
import { outboxLastTick } from "@/lib/alerts/outbox";
import { uptimeLastTick } from "@/lib/uptime/monitor";
import type { SqlClient } from "@/lib/db/types";

type ComponentStatus = "ok" | "degraded" | "disabled";

export type DeepHealthResult = {
  status: "ok" | "degraded";
  db: ComponentStatus;
  outbox: ComponentStatus;
  uptime: ComponentStatus;
  version: string;
  time: string;
};

export type DeepHealthDeps = {
  getDb?: () => Promise<SqlClient>;
  outboxLastTick?: () => { lastTickAt: Date | null; intervalMs: number };
  uptimeLastTick?: () => { lastTickAt: Date | null; intervalMs: number };
};

const VERSION = process.env.npm_package_version ?? "0.1.0";
const DB_TIMEOUT_MS = 2_000;

async function checkDb(getDbFn: () => Promise<SqlClient>): Promise<ComponentStatus> {
  const makeTimeout = () =>
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), DB_TIMEOUT_MS).unref?.(),
    );
  try {
    const db = await Promise.race([getDbFn(), makeTimeout()]);
    await Promise.race([db.query("SELECT 1"), makeTimeout()]);
    return "ok";
  } catch (err) {
    console.error("[health] db check failed:", err instanceof Error ? err.message : err);
    return "degraded";
  }
}

function checkTick(
  tick: { lastTickAt: Date | null; intervalMs: number },
  disabled: boolean,
  label: string,
): ComponentStatus {
  if (disabled) return "disabled";
  if (!tick.lastTickAt) return "ok"; // not yet run — fresh start is not degraded
  const ageMs = Date.now() - tick.lastTickAt.getTime();
  const limitMs = 3 * tick.intervalMs;
  if (ageMs > limitMs) {
    console.error(
      `[health] ${label} tick age ${Math.round(ageMs / 1_000)}s exceeds ${Math.round(limitMs / 1_000)}s limit`,
    );
    return "degraded";
  }
  return "ok";
}

export async function deepHealth(deps: DeepHealthDeps = {}): Promise<DeepHealthResult> {
  const getDbFn = deps.getDb ?? getDb;
  const outboxTickFn = deps.outboxLastTick ?? outboxLastTick;
  const uptimeTickFn = deps.uptimeLastTick ?? uptimeLastTick;

  const outboxDisabled = process.env.HEIMDALL_DISABLE_OUTBOX_JOB === "1";
  const uptimeDisabled = process.env.HEIMDALL_DISABLE_UPTIME_JOB === "1";

  const dbStatus = await checkDb(getDbFn);
  const outboxStatus = checkTick(outboxTickFn(), outboxDisabled, "outbox");
  const uptimeStatus = checkTick(uptimeTickFn(), uptimeDisabled, "uptime");

  const degraded = dbStatus === "degraded" || outboxStatus === "degraded" || uptimeStatus === "degraded";

  return {
    status: degraded ? "degraded" : "ok",
    db: dbStatus,
    outbox: outboxStatus,
    uptime: uptimeStatus,
    version: VERSION,
    time: new Date().toISOString(),
  };
}

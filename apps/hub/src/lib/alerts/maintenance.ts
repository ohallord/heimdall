import { z } from "zod";
import { getDb } from "@/lib/db/client";
import type { MaintenanceWindowRow } from "@/lib/db/types";
import { newId } from "@/lib/ids";

/**
 * Phase 37 maintenance windows. Inside a window notifications are held back for the scoped host (or
 * every host when scope is empty). The alert is still recorded, so history and the alarm console stay complete.
 */
export const MAX_WINDOW_NAME_LENGTH = 80;
export const MAX_WINDOW_DAYS = 31;
export const MAX_WINDOWS_PER_ORG = 200;

export const maintenanceWindowSchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_WINDOW_NAME_LENGTH),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
    /** A hostname, or null/omitted for all hosts. */
    scopeHost: z.string().trim().min(1).max(255).nullable().optional(),
  })
  .refine((v) => new Date(v.endsAt).getTime() > new Date(v.startsAt).getTime(), {
    message: "endsAt must be after startsAt",
    path: ["endsAt"],
  })
  .refine(
    (v) => new Date(v.endsAt).getTime() - new Date(v.startsAt).getTime() <= MAX_WINDOW_DAYS * 86_400_000,
    { message: `a window may last at most ${MAX_WINDOW_DAYS} days`, path: ["endsAt"] },
  );

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

export function maintenanceWindowView(r: MaintenanceWindowRow) {
  return {
    id: r.id,
    name: r.name,
    startsAt: new Date(r.starts_at).toISOString(),
    endsAt: new Date(r.ends_at).toISOString(),
    scopeHost: r.scope_host,
    createdBy: r.created_by,
  };
}

export async function createMaintenanceWindow(input: {
  orgId: string;
  name: string;
  startsAt: Date;
  endsAt: Date;
  scopeHost: string | null;
  createdBy: string | null;
}): Promise<MaintenanceWindowRow> {
  if (!(input.endsAt.getTime() > input.startsAt.getTime())) throw badRequest("endsAt must be after startsAt");
  const db = await getDb();
  const count = Number(
    (await db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM maintenance_windows WHERE org_id = $1`, [input.orgId]))
      .rows[0]?.n ?? 0,
  );
  if (count >= MAX_WINDOWS_PER_ORG) throw badRequest("maintenance window limit reached");
  const id = newId("mw");
  const res = await db.query<MaintenanceWindowRow>(
    `INSERT INTO maintenance_windows (id, org_id, name, starts_at, ends_at, scope_host, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [id, input.orgId, input.name, input.startsAt.toISOString(), input.endsAt.toISOString(), input.scopeHost, input.createdBy],
  );
  return res.rows[0];
}

/** Windows that have not ended yet, soonest first. Past windows are kept 7 days for reference. */
export async function listMaintenanceWindows(orgId: string, now = new Date()): Promise<MaintenanceWindowRow[]> {
  const db = await getDb();
  const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const res = await db.query<MaintenanceWindowRow>(
    `SELECT * FROM maintenance_windows WHERE org_id = $1 AND ends_at >= $2 ORDER BY starts_at ASC LIMIT 200`,
    [orgId, cutoff],
  );
  return res.rows;
}

export async function deleteMaintenanceWindow(orgId: string, id: string): Promise<MaintenanceWindowRow | null> {
  const db = await getDb();
  const res = await db.query<MaintenanceWindowRow>(
    `DELETE FROM maintenance_windows WHERE org_id = $1 AND id = $2 RETURNING *`,
    [orgId, id],
  );
  return res.rows[0] ?? null;
}

export async function isInMaintenance(orgId: string, hostname: string | null | undefined, now = new Date()): Promise<boolean> {
  const db = await getDb();
  const res = await db.query(
    `SELECT 1 FROM maintenance_windows
     WHERE org_id = $1 AND starts_at <= $2 AND ends_at > $2 AND (scope_host IS NULL OR scope_host = $3)
     LIMIT 1`,
    [orgId, now.toISOString(), hostname ?? ""],
  );
  return res.rows.length > 0;
}

import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { apiError } from "@/lib/http-guard/api-error";

export const dynamic = "force-dynamic";

type EventRow = {
  id: string;
  fingerprint: string | null;
  severity: string;
  message: string;
  status: string;
  created_at: string;
};

/**
 * GET /api/v1/anomalies
 *
 * Returns all currently open predictive alarms (disk-fill forecast, hourly
 * anomalies, and HTTPS cert expiry) together with a summary count.
 *
 * Permission: agents:read
 */
export async function GET() {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const db = await getDb();

    const result = await db.query<EventRow>(
      `SELECT id, fingerprint, severity, message, status, created_at
       FROM alert_events
       WHERE org_id = $1
         AND status IN ('open', 'muted')
         AND (fingerprint LIKE 'forecast:disk:%'
              OR fingerprint LIKE 'anomaly:%'
              OR fingerprint LIKE 'cert:expiry:%')
       ORDER BY created_at DESC
       LIMIT 200`,
      [session.orgId!],
    );

    const events = result.rows;
    const counts = {
      disk: events.filter((e) => e.fingerprint?.startsWith("forecast:disk:")).length,
      anomaly: events.filter((e) => e.fingerprint?.startsWith("anomaly:")).length,
      cert: events.filter((e) => e.fingerprint?.startsWith("cert:expiry:")).length,
      total: events.length,
    };

    return NextResponse.json({ ok: true, counts, events });
  } catch (err) {
    return apiError(err);
  }
}

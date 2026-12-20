import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth/session";
import { apiError } from "@/lib/http-guard/api-error";
import { listIncidents } from "@/lib/incidents/store";

export const dynamic = "force-dynamic";

/** GET /api/v1/incidents
 *
 * Query params:
 *   status        "open" | "resolved" | "all" (default "all")
 *   hours         1–720 (default 168)
 *   limit         1–50 (default 50)
 *   includeTimeline  "true"|"false" (default true)
 */
export async function GET(req: Request) {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const orgId = session.orgId!;

    const url = new URL(req.url);
    const rawStatus = url.searchParams.get("status") ?? "all";
    const status =
      rawStatus === "open" || rawStatus === "resolved" ? rawStatus : "all";

    const rawHours = Number(url.searchParams.get("hours") ?? "168");
    const hours = Number.isFinite(rawHours)
      ? Math.min(720, Math.max(1, Math.round(rawHours)))
      : 168;

    const rawLimit = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(rawLimit)
      ? Math.min(50, Math.max(1, Math.round(rawLimit)))
      : 50;

    const rawIncludeTimeline = url.searchParams.get("includeTimeline");
    const includeTimeline = rawIncludeTimeline !== "false";

    const incidents = await listIncidents(orgId, {
      status,
      hours,
      limit,
      includeTimeline,
    });

    return NextResponse.json({ ok: true, incidents });
  } catch (err) {
    return apiError(err);
  }
}

import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { apiError } from "@/lib/http-guard/api-error";
import { mutating } from "@/lib/http-guard/mutating";
import {
  computeAvailability,
  computeBudgetRemaining,
  computeBurnRate,
} from "@/lib/slo/math";
import {
  createSlo,
  getServiceSpanWindow,
  getUptimeTallyWindow,
  listServiceAvailability,
  listSlos,
  listUptimeAvailability,
} from "@/lib/slo/store";
import { getUptimeCheck } from "@/lib/uptime/store";

export const dynamic = "force-dynamic";

const createSchema = z.object({
  targetKind: z.enum(["uptime", "service"]),
  targetId: z.string().trim().min(1).max(200),
  objective: z.number().gt(0).lt(1),
  windowDays: z.number().int().min(1).max(365).optional(),
});

/** GET /api/v1/slos — list all SLOs with computed availability, budget and burn rates. */
export async function GET() {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const orgId = session.orgId!;
    const slos = await listSlos(orgId);

    if (slos.length === 0) {
      return NextResponse.json({ ok: true, slos: [] });
    }

    const now = new Date();

    // Batch-fetch availability maps for all uptime and service SLOs.
    const hasUptime = slos.some((s) => s.target_kind === "uptime");
    const hasService = slos.some((s) => s.target_kind === "service");
    const [uptimeAvailMap, serviceAvailMap] = await Promise.all([
      hasUptime ? listUptimeAvailability(orgId, 30) : Promise.resolve(new Map()),
      hasService ? listServiceAvailability(orgId, 30) : Promise.resolve(new Map()),
    ]);

    const result = await Promise.all(
      slos.map(async (slo) => {
        const objective = Number(slo.objective);

        // Availability and budget from the window (uptime or otel_span_daily).
        const agg =
          slo.target_kind === "uptime"
            ? (uptimeAvailMap.get(slo.target_id) ?? null)
            : (serviceAvailMap.get(slo.target_id) ?? null);

        const availability = agg ? computeAvailability(agg.failures, agg.total) : null;
        const budgetRemaining = agg
          ? computeBudgetRemaining(agg.failures, agg.total, objective)
          : 1;

        // Burn rates: 1h and 6h windows.
        let burn1h: number | null = null;
        let burn6h: number | null = null;

        if (slo.target_kind === "uptime") {
          const [w1h, w6h] = await Promise.all([
            getUptimeTallyWindow(orgId, slo.target_id, 1, now),
            getUptimeTallyWindow(orgId, slo.target_id, 6, now),
          ]);
          burn1h = computeBurnRate(w1h.failures, w1h.total, objective);
          burn6h = computeBurnRate(w6h.failures, w6h.total, objective);
        } else {
          const [w1h, w6h] = await Promise.all([
            getServiceSpanWindow(orgId, slo.target_id, 60 * 60_000, now),
            getServiceSpanWindow(orgId, slo.target_id, 6 * 60 * 60_000, now),
          ]);
          burn1h = computeBurnRate(w1h.failures, w1h.total, objective);
          burn6h = computeBurnRate(w6h.failures, w6h.total, objective);
        }

        return {
          id: slo.id,
          orgId: slo.org_id,
          targetKind: slo.target_kind,
          targetId: slo.target_id,
          objective,
          windowDays: slo.window_days,
          createdAt: slo.created_at,
          updatedAt: slo.updated_at,
          availability,
          budgetRemaining,
          burn1h,
          burn6h,
        };
      }),
    );

    return NextResponse.json({ ok: true, slos: result });
  } catch (err) {
    return apiError(err);
  }
}

/** POST /api/v1/slos — create an SLO (requires alerts:write). */
async function postHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const body = createSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    if (body.data.targetKind === "uptime" && !(await getUptimeCheck(session.orgId!, body.data.targetId))) {
      return NextResponse.json({ error: "uptime check not found" }, { status: 404 });
    }
    const slo = await createSlo(session.orgId!, {
      targetKind: body.data.targetKind,
      targetId: body.data.targetId,
      objective: body.data.objective,
      windowDays: body.data.windowDays,
    });
    return NextResponse.json({ ok: true, slo }, { status: 201 });
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

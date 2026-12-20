import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import {
  createMaintenanceWindow,
  listMaintenanceWindows,
  maintenanceWindowSchema,
  maintenanceWindowView,
} from "@/lib/alerts/maintenance";
import { mutating } from "@/lib/http-guard/mutating";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const rows = await listMaintenanceWindows(session.orgId!);
    return NextResponse.json({ windows: rows.map(maintenanceWindowView) });
  } catch (err) {
    return apiError(err);
  }
}

/** POST /api/v1/alerts/maintenance: schedule a window (start, end, optional host scope). */
async function postHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const body = maintenanceWindowSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    }
    const row = await createMaintenanceWindow({
      orgId: session.orgId!,
      name: body.data.name,
      startsAt: new Date(body.data.startsAt),
      endsAt: new Date(body.data.endsAt),
      scopeHost: body.data.scopeHost ?? null,
      createdBy: session.userId ?? null,
    });
    await recordAudit({
      session,
      request,
      action: "alert.maintenance.create",
      target: row.id,
      detail: { name: row.name, startsAt: body.data.startsAt, endsAt: body.data.endsAt, scopeHost: body.data.scopeHost ?? null },
    });
    return NextResponse.json({ window: maintenanceWindowView(row) }, { status: 201 });
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

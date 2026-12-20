import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { deleteMaintenanceWindow } from "@/lib/alerts/maintenance";
import { mutating } from "@/lib/http-guard/mutating";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

async function deleteHandler(request: Request, context: { params: Promise<{ windowId: string }> }) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const { windowId } = await context.params;
    const row = await deleteMaintenanceWindow(session.orgId!, windowId);
    if (!row) return NextResponse.json({ error: "window not found" }, { status: 404 });
    await recordAudit({
      session,
      request,
      action: "alert.maintenance.delete",
      target: windowId,
      detail: { name: row.name },
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiError(err);
  }
}

export const DELETE = mutating(deleteHandler);

import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { ackAlertEvent } from "@/lib/alerts/escalation";
import { serializeAlertEvent } from "@/lib/alerts/serialize";
import { mutating } from "@/lib/http-guard/mutating";
import { apiError } from "@/lib/http-guard/api-error";
import { requireSession } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

/** POST /api/v1/alerts/:id/ack: acknowledge an alert; cancels its pending escalation. */
async function postHandler(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const { id } = await context.params;
    const event = await ackAlertEvent({ orgId: session.orgId!, eventId: id, ackedBy: session.userId! });
    if (!event) return NextResponse.json({ error: "alert not found" }, { status: 404 });
    await recordAudit({ session, request, action: "alert.ack", target: id, detail: {} });
    return NextResponse.json({ event: serializeAlertEvent(event) });
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

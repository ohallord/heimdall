import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth/session";
import { apiError } from "@/lib/http-guard/api-error";
import { getIncidentById } from "@/lib/incidents/store";

export const dynamic = "force-dynamic";

/** GET /api/v1/incidents/[id] */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const orgId = session.orgId!;
    const { id } = await params;

    const incident = await getIncidentById(orgId, id);
    if (!incident) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }

    return NextResponse.json({ ok: true, incident });
  } catch (err) {
    return apiError(err);
  }
}

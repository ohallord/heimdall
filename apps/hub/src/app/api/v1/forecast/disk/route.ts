import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth/session";
import { forecastDisk } from "@/lib/forecast/disk";
import { apiError } from "@/lib/http-guard/api-error";

export const dynamic = "force-dynamic";

/** Per-mount disk-fill forecast (days to 90/95/100%), soonest 95% first. `?days=` window 7-90, default 90. */
export async function GET(request: Request) {
  try {
    const session = await requireSession({ permission: "agents:read" });
    const raw = new URL(request.url).searchParams.get("days");
    const days = raw == null ? undefined : Number(raw);
    const mounts = await forecastDisk(session.orgId!, days == null ? {} : { days });
    return NextResponse.json({ generatedAt: new Date().toISOString(), mounts });
  } catch (err) {
    return apiError(err);
  }
}

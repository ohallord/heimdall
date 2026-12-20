import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { apiError } from "@/lib/http-guard/api-error";
import { mutating } from "@/lib/http-guard/mutating";
import { deleteSlo, getSlo, updateSlo } from "@/lib/slo/store";

export const dynamic = "force-dynamic";

const patchSchema = z
  .object({
    objective: z.number().gt(0).lt(1).optional(),
    windowDays: z.number().int().min(1).max(365).optional(),
  })
  .refine((b) => b.objective !== undefined || b.windowDays !== undefined, {
    message: "objective or windowDays is required",
  });

/** PATCH /api/v1/slos/:id — update objective or window_days (requires alerts:write). */
async function patchHandler(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const { id } = await params;
    const body = patchSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: body.error.flatten() }, { status: 400 });
    const existing = await getSlo(session.orgId!, id);
    if (!existing) return NextResponse.json({ error: "SLO not found" }, { status: 404 });
    const updated = await updateSlo(session.orgId!, id, {
      objective: body.data.objective,
      windowDays: body.data.windowDays,
    });
    return NextResponse.json({ ok: true, slo: updated });
  } catch (err) {
    return apiError(err);
  }
}

/** DELETE /api/v1/slos/:id — remove an SLO (requires alerts:write). */
async function deleteHandler(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession({ permission: "alerts:write" });
    const { id } = await params;
    const existing = await getSlo(session.orgId!, id);
    if (!existing) return NextResponse.json({ error: "SLO not found" }, { status: 404 });
    await deleteSlo(session.orgId!, id);
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    return apiError(err);
  }
}

export const PATCH = mutating(patchHandler);
export const DELETE = mutating(deleteHandler);

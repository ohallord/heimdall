import { NextResponse } from "next/server";
import { z } from "zod";
import { recordAudit } from "@/lib/audit/log";
import { apiError } from "@/lib/http-guard/api-error";
import { mutating } from "@/lib/http-guard/mutating";
import { requireSession } from "@/lib/auth/session";
import { countActiveAdmins, findUserById, updateUserAccess } from "@/lib/db/store";

export const dynamic = "force-dynamic";

const schema = z
  .object({ role: z.enum(["admin", "operator", "viewer"]).optional(), disabled: z.boolean().optional() })
  .refine((v) => v.role !== undefined || v.disabled !== undefined, "role or disabled is required");

/**
 * PATCH /api/v1/org/users/:userId { role?, disabled? }. Admin only. The org must keep at least
 * one enabled admin. Either change revokes the user's existing sessions.
 */
async function patchHandler(request: Request, ctx: { params: Promise<{ userId: string }> }) {
  try {
    const session = await requireSession({ permission: "users:invite" });
    const { userId } = await ctx.params;
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: "role or disabled is required" }, { status: 400 });

    const target = await findUserById(userId);
    if (!target || target.org_id !== session.orgId) {
      return NextResponse.json({ error: "user not found" }, { status: 404 });
    }
    const losesAdmin =
      target.role === "admin" &&
      !target.disabled_at &&
      ((body.data.role !== undefined && body.data.role !== "admin") || body.data.disabled === true);
    if (losesAdmin && (await countActiveAdmins(session.orgId!)) <= 1) {
      return NextResponse.json({ error: "the organization must keep at least one enabled admin" }, { status: 409 });
    }

    const updated = await updateUserAccess({
      orgId: session.orgId!,
      userId,
      role: body.data.role,
      disabled: body.data.disabled,
    });
    if (!updated) return NextResponse.json({ error: "user not found" }, { status: 404 });
    await recordAudit({
      session,
      request,
      action: body.data.disabled === true ? "user.disable" : "user.update",
      target: userId,
      detail: { email: target.email, from: { role: target.role, disabled: Boolean(target.disabled_at) }, to: body.data },
    });
    return NextResponse.json({
      user: { id: updated.id, email: updated.email, role: updated.role, disabled: Boolean(updated.disabled_at) },
    });
  } catch (err) {
    return apiError(err);
  }
}

export const PATCH = mutating(patchHandler);

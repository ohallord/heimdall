import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { recordAudit } from "@/lib/audit/log";
import { apiError } from "@/lib/http-guard/api-error";
import { mutating } from "@/lib/http-guard/mutating";
import { requireSession } from "@/lib/auth/session";
import { createUser, findUserByEmail, listUsersByOrg } from "@/lib/db/store";

export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(1).max(80),
  role: z.enum(["admin", "operator", "viewer"]),
});

/** GET /api/v1/org/users — members of the caller's org. Admin only (users:invite). */
export async function GET() {
  try {
    const session = await requireSession({ permission: "users:invite" });
    const users = await listUsersByOrg(session.orgId!);
    return NextResponse.json({
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        mfaEnrolled: u.mfa_enrolled,
        disabled: Boolean(u.disabled_at),
        createdAt: new Date(u.created_at).toISOString(),
      })),
    });
  } catch (err) {
    return apiError(err);
  }
}

/**
 * POST /api/v1/org/users — invite: create the account with a generated one-time password,
 * returned once for the admin to hand over. Admin only.
 */
async function postHandler(request: Request) {
  try {
    const session = await requireSession({ permission: "users:invite" });
    const body = schema.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: "email, name and role are required" }, { status: 400 });

    // Emails are unique per org in the schema, but sign-in looks them up globally.
    if (await findUserByEmail(body.data.email)) {
      return NextResponse.json({ error: "a user with that email already exists" }, { status: 409 });
    }
    const temporaryPassword = randomBytes(15).toString("base64url");
    const user = await createUser({
      orgId: session.orgId!,
      email: body.data.email,
      name: body.data.name,
      password: temporaryPassword,
      role: body.data.role,
    });
    await recordAudit({
      session,
      request,
      action: "user.invite",
      target: user.id,
      detail: { email: user.email, role: user.role },
    });
    return NextResponse.json(
      { user: { id: user.id, email: user.email, name: user.name, role: user.role }, temporaryPassword },
      { status: 201 },
    );
  } catch (err) {
    return apiError(err);
  }
}

export const POST = mutating(postHandler);

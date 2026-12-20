import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { getSession } from "@/lib/auth/session";
import { findUserById, listWebAuthnCredentials, removeWebAuthnCredential } from "@/lib/db/store";
import { mutating } from "@/lib/http-guard/mutating";

export const dynamic = "force-dynamic";

/** DELETE /api/v1/auth/mfa/webauthn/:id — remove one of your passkeys (never your last factor). */
async function deleteHandler(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.userId || session.role !== "admin") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!session.mfaVerified) return NextResponse.json({ error: "mfa_required" }, { status: 403 });
  const user = await findUserById(session.userId);
  if (!user) return NextResponse.json({ error: "user not found" }, { status: 404 });

  const { id } = await ctx.params;
  const keys = await listWebAuthnCredentials(user.id);
  if (!keys.some((k) => k.id === id)) return NextResponse.json({ error: "passkey not found" }, { status: 404 });
  if (!user.totp_secret && keys.length <= 1) {
    return NextResponse.json({ error: "this is your only second factor; enrol an authenticator first" }, { status: 409 });
  }
  await removeWebAuthnCredential(user.id, id);
  await recordAudit({ session, request, action: "mfa.passkey.remove", target: user.id, detail: { passkeyId: id } });
  return NextResponse.json({ deleted: true });
}

export const DELETE = mutating(deleteHandler);

import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { countUnusedRecoveryCodes, findUserById, listWebAuthnCredentials } from "@/lib/db/store";

export const dynamic = "force-dynamic";

/** GET /api/v1/auth/mfa/status — which factors the signed-in user has (no secrets). */
export async function GET() {
  const session = await getSession();
  if (!session.isLoggedIn || !session.userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const user = await findUserById(session.userId);
  if (!user) return NextResponse.json({ error: "user not found" }, { status: 404 });
  const passkeys = await listWebAuthnCredentials(user.id);
  return NextResponse.json({
    mfaEnrolled: user.mfa_enrolled,
    mfaVerified: Boolean(session.mfaVerified),
    totp: Boolean(user.totp_secret),
    passkeys: passkeys.map((p) => ({ id: p.id, createdAt: new Date(String((p as { created_at?: string }).created_at ?? Date.now())).toISOString() })),
    recoveryCodesRemaining: await countUnusedRecoveryCodes(user.id),
  });
}

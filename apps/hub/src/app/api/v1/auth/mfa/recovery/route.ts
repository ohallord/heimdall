import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit/log";
import { getSession } from "@/lib/auth/session";
import { findUserById, replaceRecoveryCodes } from "@/lib/db/store";
import { mutating } from "@/lib/http-guard/mutating";

export const dynamic = "force-dynamic";

/** POST /api/v1/auth/mfa/recovery — replace all recovery codes; the new set is returned once. */
async function postHandler(request: Request) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.userId || session.role !== "admin") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const user = await findUserById(session.userId);
  if (!user) return NextResponse.json({ error: "user not found" }, { status: 404 });
  if (!user.mfa_enrolled) return NextResponse.json({ error: "enrol an authenticator or passkey first" }, { status: 400 });
  if (!session.mfaVerified) return NextResponse.json({ error: "mfa_required" }, { status: 403 });

  const recoveryCodes = await replaceRecoveryCodes(user.id);
  await recordAudit({ session, request, action: "mfa.recovery_codes.regenerate", target: user.id });
  return NextResponse.json({ recoveryCodes });
}

export const POST = mutating(postHandler);

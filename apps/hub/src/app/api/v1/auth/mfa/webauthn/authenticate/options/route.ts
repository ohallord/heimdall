import { NextResponse } from "next/server";
import { putChallenge } from "@/lib/auth/challenge-store";
import { getSession } from "@/lib/auth/session";
import { listWebAuthnCredentials } from "@/lib/db/store";
import { mutating } from "@/lib/http-guard/mutating";
import { limit, presetFor, tooMany } from "@/lib/http-guard/rate-limit";
import { createAuthenticationOptions } from "@/lib/mfa/webauthn";

export const dynamic = "force-dynamic";

/** Step 1 of passkey MFA at login: the password-authenticated session asks for a challenge. */
async function postHandler() {
  const session = await getSession();
  if (!session.isLoggedIn || !session.userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const hit = limit({ key: `mfa-options|${session.userId}`, ...presetFor("MFA") });
  if (!hit.allowed) return tooMany(hit.retryAfter);

  const creds = await listWebAuthnCredentials(session.userId);
  if (creds.length === 0) {
    return NextResponse.json({ error: "no passkey registered" }, { status: 400 });
  }
  const options = await createAuthenticationOptions({ allowCredentialIds: creds.map((c) => c.credential_id) });
  putChallenge(`auth:${session.userId}`, options.challenge);
  return NextResponse.json(options);
}

export const POST = mutating(postHandler);

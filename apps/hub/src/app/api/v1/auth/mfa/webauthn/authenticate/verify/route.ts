import { NextResponse } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/types";
import { takeChallenge } from "@/lib/auth/challenge-store";
import { getSession } from "@/lib/auth/session";
import { findUserById, listWebAuthnCredentials, updateWebAuthnCounter } from "@/lib/db/store";
import { readJsonLimited } from "@/lib/http-guard/body";
import { mutating } from "@/lib/http-guard/mutating";
import { clearLimit, limit, presetFor, tooMany } from "@/lib/http-guard/rate-limit";
import { verifyAuthentication } from "@/lib/mfa/webauthn";

export const dynamic = "force-dynamic";

/** Step 2: verify the signed assertion; a good one completes the MFA step of this session. */
async function postHandler(request: Request) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const rlKey = `mfa|${session.userId}`;
  const hit = limit({ key: rlKey, ...presetFor("MFA") });
  if (!hit.allowed) return tooMany(hit.retryAfter);

  const user = await findUserById(session.userId);
  if (!user) return NextResponse.json({ error: "user not found" }, { status: 404 });

  const expectedChallenge = takeChallenge(`auth:${session.userId}`);
  if (!expectedChallenge) return NextResponse.json({ error: "missing challenge" }, { status: 400 });

  const raw = await readJsonLimited(request, 64 * 1024);
  if (!raw.ok) return NextResponse.json({ error: "invalid body" }, { status: raw.status });
  const response = raw.value as AuthenticationResponseJSON;
  const credential = (await listWebAuthnCredentials(user.id)).find((c) => c.credential_id === response?.id);
  if (!credential) return NextResponse.json({ error: "unknown passkey" }, { status: 401 });

  let result;
  try {
    result = await verifyAuthentication({
      response,
      expectedChallenge,
      credential: {
        id: credential.id,
        credentialId: credential.credential_id,
        publicKey: credential.public_key,
        counter: Number(credential.counter),
        transports: credential.transports ? JSON.parse(credential.transports) : undefined,
      },
    });
  } catch {
    return NextResponse.json({ error: "verification failed" }, { status: 401 });
  }
  if (!result.verified) return NextResponse.json({ error: "verification failed" }, { status: 401 });

  await updateWebAuthnCounter(credential.credential_id, result.authenticationInfo.newCounter);
  clearLimit(rlKey);
  session.mfaVerified = true;
  await session.save();
  return NextResponse.json({ verified: true });
}

export const POST = mutating(postHandler);

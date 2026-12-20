/** Browser-side WebAuthn helpers (no dependency): JSON options in, JSON response out. */

export function b64urlToBuffer(value: string): ArrayBuffer {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export function bufferToB64url(buf: ArrayBuffer | ArrayBufferView): string {
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type Descriptor = { id: string; type: "public-key"; transports?: string[] };
const toDescriptors = (list?: Descriptor[]) =>
  list?.map((d) => ({ ...d, id: b64urlToBuffer(d.id) })) as PublicKeyCredentialDescriptor[] | undefined;

export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined";
}

/** Run navigator.credentials.create for server-issued registration options; returns the JSON to post back. */
export async function createPasskey(options: Record<string, unknown>): Promise<Record<string, unknown>> {
  const o = options as {
    challenge: string;
    user: { id: string; name: string; displayName: string };
    excludeCredentials?: Descriptor[];
  } & Record<string, unknown>;
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: b64urlToBuffer(o.challenge),
      user: { ...o.user, id: b64urlToBuffer(o.user.id) },
      excludeCredentials: toDescriptors(o.excludeCredentials),
    } as unknown as PublicKeyCredentialCreationOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("passkey creation was cancelled");
  const att = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: bufferToB64url(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    response: {
      clientDataJSON: bufferToB64url(att.clientDataJSON),
      attestationObject: bufferToB64url(att.attestationObject),
      transports: att.getTransports?.() ?? [],
    },
  };
}

/** Run navigator.credentials.get for server-issued authentication options. */
export async function getPasskeyAssertion(options: Record<string, unknown>): Promise<Record<string, unknown>> {
  const o = options as { challenge: string; allowCredentials?: Descriptor[] } & Record<string, unknown>;
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...o,
      challenge: b64urlToBuffer(o.challenge),
      allowCredentials: toDescriptors(o.allowCredentials),
    } as unknown as PublicKeyCredentialRequestOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("passkey sign-in was cancelled");
  const a = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufferToB64url(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    response: {
      clientDataJSON: bufferToB64url(a.clientDataJSON),
      authenticatorData: bufferToB64url(a.authenticatorData),
      signature: bufferToB64url(a.signature),
      userHandle: a.userHandle ? bufferToB64url(a.userHandle) : undefined,
    },
  };
}

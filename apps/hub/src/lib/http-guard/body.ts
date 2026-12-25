export type JsonResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413 };

export type BytesResult =
  | { ok: true; value: Uint8Array<ArrayBuffer> }
  | { ok: false; status: 413 };

/** Read a request body with a hard byte cap (content-length check, then counted stream). */
export async function readBytesLimited(request: Request, maxBytes: number): Promise<BytesResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) return { ok: false, status: 413 };
  }
  if (!request.body) return { ok: true, value: new Uint8Array(0) };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return { ok: true, value: buf };
}

/** Read a JSON request body with a hard byte cap. */
export async function readJsonLimited(request: Request, maxBytes: number): Promise<JsonResult> {
  const raw = await readBytesLimited(request, maxBytes);
  if (!raw.ok) return raw;
  if (raw.value.byteLength === 0) return { ok: false, status: 400 };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(raw.value)) };
  } catch {
    return { ok: false, status: 400 };
  }
}

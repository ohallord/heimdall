import { describe, expect, it } from "vitest";
import { b64urlToBuffer, bufferToB64url } from "./webauthn-client";

describe("webauthn client base64url", () => {
  it("round-trips bytes including ones that need url-safe characters", () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xfe, 0x00, 0x01, 0x7f]);
    const text = bufferToB64url(bytes);
    expect(text).toBe("-__-AAF_");
    expect(new Uint8Array(b64urlToBuffer(text))).toEqual(bytes);
  });
  it("handles lengths that need padding", () => {
    for (const n of [1, 2, 3, 4, 5]) {
      const b = Uint8Array.from({ length: n }, (_, i) => i + 200);
      expect(new Uint8Array(b64urlToBuffer(bufferToB64url(b)))).toEqual(b);
    }
  });
});

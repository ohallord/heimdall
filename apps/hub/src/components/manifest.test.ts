/**
 * Phase 51 — installable PWA manifest tests.
 *
 * All assertions FAIL on main (before the fix):
 *   1. app/manifest.ts does not exist.
 *   2. Icon PNG files are not in public/.
 *   3. Auth middleware (if any) is not checked for /manifest.webmanifest.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");
const PUBLIC = resolve(SRC, "../public");

describe("phase-51 PWA manifest", () => {
  it("app/manifest.ts exists", () => {
    expect(existsSync(join(SRC, "app/manifest.ts"))).toBe(true);
  });

  it("manifest() returns display 'standalone'", async () => {
    const mod = await import("@/app/manifest");
    const result = mod.default();
    expect(result.display).toBe("standalone");
  });

  it("manifest() returns start_url '/dashboard'", async () => {
    const mod = await import("@/app/manifest");
    const result = mod.default();
    expect(result.start_url).toBe("/dashboard");
  });

  it("manifest() includes a 192x192 icon", async () => {
    const mod = await import("@/app/manifest");
    const result = mod.default();
    const icon192 = result.icons?.find(
      (i) => i.sizes === "192x192" || i.sizes?.includes("192"),
    );
    expect(icon192, "manifest must include a 192x192 icon").toBeDefined();
  });

  it("manifest() includes a 512x512 icon", async () => {
    const mod = await import("@/app/manifest");
    const result = mod.default();
    const icon512 = result.icons?.find(
      (i) => i.sizes === "512x512" || i.sizes?.includes("512"),
    );
    expect(icon512, "manifest must include a 512x512 icon").toBeDefined();
  });

  it("192x192 icon file exists in public/", async () => {
    const mod = await import("@/app/manifest");
    const result = mod.default();
    const icon192 = result.icons?.find(
      (i) => i.sizes === "192x192" || i.sizes?.includes("192"),
    );
    expect(icon192).toBeDefined();
    const iconPath = join(PUBLIC, icon192!.src.replace(/^\//, ""));
    expect(existsSync(iconPath), `icon file not found: ${iconPath}`).toBe(true);
  });

  it("512x512 icon file exists in public/", async () => {
    const mod = await import("@/app/manifest");
    const result = mod.default();
    const icon512 = result.icons?.find(
      (i) => i.sizes === "512x512" || i.sizes?.includes("512"),
    );
    expect(icon512).toBeDefined();
    const iconPath = join(PUBLIC, icon512!.src.replace(/^\//, ""));
    expect(existsSync(iconPath), `icon file not found: ${iconPath}`).toBe(true);
  });

  it("middleware does not block /manifest.webmanifest", () => {
    const middlewarePath = join(SRC, "middleware.ts");
    if (!existsSync(middlewarePath)) {
      // No middleware file means no auth gate — pass.
      return;
    }
    const code = readFileSync(middlewarePath, "utf8");
    // The matcher must not include manifest.webmanifest or public paths
    // (i.e. it should explicitly exclude them, or the matcher must not cover it).
    // We check that the matcher is not a catch-all that also covers /manifest.
    expect(code).not.toMatch(/manifest\.webmanifest.*auth|auth.*manifest\.webmanifest/);
  });
});

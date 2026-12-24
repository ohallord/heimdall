import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");

describe.each(["mobile-tab-bar.tsx", "dashboard-nav.tsx"])("%s links", (file) => {
  const code = readFileSync(join(SRC, "components", file), "utf8");
  const hrefs = [...code.matchAll(/href: "(\/dashboard[^"#]*)/g)].map((m) => m[1]);

  it("has links to check", () => {
    expect(hrefs.length).toBeGreaterThan(5);
  });

  it.each(hrefs)("%s has a page", (href) => {
    expect(existsSync(join(SRC, "app", href, "page.tsx"))).toBe(true);
  });
});

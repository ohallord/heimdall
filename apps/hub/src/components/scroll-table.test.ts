/**
 * Phase 50 — responsive UI source-scan tests.
 *
 * All three assertions FAIL on main (before the fix):
 *   1. 19 files contain <table but import nothing from scroll-table.tsx.
 *   2. app/layout.tsx does not export viewport.
 *   3. Dashboard <main> elements use inconsistent narrow max-w caps.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");

function allTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...allTsxFiles(full));
    } else if (entry.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

describe("phase-50 responsive UI", () => {
  it(
    "scroll-table coverage: every .tsx file containing <table imports ScrollTable " +
      "(except scroll-table.tsx itself)",
    () => {
      const files = [
        ...allTsxFiles(join(SRC, "app")),
        ...allTsxFiles(join(SRC, "components")),
      ];
      const violators: string[] = [];
      for (const file of files) {
        // The component itself is the exception — it implements ScrollTable.
        if (file.endsWith("scroll-table.tsx")) continue;
        const src = readFileSync(file, "utf8");
        if (!src.includes("<table")) continue;
        if (!src.includes("ScrollTable")) {
          violators.push(file.replace(SRC + "/", ""));
        }
      }
      expect(
        violators,
        "these files have <table but no ScrollTable import — wrap every <table> with <ScrollTable>",
      ).toEqual([]);
    },
  );

  it("app/layout.tsx exports viewport with viewportFit: 'cover'", () => {
    const layoutSrc = readFileSync(join(SRC, "app/layout.tsx"), "utf8");
    expect(layoutSrc, "layout.tsx must export a viewport constant").toContain(
      "export const viewport",
    );
    expect(
      layoutSrc,
      "viewport export must include viewportFit",
    ).toContain("viewportFit");
    expect(
      layoutSrc,
      "viewportFit must be set to 'cover'",
    ).toContain("cover");
  });

  it(
    "consistent container width: dashboard <main> elements must not use " +
      "max-w-3xl, max-w-4xl, or max-w-5xl",
    () => {
      const dashboardFiles = allTsxFiles(join(SRC, "app/dashboard"));
      const metricHistoryPage = join(SRC, "components/metric-history-page.tsx");
      const toCheck = [...dashboardFiles, metricHistoryPage];
      const violators: string[] = [];
      // Match <main ... max-w-{3,4,5}xl on the same element (single-line or multiline)
      const pattern = /<main[^>]*(max-w-3xl|max-w-4xl|max-w-5xl)/;
      for (const file of toCheck) {
        const src = readFileSync(file, "utf8");
        if (pattern.test(src)) {
          violators.push(file.replace(SRC + "/", ""));
        }
      }
      expect(
        violators,
        "these dashboard files have a <main> with a narrow width cap — change to max-w-6xl",
      ).toEqual([]);
    },
  );
});

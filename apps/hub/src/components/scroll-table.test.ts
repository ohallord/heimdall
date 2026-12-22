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

/**
 * Phase 51 follow-up — input zoom and og:image tests.
 *
 * Both assertions FAIL on current branch (before the fixes):
 *   4. Many select/input/textarea elements still use text-xs or text-sm without
 *      text-base, triggering iOS auto-zoom on focus.
 *   5. app/layout.tsx metadata does not set metadataBase, so og:image resolves
 *      to http://localhost:3000/brand/og.png on the live site.
 */

describe("phase-51 follow-ups", () => {
  it(
    "interactive inputs/selects/textareas use >=16px text on mobile (no iOS zoom)",
    () => {
      const files = [
        ...allTsxFiles(join(SRC, "app")),
        ...allTsxFiles(join(SRC, "components")),
      ];
      const violators: string[] = [];

      for (const file of files) {
        const src = readFileSync(file, "utf8");
        const lines = src.split("\n");

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!/<select|<input|<textarea/.test(line)) continue;

          // Skip hidden / checkbox / radio
          const window5 = lines.slice(i, i + 5).join("\n");
          if (/type=["']?(hidden|checkbox|radio)["']?/.test(window5)) continue;

          // Find className="..." on this or next 4 lines but SKIP lines that
          // belong to a <label> element (intentional text-xs/text-sm labels are fine).
          const windowLines = lines.slice(i, i + 5).filter((l) => !/<label\b/.test(l));
          const classMatch = windowLines.join("\n").match(/className="([^"]+)"/);
          if (!classMatch) continue;

          const cls = classMatch[1];
          if (
            (cls.includes("text-xs") || cls.includes("text-sm")) &&
            !cls.includes("text-base")
          ) {
            violators.push(
              `${file.replace(SRC + "/", "")}:${i + 1}: ${line.trim().slice(0, 80)}`,
            );
          }
        }
      }

      expect(
        violators,
        "these inputs use < 16px text on mobile — add text-base sm:text-xs or text-base sm:text-sm",
      ).toEqual([]);
    },
  );

  it("app/layout.tsx metadata has metadataBase using HEIMDALL_PUBLIC_URL", () => {
    const layoutSrc = readFileSync(join(SRC, "app/layout.tsx"), "utf8");
    expect(
      layoutSrc,
      "layout.tsx metadata must include metadataBase",
    ).toContain("metadataBase");
    expect(
      layoutSrc,
      "metadataBase must derive from HEIMDALL_PUBLIC_URL",
    ).toContain("HEIMDALL_PUBLIC_URL");
  });
});

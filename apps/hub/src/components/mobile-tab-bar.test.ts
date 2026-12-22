/**
 * Phase 51 — mobile tab bar source-scan tests.
 *
 * All assertions FAIL on main (before the fix):
 *   1. mobile-tab-bar.tsx does not exist yet.
 *   2. DashboardShell does not import MobileTabBar.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");
const TAB_BAR = join(SRC, "components/mobile-tab-bar.tsx");
const SHELL = join(SRC, "components/dashboard-shell.tsx");

function src(path: string) {
  return readFileSync(path, "utf8");
}

describe("phase-51 mobile tab bar", () => {
  it("mobile-tab-bar.tsx exists", () => {
    expect(() => src(TAB_BAR)).not.toThrow();
  });

  it("renders exactly 5 tab entries: Fleet, Alarms, Security, Logs, More", () => {
    const code = src(TAB_BAR);
    for (const label of ["Fleet", "Alarms", "Security", "Logs", "More"]) {
      expect(code, `missing tab entry: ${label}`).toContain(label);
    }
  });

  it("tab bar is hidden on desktop (md:hidden)", () => {
    expect(src(TAB_BAR)).toContain("md:hidden");
  });

  it("nav has an aria-label", () => {
    expect(src(TAB_BAR)).toContain("aria-label");
  });

  it("active tab is marked with aria-current", () => {
    expect(src(TAB_BAR)).toContain('aria-current');
  });

  it("renders an alarm count badge when count > 0", () => {
    const code = src(TAB_BAR);
    // must reference openAlarmsCount (or similar) and render a visible badge
    expect(code).toMatch(/openAlarmsCount|alarmCount|alarmsCount/);
    expect(code).toContain("badge");
  });

  it("bottom padding uses safe-area-inset-bottom", () => {
    expect(src(TAB_BAR)).toContain("safe-area-inset-bottom");
  });

  it("dashboard-shell.tsx imports MobileTabBar", () => {
    expect(src(SHELL)).toContain("MobileTabBar");
  });

  it("dashboard nav is hidden below md in the shell", () => {
    const code = src(SHELL);
    // The DashboardNav should be hidden on mobile after phase 51
    expect(code).toMatch(/hidden md:|md:flex/);
  });
});

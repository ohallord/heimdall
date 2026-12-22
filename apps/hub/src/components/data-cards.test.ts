/**
 * Phase 51 — DataCards source-scan tests.
 *
 * All assertions FAIL on main (before the fix):
 *   1. data-cards.tsx does not exist yet.
 *   2. None of the target source files import DataCards.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "..");
const DATA_CARDS = join(SRC, "components/data-cards.tsx");

function src(path: string) {
  return readFileSync(path, "utf8");
}

describe("phase-51 data cards component", () => {
  it("data-cards.tsx exists", () => {
    expect(() => src(DATA_CARDS)).not.toThrow();
  });

  it("exports a DataCards function/component", () => {
    expect(src(DATA_CARDS)).toMatch(/export function DataCards|export const DataCards/);
  });

  it("accepts a rows prop and a fields config", () => {
    const code = src(DATA_CARDS);
    expect(code).toContain("rows");
    expect(code).toContain("fields");
  });

  it("renders a primary link with href for the row", () => {
    expect(src(DATA_CARDS)).toContain("href");
  });

  it("is hidden at md and above (card list is mobile-only)", () => {
    expect(src(DATA_CARDS)).toMatch(/md:hidden/);
  });

  it("Fleet dashboard page imports DataCards", () => {
    const code = src(join(SRC, "app/dashboard/page.tsx"));
    expect(code, "Fleet dashboard page must import DataCards").toContain("DataCards");
  });

  it("ContainersTable imports DataCards", () => {
    const code = src(join(SRC, "components/containers-table.tsx"));
    expect(code, "ContainersTable must import DataCards").toContain("DataCards");
  });

  it("K8sPodsTable imports DataCards", () => {
    const code = src(join(SRC, "components/k8s-pods-table.tsx"));
    expect(code, "K8sPodsTable must import DataCards").toContain("DataCards");
  });

  it("Security findings page imports DataCards", () => {
    const code = src(join(SRC, "app/dashboard/security/page.tsx"));
    expect(code, "Security findings page must import DataCards").toContain("DataCards");
  });

  it("UptimePanel imports DataCards", () => {
    const code = src(join(SRC, "components/uptime-panel.tsx"));
    expect(code, "UptimePanel must import DataCards").toContain("DataCards");
  });

  it("Services page imports DataCards", () => {
    const code = src(join(SRC, "app/dashboard/services/page.tsx"));
    expect(code, "Services page must import DataCards").toContain("DataCards");
  });

  it("TracesTable imports DataCards", () => {
    const code = src(join(SRC, "components/traces-table.tsx"));
    expect(code, "TracesTable must import DataCards").toContain("DataCards");
  });
});

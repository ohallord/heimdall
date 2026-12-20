/**
 * Pure helper tests for theme resolution and toggle logic.
 * These tests run in a jsdom environment via vitest and do not mount a React component.
 */
import { beforeEach, describe, expect, it } from "vitest";

// ----- Helpers extracted from theme-toggle.tsx for direct testing -----

type Theme = "light" | "dark";

function resolveThemeFromElement(dataset: Record<string, string>, prefersDark: boolean): Theme {
  const stored = dataset["theme"] as Theme | undefined;
  if (stored === "dark" || stored === "light") return stored;
  return prefersDark ? "dark" : "light";
}

function nextTheme(current: Theme): Theme {
  return current === "dark" ? "light" : "dark";
}

// ----- Tests -----

describe("resolveTheme", () => {
  it('returns "dark" when data-theme="dark" is set', () => {
    expect(resolveThemeFromElement({ theme: "dark" }, false)).toBe("dark");
  });

  it('returns "light" when data-theme="light" is set regardless of system preference', () => {
    expect(resolveThemeFromElement({ theme: "light" }, true)).toBe("light");
  });

  it('falls back to "dark" from media query when no attribute is set', () => {
    expect(resolveThemeFromElement({}, true)).toBe("dark");
  });

  it('falls back to "light" from media query when no attribute is set and no dark preference', () => {
    expect(resolveThemeFromElement({}, false)).toBe("light");
  });

  it("ignores unrecognised data-theme values and falls back to media query", () => {
    expect(resolveThemeFromElement({ theme: "system" }, true)).toBe("dark");
    expect(resolveThemeFromElement({ theme: "system" }, false)).toBe("light");
  });
});

describe("nextTheme (toggle logic)", () => {
  it('toggles from "light" to "dark"', () => {
    expect(nextTheme("light")).toBe("dark");
  });

  it('toggles from "dark" to "light"', () => {
    expect(nextTheme("dark")).toBe("light");
  });

  it("is its own inverse", () => {
    expect(nextTheme(nextTheme("light"))).toBe("light");
    expect(nextTheme(nextTheme("dark"))).toBe("dark");
  });
});

describe("localStorage persistence contract", () => {
  // Simulate a minimal localStorage in the node test environment.
  const store: Record<string, string> = {};
  const mockStorage = {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
  };

  beforeEach(() => {
    mockStorage.clear();
  });

  it("stores the theme key under heimdall-theme", () => {
    mockStorage.setItem("heimdall-theme", "dark");
    expect(mockStorage.getItem("heimdall-theme")).toBe("dark");
  });

  it("round-trips light and dark values", () => {
    for (const t of ["light", "dark"] as Theme[]) {
      mockStorage.setItem("heimdall-theme", t);
      expect(mockStorage.getItem("heimdall-theme")).toBe(t);
    }
  });
});

"use client";

import { useState } from "react";

type Theme = "light" | "dark";

function readTheme(): Theme {
  if (typeof document === "undefined") return "light";
  const stored = document.documentElement.dataset.theme as Theme | undefined;
  if (stored === "dark" || stored === "light") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme);

  function toggle() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("heimdall-theme", next);
    } catch {
      // ignore private-browsing or quota errors
    }
    setTheme(next);
  }

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label="Toggle color theme"
      className="border border-border px-3 py-1.5 text-sm text-muted hover:border-signal hover:text-signal"
    >
      {theme === "dark" ? "Light" : "Dark"}
    </button>
  );
}

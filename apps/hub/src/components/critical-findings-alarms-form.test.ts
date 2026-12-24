import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CriticalFindingsAlarmsForm } from "./critical-findings-alarms-form";

const settingsPage = readFileSync(
  resolve(__dirname, "../app/dashboard/settings/page.tsx"),
  "utf8",
);

describe("CriticalFindingsAlarmsForm", () => {
  it.each(["off", "low", "medium", "high", "critical"] as const)(
    "selects the saved severity %s",
    (severity) => {
      const html = renderToStaticMarkup(
        createElement(CriticalFindingsAlarmsForm, { initialMinSeverity: severity, canEdit: true }),
      );
      expect(html).toContain(`<option value="${severity}" selected="">`);
    },
  );

  it("Settings passes the saved severity, not the boolean that loses it", () => {
    const usage = settingsPage.match(/<CriticalFindingsAlarmsForm[\s\S]*?\/>/)?.[0] ?? "";
    expect(usage).toContain("initialMinSeverity={");
    expect(usage).not.toContain("initialEnabled");
  });
});

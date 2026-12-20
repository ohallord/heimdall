import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AreaChartView, RangeSelector } from "./area-chart";

const pts = [
  { t: "2026-12-19T10:00:00Z", v: 10 },
  { t: "2026-12-19T11:00:00Z", v: 50 },
];

describe("AreaChartView", () => {
  it("renders area and line paths", () => {
    const html = renderToStaticMarkup(
      createElement(AreaChartView, { points: pts, kind: "percent", activeIndex: null }),
    );
    expect(html).toContain('data-testid="area-path"');
    expect(html).toContain('data-testid="line-path"');
  });
  it("renders a tooltip with time and formatted value when hovering", () => {
    const html = renderToStaticMarkup(
      createElement(AreaChartView, { points: pts, kind: "percent", activeIndex: 1 }),
    );
    expect(html).toContain('data-testid="chart-tooltip"');
    expect(html).toContain("50.0%");
    expect(html).toContain("11:00");
  });
  it("renders an empty state instead of a flat line", () => {
    const html = renderToStaticMarkup(
      createElement(AreaChartView, { points: [], kind: "percent", activeIndex: null }),
    );
    expect(html).toContain("No samples in this range");
    expect(html).not.toContain("area-path");
  });
});

describe("RangeSelector", () => {
  it("offers 1h, 12h, 24h, 7d and marks the active one", () => {
    const html = renderToStaticMarkup(
      createElement(RangeSelector, { value: "24h", onChange: () => {} }),
    );
    for (const l of ["1h", "12h", "24h", "7d"]) expect(html).toContain(`>${l}<`);
    expect(html).toMatch(/aria-pressed="true"[^>]*>24h</);
  });
  it("disables ranges beyond retention", () => {
    const html = renderToStaticMarkup(
      createElement(RangeSelector, { value: "1h", retentionDays: 2, onChange: () => {} }),
    );
    expect(html).toMatch(/disabled=""[^>]*>7d</);
  });
});
